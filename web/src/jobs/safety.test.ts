// The checks that protect the deletions, and the notices and failures around them. Every
// test of a check fails if its check is taken out.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { HASH } from "../../test/recorded";
import { type House, house, type Options } from "../../test/house";
import type { Code } from "../codes";
import { confirmationOf } from "./confirmation";

let home: House;
beforeEach(async () => {
  home = await house();
});
afterEach(() => home.stop());

/** In place of the house of every test, one with its own settings. */
async function another(options: Options) {
  home.stop();
  home = await house(options);
}

const MOVIE = "movies/Invented Movie (2003)";
const VIDEO = `${MOVIE}/Invented Movie (2003).mkv`;
const SHOW = "tv/Example Show (2001)";
const SEASON = `${SHOW}/Season 01`;

const paths = () => [...home.world.library.keys()].sort();
const deletions = () =>
  home.world.requests.filter((r) => r.includes(" DELETE "));
const given = (kind: string) =>
  home.worker.tasks.filter((t) => t.kind === kind);
const confirmation = (id: number) => confirmationOf(home.db, id)!;
const confirm = (id: number, hash: string) =>
  home.post(`/jobs/${id}/confirm`, [["selection_hash", hash]]);

/** A movie whose archive is waiting to be confirmed. */
async function asked() {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  await home.until(id, "awaiting_confirmation");
  return { movie, id };
}

/** Season 1 archived, brought back, and its copy waiting to be confirmed away. */
async function broughtBack() {
  const series = home.world.addSeries();
  await home.finish(await home.archiveSeasons(series.id, 1));
  const id = await home.ofUnits("restore", SEASON);
  return { series, id };
}

describe("nothing is deleted without a confirmation of the list there is", () => {
  test("another list is not confirmed", async () => {
    const { id } = await asked();
    for (const hash of ["", "0".repeat(64)]) {
      const answer = await confirm(id, hash);
      expect(answer.status).toBe(409);
      expect(answer.text).toContain("changed");
    }
    for (let i = 0; i < 20; i++) await home.tick();
    expect(home.job(id).state).toBe("awaiting_confirmation");
    expect(deletions()).toEqual([]);
    expect(paths()).toHaveLength(2);
  });

  test("nor a list that is not the one that was shown", async () => {
    const { id } = await asked();
    const { selectionHash } = confirmation(id);
    home.db.run("UPDATE job_files SET size = size + 1 WHERE tracked = 0");
    expect((await confirm(id, selectionHash)).status).toBe(409);
  });

  test("a list that changes after confirming it is asked about again", async () => {
    const { id } = await asked();
    await confirm(id, confirmation(id).selectionHash);
    await home.until(id, "releasing");
    home.db.run("UPDATE job_files SET sha256 = 'other' WHERE tracked = 0");
    await home.tick();
    expect([home.job(id).state, home.job(id).attempt]).not.toEqual([
      "releasing",
      1,
    ]);
    expect(home.job(id).confirmedHash).toBeNull();
    expect(home.job(id).releaseStartedAt).toBeNull();
    expect(deletions()).toEqual([]);
    expect(paths()).toHaveLength(2);
  });

  test("the same for the deletion of a copy", async () => {
    const { id } = await broughtBack();
    await home.until(id, "awaiting_confirmation");
    await confirm(id, confirmation(id).selectionHash);
    home.db.run(`UPDATE job_files SET size = size + 1 WHERE job_id = ${id}`);
    await home.tick();
    expect(home.job(id).attempt).toBe(2);
    expect(given("delete_archive")).toEqual([]);
    expect(home.world.disk.has(SEASON)).toBe(true);
  });
});

describe("a copy that was verified long ago is read again", () => {
  const DAY = 24 * 3600_000;

  test.each([
    ["at once", 0, false],
    ["a day later", DAY, true],
  ])("before the originals are deleted, %s", async (_when, later, rehash) => {
    const { id } = await asked();
    home.world.now += later;
    await home.finish(id);
    expect(given("recheck_source")).toMatchObject([{ rehash }]);
  });

  test.each([
    ["at once", 0],
    ["a day later", DAY],
  ])("and always before a copy is deleted, %s", async (_when, later) => {
    const { id } = await broughtBack();
    await home.until(id, "awaiting_confirmation");
    home.world.now += later;
    await home.finish(id);
    expect(given("delete_archive")).toMatchObject([{ rehash: true }]);
  });
});

describe("the day is counted when a task is handed out, not when it is made", () => {
  const HOUR = 3600_000;
  type Kind = "recheck_source" | "clean_source" | "delete_archive";

  /** A job with a task of that kind made, and handed out already or not yet. */
  async function made(kind: Kind, handed: boolean) {
    let id: number;
    if (kind === "delete_archive") {
      ({ id } = await broughtBack());
      await home.confirm(id);
    } else {
      ({ id } = await asked());
      await confirm(id, confirmation(id).selectionHash);
      if (kind === "clean_source") await home.until(id, "cleaning");
    }
    await home.runner.cycle();
    if (handed) await home.worker.poll();
    const { task } = home.db
      .query("SELECT id AS task FROM tasks WHERE kind = ? AND state != 'done'")
      .get(kind) as { task: number };
    return { id, task };
  }

  const when = [
    ["not handed out yet", false],
    ["handed out once", true],
  ] as const;

  describe.each(when)("a task %s", (_when, handed) => {
    test.each([
      ["recheck_source", "within the day", 23 * HOUR, false],
      ["recheck_source", "two days later", 48 * HOUR, true],
      ["delete_archive", "within the day", 23 * HOUR, true],
      ["delete_archive", "two days later", 48 * HOUR, true],
    ] as const)("%s, %s", async (kind, _later, later, rehash) => {
      const { id, task } = await made(kind, handed);
      home.world.now += later;
      const out = await home.worker.poll();
      expect(out).toMatchObject({ id: task, kind, rehash });
      await home.worker.answer(out!);
      await home.until(id, "done");
      // Read once is enough, also for what comes after.
      expect(given(kind)).toHaveLength(1);
      if (kind === "recheck_source") {
        expect(given("recheck_source")).toMatchObject([{ rehash }]);
      }
    });

    test("clean_source, within the day", async () => {
      const { task } = await made("clean_source", handed);
      home.world.now += 23 * HOUR;
      expect(await home.worker.poll()).toMatchObject({
        id: task,
        kind: "clean_source",
      });
    });

    test("clean_source, two days later with a damaged copy", async () => {
      const { id } = await made("clean_source", handed);
      const left = paths();
      home.world.now += 48 * HOUR;
      home.world.disk
        .get(MOVIE)!
        .files.set("Invented Movie (2003).es.srt", "rotten");
      expect(await home.worker.poll()).toBeNull();
      await home.until(id, "failed");
      expect(home.job(id).error).toMatchObject({
        code: "worker_failed",
        data: { error: "changed" },
      });
      expect(given("clean_source")).toEqual([]);
      expect(paths()).toEqual(left);
    });

    test("clean_source, two days later with the copy well", async () => {
      const { id, task } = await made("clean_source", handed);
      home.world.now += 48 * HOUR;
      expect(await home.worker.poll()).toBeNull();
      await home.until(id, "done");
      expect(given("recheck_source").at(-1)).toMatchObject({
        rehash: true,
        release_started: true,
      });
      expect(given("clean_source")).toHaveLength(1);
      expect(given("clean_source")[0]!.id).not.toBe(task);
    });
  });

  test("removing the temporaries of a cancelled archive is left as it was", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "copying");
    await home.runner.cycle();
    await home.worker.poll();
    await home.ask(`/jobs/${id}/cancel`);
    home.world.now += 48 * HOUR;
    expect(await home.worker.poll()).toMatchObject({
      kind: "delete_archive",
      rehash: false,
    });
  });
});

describe("a deletion that goes on after it stopped looks again first", () => {
  const MINUTE = 60_000;
  const DAYS = 2 * 24 * 60 * MINUTE;
  const FIRST = `${SEASON}/S01E01.mkv`;
  const SECOND = `${SEASON}/S01E02.mkv`;

  const rot = (file: string) =>
    home.world.disk.get(SEASON)!.files.set(file, "rotten");
  const rechecks = () =>
    home.worker.tasks.flatMap((t) =>
      t.kind === "recheck_source" ? [[t.release_started, t.rehash]] : [],
    );
  /** As many times as it was tried, and what was not to happen. */
  function stopped(id: number, file: string) {
    expect(home.job(id).error).toMatchObject({
      code: "worker_failed",
      data: { error: "changed", detail: expect.stringContaining(file) },
    });
    expect(home.codes(id)).not.toContain("invalidated");
    expect(home.job(id).confirmedHash).not.toBeNull();
    expect(given("clean_source")).toEqual([]);
  }

  /** Season 1 confirmed, and `during` what happens while Sonarr takes only its first episode. */
  async function halfDeleted(during: () => void = () => {}) {
    const series = home.world.addSeries();
    const id = await home.archiveSeasons(series.id, 1);
    home.world.deleting = () => {
      home.world.deletes = false;
      home.world.library.delete(FIRST);
      series.files = series.files.filter((f) => f.path !== FIRST);
      during();
    };
    await home.confirm(id);
    await home.until(
      id,
      (job) => job.state === "failed" || job.waitReason === "app_unreachable",
    );
    expect(home.job(id).releaseStartedAt).not.toBeNull();
    home.world.deletes = true;
    home.world.deleting = () => {};
    return { series, id };
  }

  const retry = (id: number) => home.ask(`/jobs/${id}/retry`);

  test("a copy that was damaged meanwhile keeps what is left", async () => {
    const { id } = await halfDeleted();
    const before = deletions();
    home.world.now += DAYS;
    // Of the episode that is gone: the only one there is.
    rot("S01E01.mkv");
    for (const times of [1, 2]) {
      await retry(id);
      await home.until(id, "failed");
      stopped(id, FIRST);
      expect(rechecks().slice(1)).toEqual(Array(times).fill([true, true]));
    }
    expect(deletions()).toEqual(before);
    expect(paths()).toContain(SECOND);
  });

  test("with the copy well, it ends, and reads it again only once", async () => {
    const { id } = await halfDeleted();
    home.world.now += DAYS;
    await retry(id);
    await home.until(id, "done");
    expect(rechecks()).toEqual([
      [false, false],
      [true, true],
    ]);
  });

  test.each([
    ["at once", 0],
    ["eleven minutes later", 11 * MINUTE],
  ])("a retry looks again and reads the copy: %s", async (_when, later) => {
    const { id } = await halfDeleted();
    home.world.now += later;
    await retry(id);
    await home.until(id, "done");
    expect(rechecks()).toEqual([
      [false, false],
      [true, true],
    ]);
  });

  test("an original that is not the same any more stops it", async () => {
    const { id } = await halfDeleted();
    const before = deletions();
    home.world.now += 11 * MINUTE;
    home.world.write(SECOND, "another release", 2_000_000_000);
    await retry(id);
    await home.until(id, "failed");
    stopped(id, SECOND);
    expect(deletions()).toEqual(before);
  });

  test("a torrent that took up what is left meanwhile keeps it", async () => {
    const { series, id } = await halfDeleted();
    const before = deletions();
    home.world.now += 11 * MINUTE;
    // Only a new listing shows the second link.
    home.world.library.get(SECOND)!.nlink = 2;
    home.world.history.push({
      app: "sonarr",
      id: series.id,
      season: 1,
      path: SECOND,
      downloadId: HASH,
      at: 1,
    });
    home.world.torrents.set(HASH.toLowerCase(), "uploading");
    await retry(id);
    await home.until(id, (job) => job.waitReason === "seeding");
    expect(deletions()).toEqual(before);
  });

  test("the same after days of waiting for an app", async () => {
    const { id } = await halfDeleted(() => {
      home.world.fault = (app) => (app === "sonarr" ? 503 : undefined);
    });
    expect(home.job(id).state).toBe("releasing");
    const before = deletions();
    home.world.now += DAYS;
    rot("S01E01.mkv");
    home.world.fault = () => undefined;
    await home.until(id, "failed");
    stopped(id, FIRST);
    expect(deletions()).toEqual(before);
  });

  /** Both episodes gone, and two days before `clean_source` can be asked for. */
  async function uncleaned() {
    const series = home.world.addSeries();
    const id = await home.archiveSeasons(series.id, 1);
    await home.confirm(id);
    await home.until(id, "cleaning");
    home.world.now += DAYS;
    return id;
  }

  test("nothing is cleaned with a copy that was damaged meanwhile", async () => {
    const id = await uncleaned();
    const left = paths();
    rot("S01E01.es.srt");
    await home.until(id, "failed");
    stopped(id, `${SEASON}/S01E01.es.srt`);
    expect(rechecks().slice(1)).toEqual([[true, true]]);
    expect(
      home.db.query("SELECT 1 FROM tasks WHERE kind = 'clean_source'").all(),
    ).toEqual([]);
    expect(paths()).toEqual(left);
  });

  test("and it is cleaned with the copy read once, if it is well", async () => {
    const id = await uncleaned();
    await home.until(id, "done");
    expect(rechecks()).toEqual([
      [false, false],
      [true, true],
    ]);
    expect(given("clean_source")).toHaveLength(1);
  });
});

// What was checked before a job stopped says nothing of what there is after it.
describe("what is done by hand while a job is stopped loses nothing", () => {
  const removeCopy = () => home.world.disk.delete(MOVIE);

  /** Some minutes of cycles, in which a check of before is still recent. */
  async function goOn() {
    const before = deletions();
    for (let i = 0; i < 60; i++) await home.tick();
    expect(paths()).toContain(VIDEO);
    expect(deletions()).toEqual(before);
  }

  async function confirmed() {
    const { id } = await asked();
    await confirm(id, confirmation(id).selectionHash);
    return id;
  }

  test("a retry right after the copy was removed", async () => {
    home.world.deletes = false;
    const id = await confirmed();
    await home.until(id, "failed");
    removeCopy();
    home.world.deletes = true;
    await home.ask(`/jobs/${id}/retry`);
    await goOn();
  });

  test("a wait for an app, with the deletion started", async () => {
    home.world.fault = (_app, request) =>
      request.includes(" DELETE ") ? 503 : undefined;
    const id = await confirmed();
    await home.until(id, (job) => job.waitReason === "app_unreachable");
    expect(home.job(id).releaseStartedAt).not.toBeNull();
    removeCopy();
    home.world.fault = () => undefined;
    await goOn();
  });

  test("a restart of the web with the deletion started", async () => {
    let cut = false;
    await another({
      wrap: (apps) => ({
        ...apps,
        radarr: apps.radarr && {
          ...apps.radarr,
          async deleteMovieFile() {
            cut = true;
            home.die();
            await new Promise(() => {});
          },
        },
      }),
    });
    const id = await confirmed();
    await home.until(id, () => cut);
    expect(home.job(id).releaseStartedAt).not.toBeNull();
    removeCopy();
    await goOn();
  });

  test("a restart of the web before the deletion started", async () => {
    const id = await confirmed();
    await home.until(id, "releasing");
    expect(home.job(id).releaseStartedAt).toBeNull();
    home.world.now += 5_000;
    home.restart();
    removeCopy();
    await goOn();
  });

  test("a wait between the recheck and the listing", async () => {
    // The first listing is that of the archive: it is the next one that has to fail.
    const { id } = await asked();
    home.worker.fails.set("inspect", { code: "busy", retryable: true });
    await confirm(id, confirmation(id).selectionHash);
    await home.until(id, (job) => job.waitReason === "busy");
    expect(home.job(id).state).toBe("rechecking");
    removeCopy();
    await goOn();
  });

  test("a recheck asked before a wait and delivered after it", async () => {
    const id = await confirmed();
    await home.until(id, "rechecking");
    await home.runner.cycle();
    const task = (await home.worker.poll())!;
    expect(task.kind).toBe("recheck_source");
    // Offline while it cannot deliver.
    home.worker.on = false;
    home.world.now += 61_000;
    await home.runner.cycle();
    expect(home.job(id).waitReason).toBe("worker_offline");
    await home.worker.answer(task);
    removeCopy();
    home.worker.on = true;
    await goOn();
  });

  // The clock of the host set back, as by a correction of NTP: what was asked before the job
  // stopped has a later date than what comes after it.
  describe("with the clock set back an hour", () => {
    const HOUR = 3_600_000;

    test("a wait for an app, with the deletion started", async () => {
      let back = HOUR;
      home.world.fault = (_app, request) => {
        if (!request.includes(" DELETE ")) return undefined;
        home.world.now -= back;
        back = 0;
        return 503;
      };
      const id = await confirmed();
      await home.until(id, (job) => job.waitReason === "app_unreachable");
      removeCopy();
      home.world.fault = () => undefined;
      await goOn();
    });

    test("a retry right after the copy was removed", async () => {
      home.world.deletes = false;
      const id = await confirmed();
      await home.until(id, "failed");
      removeCopy();
      home.world.deletes = true;
      home.world.now -= HOUR;
      await home.ask(`/jobs/${id}/retry`);
      await goOn();
    });

    test("a restart of the web before the deletion started", async () => {
      const id = await confirmed();
      await home.until(id, "releasing");
      expect(home.job(id).releaseStartedAt).toBeNull();
      home.world.now -= HOUR;
      home.restart();
      removeCopy();
      await goOn();
    });

    test("after the web started, one check is enough", async () => {
      const { id } = await asked();
      home.world.now -= HOUR;
      await confirm(id, confirmation(id).selectionHash);
      await home.until(id, "done");
      expect(given("recheck_source")).toHaveLength(1);
    });
  });

  test("a video copied back by hand is read before the copy goes", async () => {
    const movie = home.world.addMovie();
    await home.finish(await home.archiveMovie(movie.id));
    const id = await home.ofUnits("restore", MOVIE);
    await home.until(id, "checking_library");
    const good = home.world.library.get(VIDEO)!;
    home.world.library.delete(VIDEO);
    await home.until(id, "failed");
    expect(home.job(id).error?.code).toBe("videos_changed");
    // With its size and date, which is all that is compared without reading it.
    const damaged = { ...good, ino: "999999", content: "damaged by hand" };
    home.world.library.set(VIDEO, damaged);
    await home.ask(`/jobs/${id}/retry`);
    await home.confirm(id);
    await home.until(id, () => given("delete_archive").length > 0);
    expect(given("delete_archive")[0]).toMatchObject({ rehash: true });
  });
});

describe("a video is deleted only through its app", () => {
  test("if it stays there, nothing else is deleted", async () => {
    const { id } = await asked();
    home.world.deletes = false;
    await confirm(id, confirmation(id).selectionHash);
    await home.until(id, "failed");
    expect(home.job(id).error).toEqual({
      code: "release_left",
      data: { files: [VIDEO] },
    });
    expect(given("clean_source")).toEqual([]);
    expect(paths()).toHaveLength(2);
    // Once Radarr does its part, trying again ends it.
    home.world.deletes = true;
    await home.ask(`/jobs/${id}/retry`);
    await home.until(id, "done");
  });

  test("a video that is not listed stops the job", async () => {
    const movie = home.world.addMovie();
    movie.file = { id: home.world.next(), path: `${MOVIE}/elsewhere.mkv` };
    home.world.write(movie.file.path, "there", 10);
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "inspecting");
    await home.runner.cycle();
    const task = (await home.worker.poll())!;
    home.world.library.delete(movie.file.path);
    await home.worker.answer(task);
    await home.until(id, "failed");
    expect(home.job(id).error?.code).toBe("videos_not_listed");
  });
});

describe("the start of the release is saved before anything is deleted", () => {
  test("also if the web dies right after the first deletion", async () => {
    let cut = false;
    await another({
      wrap: (apps) => ({
        ...apps,
        sonarr: apps.sonarr && {
          ...apps.sonarr,
          async deleteEpisodeFiles(ids) {
            await apps.sonarr!.deleteEpisodeFiles(ids);
            cut = true;
            home.die();
            await new Promise(() => {});
          },
        },
      }),
    });
    const series = home.world.addSeries();
    const watched = series.episodes.map((e) => e.monitored);
    const id = await home.archiveSeasons(series.id, 1);
    let saved: unknown;
    home.world.deleting = () => {
      saved = home.db
        .query("SELECT release_started_at AS at FROM jobs WHERE id = ?")
        .get(id);
    };
    await home.confirm(id);
    await home.until(id, () => cut);
    expect(saved).toEqual({ at: expect.any(Number) });
    const { releaseStartedAt, state } = home.job(id);
    expect([state, releaseStartedAt]).toEqual([
      "releasing",
      (saved as { at: number }).at,
    ]);
    expect((await home.post(`/jobs/${id}/cancel`)).status).toBe(409);

    await home.until(id, "done");
    expect(home.job(id).releaseStartedAt).toBe(releaseStartedAt);
    // The monitoring that was saved is that of before, not the one that was already changed.
    const { manifest } = home.world.disk.get(SEASON)!;
    expect(manifest.monitoring).toEqual({
      unit: true,
      episodes: [
        { season: 1, episode: 1, monitored: watched[0]! },
        { season: 1, episode: 2, monitored: watched[1]! },
      ],
    });
  });
});

describe("a copy goes only once every video is back and recognized", () => {
  /** The restore has read the disk and is about to ask. */
  async function reading() {
    const found = await broughtBack();
    await home.until(found.id, "checking_library");
    return found;
  }
  const refused = async (id: number, code: Code) => {
    await home.until(id, "failed");
    expect(home.job(id).error?.code).toBe(code);
    expect(confirmationOf(home.db, id)).toBeNull();
    expect(given("delete_archive")).toEqual([]);
    expect(home.world.disk.has(SEASON)).toBe(true);
  };

  test("a video that the app does not recognize", async () => {
    const { series, id } = await reading();
    series.files = series.files.filter((f) => !f.path.endsWith("S01E02.mkv"));
    await refused(id, "not_recognized");
  });

  test("a video that is not as it was copied", async () => {
    const { id } = await reading();
    home.world.write(`${SEASON}/S01E02.mkv`, "other", 2_000_000_000);
    await refused(id, "videos_changed");
  });

  test("what the worker refuses is asked again, and not for ever", async () => {
    const { id } = await broughtBack();
    await home.until(id, "awaiting_confirmation");
    // The worker sees something that the web does not: it refuses the very same list.
    home.worker.fails.set("delete_archive", {
      code: "changed",
      retryable: false,
    });
    await confirm(id, confirmation(id).selectionHash);
    await home.until(id, "failed");
    expect(home.job(id).error).toMatchObject({
      code: "worker_failed",
      data: { error: "changed" },
    });
    expect(home.job(id).attempt).toBe(2);
    expect(home.codes(id)).toContain("invalidated");
    expect(given("delete_archive")).toHaveLength(1);
    expect(home.world.disk.has(SEASON)).toBe(true);
  });
});

describe("nothing is archived while a download or a torrent uses it", () => {
  test.each(["confirmed", "asked"])(
    "a download that appears once it is %s",
    async (when) => {
      const { movie, id } = await asked();
      const queued = { app: "radarr" as const, id: movie.id, season: null };
      if (when === "asked") home.world.queue.push(queued);
      await confirm(id, confirmation(id).selectionHash);
      if (when === "confirmed") home.world.queue.push(queued);
      await home.until(id, (job) => job.waitReason === "download_in_progress");
      for (let i = 0; i < 40; i++) await home.tick();
      expect(home.job(id).state).toBe("rechecking");
      expect(deletions()).toEqual([]);
      home.world.queue = [];
      await home.until(id, "done");
    },
  );

  test("a torrent that seeds the video keeps it", async () => {
    const movie = home.world.addMovie();
    home.world.library.get(VIDEO)!.nlink = 2;
    home.world.history.push({
      app: "radarr",
      id: movie.id,
      season: null,
      path: VIDEO,
      downloadId: HASH,
      at: 1,
    });
    home.world.torrents.set(HASH.toLowerCase(), "uploading");
    const id = await home.archiveMovie(movie.id);
    for (let i = 0; i < 300; i++) await home.tick();
    expect(home.job(id).waitReason).toBe("seeding");
    expect(given("archive_copy")).toEqual([]);
    expect(deletions()).toEqual([]);
  });
});

describe("notices", () => {
  test("a failure is told once, and again if it fails after a retry", async () => {
    const { id } = await asked();
    // After the first deletion, so that the retry goes on where it was.
    home.world.deleting = () => {
      home.world.fault = (app) => (app === "radarr" ? 401 : undefined);
    };
    await confirm(id, confirmation(id).selectionHash);
    await home.until(id, "failed");
    expect(home.job(id).releaseStartedAt).not.toBeNull();
    for (let i = 0; i < 30; i++) await home.tick();
    // The confirmation and the failure.
    expect(home.world.sent).toHaveLength(2);
    expect(failures()).toEqual([1]);

    await home.ask(`/jobs/${id}/retry`);
    await home.until(id, "failed");
    for (let i = 0; i < 30; i++) await home.tick();
    expect(failures()).toEqual([1, 2]);
    expect(home.world.sent).toHaveLength(3);

    home.world.fault = () => undefined;
    await home.ask(`/jobs/${id}/retry`);
    await home.until(id, "done");

    function failures() {
      return home.db
        .query(
          "SELECT attempt FROM notifications WHERE job_id = ? AND kind = 'failed' ORDER BY attempt",
        )
        .all(id)
        .map((row) => (row as { attempt: number }).attempt);
    }
  });

  test("a Telegram that does not answer stops nothing", async () => {
    home.world.fault = (app) => (app === "telegram" ? 500 : undefined);
    const { id } = await asked();
    await home.finish(id);
    expect(home.logs.join()).toContain("telegram");
    expect(home.logs.join()).not.toContain("made-up");
  });
});

describe("Jellyfin", () => {
  const warned = (id: number) => confirmation(id).warnings.map((w) => w.code);

  test("with its prefix wrong, the confirmation says so", async () => {
    await another({ env: { JELLYFIN_PREFIX: "/elsewhere" } });
    const { id } = await asked();
    expect(warned(id)).toEqual(["jellyfin_not_shown"]);
    expect(home.job(id).jellyfinSeen).toBe(0);
    await confirm(id, confirmation(id).selectionHash);
    await home.until(id, "checking_library");
    const before = home.world.now;
    await home.until(id, "done");
    // It is not waited for.
    expect(home.world.now - before).toBeLessThan(60_000);
    expect(home.codes(id).at(-1)).toBe("jellyfin_not_shown");
  });

  test("that does not answer is asked again at the end", async () => {
    home.world.fault = (app) => (app === "jellyfin" ? 503 : undefined);
    const { id } = await asked();
    expect(warned(id)).toEqual([]);
    expect(home.job(id).jellyfinSeen).toBeNull();
    await home.finish(id);
    expect(home.codes(id).at(-1)).toBe("jellyfin_not_updated");
  });
});

describe("Sonarr and Radarr down or refusing", () => {
  type Fault = { at: number; length: number; status: number };

  /**
   * Archives and brings back, with the apps answering `status` to `length` requests of the jobs
   * from the one numbered `at`. Returns how many requests the jobs made.
   */
  async function roundTrip(media: "movie" | "series", fault: Fault) {
    await another({});
    const { world } = home;
    let requests = 0;
    world.fault = (app) => {
      const ofJobs = home.cycling && (app === "sonarr" || app === "radarr");
      if (!ofJobs) return undefined;
      requests++;
      const down = requests >= fault.at && requests < fault.at + fault.length;
      return down ? fault.status : undefined;
    };
    const title = media === "movie" ? world.addMovie() : world.addSeries();
    const before = paths();
    const unit = media === "movie" ? MOVIE : SEASON;

    /** Up to the end, trying again what fails. */
    const end = async (id: number) => {
      for (;;) {
        const job = await home.until(id, (j) =>
          ["awaiting_confirmation", "done", "failed"].includes(j.state),
        );
        if (job.state === "done") return;
        if (job.state === "failed") {
          expect(job.error?.code).toBe("app_unauthorized");
          // What the app has to be asked first is asked again.
          await home.ask(`/jobs/${id}/retry`);
        } else {
          await confirm(id, confirmation(id).selectionHash);
        }
      }
    };
    const archive =
      media === "movie"
        ? await home.archiveMovie(title.id)
        : await home.archiveSeasons(title.id, 1);
    await end(archive);
    await end(await home.ofUnits("restore", unit));
    expect(paths()).toEqual(before);
    expect(world.disk.size).toBe(0);
    return requests;
  }

  test.each(["movie", "series"] as const)(
    "a %s job waits for an app that is down at any step, and ends by itself",
    async (media) => {
      const none = { at: 0, length: 0, status: 0 };
      const total = await roundTrip(media, none);
      expect(total).toBeGreaterThan(10);
      for (let at = 1; at <= total; at++) {
        await roundTrip(media, { at, length: 2, status: 503 });
        const retried = home.db
          .query("SELECT count(*) AS n FROM events WHERE code = 'retried'")
          .get();
        expect([at, retried]).toEqual([at, { n: 0 }]);
      }
    },
    120_000,
  );

  test.each(["movie", "series"] as const)(
    "a %s job fails at any step if the key is refused, and can be tried again",
    async (media) => {
      const none = { at: 0, length: 0, status: 0 };
      const total = await roundTrip(media, none);
      for (let at = 1; at <= total; at++) {
        await roundTrip(media, { at, length: 1, status: 401 });
        const failed = home.db
          .query("SELECT count(*) AS n FROM events WHERE code = 'retried'")
          .get();
        expect([at, failed]).toEqual([at, { n: 1 }]);
      }
    },
    120_000,
  );
});
