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

/** The one call that asks for those torrents, each once. */
const asking = (...hashes: string[]) =>
  `GET /api/v2/torrents/info?hashes=${hashes.map((h) => h.toLowerCase()).join("%7C")}`;

const go = (...warnings: Coded[]): Seeding => ({ wait: null, warnings });
const wait = (why: Coded): Seeding => ({ wait: why });
const active = (path: string, state: string): Seeding =>
  wait(coded("torrent_active", { file: at(path), state }));
const inClient = (bytes: number) => coded("torrent_in_client", { bytes });
const linkLeft = (bytes: number) => coded("link_left", { bytes });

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

test("without a download to go by it waits, and no hash is asked for", async () => {
  const cases: [string, FileInfo[], Import[], string][] = [
    ["no history at all", both, [], "e1.mkv"],
    ["imported by hand", both, [imported("e1.mkv", null)], "e1.mkv"],
    [
      "a subtitle, and no import has a download",
      [file("e1.mkv", 1), file("e1.srt", 2)],
      [imported("e1.mkv", null)],
      "e1.srt",
    ],
    [
      "imported by hand, among imports with a download",
      [file("e1.mkv", 2)],
      [imported("e1.mkv", null), imported("e2.mkv", TWO)],
      "e1.mkv",
    ],
    [
      "the last import had no download",
      [file("e1.mkv", 2)],
      [imported("e1.mkv", ONE, 1), imported("e1.mkv", null, 2)],
      "e1.mkv",
    ],
  ];
  for (const [name, files, imports, path] of cases) {
    const { found, calls } = await looking(states(), files, imports);
    const why = coded("links_without_download", { file: at(path) });
    expect([name, found, calls]).toEqual([name, wait(why), []]);
  }
});

test("a subtitle follows the torrent of the video, which is all the history names", async () => {
  const files = [file("e1.mkv", 2), file("e1.srt", 2)];
  const imports = [imported("e1.mkv", ONE)];
  const stopped = await looking(states([ONE, "stoppedUP"]), files, imports);
  expect(stopped.found).toEqual(go(inClient(2000)));
  expect(stopped.calls).toEqual([asking(ONE)]);

  const gone = await looking(states(), files, imports);
  expect(gone.found).toEqual(go(linkLeft(2000)));

  // Only the subtitle has another link, so it is the one that waits.
  const alone = [file("e1.mkv", 1), file("e1.srt", 2)];
  const seeding = await looking(states([ONE, "stalledUP"]), alone, imports);
  expect(seeding.found).toEqual(active("e1.srt", "stalledUP"));
  expect(seeding.calls).toEqual([asking(ONE)]);
});

test("a file that no import names waits for any torrent of the season", async () => {
  const files = [file("e1.srt", 2)];
  const one = await looking(
    states([ONE, "stoppedUP"], [TWO, "uploading"]),
    files,
  );
  expect(one.found).toEqual(active("e1.srt", "uploading"));
  expect(one.calls).toEqual([asking(ONE, TWO)]);

  const cases: [Answer, Coded][] = [
    [states([ONE, "stoppedUP"], [TWO, "stoppedUP"]), inClient(1000)],
    // One left in the client is enough for its bytes not to be freed.
    [states([TWO, "stoppedUP"]), inClient(1000)],
    [states(), linkLeft(1000)],
  ];
  for (const [answer, warning] of cases) {
    expect((await looking(answer, files)).found).toEqual(go(warning));
  }
});

test("those torrents are the ones of the last import of each path", async () => {
  const imports = [
    imported("e1.mkv", ONE, 1),
    imported("e1.mkv", TWO, 2),
    imported("e2.mkv", null),
    imported("e3.mkv", TWO),
  ];
  const { found, calls } = await looking(
    states([ONE, "stalledUP"], [TWO, "stoppedUP"]),
    [file("e1.srt", 2)],
    imports,
  );
  expect(found).toEqual(go(inClient(1000)));
  expect(calls).toEqual([asking(TWO)]);
});

test("a renamed video, or a renamed folder of the series, follows them too", async () => {
  const elsewhere = `${PREFIX}/tv/Serie/Season 02/e1.mkv`;
  const cases: [string, string, Import][] = [
    ["a video renamed after", "e1 - Title.mkv", imported("e1.mkv", ONE)],
    [
      "an import to another folder",
      "e1.mkv",
      { path: elsewhere, downloadId: ONE, at: 1 },
    ],
  ];
  for (const [name, path, before] of cases) {
    const files = [file(path, 2)];
    const seeding = await looking(states([ONE, "stalledUP"]), files, [before]);
    expect([name, seeding.found]).toEqual([name, active(path, "stalledUP")]);
    const stopped = await looking(states([ONE, "stoppedUP"]), files, [before]);
    expect([name, stopped.found]).toEqual([name, go(inClient(1000))]);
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
    expect(found).toEqual(active("e2.mkv", state));
  }
});

test("a stopped torrent, or one that is gone, goes on with a warning", async () => {
  // The history has the hashes in capitals and qBittorrent in small letters.
  const stopped = await looking(states([ONE, "stoppedUP"], [TWO, "stoppedUP"]));
  expect(stopped.found).toEqual(go(inClient(2000)));
  expect(stopped.calls).toEqual([asking(ONE, TWO)]);

  const gone = await looking(states());
  expect(gone.found).toEqual(go(linkLeft(2000)));

  const each = await looking(states([TWO, "stoppedUP"]));
  expect(each.found).toEqual(go(inClient(1000), linkLeft(1000)));

  // A torrent that was not asked for does not count, whatever its state.
  const other = await looking(states(["c".repeat(40), "stalledUP"]));
  expect(other.found).toEqual(go(linkLeft(2000)));
});

test("the last import of each file is the one that counts", async () => {
  const files = [file("e1.mkv", 2)];
  const imports = [imported("e1.mkv", TWO, 2), imported("e1.mkv", ONE, 1)];
  const { found, calls } = await looking(
    states([TWO, "stoppedUP"], [ONE, "stalledUP"]),
    files,
    imports,
  );
  expect(found).toEqual(go(inClient(1000)));
  expect(calls).toEqual([asking(TWO)]);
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
