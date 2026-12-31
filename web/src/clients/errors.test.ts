// Every call of every client against each way an app can fail, looking for the key in whatever
// comes out.

import { afterEach, expect, test } from "bun:test";

import { type Answer, fakeApp } from "../../test/fake-app";
import { command, sonarrSeries } from "../../test/recorded";
import type { AppName, Coded } from "../codes";
import { AppError, TIMEOUT_MS } from "./http";
import { jellyfin } from "./jellyfin";
import { qbittorrent } from "./qbittorrent";
import { radarr } from "./radarr";
import { sonarr } from "./sonarr";
import { telegram } from "./telegram";

const KEY = "1234567:a-very-secret-key-of-an-app";

const apps: ReturnType<typeof fakeApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
});

function serving(answers: Record<string, Answer | Answer[]>) {
  const app = fakeApp(answers);
  apps.push(app);
  return app;
}

type Call = (url: string, timeout: number) => Promise<unknown>;

const arr = (url: string) => ({ url, apiKey: KEY });
const bot = { botToken: KEY, chatId: "1" };

const calls: [string, AppName, Call][] = [
  ["series", "sonarr", (u, t) => sonarr(arr(u), { timeout: t }).series()],
  ["files", "sonarr", (u, t) => sonarr(arr(u), { timeout: t }).episodeFiles(7)],
  [
    "episodes",
    "sonarr",
    (u, t) => sonarr(arr(u), { timeout: t }).episodes(7, 2),
  ],
  ["queue", "sonarr", (u, t) => sonarr(arr(u), { timeout: t }).queue(7)],
  ["imports", "sonarr", (u, t) => sonarr(arr(u), { timeout: t }).imports(7, 2)],
  [
    "monitor seasons",
    "sonarr",
    (u, t) => sonarr(arr(u), { timeout: t }).monitorSeasons(7, [2], false),
  ],
  [
    "monitor episodes",
    "sonarr",
    (u, t) => sonarr(arr(u), { timeout: t }).monitorEpisodes([1], false),
  ],
  [
    "delete files",
    "sonarr",
    (u, t) => sonarr(arr(u), { timeout: t }).deleteEpisodeFiles([1]),
  ],
  ["rescan", "sonarr", (u, t) => sonarr(arr(u), { timeout: t }).rescan(7)],
  ["movies", "radarr", (u, t) => radarr(arr(u), { timeout: t }).movies()],
  ["movie", "radarr", (u, t) => radarr(arr(u), { timeout: t }).movie(3)],
  ["queue", "radarr", (u, t) => radarr(arr(u), { timeout: t }).queue(3)],
  ["imports", "radarr", (u, t) => radarr(arr(u), { timeout: t }).imports(3)],
  [
    "monitor",
    "radarr",
    (u, t) => radarr(arr(u), { timeout: t }).monitor([3], false),
  ],
  [
    "delete file",
    "radarr",
    (u, t) => radarr(arr(u), { timeout: t }).deleteMovieFile(31),
  ],
  ["rescan", "radarr", (u, t) => radarr(arr(u), { timeout: t }).rescan(3)],
  ["paths", "jellyfin", (u, t) => jellyfin(arr(u), { timeout: t }).paths()],
  [
    "report",
    "jellyfin",
    (u, t) => jellyfin(arr(u), { timeout: t }).report(["/a"], "Created"),
  ],
  [
    "states",
    "qbittorrent",
    (u, t) => qbittorrent(arr(u), { timeout: t }).states(["ab"]),
  ],
  [
    "send",
    "telegram",
    (u, t) => telegram(bot, { api: u, timeout: t }).send("hi"),
  ],
];

/** The problem of a call that must fail, having looked for the key everywhere. */
async function failure(call: Promise<unknown>) {
  const error = await call.then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(AppError);
  const { message, stack, problem, cause } = error as AppError;
  expect(cause).toBeUndefined();
  for (const said of [
    message,
    String(stack),
    JSON.stringify(problem),
    Bun.inspect(error),
  ]) {
    expect(said).not.toContain(KEY);
  }
  return problem;
}

// An app that repeats the key in what it says, followed by its trace.
const broken = {
  message: `the request with ${KEY} failed`,
  description: `at Somewhere(${KEY})\n`.repeat(50),
};

test("401, 404 and 500, in every call", async () => {
  for (const [name, app, call] of calls) {
    const answers: [number, Coded][] = [
      [401, { code: "app_unauthorized", data: { app, status: 401 } }],
      [
        404,
        {
          code: "app_not_found",
          data: { app, detail: "the request with *** failed" },
        },
      ],
      [
        500,
        {
          code: "app_failed",
          data: { app, status: 500, detail: "the request with *** failed" },
        },
      ],
    ];
    for (const [status, expected] of answers) {
      const fake = serving({ "*": { status, body: broken } });
      const found = await failure(call(fake.url, TIMEOUT_MS));
      expect([name, status, found]).toEqual([name, status, expected]);
      fake.stop();
    }
  }
});

test("too long an answer, and no answer, in every call", async () => {
  for (const [name, app, call] of calls) {
    const slow = serving({ "*": { delay: 500, body: {} } });
    expect([name, await failure(call(slow.url, 30))]).toEqual([
      name,
      { code: "app_timeout", data: { app } },
    ]);
    slow.stop();
    // Nothing listens there any more.
    expect([name, await failure(call(slow.url, TIMEOUT_MS))]).toEqual([
      name,
      { code: "app_unreachable", data: { app } },
    ]);
  }
});

test("the time limit also covers a body that never ends", async () => {
  const app = serving({ "*": { hang: true } });
  expect(
    await failure(sonarr(arr(app.url), { timeout: 100 }).series()),
  ).toEqual({ code: "app_timeout", data: { app: "sonarr" } });
});

test("an app waits 15 s at most", () => {
  expect(TIMEOUT_MS).toBe(15_000);
});

test("403, and what is not an error of the app itself", async () => {
  const forbidden = serving({ "*": { status: 403, text: "Forbidden" } });
  expect(await failure(qbittorrent(arr(forbidden.url)).states(["ab"]))).toEqual(
    {
      code: "app_unauthorized",
      data: { app: "qbittorrent", status: 403 },
    },
  );

  // A page of a proxy is not worth showing, and a long line is cut.
  for (const [text, detail] of [
    ["<html><body>Bad gateway</body></html>", null],
    ["", null],
    [`first line\nsecond`, "first line"],
    ["x".repeat(500), "x".repeat(200)],
  ] as const) {
    const app = serving({ "*": { status: 502, text } });
    expect(await failure(sonarr(arr(app.url)).series())).toEqual({
      code: "app_failed",
      data: { app: "sonarr", status: 502, detail },
    });
  }
});

test("a redirect is not followed: the key would go with it", async () => {
  const elsewhere = serving({ "*": { body: [sonarrSeries] } });
  const app = serving({
    "*": { status: 307, headers: { Location: `${elsewhere.url}/` }, text: "" },
  });
  expect(await failure(sonarr(arr(app.url)).series())).toEqual({
    code: "app_failed",
    data: { app: "sonarr", status: 307, detail: null },
  });
  expect(elsewhere.received).toEqual([]);
});

// The calls that make two requests: the first is answered and the second fails.
test("401, 404, 500 and timeout, also in the second request of a call", async () => {
  const series = { "GET /api/v3/series/7": { body: sonarrSeries } };
  const given = { "POST /api/v3/command": { body: command("queued") } };
  const twice: [AppName, Record<string, Answer>, Call][] = [
    [
      "sonarr",
      series,
      (u, t) => sonarr(arr(u), { timeout: t }).monitorSeasons(7, [2], false),
    ],
    ["sonarr", given, (u, t) => sonarr(arr(u), { timeout: t }).rescan(7)],
    ["radarr", given, (u, t) => radarr(arr(u), { timeout: t }).rescan(3)],
  ];
  const statuses = [
    [401, "app_unauthorized"],
    [404, "app_not_found"],
    [500, "app_failed"],
  ] as const;
  for (const [app, first, call] of twice) {
    for (const [status, code] of statuses) {
      const fake = serving({ ...first, "*": { status, body: broken } });
      expect((await failure(call(fake.url, TIMEOUT_MS))).code).toBe(code);
      expect(fake.received).toHaveLength(2);
      fake.stop();
    }
    const slow = serving({ ...first, "*": { delay: 500 } });
    expect(await failure(call(slow.url, 100))).toEqual({
      code: "app_timeout",
      data: { app },
    });
    expect(slow.received).toHaveLength(2);
    slow.stop();
  }
});
