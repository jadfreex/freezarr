// The web as it runs, with the fake apps and the fake worker of `world.ts`, a time of its own and
// its database in a folder that goes away.

import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../src/config";
import { openDatabase } from "../src/db";
import { confirmationOf } from "../src/jobs/confirmation";
import { type Apps, connectApps, type Context } from "../src/jobs/context";
import { Runner } from "../src/jobs/runner";
import { type Job, jobById } from "../src/jobs/store";
import { eventsOf } from "../src/events";
import { serve } from "../src/server";
import { BOT, FakeWorker, PREFIX, type Shelf, World } from "./world";

export const ORIGIN = "https://freezarr.example.com";
const PASSWORD = "correct horse";
const WORKER_TOKEN = "worker-token-".padEnd(40, "w");

const PASSWORD_HASH = await Bun.password.hash(PASSWORD, {
  algorithm: "argon2id",
  memoryCost: 8,
  timeCost: 1,
});

/** What one cycle and one poll take. */
const TICK_MS = 5000;

export interface Options {
  env?: Record<string, string>;
  /** Changes the clients of the apps, as to cut the web in the middle of a call. */
  wrap?: (apps: Apps) => Apps;
  /** Where the library is, if not in memory. */
  library?: Shelf;
}

export async function house(options: Options = {}) {
  const world = new World(options.library);
  const apps = world.serve();
  const at = (app: string) => `http://127.0.0.1:${apps.port}/${app}`;
  const dir = mkdtempSync(join(tmpdir(), "freezarr-jobs."));
  const config = loadConfig({
    PUBLIC_URL: ORIGIN,
    PASSWORD_HASH,
    SESSION_SECRET: "session-secret-".padEnd(40, "s"),
    WORKER_TOKEN,
    LIBRARY_PREFIX: PREFIX,
    SONARR_URL: at("sonarr"),
    SONARR_API_KEY: "sonarr-key",
    RADARR_URL: at("radarr"),
    RADARR_API_KEY: "radarr-key",
    JELLYFIN_URL: at("jellyfin"),
    JELLYFIN_API_KEY: "jellyfin-key",
    QBITTORRENT_URL: at("qbittorrent"),
    QBITTORRENT_API_KEY: "qbittorrent-key",
    TELEGRAM_BOT_TOKEN: BOT,
    TELEGRAM_CHAT_ID: "1",
    ...options.env,
  });
  const clock = {
    now: () => world.now,
    sleep: async (ms: number) => void (world.now += ms),
  };
  const logs: string[] = [];
  const log = (line: string) => void logs.push(line);
  let wrap = options.wrap ?? ((each: Apps) => each);

  let db: Database;
  let ctx: Context;
  let server: ReturnType<typeof serve>;
  let runner: Runner;
  const start = () => {
    db = openDatabase(join(dir, "freezarr.sqlite"));
    const clients = connectApps(config, {
      clock,
      telegramApi: at("telegram"),
    });
    ctx = { config, db, apps: wrap(clients), clock, log };
    server = serve(
      { config, db, jobs: ctx, log },
      { port: 0, hostname: "127.0.0.1" },
    );
    runner = new Runner(ctx);
  };
  start();

  const request = (path: string, init: RequestInit) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      redirect: "manual",
      ...init,
    });
  const worker = new FakeWorker(world, (path, body) =>
    request(path, {
      method: "POST",
      headers: { authorization: `Bearer ${WORKER_TOKEN}` },
      body: JSON.stringify(body),
    }),
  );

  const job = (id: number) => jobById(db, id) as Job;
  const describe = (id: number) => {
    const { state, waitReason, waitData, error } = job(id);
    return JSON.stringify({ state, waitReason, waitData, error, logs });
  };

  // The web can die in the middle of a cycle, which then never ends.
  let cycling = false;
  let dead = false;
  let cut = Promise.withResolvers<void>();
  const restart = (wrapping: (apps: Apps) => Apps = (each) => each) => {
    server.stop(true);
    db.close();
    wrap = wrapping;
    dead = false;
    cut = Promise.withResolvers<void>();
    start();
  };

  const tick = async () => {
    cycling = true;
    await Promise.race([runner.cycle(), cut.promise]);
    cycling = false;
    if (dead) restart();
    await worker.step();
    world.now += TICK_MS;
  };

  /** Goes on until it holds, or says where the job stayed. */
  const until = async (
    id: number,
    holds: string | ((job: Job) => boolean),
    ticks = 300,
  ) => {
    const done =
      typeof holds === "string" ? (j: Job) => j.state === holds : holds;
    for (let i = 0; i < ticks; i++) {
      if (done(job(id))) return job(id);
      await tick();
    }
    throw new Error(`job ${id} did not get there: ${describe(id)}`);
  };

  // A browser that is signed in.
  let session: { cookie: string; csrf: string } | null = null;
  const send = async (path: string, form: [string, string][], cookie = "") => {
    const response = await request(path, {
      method: "POST",
      headers: { origin: ORIGIN, cookie },
      body: new URLSearchParams(form),
    });
    const text = await response.text();
    const location = response.headers.get("location");
    return { status: response.status, location, text, response };
  };
  const signIn = async () => {
    const answer = await send("/login", [["password", PASSWORD]]);
    const cookie = answer.response.headers.get("set-cookie")?.split(";")[0];
    const page = await request("/", { headers: { cookie: cookie ?? "" } });
    const csrf = /name="_csrf" value="([^"]+)"/.exec(await page.text())?.[1];
    return { cookie: cookie ?? "", csrf: csrf ?? "" };
  };
  const post = async (path: string, form: [string, string][] = []) => {
    session ??= await signIn();
    return send(path, [["_csrf", session.csrf], ...form], session.cookie);
  };

  /** A page as the signed-in browser reads it. */
  const get = async (path: string) => {
    session ??= await signIn();
    const response = await request(path, {
      headers: { cookie: session.cookie },
    });
    const location = response.headers.get("location");
    return { status: response.status, location, text: await response.text() };
  };

  /** Posts a form that has to make or change a job, and returns its id. */
  const ask = async (path: string, form: [string, string][] = []) => {
    const { status, location, text } = await post(path, form);
    const id = /^\/jobs\/(\d+)$/.exec(location ?? "")?.[1];
    if (status !== 303 || id === undefined) {
      throw new Error(`${path}: ${status}\n${text}`);
    }
    return Number(id);
  };

  /** Waits for the confirmation and gives it, as its page would. */
  const confirm = async (id: number) => {
    await until(id, "awaiting_confirmation");
    const { selectionHash } = confirmationOf(db, id)!;
    await ask(`/jobs/${id}/confirm`, [["selection_hash", selectionHash]]);
  };

  return {
    world,
    worker,
    logs,
    config,
    get db() {
      return db;
    },
    get ctx() {
      return ctx;
    },
    get runner() {
      return runner;
    },
    get port() {
      return server.port;
    },
    bearer: `Bearer ${WORKER_TOKEN}`,
    job,
    tick,
    until,
    get,
    post,
    ask,
    confirm,
    /** Of a whole job, up to `done`. */
    async finish(id: number) {
      await confirm(id);
      return until(id, "done");
    },
    codes: (id: number) => eventsOf(db, id).map(({ event }) => event.code),
    archiveMovie: (appId: number) =>
      ask("/jobs", [
        ["kind", "archive"],
        ["media", "movie"],
        ["app_id", String(appId)],
      ]),
    archiveSeasons: (appId: number, ...seasons: number[]) =>
      ask("/jobs", [
        ["kind", "archive"],
        ["media", "series"],
        ["app_id", String(appId)],
        ...seasons.map((n): [string, string] => ["season", String(n)]),
      ]),
    ofUnits: (kind: "restore" | "discard", ...units: string[]) =>
      ask("/jobs", [
        ["kind", kind],
        ...units.map((unit): [string, string] => ["unit", unit]),
      ]),
    /** The web stops and starts again on the same database. */
    restart,
    /** Whether the cycle of the jobs is running, not a request of the browser. */
    get cycling() {
      return cycling;
    },
    /** The web stops here, in the middle of the cycle, and starts again. */
    die() {
      dead = true;
      cut.resolve();
    },
    stop() {
      server.stop(true);
      apps.stop(true);
      db.close();
      rmSync(dir, { recursive: true });
    },
  };
}

export type House = Awaited<ReturnType<typeof house>>;
