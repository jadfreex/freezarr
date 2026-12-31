// The cases of seeding and of downloads, against a fake qBittorrent.

import { afterEach, expect, test } from "bun:test";

import { type Answer, fakeApp } from "../../test/fake-app";
import { torrent } from "../../test/recorded";
import type { Import } from "../clients/arr";
import { qbittorrent } from "../clients/qbittorrent";
import { type Coded, coded } from "../codes";
import type { FileInfo } from "../generated/FileInfo";
import { checkSeeding, downloading, type Seeding } from "./seeding";

const PREFIX = "/data/media";
const UNIT = "tv/Serie (2001)/Season 02";
const ONE = "A".repeat(40);
const TWO = "B".repeat(40);

const apps: ReturnType<typeof fakeApp>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
});

const file = (path: string, nlink: number): FileInfo => ({
  path,
  size: 1000,
  mtime_ns: "1",
  ino: "1",
  nlink,
  sha256: null,
});

const imported = (path: string, downloadId: string | null, at = 1): Import => ({
  path: `${PREFIX}/${UNIT}/${path}`,
  downloadId,
  at,
});

const both = [file("e1.mkv", 2), file("e2.mkv", 3)];
const history = [imported("e1.mkv", ONE), imported("e2.mkv", TWO)];
const at = (path: string) => `${UNIT}/${path}`;

/** Looks, with a qBittorrent that answers `answer`, and says what was asked of it. */
async function looking(
  answer: Answer,
  files = both,
  imports = history,
): Promise<{ found: Seeding; calls: string[] }> {
  const app = fakeApp({ "*": answer });
  apps.push(app);
  const client = qbittorrent({ url: app.url, apiKey: "key" }, { timeout: 200 });
  const looked = { prefix: PREFIX, unit: UNIT, files, imports };
  const found = await checkSeeding(looked, client);
  return { found, calls: app.calls() };
}

const states = (...list: [string, string][]): Answer => ({
  body: list.map(([hash, state]) => torrent(hash.toLowerCase(), state)),
});

const go = (...warnings: Coded[]): Seeding => ({ wait: null, warnings });
const wait = (why: Coded): Seeding => ({ wait: why });

test("with one link each, nothing else uses them: nothing is asked", async () => {
  const single = [file("e1.mkv", 1), file("e1.srt", 1)];
  const { found, calls } = await looking(states(), single);
  expect(found).toEqual(go());
  expect(calls).toEqual([]);
  // Nor is qBittorrent needed.
  const looked = { prefix: PREFIX, unit: UNIT, files: single, imports: [] };
  expect(await checkSeeding(looked, null)).toEqual(go());
});

test("with more links and no qBittorrent, it waits", async () => {
  const files = [file("e1.srt", 1), file("e2.mkv", 2)];
  const looked = { prefix: PREFIX, unit: UNIT, files, imports: history };
  expect(await checkSeeding(looked, null)).toEqual(
    wait(coded("links_without_client", { file: at("e2.mkv") })),
  );
});

test("a file with more links and no download waits, and no hash is asked for", async () => {
  const cases: [string, FileInfo[], Import[], string][] = [
    ["no history at all", both, [], "e1.mkv"],
    ["imported by hand", both, [imported("e1.mkv", null)], "e1.mkv"],
    [
      "a subtitle that no import names",
      [file("e1.mkv", 2), file("e1.srt", 2)],
      history,
      "e1.srt",
    ],
    [
      "the last import had no download",
      [file("e1.mkv", 2)],
      [imported("e1.mkv", ONE, 1), imported("e1.mkv", null, 2)],
      "e1.mkv",
    ],
    [
      "an import to another folder",
      [file("e1.mkv", 2)],
      [{ path: `${PREFIX}/tv/Other/e1.mkv`, downloadId: ONE, at: 1 }],
      "e1.mkv",
    ],
  ];
  for (const [name, files, imports, path] of cases) {
    const { found, calls } = await looking(states(), files, imports);
    const why = coded("links_without_download", { file: at(path) });
    expect([name, found, calls]).toEqual([name, wait(why), []]);
  }
});

test("any state but stoppedUP waits", async () => {
  for (const state of [
    "uploading",
    "stalledUP",
    "forcedUP",
    "queuedUP",
    "checkingUP",
    "moving",
    "downloading",
    "metaDL",
    "stalledDL",
    "stoppedDL",
    "checkingResumeData",
    "missingFiles",
    "error",
    "unknown",
    "aStateOfTheFuture",
  ]) {
    // The other torrent is stopped: one that is not is enough.
    const { found } = await looking(states([ONE, "stoppedUP"], [TWO, state]));
    const why = coded("torrent_active", { file: at("e2.mkv"), state });
    expect(found).toEqual(wait(why));
  }
});

test("a stopped torrent, or one that is gone, goes on with a warning", async () => {
  // The history has the hashes in capitals and qBittorrent in small letters.
  const stopped = await looking(states([ONE, "stoppedUP"], [TWO, "stoppedUP"]));
  expect(stopped.found).toEqual(
    go(coded("torrent_in_client", { bytes: 2000 })),
  );
  expect(stopped.calls).toEqual([
    `GET /api/v2/torrents/info?hashes=${ONE.toLowerCase()}%7C${TWO.toLowerCase()}`,
  ]);

  const gone = await looking(states());
  expect(gone.found).toEqual(go(coded("link_left", { bytes: 2000 })));

  const each = await looking(states([TWO, "stoppedUP"]));
  expect(each.found).toEqual(
    go(
      coded("torrent_in_client", { bytes: 1000 }),
      coded("link_left", { bytes: 1000 }),
    ),
  );

  // A torrent that was not asked for does not count, whatever its state.
  const other = await looking(states(["c".repeat(40), "stalledUP"]));
  expect(other.found).toEqual(go(coded("link_left", { bytes: 2000 })));
});

test("the last import of each file is the one that counts", async () => {
  const files = [file("e1.mkv", 2)];
  const imports = [imported("e1.mkv", TWO, 2), imported("e1.mkv", ONE, 1)];
  const { found, calls } = await looking(
    states([TWO, "stoppedUP"], [ONE, "stalledUP"]),
    files,
    imports,
  );
  expect(found).toEqual(go(coded("torrent_in_client", { bytes: 1000 })));
  expect(calls[0]).not.toContain(ONE.toLowerCase());
});

test("when qBittorrent does not answer well, it waits and says why", async () => {
  const app = "qbittorrent";
  const cases: [Answer, Coded][] = [
    [{ status: 401 }, coded("app_unauthorized", { app, status: 401 })],
    [{ status: 403 }, coded("app_unauthorized", { app, status: 403 })],
    [
      { status: 500, text: "boom" },
      coded("app_failed", { app, status: 500, detail: "boom" }),
    ],
    [{ delay: 600 }, coded("app_timeout", { app })],
    [{ text: "not it" }, coded("app_bad_answer", { app, detail: "not JSON" })],
  ];
  for (const [answer, why] of cases) {
    expect((await looking(answer)).found).toEqual(wait(why));
  }
});

test("a download in the queue counts for its season, or for all if it says none", () => {
  const queue = [{ season: 2 }, { season: 3 }];
  expect(downloading(queue, [2])).toBe(true);
  expect(downloading(queue, [1, 3])).toBe(true);
  expect(downloading(queue, [1])).toBe(false);
  expect(downloading([{ season: null }], [1])).toBe(true);
  // A movie: the queue is already the one of the movie.
  expect(downloading([{ season: null }], null)).toBe(true);
  expect(downloading([], null)).toBe(false);
  expect(downloading([], [1])).toBe(false);
});
