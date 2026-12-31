// The server as a browser and the worker see it, listening on this machine only.

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { loadConfig } from "./config";
import { openDatabase } from "./db";
import { type Deps, type Routes, routes, serve } from "./server";

const PASSWORD = "correct horse";
const WORKER_TOKEN = "worker-token-".padEnd(40, "w");
const ORIGIN = "https://freezarr.example.com";

const config = loadConfig({
  PUBLIC_URL: ORIGIN,
  PASSWORD_HASH: await Bun.password.hash(PASSWORD, {
    algorithm: "argon2id",
    memoryCost: 8,
    timeCost: 1,
  }),
  SESSION_SECRET: "session-secret-".padEnd(40, "s"),
  WORKER_TOKEN,
  LIBRARY_PREFIX: "/data/media",
  // Nothing listens there: the library says that the app does not answer.
  RADARR_URL: "http://127.0.0.1:1",
  RADARR_API_KEY: "radarr-key",
});

let db: Database;
let now = 0;
let logged: string[] = [];
let deps: Deps;
let server: ReturnType<typeof serve>;

/** Listens on a free port, with `table` in place of the routes if given. */
function listen(more: Partial<Deps> = {}, table?: Routes) {
  server?.stop(true);
  deps = { config, db, now: () => now, log: (l) => logged.push(l), ...more };
  server = serve(deps, { port: 0, hostname: "127.0.0.1" }, table);
}

beforeEach(() => {
  db = openDatabase(":memory:");
  now = 1_000_000;
  logged = [];
  listen();
});
afterEach(() => {
  server.stop(true);
  db.close();
});

interface Sent {
  method?: string;
  cookie?: string;
  /** `null` sends none. Every `POST` has ours unless it says otherwise. */
  origin?: string | null;
  authorization?: string;
  form?: Record<string, string>;
  body?: string;
  type?: string;
}

async function send(path: string, sent: Sent = {}) {
  const method = sent.method ?? (sent.form ? "POST" : "GET");
  const headers: Record<string, string> = {};
  if (sent.cookie) headers["cookie"] = sent.cookie;
  const origin = sent.origin === undefined ? ORIGIN : sent.origin;
  if (method === "POST" && origin !== null) headers["origin"] = origin;
  if (sent.authorization) headers["authorization"] = sent.authorization;
  if (sent.type) headers["content-type"] = sent.type;
  const body = sent.form ? new URLSearchParams(sent.form) : sent.body;
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers,
    redirect: "manual",
    ...(body !== undefined && { body }),
  });
  return {
    status: response.status,
    headers: response.headers,
    location: response.headers.get("location"),
    setCookie: response.headers.get("set-cookie"),
    text: await response.text(),
  };
}

/** Signs in and returns the cookie and the CSRF token of the start page. */
async function signIn() {
  const answer = await send("/login", { form: { password: PASSWORD } });
  expect(answer.status).toBe(303);
  const cookie = answer.setCookie?.split(";")[0] ?? "";
  const { text } = await send("/", { cookie });
  const csrf = /name="_csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
  expect(csrf).not.toBe("");
  return { cookie, csrf };
}

const sessions = () =>
  (db.query("SELECT count(*) AS n FROM sessions").get() as { n: number }).n;

/** Every method and path of the routes, by what they ask for. */
function listed(access: "public" | "session") {
  return Object.entries(routes(deps)).flatMap(([path, methods]) =>
    Object.entries(methods)
      .filter(([, route]) => route.access === access)
      .map(([method]) => ({ method, path })),
  );
}

test("without a session every route but the public ones goes to the sign-in", async () => {
  // A new public route has to be added here, on purpose.
  const open = listed("public").map((r) => `${r.method} ${r.path}`);
  expect(open.sort()).toEqual([
    "GET /app.css",
    "GET /app.js",
    "GET /healthz",
    "GET /login",
    "POST /login",
  ]);

  const closed = listed("session");
  expect(closed.length).toBeGreaterThan(0);
  const paths = [
    ...closed,
    ...[
      "/jobs",
      "/jobs/1",
      "/jobs/1/fragment",
      "/archived",
      "/nothing",
      "/login/",
      "/LOGIN",
      "/%6Cogin",
      "/app.css/",
      "/api/worker",
      "/logout",
    ].map((path) => ({ method: "GET", path })),
    { method: "POST", path: "/nothing" },
    { method: "HEAD", path: "/" },
  ];
  for (const { method, path } of paths) {
    for (const cookie of ["", "__Host-freezarr=made-up"]) {
      const answer = await send(path, { method, cookie });
      expect([method, path, answer.status, answer.location]).toEqual([
        method,
        path,
        303,
        "/login",
      ]);
      expect(answer.text).toBe("");
    }
  }
});

test("the public routes answer without a session", async () => {
  expect((await send("/healthz")).text).toBe("ok");
  const style = await send("/app.css");
  expect(style.status).toBe(200);
  expect(style.headers.get("content-type")).toStartWith("text/css");
  expect(style.text).toContain(":focus-visible");
  const form = await send("/login");
  expect(form.status).toBe(200);
  expect(form.text).toContain('id="password"');
  expect((await send("/login", { method: "HEAD" })).status).toBe(200);
});

test("the right password opens a session and the wrong one does not say why", async () => {
  const wrong = await send("/login", { form: { password: "wrong" } });
  const empty = await send("/login", { form: {} });
  for (const answer of [wrong, empty]) {
    expect(answer.status).toBe(401);
    expect(answer.setCookie).toBeNull();
    expect(answer.text).toContain("Could not sign in.");
  }
  expect(sessions()).toBe(0);

  const { cookie } = await signIn();
  const start = await send("/", { cookie });
  expect(start.status).toBe(200);
  expect(start.text).toContain("<h1>Library</h1>");
  expect((await send("/login", { cookie })).location).toBe("/");
  expect((await send("/nothing", { cookie })).status).toBe(404);

  // Signing in again from the same browser leaves one session.
  await send("/login", { cookie, form: { password: PASSWORD } });
  expect(sessions()).toBe(1);
  expect((await send("/", { cookie })).status).toBe(303);
});

// The cookie is `Lax`: a link on any site opens a page of ours with the session.
test("no GET changes anything", async () => {
  const { cookie, csrf } = await signIn();
  const changes = () =>
    (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
  const before = changes();

  const paths = Object.entries(routes(deps))
    .filter(([, methods]) => methods.GET)
    .map(([path]) => path);
  expect(paths.length).toBeGreaterThan(0);
  for (const path of [...paths, "/logout", "/nothing"]) {
    for (const method of ["GET", "HEAD"]) {
      await send(path, { method });
      await send(path, { method, cookie });
    }
  }
  expect(changes()).toBe(before);
  expect((await send("/", { cookie })).status).toBe(200);
  // The count does see a write: signing out is one.
  await send("/logout", { cookie, form: { _csrf: csrf } });
  expect(changes()).toBeGreaterThan(before);
});

test("a restart with another password hash ends the sessions", async () => {
  const { cookie } = await signIn();
  const start = async () => (await send("/", { cookie })).status;
  // With the same one, a restart keeps them.
  listen();
  expect(await start()).toBe(200);
  // Hashing the same password again gives another hash, and ends them too.
  const passwordHash = await Bun.password.hash(PASSWORD, {
    algorithm: "argon2id",
    memoryCost: 8,
    timeCost: 1,
  });
  listen({ config: { ...config, passwordHash } });
  expect(await start()).toBe(303);
  expect((await send("/login", { cookie })).status).toBe(200);
});

test("after five failures the right password waits too, with the same answer", async () => {
  const attempt = (password: string) => send("/login", { form: { password } });
  let failed = await attempt("wrong");
  for (let i = 1; i < 5; i++) failed = await attempt("wrong");
  const waiting = await attempt(PASSWORD);
  expect(waiting.status).toBe(failed.status);
  expect(waiting.text).toBe(failed.text);
  expect(sessions()).toBe(0);
  now += 60_000;
  expect((await attempt(PASSWORD)).status).toBe(303);
});

test("a POST needs a CSRF token of its session and our origin", async () => {
  const mine = await signIn();
  const other = await signIn();
  const logout = (sent: Sent) =>
    send("/logout", { method: "POST", cookie: mine.cookie, ...sent });
  const good = { _csrf: mine.csrf };

  const refused: Sent[] = [
    {},
    { form: {} },
    { form: { _csrf: "" } },
    { form: { _csrf: "made-up" } },
    { form: { _csrf: other.csrf } },
    { form: good, origin: null },
    { form: good, origin: "null" },
    { form: good, origin: "https://elsewhere.example.com" },
    { form: good, origin: `${ORIGIN}.example.com` },
    { form: good, origin: "http://freezarr.example.com" },
    // The token is only taken from a form.
    { body: `_csrf=${mine.csrf}`, type: "text/plain" },
  ];
  for (const sent of refused) {
    const answer = await logout(sent);
    expect([sent, answer.status]).toEqual([sent, 403]);
  }
  expect(sessions()).toBe(2);
  expect(
    (
      await send(`/logout?_csrf=${mine.csrf}`, {
        method: "POST",
        cookie: mine.cookie,
      })
    ).status,
  ).toBe(403);

  const done = await logout({ form: good });
  expect([done.status, done.location]).toEqual([303, "/login"]);
  expect(done.setCookie).toStartWith("__Host-freezarr=; Path=/; Max-Age=0");
  expect(sessions()).toBe(1);
  expect((await send("/", { cookie: mine.cookie })).status).toBe(303);
  expect((await send("/", { cookie: other.cookie })).status).toBe(200);
});

test("every POST of a session asks for the token, whatever its route does", async () => {
  let ran = 0;
  const table = routes(deps);
  table["/things/:id"] = {
    POST: { access: "session", handle: () => new Response(`${++ran}`) },
  };
  listen({}, table);
  const { cookie, csrf } = await signIn();
  const post = (form: Record<string, string>) =>
    send("/things/1", { cookie, form });
  expect((await post({})).status).toBe(403);
  expect((await post({ _csrf: "made-up" })).status).toBe(403);
  expect(ran).toBe(0);
  expect((await post({ _csrf: csrf })).text).toBe("1");
});

test("a CSRF token expires", async () => {
  listen({ csrfLifetime: 20 });
  const { cookie, csrf } = await signIn();
  await Bun.sleep(50);
  const late = await send("/logout", { cookie, form: { _csrf: csrf } });
  expect(late.status).toBe(403);
});

test("the sign-in only takes a form from our origin", async () => {
  const form = { password: PASSWORD };
  for (const origin of [null, "https://elsewhere.example.com"]) {
    const answer = await send("/login", { form, origin });
    expect(answer.status).toBe(403);
    expect(answer.setCookie).toBeNull();
  }
  expect(sessions()).toBe(0);
});

test("the token of the worker opens no page and a cookie does not open its API", async () => {
  const authorization = `Bearer ${WORKER_TOKEN}`;
  const { cookie } = await signIn();

  for (const path of ["/", "/nothing"]) {
    const answer = await send(path, { authorization });
    expect([answer.status, answer.location]).toEqual([303, "/login"]);
  }
  const post = await send("/logout", { method: "POST", authorization });
  expect(post.location).toBe("/login");

  for (const method of ["GET", "POST"]) {
    for (const sent of [{}, { cookie }, { authorization: "Bearer wrong" }]) {
      const answer = await send("/api/worker/poll", { method, ...sent });
      expect(answer.status).toBe(401);
      expect(answer.headers.get("www-authenticate")).toBe("Bearer");
    }
    // It sends no origin and no CSRF token. Only the message is looked at, which is none here.
    const worker = await send("/api/worker/poll", {
      method,
      authorization,
      origin: null,
    });
    expect(worker.status).toBe(method === "GET" ? 404 : 400);
  }
});

test("a worker route asks for the token, whatever its path or a session", async () => {
  let ran = 0;
  const handle = () => new Response(`${++ran}`);
  const table = routes(deps);
  table["/api/worker/tasks/:id/progress"] = {
    POST: { access: "worker", handle },
  };
  table["/elsewhere"] = { POST: { access: "worker", handle } };
  // Declared by mistake under the prefix of the worker: nothing reaches it.
  table["/api/worker/page"] = { GET: { access: "session", handle } };
  listen({}, table);
  const { cookie, csrf } = await signIn();
  const authorization = `Bearer ${WORKER_TOKEN}`;

  for (const path of ["/api/worker/tasks/7/progress", "/elsewhere"]) {
    for (const sent of [{}, { cookie }, { cookie, form: { _csrf: csrf } }]) {
      const answer = await send(path, { method: "POST", ...sent });
      expect(answer.status).toBe(401);
    }
  }
  expect((await send("/api/worker/page", { cookie })).status).toBe(401);
  expect((await send("/api/worker/page", { authorization })).status).toBe(404);
  expect(ran).toBe(0);

  const worker = { method: "POST", authorization, origin: null };
  expect((await send("/api/worker/tasks/7/progress", worker)).text).toBe("1");
  expect((await send("/elsewhere", worker)).text).toBe("2");
});

test("a request without a Host header is answered like any other", async () => {
  const raw = (path: string) =>
    new Promise<string>((resolve, reject) => {
      let got = "";
      Bun.connect({
        hostname: "127.0.0.1",
        port: server.port!,
        socket: {
          open(socket) {
            socket.write(`GET ${path} HTTP/1.0\r\nConnection: close\r\n\r\n`);
          },
          data(_, chunk) {
            got += chunk.toString();
          },
          close: () => resolve(got),
          error: (_, error) => reject(error),
        },
      }).catch(reject);
    });
  for (const [path, status] of [
    ["/healthz", "200"],
    ["/", "303"],
    ["/nothing", "303"],
    ["/api/worker/poll", "401"],
    ["//api/worker/poll", "303"],
  ] as const) {
    const answer = await raw(path);
    expect([path, answer.split(" ")[1]]).toEqual([path, status]);
    expect(answer.toLowerCase()).toContain("content-security-policy");
  }
  expect(logged).toEqual([]);
});

test("every answer carries the security headers, and the pages are not kept", async () => {
  const { cookie } = await signIn();
  const answers = [
    await send("/"),
    await send("/", { cookie }),
    await send("/login"),
    await send("/login", { form: { password: "wrong" } }),
    await send("/login", { form: {}, origin: null }),
    await send("/nothing", { cookie }),
    await send("/api/worker/poll"),
    await send("/healthz"),
    await send("/app.css"),
    await send("/", { method: "PUT" }),
  ];
  expect(answers.map((a) => a.status)).toEqual([
    303, 200, 200, 401, 403, 404, 401, 200, 200, 405,
  ]);
  for (const { headers, status, text } of answers) {
    expect(headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; " +
        "img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("referrer-policy")).toBe("same-origin");
    const style = text.startsWith("/*") && status === 200;
    expect(headers.get("cache-control")).toBe(style ? "no-cache" : "no-store");
  }
});

test("a form that is too long is refused before it is read whole", async () => {
  const password = "x".repeat(20_000);
  const answer = await send("/login", { form: { password } });
  expect(answer.status).toBe(413);
  expect(sessions()).toBe(0);
  // It does not count as a failure.
  expect(logged).toEqual([]);
});

test("healthz says when the database does not open", async () => {
  const closed = openDatabase(":memory:");
  listen({ db: closed });
  expect((await send("/healthz")).status).toBe(200);
  closed.close();
  const answer = await send("/healthz");
  expect([answer.status, answer.text]).toEqual([
    503,
    "the database does not open",
  ]);
});

test("a failure shows nothing of itself, and the log has no secret", async () => {
  const { cookie, csrf } = await signIn();
  await send("/login", { form: { password: "another password" } });
  const table = routes(deps);
  table["/broken"] = {
    GET: {
      access: "session",
      handle() {
        throw new Error("some detail");
      },
    },
  };
  listen({}, table);
  const answer = await send("/broken", { cookie });
  expect(answer.status).toBe(500);
  expect(answer.text).toContain("Something went wrong");
  expect(answer.text).not.toContain("some detail");
  expect(answer.headers.get("content-security-policy")).not.toBeNull();

  expect(logged).toEqual([
    "freezarr: sign-in refused",
    "freezarr: GET /broken: Error: some detail",
  ]);
  const secrets = [PASSWORD, "another password", WORKER_TOKEN, csrf, cookie];
  for (const secret of secrets) {
    expect(logged.join("\n")).not.toContain(secret);
  }
});

test("without a variable the server does not start, and says which", async () => {
  const child = Bun.spawn(["bun", `${import.meta.dir}/server.ts`], {
    env: { PATH: process.env["PATH"] ?? "", PUBLIC_URL: ORIGIN },
    stdout: "pipe",
    stderr: "pipe",
  });
  const said = await new Response(child.stderr).text();
  expect(await child.exited).toBe(1);
  expect(said).toContain("freezarr: set SONARR_URL and SONARR_API_KEY");
});
