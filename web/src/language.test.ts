// The two languages: which one a page takes, the selector, and what is stored as codes.

import { type Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Code, type Coded, coded, type Codes, detailOf } from "./codes";
import { loadConfig } from "./config";
import { openDatabase } from "./db";
import { addEvent, eventsOf } from "./events";
import { formatter } from "./format";
import { acceptedLanguage, savedLanguage } from "./language";
import { serve } from "./server";
import { phrase, texts } from "./texts";

const PASSWORD = "correct horse";
const ORIGIN = "https://freezarr.example.com";

const config = loadConfig({
  PUBLIC_URL: ORIGIN,
  PASSWORD_HASH: await Bun.password.hash(PASSWORD, {
    algorithm: "argon2id",
    memoryCost: 8,
    timeCost: 1,
  }),
  SESSION_SECRET: "session-secret-".padEnd(40, "s"),
  WORKER_TOKEN: "worker-token-".padEnd(40, "w"),
  LIBRARY_PREFIX: "/data/media",
  // Nothing listens there: the library says that the app does not answer.
  RADARR_URL: "http://127.0.0.1:1",
  RADARR_API_KEY: "radarr-key",
});

let dir = "";
let db: Database;
let server: ReturnType<typeof serve>;

/** Opens the database of the test and listens on a free port of this machine. */
function start() {
  db = openDatabase(join(dir, "freezarr.sqlite"));
  server = serve(
    { config, db, log: () => {} },
    { port: 0, hostname: "127.0.0.1" },
  );
}

function stop() {
  server.stop(true);
  db.close();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "freezarr-language."));
  start();
});
afterEach(() => {
  stop();
  rmSync(dir, { recursive: true });
});

interface Sent {
  cookie?: string;
  accept?: string;
  origin?: string;
  form?: Record<string, string>;
}

async function send(path: string, sent: Sent = {}) {
  const headers: Record<string, string> = {};
  if (sent.cookie) headers["cookie"] = sent.cookie;
  if (sent.accept) headers["accept-language"] = sent.accept;
  if (sent.form) headers["origin"] = sent.origin ?? ORIGIN;
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: sent.form ? "POST" : "GET",
    headers,
    redirect: "manual",
    ...(sent.form && { body: new URLSearchParams(sent.form) }),
  });
  return {
    status: response.status,
    location: response.headers.get("location"),
    setCookie: response.headers.get("set-cookie"),
    text: await response.text(),
  };
}

async function signIn() {
  const answer = await send("/login", { form: { password: PASSWORD } });
  const cookie = answer.setCookie?.split(";")[0] ?? "";
  const { text } = await send("/", { cookie });
  const csrf = /name="_csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
  expect(csrf).not.toBe("");
  return { cookie, csrf };
}

const heading = (page: string) => /<h1>(.*?)<\/h1>/.exec(page)?.[1];
const lang = (page: string) => /<html lang="(.*?)">/.exec(page)?.[1];

test("the browser asks for a language, in its order of liking", () => {
  const asked: [string | null, string | null][] = [
    [null, null],
    ["", null],
    ["*", null],
    ["fr-FR, de;q=0.9", null],
    ["es", "es"],
    ["ES-es", "es"],
    ["fr, es-ES;q=0.8, en;q=0.7", "es"],
    ["es;q=0.2, en-GB;q=0.9", "en"],
    ["en, es", "en"],
    ["es;q=0, en;q=0.1", "en"],
    ["es;q=0", null],
    ["es;q=nonsense", null],
  ];
  for (const [header, expected] of asked) {
    expect([header, acceptedLanguage(header)]).toEqual([header, expected]);
  }
});

test("until one is chosen, a page follows the browser", async () => {
  for (const [accept, expected, title] of [
    [undefined, "en", "Sign in"],
    ["fr", "en", "Sign in"],
    ["es-ES,es;q=0.9", "es", "Entrar"],
  ] as const) {
    const { text } = await send("/login", accept ? { accept } : {});
    expect([lang(text), heading(text)]).toEqual([expected, title]);
  }
});

test("the selector changes the pages and the sign-in, and a restart keeps it", async () => {
  const { cookie, csrf } = await signIn();
  const before = await send("/", { cookie });
  expect(heading(before.text)).toBe("Library");
  // A form with a button for each language: it needs no JavaScript.
  expect(before.text).toContain('action="/language"');
  expect(before.text).not.toContain("<script");
  const pressed = (page: string) =>
    /value="(\w+)"\s+lang="\w+"\s+aria-pressed="true"/.exec(page)?.[1];
  expect(pressed(before.text)).toBe("en");

  const chosen = await send("/language", {
    cookie,
    form: { _csrf: csrf, language: "es" },
  });
  expect([chosen.status, chosen.location]).toEqual([303, "/"]);

  const check = async () => {
    const page = await send("/", { cookie, accept: "en" });
    expect([lang(page.text), heading(page.text)]).toEqual(["es", "Biblioteca"]);
    expect(pressed(page.text)).toBe("es");
    expect(page.text).toContain("Salir");
    // Also for who has not signed in, and after a failure.
    const login = await send("/login", { accept: "en" });
    expect([lang(login.text), heading(login.text)]).toEqual(["es", "Entrar"]);
    const wrong = await send("/login", { form: { password: "wrong" } });
    expect(wrong.text).toContain("No se pudo entrar.");
  };
  await check();
  stop();
  start();
  await check();
});

test("POST /language without its token, our origin or a session changes nothing", async () => {
  const { cookie, csrf } = await signIn();
  const good = { _csrf: csrf, language: "es" };
  const refused: Sent[] = [
    { cookie, form: { language: "es" } },
    { cookie, form: { ...good, _csrf: "made-up" } },
    { cookie, form: good, origin: "https://elsewhere.example.com" },
  ];
  for (const sent of refused) {
    expect((await send("/language", sent)).status).toBe(403);
  }
  expect((await send("/language", { form: good })).location).toBe("/login");
  expect(savedLanguage(db)).toBeNull();
});

test("an unknown language is refused and nothing changes", async () => {
  const { cookie, csrf } = await signIn();
  const choose = (language?: string) =>
    send("/language", {
      cookie,
      form: { _csrf: csrf, ...(language !== undefined && { language }) },
    });
  await choose("es");
  for (const language of [undefined, "", "fr", "ES", "en-GB", "constructor"]) {
    const answer = await choose(language);
    expect([language, answer.status]).toEqual([language, 400]);
    expect(heading(answer.text)).toBe("Esa petición no es válida");
  }
  expect(savedLanguage(db)).toBe("es");
});

test("the pages that say what went wrong speak the language too", async () => {
  const { cookie } = await signIn();
  const missing = await send("/nothing", { cookie, accept: "es" });
  expect([missing.status, heading(missing.text)]).toEqual([
    404,
    "Página no encontrada",
  ]);
  const elsewhere = await send("/login", {
    accept: "es",
    origin: "https://elsewhere.example.com",
    form: { password: PASSWORD },
  });
  expect([elsewhere.status, heading(elsewhere.text)]).toEqual([
    403,
    "No permitido",
  ]);
});

test("the same stored event reads in both languages", () => {
  db.run(
    "INSERT INTO jobs (kind, media, title, created_at, updated_at) VALUES ('archive', 'movie', 'Título', 1, 1)",
  );
  const stored = [
    coded("worker_failed", { error: "hash_mismatch", detail: "twice" }),
    coded("note", { text: "written before" }),
  ];
  for (const event of stored) addEvent(db, 1, 5, event);
  expect(eventsOf(db, 1)).toEqual(stored.map((event) => ({ at: 5, event })));
  expect(eventsOf(db, 2)).toEqual([]);

  const read = (language: "en" | "es") =>
    eventsOf(db, 1).map(({ event }) => [
      phrase(language, formatter(language, "UTC"), event),
      detailOf(event),
    ]);
  expect(read("en")).toEqual([
    ["The copy does not match the original", "twice"],
    ["written before", null],
  ]);
  expect(read("es")).toEqual([
    ["La copia no coincide con el original", "twice"],
    ["written before", null],
  ]);
  // A code of another version does not break the page.
  const unknown = { code: "from_the_future", data: {} } as unknown as Coded;
  expect(phrase("es", formatter("es", "UTC"), unknown)).toBe("from_the_future");
});

test("dates and numbers follow the language and TZ", () => {
  const moment = Date.UTC(2001, 0, 31, 23, 30);
  const en = formatter("en", "UTC");
  const es = formatter("es", "Europe/Madrid");
  expect(en.date(moment)).toContain("Jan 31, 2001");
  // It is past midnight there.
  expect(es.date(moment)).toContain("1 feb 2001");
  expect([en.number(1234567.5), es.number(1234567.5)]).toEqual([
    "1,234,567.5",
    "1.234.567,5",
  ]);
  expect(en.size(1_500_000_000)).toStartWith("1.5");
  expect(es.size(1_500_000_000)).toStartWith("1,5");
  expect(es.size(1_500_000_000)).toEndWith("GB");
  expect([en.list(["a", "b"]), es.list(["a", "b"])]).toEqual([
    "a and b",
    "a y b",
  ]);
});

test("every code has its words in both languages", () => {
  // One of each: a code that is missing here does not type check.
  const samples: { [C in Code]: Codes[C] } = {
    note: { text: "written before" },
    worker_failed: { error: "io", detail: null },
    app_unreachable: { app: "sonarr" },
    app_timeout: { app: "radarr" },
    app_unauthorized: { app: "jellyfin", status: 401 },
    app_not_found: { app: "sonarr", detail: null },
    app_failed: { app: "telegram", status: 500, detail: null },
    app_bad_answer: { app: "qbittorrent", detail: null },
    command_failed: { app: "sonarr", command: "RescanSeries", detail: null },
    command_timeout: { app: "radarr", command: "RescanMovie" },
    path_outside_library: { path: "/elsewhere/file" },
    no_files: {},
    season_in_several_folders: { folders: ["tv/A/one", "tv/A/two"] },
    season_in_series_folder: { folder: "tv/A" },
    season_folder_shared: { folder: "tv/A/Season 01" },
    folder_of_another: {
      media: "movie",
      relation: "inside",
      folder: "movies/A/B",
      other: "movies/A",
    },
    links_without_client: { file: "movies/A/a.mkv" },
    links_without_download: { file: "movies/A/a.srt" },
    torrent_active: { file: "movies/A/a.mkv", state: "stalledUP" },
    torrent_in_client: { bytes: 1_500_000_000 },
    link_left: { bytes: 1_500_000_000 },
    jellyfin_not_updated: { detail: null },
    jellyfin_not_shown: {},
    download_in_progress: {},
    app_missing: { app: "sonarr" },
    already_archived: { unit: "movies/A" },
    unit_in_job: { unit: "movies/A" },
    not_archived: { unit: "movies/A" },
    confirmation_changed: {},
    too_late: {},
    not_failed: {},
    no_bring_back: {},
    title_missing: { media: "series" },
    folder_moved: { library: "tv/B", copy: "tv/A" },
    other_videos: { files: ["movies/A/b.mkv"] },
    videos_not_listed: { files: ["movies/A/a.mkv"] },
    release_left: { files: ["movies/A/a.mkv"] },
    not_recognized: { files: ["movies/A/a.mkv"] },
    videos_changed: { files: ["movies/A/a.mkv"] },
    no_other_version: { files: ["movies/A/a.mkv"] },
    only_copy: { files: ["movies/A/a.srt"] },
    copy_missing: { unit: "movies/A" },
    copy_unreadable: { unit: "movies/A", detail: null },
    asked: {},
    confirmed: {},
    cancelled: {},
    retried: {},
    invalidated: { attempt: 2, detail: null },
    leftover: { files: ["movies/A/new.srt"] },
    monitoring_unknown: { unit: "movies/A" },
    season_airing: { seasons: [1] },
  };
  for (const [code, data] of Object.entries(samples)) {
    const event = { code, data } as Coded;
    const [en, es] = (["en", "es"] as const).map((language) =>
      phrase(language, formatter(language, "UTC"), event),
    );
    for (const said of [en, es]) {
      expect([code, said]).not.toEqual([code, code]);
      expect(said).not.toMatch(/undefined|null|NaN|\[object/);
    }
    // Only what was typed by hand reads the same.
    if (code !== "note") expect([code, en]).not.toEqual([code, es]);
  }
  // A size follows the language too.
  const size = coded("link_left", { bytes: 1_500_000_000 });
  expect(phrase("en", formatter("en", "UTC"), size)).toContain("1.5");
  expect(phrase("es", formatter("es", "UTC"), size)).toContain("1,5");
  // For qBittorrent a 401 may be the address, and the words say so.
  const refused = coded("app_unauthorized", {
    app: "qbittorrent",
    status: 401,
  });
  for (const language of ["en", "es"] as const) {
    const said = phrase(language, formatter(language, "UTC"), refused);
    expect(said).toContain("Host header validation");
  }
});

test("both languages have the same texts, and none is empty", () => {
  const shape = (value: unknown, at: string): string[] => {
    if (typeof value === "string") {
      expect([at, value.trim() !== ""]).toEqual([at, true]);
      return [at];
    }
    if (typeof value === "function") return [`${at}()`];
    return Object.entries(value as object).flatMap(([key, inner]) =>
      shape(inner, `${at}.${key}`),
    );
  };
  expect(shape(texts.es, "").sort()).toEqual(shape(texts.en, "").sort());
});
