// Each call of each client, against a fake app: what it sends and what it reads.

import { afterEach, expect, test } from "bun:test";

import {
  command,
  HASH,
  jellyfinItems,
  radarrHistory,
  radarrMovie,
  radarrMovieWithoutFile,
  radarrQueue,
  sonarrEpisodeFiles,
  sonarrEpisodes,
  sonarrHistory,
  sonarrQueue,
  sonarrSeries,
  telegramSent,
  torrent,
} from "../../test/recorded";
import { type Answer, fakeApp } from "../../test/fake-app";
import type { Clock } from "../clock";
import { AppError } from "./http";
import { jellyfin } from "./jellyfin";
import { qbittorrent } from "./qbittorrent";
import { radarr } from "./radarr";
import { sonarr } from "./sonarr";
import { telegram } from "./telegram";

const KEY = "the-key-of-the-app";
const apps: ReturnType<typeof fakeApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
});

/** A fake app and what a client needs to reach it. */
function serving(answers: Record<string, Answer | Answer[]> = {}) {
  const app = fakeApp(answers);
  apps.push(app);
  return { app, config: { url: app.url, apiKey: KEY } };
}

/** A clock that only moves when something sleeps. */
function steps(): Clock & { slept: number[] } {
  let now = 0;
  const slept: number[] = [];
  return {
    slept,
    now: () => now,
    async sleep(ms) {
      slept.push(ms);
      now += ms;
    },
  };
}

const problem = (call: Promise<unknown>) =>
  call.then(
    () => null,
    (error: unknown) => {
      expect(error).toBeInstanceOf(AppError);
      return (error as AppError).problem;
    },
  );

test("Sonarr: the library, with the size of each season", async () => {
  const { app, config } = serving({
    "GET /api/v3/series": { body: [sonarrSeries] },
  });
  expect(await sonarr(config).series()).toEqual([
    {
      id: 7,
      title: "Example Show",
      year: 2001,
      path: "/data/media/tv/Example Show (2001)",
      tvdbId: 1111,
      tmdbId: null,
      imdbId: "tt0000007",
      monitored: true,
      status: "ended",
      seasons: (
        [
          [0, false, 0, 0],
          [1, true, 3_000_000_000, 2],
          [2, true, 5_000_000_000, 2],
        ] as const
      ).map(([number, monitored, bytes, files]) => ({
        number,
        monitored,
        bytes,
        files,
        nextAiring: null,
      })),
    },
  ]);
  expect(app.calls()).toEqual(["GET /api/v3/series"]);
  expect(app.received[0]?.headers.get("x-api-key")).toBe(KEY);
});

test("Sonarr: a URL base is kept", async () => {
  const { app, config } = serving({
    "GET /sonarr/api/v3/series": { body: [] },
  });
  await sonarr({ ...config, url: `${app.url}/sonarr` }).series();
  expect(app.calls()).toEqual(["GET /sonarr/api/v3/series"]);
});

test("Sonarr: the files, the episodes, the queue and the imports", async () => {
  const { app, config } = serving({
    "GET /api/v3/episodefile": { body: sonarrEpisodeFiles },
    "GET /api/v3/episode": { body: sonarrEpisodes },
    "GET /api/v3/queue/details": { body: sonarrQueue },
    "GET /api/v3/history/series": { body: sonarrHistory },
  });
  const client = sonarr(config);

  expect((await client.episodeFiles(7))[1]).toEqual({
    id: 21,
    season: 2,
    path: "/data/media/tv/Example Show (2001)/Season 02/Example Show - S02E01.mkv",
    bytes: 2_500_000_000,
  });
  expect(await client.episodes(7, 2)).toEqual([
    { id: 201, season: 2, episode: 1, monitored: true, fileId: 21 },
    { id: 202, season: 2, episode: 2, monitored: false, fileId: null },
  ]);
  expect(await client.queue(7)).toEqual([{ season: 2 }, { season: null }]);
  // Only the imports, not what was grabbed.
  expect((await client.imports(7, 2)).map((i) => [i.downloadId, i.at])).toEqual(
    [
      [HASH, Date.UTC(2001, 1, 1, 11)],
      [null, Date.UTC(2001, 1, 2, 11)],
    ],
  );
  expect(app.calls()).toEqual([
    "GET /api/v3/episodefile?seriesId=7",
    "GET /api/v3/episode?seriesId=7&seasonNumber=2",
    "GET /api/v3/queue/details?seriesId=7",
    "GET /api/v3/history/series?seriesId=7&seasonNumber=2",
  ]);
});

test("Sonarr: unmonitoring a season sends the series back as it was read", async () => {
  const { app, config } = serving({
    "GET /api/v3/series/7": { body: sonarrSeries },
    "PUT /api/v3/series/7": { status: 202, body: sonarrSeries },
  });
  await sonarr(config).monitorSeasons(7, [2], false);
  expect(app.calls()).toEqual(["GET /api/v3/series/7", "PUT /api/v3/series/7"]);
  const sent = app.received[1];
  expect(sent?.headers.get("content-type")).toBe("application/json");
  const [zero, first, second] = sonarrSeries.seasons;
  expect(sent?.body).toEqual({
    ...sonarrSeries,
    seasons: [zero, first, { ...second, monitored: false }],
  });

  // A season that the series does not have is not ignored.
  expect(await problem(sonarr(config).monitorSeasons(7, [9], true))).toEqual({
    code: "app_bad_answer",
    data: { app: "sonarr", detail: "a season is not in the series" },
  });
  expect(app.calls().filter((c) => c.startsWith("PUT"))).toHaveLength(1);
});

test("Sonarr: monitoring episodes and deleting files, never with an empty list", async () => {
  const { app, config } = serving({
    "PUT /api/v3/episode/monitor": { status: 202, body: [] },
    "DELETE /api/v3/episodefile/bulk": { body: {} },
  });
  const client = sonarr(config);
  await client.monitorEpisodes([], true);
  await client.deleteEpisodeFiles([]);
  expect(app.calls()).toEqual([]);

  await client.monitorEpisodes([201, 202], false);
  await client.deleteEpisodeFiles([21, 22]);
  expect(app.received.map((r) => [r.method, r.path, r.body])).toEqual([
    [
      "PUT",
      "/api/v3/episode/monitor",
      { episodeIds: [201, 202], monitored: false },
    ],
    ["DELETE", "/api/v3/episodefile/bulk", { episodeFileIds: [21, 22] }],
  ]);
});

test("Sonarr: a rescan is followed until it ends", async () => {
  const { app, config } = serving({
    "POST /api/v3/command": { status: 201, body: command("queued") },
    "GET /api/v3/command/55": [
      { body: command("queued") },
      { body: command("started") },
      { body: command("completed", { result: "successful" }) },
    ],
  });
  const clock = steps();
  await sonarr(config, { clock }).rescan(7);
  expect(app.received[0]?.body).toEqual({ name: "RescanSeries", seriesId: 7 });
  expect(app.calls()).toEqual([
    "POST /api/v3/command",
    ...Array(3).fill("GET /api/v3/command/55"),
  ]);
  expect(clock.slept).toEqual([2000, 2000]);
});

test("a command that ends badly, or never, fails", async () => {
  for (const ended of [
    command("failed", { message: "no such folder" }),
    command("aborted"),
    command("cancelled"),
    command("orphaned"),
    command("completed", { result: "unsuccessful" }),
  ]) {
    const { config } = serving({
      "POST /api/v3/command": { body: command("queued") },
      "GET /api/v3/command/55": { body: ended },
    });
    const found = await problem(sonarr(config, { clock: steps() }).rescan(7));
    expect([ended.status, found?.code]).toEqual([
      ended.status,
      "command_failed",
    ]);
  }

  const { config } = serving({
    "POST /api/v3/command": { body: command("queued") },
    "GET /api/v3/command/55": { body: command("started") },
  });
  const clock = steps();
  expect(await problem(sonarr(config, { clock }).rescan(7))).toEqual({
    code: "command_timeout",
    data: { app: "sonarr", command: "RescanSeries" },
  });
  expect(clock.now()).toBe(5 * 60_000);
});

test("Radarr: the library and one movie, with its file", async () => {
  const { app, config } = serving({
    "GET /api/v3/movie": { body: [radarrMovie, radarrMovieWithoutFile] },
    "GET /api/v3/movie/3": { body: radarrMovie },
  });
  const client = radarr(config);
  const expected = {
    id: 3,
    title: "Invented Movie",
    year: 2003,
    path: "/data/media/movies/Invented Movie (2003)",
    tmdbId: 2222,
    imdbId: "tt0000003",
    monitored: true,
    hasFile: true,
    bytes: 8_000_000_000,
    file: {
      id: 31,
      path: "/data/media/movies/Invented Movie (2003)/Invented Movie (2003).mkv",
      bytes: 8_000_000_000,
    },
  };
  const all = await client.movies();
  expect(all[0]).toEqual(expected);
  expect(all[1]).toMatchObject({ hasFile: false, imdbId: null, file: null });
  expect(await client.movie(3)).toEqual(expected);
  expect(app.calls()).toEqual(["GET /api/v3/movie", "GET /api/v3/movie/3"]);
  expect(app.received[0]?.headers.get("x-api-key")).toBe(KEY);
});

test("Radarr: the queue, the imports, monitoring, deleting and rescanning", async () => {
  const { app, config } = serving({
    "GET /api/v3/queue/details": { body: radarrQueue },
    "GET /api/v3/history/movie": { body: radarrHistory },
    "PUT /api/v3/movie/editor": { body: [] },
    "DELETE /api/v3/moviefile/31": { text: "" },
    "POST /api/v3/command": { body: command("queued") },
    "GET /api/v3/command/55": { body: command("completed") },
  });
  const client = radarr(config, { clock: steps() });
  expect(await client.queue(3)).toEqual([{ season: null }]);
  expect(await client.imports(3)).toEqual([
    {
      path: "/data/media/movies/Invented Movie (2003)/Invented Movie (2003).mkv",
      downloadId: HASH,
      at: Date.UTC(2001, 2, 1, 11),
    },
  ]);
  await client.monitor([], false);
  await client.monitor([3], false);
  await client.deleteMovieFile(31);
  await client.rescan(3);
  expect(app.calls()).toEqual([
    "GET /api/v3/queue/details?movieId=3",
    "GET /api/v3/history/movie?movieId=3",
    "PUT /api/v3/movie/editor",
    "DELETE /api/v3/moviefile/31",
    "POST /api/v3/command",
    "GET /api/v3/command/55",
  ]);
  expect(app.received[2]?.body).toEqual({ movieIds: [3], monitored: false });
  expect(app.received[4]?.body).toEqual({ name: "RescanMovie", movieId: 3 });
});

test("no client can delete a series or a movie", async () => {
  const members = [
    ...Object.keys(sonarr({ url: "http://127.0.0.1:1", apiKey: KEY })),
    ...Object.keys(radarr({ url: "http://127.0.0.1:1", apiKey: KEY })),
  ];
  expect(members.filter((m) => /^delete/.test(m)).sort()).toEqual([
    "deleteEpisodeFiles",
    "deleteMovieFile",
  ]);
  for (const file of ["sonarr.ts", "radarr.ts", "arr.ts"]) {
    const source = await Bun.file(`${import.meta.dir}/${file}`).text();
    expect(source).not.toMatch(/"DELETE",\s*[`"]\/(series|movie)\b/);
  }
});

test("Jellyfin: the paths, and telling it of a change", async () => {
  const { app, config } = serving({
    "GET /Items": { body: jellyfinItems },
    "POST /Library/Media/Updated": { status: 204, text: "" },
  });
  const client = jellyfin(config);
  expect(await client.paths()).toEqual([
    "/data/media/movies/Invented Movie (2003)/Invented Movie (2003).mkv",
    "/data/media/tv/Example Show (2001)/Season 02/Example Show - S02E01.mkv",
  ]);
  await client.report(["/media/movies/A (2001)"], "Deleted");
  expect(app.calls()).toEqual([
    "GET /Items?Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path" +
      "&EnableUserData=false&EnableImages=false",
    "POST /Library/Media/Updated",
  ]);
  expect(app.received[0]?.headers.get("authorization")).toBe(
    `MediaBrowser Token="${KEY}"`,
  );
  expect(app.received[0]?.headers.get("x-emby-token")).toBeNull();
  expect(app.received[1]?.body).toEqual({
    Updates: [{ Path: "/media/movies/A (2001)", UpdateType: "Deleted" }],
  });
});

test("qBittorrent: only the states of what was asked for", async () => {
  const other = "f".repeat(40);
  const { app, config } = serving({
    "GET /api/v2/torrents/info": {
      body: [torrent(HASH.toLowerCase(), "stalledUP"), torrent(other, "error")],
    },
  });
  const client = qbittorrent(config);
  const second = "A".repeat(40);
  expect(await client.states([HASH, second, HASH])).toEqual(
    new Map([[HASH.toLowerCase(), "stalledUP"]]),
  );
  expect(new URLSearchParams(app.received[0]?.query).get("hashes")).toBe(
    `${HASH.toLowerCase()}|${second.toLowerCase()}`,
  );
  expect(app.received[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
});

test("qBittorrent is not called without a hash: it would answer with every torrent", async () => {
  const { app, config } = serving();
  const client = qbittorrent(config);
  expect(await client.states([])).toEqual(new Map());
  expect(await client.states(["", ""])).toEqual(new Map());
  expect(app.calls()).toEqual([]);
});

test("Telegram: a message of plain text", async () => {
  const { app } = serving({ "*": { body: telegramSent } });
  const client = telegram(
    { botToken: "123:token", chatId: "-100" },
    { api: app.url },
  );
  await client.send("«Título»: archivado. <b>*_</b>");
  await client.send("x".repeat(5000));
  expect(app.calls()).toEqual(Array(2).fill("POST /bot123:token/sendMessage"));
  expect(app.received[0]?.body).toEqual({
    chat_id: "-100",
    text: "«Título»: archivado. <b>*_</b>",
  });
  expect((app.received[1]?.body as { text: string }).text).toHaveLength(4096);
});

test("an answer that lacks what is used, or has it of another kind, is refused", async () => {
  const cases: [Answer, string][] = [
    [{ text: "<html>sign in</html>" }, "not JSON"],
    [{ body: { records: [] } }, "series"],
    [{ body: [{ ...sonarrSeries, path: undefined }] }, "series[].path"],
    [{ body: [{ ...sonarrSeries, id: "7" }] }, "series[].id"],
    [{ body: [{ ...sonarrSeries, seasons: null }] }, "series[].seasons"],
  ];
  for (const [answer, detail] of cases) {
    const { config } = serving({ "GET /api/v3/series": answer });
    expect(await problem(sonarr(config).series())).toEqual({
      code: "app_bad_answer",
      data: { app: "sonarr", detail },
    });
  }
  const { config } = serving({
    "*": { body: { ok: false, description: "no" } },
  });
  const client = telegram(
    { botToken: "1:t", chatId: "1" },
    { api: config.url },
  );
  expect((await problem(client.send("hi")))?.code).toBe("app_bad_answer");
});
