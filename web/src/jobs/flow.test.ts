// The jobs from end to end: the web as it runs, against made-up apps and a made-up worker.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { HASH } from "../../test/recorded";
import { type House, house } from "../../test/house";
import type { WaitReason } from "../codes";
import { confirmationOf } from "./confirmation";
import { jobById } from "./store";

let home: House;
beforeEach(async () => {
  home = await house();
});
afterEach(() => home.stop());

const MOVIE = "movies/Invented Movie (2003)";
const VIDEO = `${MOVIE}/Invented Movie (2003).mkv`;
const WORDS = `${MOVIE}/Invented Movie (2003).es.srt`;
const SHOW = "tv/Example Show (2001)";
const SEASON = `${SHOW}/Season 01`;

const archived = () =>
  home.db.query("SELECT unit, title FROM archives ORDER BY unit").all();
const notices = (id: number) =>
  home.db
    .query(
      "SELECT kind, attempt FROM notifications WHERE job_id = ? ORDER BY kind, attempt",
    )
    .all(id);
const libraryOf = (folder: string) =>
  home.world.under(folder).map(([path, file]) => ({
    path,
    content: file.content,
    mtime: file.mtime_ns,
  }));
const confirmation = (id: number) => confirmationOf(home.db, id)!;
const deletionsAsked = () =>
  home.worker.tasks.filter((t) => t.kind === "delete_archive");

/** An archive of the movie that was given up once the copy was made. */
async function givenUp(movieId: number) {
  const id = await home.archiveMovie(movieId);
  await home.until(id, "awaiting_confirmation");
  await home.ask(`/jobs/${id}/cancel`);
  return id;
}

async function readDisk() {
  const { status, location } = await home.post("/archived/read");
  expect([status, location]).toEqual([303, "/archived"]);
  await home.tick();
}

test("a movie goes to the disk and its original is deleted", async () => {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  await home.until(id, "awaiting_confirmation");

  const asked = confirmation(id);
  expect(asked.files.map((f) => f.path)).toEqual([WORDS, VIDEO]);
  expect(asked.bytes).toBe(8_000_004_000);
  expect(asked.warnings).toEqual([]);
  // Nothing is touched before the confirmation.
  expect(home.world.under(MOVIE)).toHaveLength(2);
  expect(movie.monitored).toBe(true);

  await home.ask(`/jobs/${id}/confirm`, [
    ["selection_hash", asked.selectionHash],
  ]);
  await home.until(id, "done");

  expect(home.world.under(MOVIE)).toEqual([]);
  expect([movie.file, movie.monitored]).toEqual([null, false]);
  expect(home.world.disk.get(MOVIE)?.manifest.status).toBe("released");
  expect(archived()).toEqual([{ unit: MOVIE, title: "Invented Movie" }]);
  expect(home.world.sent).toHaveLength(2);
  expect(notices(id)).toEqual([
    { kind: "confirm", attempt: 1 },
    { kind: "done", attempt: 1 },
  ]);
  // The video goes through Radarr, and the rest through the worker.
  const deleted = home.world.requests.filter((r) =>
    r.startsWith("radarr DELETE /moviefile/"),
  );
  expect(deleted).toHaveLength(1);
  expect(home.worker.tasks.map((t) => t.kind)).toEqual([
    "inspect",
    "archive_copy",
    "recheck_source",
    "inspect",
    "clean_source",
  ]);
});

test("a season comes back as it was, and then its copy is deleted", async () => {
  const series = home.world.addSeries();
  const before = libraryOf(SEASON);
  const monitoring = () => ({
    seasons: series.seasons.map((s) => s.monitored),
    episodes: series.episodes.map((e) => e.monitored),
  });
  const watched = monitoring();
  await home.finish(await home.archiveSeasons(series.id, 1));
  expect(home.world.under(SEASON)).toEqual([]);
  expect(home.world.under(`${SHOW}/Season 02`)).toHaveLength(3);
  expect(monitoring()).toEqual({
    seasons: [false, true],
    episodes: [false, false, true, false],
  });

  const id = await home.ofUnits("restore", SEASON);
  await home.until(id, "awaiting_confirmation");
  expect(libraryOf(SEASON)).toEqual(before);
  expect(monitoring()).toEqual(watched);
  expect(series.files.filter((f) => f.season === 1)).toHaveLength(2);
  // The copy stays until it is confirmed.
  expect(home.world.disk.has(SEASON)).toBe(true);
  expect(confirmation(id).differ).toEqual([]);
  expect(confirmation(id).missing).toEqual([]);

  await home.finish(id);
  expect(home.world.disk.has(SEASON)).toBe(false);
  expect(archived()).toEqual([]);
  expect(libraryOf(SEASON)).toEqual(before);
});

test("two seasons make one job", async () => {
  const series = home.world.addSeries();
  await home.finish(await home.archiveSeasons(series.id, 2, 1));
  expect(home.world.under(SHOW)).toEqual([]);
  expect(archived()).toHaveLength(2);

  const units = [SEASON, `${SHOW}/Season 02`];
  await home.finish(await home.ofUnits("restore", ...units));
  expect(home.world.under(SHOW)).toHaveLength(6);
  expect(home.world.disk.size).toBe(0);
});

test("a copy that was given up stays, and can be discarded", async () => {
  const movie = home.world.addMovie();
  const given = await givenUp(movie.id);
  expect(home.job(given).state).toBe("cancelled");
  expect(home.world.disk.get(MOVIE)?.manifest.status).toBe("verified");
  expect(home.world.under(MOVIE)).toHaveLength(2);

  await readDisk();
  // Only the released are archived.
  expect(archived()).toEqual([]);
  const id = await home.ofUnits("discard", MOVIE);
  await home.finish(id);
  expect(home.world.disk.size).toBe(0);
  expect(home.world.under(MOVIE)).toHaveLength(2);
  const deletion = home.worker.tasks.find((t) => t.kind === "delete_archive");
  expect(deletion).toMatchObject({ rehash: true });
});

test("a job cancelled during the copy has its temporaries removed", async () => {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  await home.until(id, "copying");
  await home.runner.cycle();
  const task = await home.worker.poll();
  expect(task?.kind).toBe("archive_copy");

  await home.ask(`/jobs/${id}/cancel`);
  expect(home.job(id).state).toBe("cancelled");
  const cleanup = await home.worker.step();
  expect(cleanup).toMatchObject({
    kind: "delete_archive",
    units: [{ unit: MOVIE, tracked: [], files: [], replaced: [] }],
    rehash: false,
  });
  // What the worker says of the task that was given up changes nothing.
  await home.worker.answer(task!);
  expect(home.job(id).state).toBe("cancelled");
  expect(home.world.under(MOVIE)).toHaveLength(2);
  // And the unit is free again.
  await home.finish(await home.archiveMovie(movie.id));
});

test("a job cannot be cancelled once it deletes", async () => {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  await home.confirm(id);
  await home.until(id, "cleaning");
  const answer = await home.post(`/jobs/${id}/cancel`);
  expect(answer.status).toBe(409);
  expect(answer.text).toContain("That cannot be done");
  expect(home.job(id).state).toBe("cleaning");
});

test("a button pressed twice does it once and shows the job", async () => {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  await home.until(id, "awaiting_confirmation");
  const { selectionHash } = confirmationOf(home.db, id)!;
  const confirm: [string, string][] = [["selection_hash", selectionHash]];
  expect(await home.ask(`/jobs/${id}/confirm`, confirm)).toBe(id);
  expect(await home.ask(`/jobs/${id}/confirm`, confirm)).toBe(id);
  expect(home.codes(id).filter((code) => code === "confirmed")).toHaveLength(1);
  // Another list was never confirmed.
  const stale = await home.post(`/jobs/${id}/confirm`, [
    ["selection_hash", "0".repeat(64)],
  ]);
  expect(stale.status).toBe(409);

  const other = home.world.addMovie("Other (2004)", 3);
  const second = await home.archiveMovie(other.id);
  expect(await home.ask(`/jobs/${second}/cancel`)).toBe(second);
  expect(await home.ask(`/jobs/${second}/cancel`)).toBe(second);
  expect(
    home.codes(second).filter((code) => code === "cancelled"),
  ).toHaveLength(1);
});

test("the worker gets one job at a time, in the order they were asked", async () => {
  const first = home.world.addMovie();
  const second = home.world.addMovie("Other Movie (2004)", 3333);
  const one = await home.archiveMovie(first.id);
  const two = await home.archiveMovie(second.id);
  await home.until(one, "awaiting_confirmation");
  const order = home.worker.tasks.map((t) => t.job_id);
  expect(order.slice(0, 2)).toEqual([one, one]);
  await home.until(two, "awaiting_confirmation");
});

test("a job that waits does not stop the next", async () => {
  const first = home.world.addMovie();
  const second = home.world.addMovie("Other Movie (2004)", 3333);
  home.world.queue.push({ app: "radarr", id: first.id, season: null });
  const one = await home.archiveMovie(first.id);
  const two = await home.archiveMovie(second.id);
  await home.until(two, "awaiting_confirmation");
  expect(home.job(one).waitReason).toBe("download_in_progress");
});

describe("a job waits, says why, and goes on by itself", () => {
  const waiting = (reason: WaitReason) => (job: { waitReason: unknown }) =>
    job.waitReason === reason;

  /** Starts an archive with the cause there, and takes it away once the job waits. */
  async function waits(
    reason: WaitReason,
    cause: (movie: { id: number }) => void,
    over: () => void,
  ) {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    cause(movie);
    const stopped = await home.until(id, waiting(reason));
    const { state } = stopped;
    // It stays where it is while the cause does.
    for (let i = 0; i < 30; i++) await home.tick();
    expect([home.job(id).state, home.job(id).waitReason]).toEqual([
      state,
      reason,
    ]);
    over();
    await home.until(id, "awaiting_confirmation");
    expect(home.job(id).waitReason).toBeNull();
    return { id, stopped };
  }

  test("worker_offline", async () => {
    await waits(
      "worker_offline",
      () => (home.worker.on = false),
      () => (home.worker.on = true),
    );
  });

  test("worker_offline, in the middle of a task", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "copying");
    await home.runner.cycle();
    const task = await home.worker.poll();
    home.world.now += 61_000;
    await home.runner.cycle();
    expect(home.job(id).waitReason).toBe("worker_offline");
    // It comes back and ends the same task.
    expect((await home.worker.poll())?.id).toBe(task!.id);
    await home.runner.cycle();
    expect(home.job(id).waitReason).toBeNull();
    await home.worker.answer(task!);
    await home.until(id, "awaiting_confirmation");
  });

  test("disk_missing", async () => {
    await waits(
      "disk_missing",
      () => (home.worker.disk = "missing"),
      () => (home.worker.disk = "ready"),
    );
  });

  test("busy", async () => {
    await waits(
      "busy",
      () => (home.worker.busy = "backup"),
      () => (home.worker.busy = null),
    );
  });

  test.each([
    "library_unreachable",
    "no_space",
    "disk_missing",
    "busy",
  ] as const)("%s, as a task fails", async (code) => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    home.worker.fails.set("archive_copy", { code, retryable: true });
    const stopped = await home.until(id, waiting(code));
    expect(stopped.state).toBe("copying");
    await home.until(id, "awaiting_confirmation");
    const copies = home.worker.tasks.filter((t) => t.kind === "archive_copy");
    expect(copies).toHaveLength(2);
  });

  // As the worker says it of an `ok` that it could not deliver in time.
  test("a recheck that expired is asked for again, deleting nothing", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.until(id, "awaiting_confirmation");
    home.worker.fails.set("recheck_source", { code: "busy", retryable: true });
    const rechecks = () =>
      home.worker.tasks.filter((t) => t.kind === "recheck_source").length;
    await home.confirm(id);
    const stopped = await home.until(id, waiting("busy"));
    expect([stopped.state, rechecks()]).toEqual(["rechecking", 1]);
    await home.until(id, () => rechecks() === 2);
    expect(home.world.library.has(VIDEO)).toBe(true);
    expect(home.world.library.has(WORDS)).toBe(true);
    await home.until(id, "done");
  });

  test("seeding", async () => {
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
    home.world.torrents.set(HASH.toLowerCase(), "stalledUP");
    const id = await home.archiveMovie(movie.id);
    const stopped = await home.until(id, waiting("seeding"));
    expect(stopped.waitData).toEqual({
      code: "torrent_active",
      data: { file: VIDEO, state: "stalledUP" },
    });
    for (let i = 0; i < 150; i++) await home.tick();
    expect(home.job(id).waitReason).toBe("seeding");
    home.world.torrents.set(HASH.toLowerCase(), "stoppedUP");
    await home.until(id, "awaiting_confirmation");
    expect(confirmation(id).warnings).toEqual([
      { code: "torrent_in_client", data: { bytes: 8_000_000_000 } },
    ]);
  });

  test("seeding, after the confirmation", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    await home.confirm(id);
    // It starts to seed between the copy and the deletion.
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
    // The copy saw one link: they are counted again before anything is deleted.
    const stopped = await home.until(id, waiting("seeding"));
    // Before the first deletion it can still be given up.
    expect(stopped.state).toBe("rechecking");
    expect(stopped.releaseStartedAt).toBeNull();
    for (let i = 0; i < 150; i++) await home.tick();
    expect(home.job(id).waitReason).toBe("seeding");
    expect(home.world.under(MOVIE)).toHaveLength(2);
    home.world.torrents.set(HASH.toLowerCase(), "stoppedUP");
    await home.until(id, "done");
  });

  test("download_in_progress", async () => {
    await waits(
      "download_in_progress",
      (movie) =>
        home.world.queue.push({ app: "radarr", id: movie.id, season: null }),
      () => (home.world.queue = []),
    );
  });

  test("app_unreachable", async () => {
    const { stopped } = await waits(
      "app_unreachable",
      () => (home.world.fault = (app) => (app === "radarr" ? 503 : undefined)),
      () => (home.world.fault = () => undefined),
    );
    expect(stopped.waitData).toMatchObject({
      code: "app_failed",
      data: { app: "radarr", status: 503 },
    });
  });

  test("with another protocol the worker gets nothing", async () => {
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    home.worker.on = false;
    const poll = (protocol: number) =>
      fetch(`http://127.0.0.1:${home.port}/api/worker/poll`, {
        method: "POST",
        headers: { authorization: home.bearer },
        body: JSON.stringify({ protocol, anything: true }),
      });
    const response = await poll(2);
    expect(response.status).toBe(426);
    expect(await response.json()).toEqual({ protocol: 1, task: null });
    // Which side to update, said once however often it asks.
    await poll(2);
    expect(home.logs.filter((line) => line.includes("protocol"))).toEqual([
      "freezarr: the worker speaks protocol 2 and this web 1: update the web",
    ]);
    await home.until(id, waiting("worker_offline"));
    expect(home.db.query("SELECT protocol FROM worker").get()).toEqual({
      protocol: 2,
    });
    // An older one.
    expect((await poll(0)).status).toBe(426);
    expect(home.logs).toContain(
      "freezarr: the worker speaks protocol 0 and this web 1: update the worker",
    );
  });
});

test("a file that changed after the confirmation asks for another one", async () => {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  await home.confirm(id);
  home.world.write(WORDS, "other words");
  const again = await home.until(id, (job) => job.attempt === 2);
  expect(again.confirmedHash).toBeNull();
  await home.until(id, "awaiting_confirmation");
  expect(home.world.under(MOVIE)).toHaveLength(2);
  expect(notices(id)).toEqual([
    { kind: "changed", attempt: 2 },
    { kind: "confirm", attempt: 1 },
    { kind: "confirm", attempt: 2 },
  ]);
  await home.finish(id);
});

test("a unit is not archived twice, nor in two jobs", async () => {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  const form: [string, string][] = [
    ["kind", "archive"],
    ["media", "movie"],
    ["app_id", String(movie.id)],
  ];
  const busy = await home.post("/jobs", form);
  expect(busy.status).toBe(409);
  expect(busy.text).toContain(MOVIE);
  await home.finish(id);
  // Radarr has no file of it any more, but its copy says it too.
  home.world.write(VIDEO, "downloaded again", 1000);
  home.world.rescan("radarr", movie.id);
  const twice = await home.post("/jobs", form);
  expect(twice.status).toBe(409);
  expect(home.db.query("SELECT count(*) AS n FROM jobs").get()).toEqual({
    n: 1,
  });
  // Nor brought back twice, even with the very same form.
  home.world.library.delete(VIDEO);
  home.world.rescan("radarr", movie.id);
  await home.post("/archived/read");
  await home.tick();
  const restore: [string, string][] = [
    ["kind", "restore"],
    ["unit", MOVIE],
  ];
  await home.ask("/jobs", restore);
  const second = await home.post("/jobs", restore);
  expect(second.status).toBe(409);
  expect(second.text).toContain(MOVIE);
  expect(home.db.query("SELECT count(*) AS n FROM jobs").get()).toEqual({
    n: 2,
  });
});

test("a form that asks for nothing is refused", async () => {
  for (const form of [
    [],
    [["kind", "archive"]],
    [
      ["kind", "archive"],
      ["media", "series"],
      ["app_id", "7"],
    ],
    [["kind", "restore"]],
  ] as [string, string][][]) {
    expect((await home.post("/jobs", form)).status).toBe(400);
  }
  expect((await home.post("/jobs/99/cancel")).status).toBe(404);
  expect((await home.post("/jobs/x/retry")).status).toBe(404);
});

describe("bringing back", () => {
  /** A movie that is archived, and the form to restore it. */
  async function archivedMovie() {
    const movie = home.world.addMovie();
    await home.finish(await home.archiveMovie(movie.id));
    return movie;
  }
  const restore = () =>
    home.post("/jobs", [
      ["kind", "restore"],
      ["unit", MOVIE],
    ]);

  test("asks to add first a title that the app no longer has", async () => {
    await archivedMovie();
    home.world.movies = [];
    const answer = await restore();
    expect(answer.status).toBe(409);
    expect(answer.text).toContain("without searching");
  });

  test("is refused if the folder of the title changed, showing both", async () => {
    const movie = await archivedMovie();
    movie.folder = "movies/Invented Movie (2004)";
    const answer = await restore();
    expect(answer.status).toBe(409);
    expect(answer.text).toContain("movies/Invented Movie (2004)");
    expect(answer.text).toContain(MOVIE);
  });

  test("is refused over another download of it", async () => {
    const movie = await archivedMovie();
    home.world.write(`${MOVIE}/Invented Movie 2160p.mkv`, "another", 9000);
    home.world.rescan("radarr", movie.id);
    const answer = await restore();
    expect(answer.status).toBe(409);
    expect(answer.text).toContain("2160p");
  });

  test("goes on after an attempt that was cut", async () => {
    await archivedMovie();
    const first = await home.ofUnits("restore", MOVIE);
    await home.until(first, "importing");
    await home.ask(`/jobs/${first}/cancel`);
    expect(home.world.under(MOVIE)).toHaveLength(2);
    await home.finish(await home.ofUnits("restore", MOVIE));
    expect(home.world.disk.size).toBe(0);
  });

  test("fails, keeping the copy, if the app does not see the files", async () => {
    await archivedMovie();
    const id = await home.ofUnits("restore", MOVIE);
    await home.until(id, "importing");
    home.world.library.delete(VIDEO);
    await home.until(id, "failed");
    expect(home.job(id).error).toEqual({
      code: "not_recognized",
      data: { files: [VIDEO] },
    });
    expect(home.world.disk.has(MOVIE)).toBe(true);
    // Of a released copy there is nothing to bring back first: what is gone does not keep it.
    expect((await home.post(`/jobs/${id}/bring-back`)).status).toBe(409);
    await home.ask(`/jobs/${id}/retry`);
    await home.finish(id);
    expect(home.world.under(MOVIE)).toHaveLength(2);
  });

  test("a copy made by hand, without touching what is monitored", async () => {
    const movie = await archivedMovie();
    const { manifest } = home.world.disk.get(MOVIE)!;
    manifest.title = "";
    manifest.year = null;
    manifest.ids = { tvdb: null, tmdb: null, imdb: null };
    manifest.monitoring = null;
    home.db.run("DELETE FROM archives");
    await readDisk();
    // The web completes it with what the app knows.
    await home.tick();
    home.world.now += 60_000;
    await home.tick();
    expect(archived()).toEqual([{ unit: MOVIE, title: "Invented Movie" }]);

    const id = await home.ofUnits("restore", MOVIE);
    await home.finish(id);
    expect(home.job(id).title).toBe("Invented Movie");
    expect(movie.monitored).toBe(false);
    expect(home.codes(id)).toContain("monitoring_unknown");
  });
});

describe("discarding", () => {
  test("lists apart what the library has otherwise and what only the disk has", async () => {
    const movie = home.world.addMovie();
    home.world.write(`${MOVIE}/Invented Movie (2003).en.srt`, "english words");
    await givenUp(movie.id);
    home.world.write(WORDS, "newer words");
    home.world.library.delete(`${MOVIE}/Invented Movie (2003).en.srt`);
    await readDisk();
    const id = await home.ofUnits("discard", MOVIE);
    await home.until(id, "awaiting_confirmation");
    const { differ, missing, replaced } = confirmation(id);
    expect(differ).toEqual([WORDS]);
    expect(missing).toEqual([`${MOVIE}/Invented Movie (2003).en.srt`]);
    expect(replaced).toEqual([]);
    await home.finish(id);
    expect(home.world.disk.size).toBe(0);
  });

  test("a replaced video, showing both", async () => {
    const movie = home.world.addMovie();
    await givenUp(movie.id);
    const better = `${MOVIE}/Invented Movie 2160p.mkv`;
    home.world.library.delete(VIDEO);
    home.world.write(better, "better video", 20_000);
    movie.file = { id: home.world.next(), path: better };
    await readDisk();

    const id = await home.ofUnits("discard", MOVIE);
    await home.until(id, "awaiting_confirmation");
    const { replaced, instead } = confirmation(id);
    expect(replaced.map((f) => f.path)).toEqual([VIDEO]);
    expect(instead).toEqual([{ path: better, size: 20_000 }]);
    await home.finish(id);
    const task = home.worker.tasks.find((t) => t.kind === "delete_archive");
    expect(task).toMatchObject({
      units: [{ replaced: ["Invented Movie (2003).mkv"] }],
    });
    expect(home.world.disk.size).toBe(0);
    expect(home.world.library.has(better)).toBe(true);
  });

  test("is refused without another version of a video that is gone", async () => {
    const movie = home.world.addMovie();
    await givenUp(movie.id);
    home.world.library.delete(VIDEO);
    movie.file = null;
    await readDisk();
    const id = await home.ofUnits("discard", MOVIE);
    await home.until(id, "failed");
    expect(home.job(id).error?.code).toBe("no_other_version");
    expect(home.world.disk.size).toBe(1);
  });

  test("brings back first what only a copy still has, once its deletion started", async () => {
    const movie = home.world.addMovie();
    await givenUp(movie.id);
    // A `clean-source` by hand that did not end.
    home.world.disk.get(MOVIE)!.manifest.release_started = true;
    home.world.library.delete(VIDEO);
    movie.file = null;
    await readDisk();
    const discard = await home.ofUnits("discard", MOVIE);
    await home.until(discard, "failed");
    expect(home.job(discard).error).toEqual({
      code: "only_copy",
      data: { files: [VIDEO] },
    });

    const restore = await home.ask(`/jobs/${discard}/bring-back`);
    expect(home.job(discard).state).toBe("cancelled");
    expect(home.job(restore).kind).toBe("restore");
    await home.finish(restore);
    expect(home.world.under(MOVIE)).toHaveLength(2);
    expect(home.world.disk.size).toBe(0);
  });

  test("is refused over another video under that name, once its deletion started", async () => {
    const movie = home.world.addMovie();
    await givenUp(movie.id);
    home.world.disk.get(MOVIE)!.manifest.release_started = true;
    home.world.write(VIDEO, "another release", 20_000);
    await readDisk();
    const id = await home.ofUnits("discard", MOVIE);
    await home.until(id, "failed");
    expect(home.job(id).error?.code).toBe("videos_changed");
    expect(home.world.disk.size).toBe(1);
  });

  test("leaves to the worker what may go once a deletion of the copy was asked for", async () => {
    const movie = home.world.addMovie();
    await givenUp(movie.id);
    home.world.disk.get(MOVIE)!.manifest.release_started = true;
    await readDisk();
    const id = await home.ofUnits("discard", MOVIE);
    home.worker.fails.set("delete_archive", { code: "io", retryable: false });
    await home.confirm(id);
    await home.until(id, "failed");
    // The deletion was cut after taking the subtitle, which the library then loses too.
    home.world.disk.get(MOVIE)!.files.delete("Invented Movie (2003).es.srt");
    home.world.library.delete(WORDS);
    await home.ask(`/jobs/${id}/retry`);
    await home.finish(id);
    expect(home.world.disk.size).toBe(0);
  });

  /** As after a `clean-source` by hand that did not end, with the originals still there. */
  async function halfReleased() {
    await givenUp(home.world.addMovie().id);
    home.world.disk.get(MOVIE)!.manifest.release_started = true;
    await readDisk();
  }

  /** A job whose deletion of the copy failed, and that was given up. */
  async function cutAndGivenUp(kind: "discard" | "restore", unit = MOVIE) {
    const id = await home.ofUnits(kind, unit);
    home.worker.fails.set("delete_archive", { code: "io", retryable: false });
    await home.confirm(id);
    await home.until(id, "failed");
    await home.ask(`/jobs/${id}/cancel`);
  }

  test.each(["discard", "restore"] as const)(
    "after the deletion of a %s that was given up, the worker says what may go",
    async (kind) => {
      await halfReleased();
      await cutAndGivenUp(kind);
      // It was cut after taking the subtitle from the disk, and the library loses it too.
      home.world.disk.get(MOVIE)!.files.delete("Invented Movie (2003).es.srt");
      home.world.library.delete(WORDS);
      const id = await home.ofUnits("discard", MOVIE);
      await home.until(id, "awaiting_confirmation");
      expect(confirmation(id).missing).toEqual([WORDS]);
      await home.finish(id);
      expect(home.world.disk.size).toBe(0);
    },
  );

  test("after an earlier deletion, what only the disk has is refused and comes back", async () => {
    await halfReleased();
    await cutAndGivenUp("discard");
    home.world.library.delete(WORDS);
    const id = await home.ofUnits("discard", MOVIE);
    await home.confirm(id);
    await home.until(id, "failed");
    expect(home.job(id).error).toMatchObject({
      code: "worker_failed",
      data: { error: "changed" },
    });
    expect(home.world.disk.get(MOVIE)!.files.size).toBe(2);

    await home.finish(await home.ask(`/jobs/${id}/bring-back`));
    expect(home.world.under(MOVIE)).toHaveLength(2);
    expect(home.world.disk.size).toBe(0);
  });

  test("the cleanup of a cancelled archive is no deletion of the copy", async () => {
    const movie = home.world.addMovie();
    const archive = await home.archiveMovie(movie.id);
    await home.until(archive, "copying");
    await home.runner.cycle();
    await home.worker.poll();
    await home.ask(`/jobs/${archive}/cancel`);
    await home.worker.step();
    expect(deletionsAsked()).toHaveLength(1);
    await givenUp(movie.id);
    home.world.disk.get(MOVIE)!.manifest.release_started = true;
    home.world.library.delete(WORDS);
    await readDisk();
    const id = await home.ofUnits("discard", MOVIE);
    await home.until(id, "failed");
    expect(home.job(id).error?.code).toBe("only_copy");
  });

  test("a deletion of one unit says nothing of another", async () => {
    const second = `${SHOW}/Season 02`;
    const series = home.world.addSeries();
    const archive = await home.archiveSeasons(series.id, 1, 2);
    await home.until(archive, "awaiting_confirmation");
    await home.ask(`/jobs/${archive}/cancel`);
    for (const unit of [SEASON, second]) {
      home.world.disk.get(unit)!.manifest.release_started = true;
    }
    await readDisk();
    await cutAndGivenUp("discard", SEASON);
    home.world.library.delete(`${SEASON}/S01E01.es.srt`);
    home.world.library.delete(`${second}/S02E01.es.srt`);
    const id = await home.ofUnits("discard", SEASON, second);
    await home.until(id, "failed");
    expect(home.job(id).error).toEqual({
      code: "only_copy",
      data: { files: [`${second}/S02E01.es.srt`] },
    });
  });

  test("tells of an unreadable manifest", async () => {
    const movie = home.world.addMovie();
    await givenUp(movie.id);
    await readDisk();
    const id = await home.ofUnits("discard", MOVIE);
    home.world.disk.delete(MOVIE);
    home.world.unreadable = [{ unit: MOVIE, reason: "schema 9" }];
    await home.until(id, "failed");
    expect(home.job(id).error).toEqual({
      code: "copy_unreadable",
      data: { unit: MOVIE, detail: "schema 9" },
    });
  });
});

test("a task that goes on keeps its worker taken for on", async () => {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  await home.until(id, "copying");
  await home.runner.cycle();
  const task = (await home.worker.poll())!;
  for (let i = 0; i < 4; i++) {
    home.world.now += 50_000;
    const progress = await fetch(
      `http://127.0.0.1:${home.port}/api/worker/tasks/${task.id}/progress`,
      {
        method: "POST",
        headers: { authorization: home.bearer },
        body: JSON.stringify({
          phase: "copying",
          bytes_done: i,
          bytes_total: 4,
          file: null,
          busy: null,
        }),
      },
    );
    expect(await progress.json()).toEqual({ cancel: false });
    await home.runner.cycle();
    expect(home.job(id).waitReason).toBeNull();
  }
});

test("what arrives after the recheck is left, and said", async () => {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  await home.confirm(id);
  await home.until(id, "cleaning");
  home.world.write(`${MOVIE}/late.srt`, "late words");
  await home.until(id, "done");
  expect(home.world.under(MOVIE).map(([path]) => path)).toEqual([
    `${MOVIE}/late.srt`,
  ]);
  expect(home.codes(id)).toContain("leftover");
});

test("a missing subtitle of a copy whose deletion started is brought back first", async () => {
  const movie = home.world.addMovie();
  await givenUp(movie.id);
  home.world.disk.get(MOVIE)!.manifest.release_started = true;
  home.world.library.delete(WORDS);
  await readDisk();
  const discard = await home.ofUnits("discard", MOVIE);
  // The disk may hold the only one. Nothing is asked, and it is told once.
  await home.until(discard, "failed");
  for (let i = 0; i < 20; i++) await home.tick();
  expect(home.job(discard).error).toEqual({
    code: "only_copy",
    data: { files: [WORDS] },
  });
  expect(home.codes(discard)).not.toContain("asked");
  expect(notices(discard)).toEqual([{ kind: "failed", attempt: 1 }]);
  expect(home.world.disk.has(MOVIE)).toBe(true);

  await home.finish(await home.ask(`/jobs/${discard}/bring-back`));
  expect(home.world.under(MOVIE)).toHaveLength(2);
  expect(home.world.disk.size).toBe(0);
});

test("a restore that finds a subtitle gone again says so, and can bring it back", async () => {
  const movie = home.world.addMovie();
  await givenUp(movie.id);
  home.world.disk.get(MOVIE)!.manifest.release_started = true;
  await readDisk();
  const restore = await home.ofUnits("restore", MOVIE);
  await home.until(restore, "checking_library");
  home.world.library.delete(WORDS);

  // Trying again only looks again: nothing is copied.
  for (const attempt of [1, 2]) {
    await home.until(restore, "failed");
    expect(home.job(restore).error).toEqual({
      code: "only_copy",
      data: { files: [WORDS] },
    });
    expect(home.job(restore).attempt).toBe(attempt);
    if (attempt === 1) await home.ask(`/jobs/${restore}/retry`);
  }
  expect(home.codes(restore)).not.toContain("asked");
  expect(home.world.disk.has(MOVIE)).toBe(true);

  const again = await home.ask(`/jobs/${restore}/bring-back`);
  expect(home.job(restore).state).toBe("cancelled");
  await home.until(again, "awaiting_confirmation");
  // The subtitle is back, and nothing of the copy was to be deleted before this is confirmed.
  expect(home.world.under(MOVIE)).toHaveLength(2);
  expect(deletionsAsked()).toEqual([]);
  await home.finish(again);
  expect(home.world.disk.size).toBe(0);
});

test("a subtitle that goes away once the restore was confirmed can be brought back too", async () => {
  const movie = home.world.addMovie();
  await givenUp(movie.id);
  home.world.disk.get(MOVIE)!.manifest.release_started = true;
  await readDisk();
  const restore = await home.ofUnits("restore", MOVIE);
  await home.confirm(restore);
  home.world.library.delete(WORDS);
  // It changed after the confirmation, so it is asked again, and the worker refuses both.
  await home.until(restore, "awaiting_confirmation");
  expect(confirmation(restore).missing).toEqual([WORDS]);
  await home.confirm(restore);
  await home.until(restore, "failed");
  expect(home.job(restore).error).toMatchObject({
    code: "worker_failed",
    data: { error: "changed" },
  });
  expect(home.world.disk.has(MOVIE)).toBe(true);

  await home.finish(await home.ask(`/jobs/${restore}/bring-back`));
  expect(home.world.under(MOVIE)).toHaveLength(2);
  expect(home.world.disk.size).toBe(0);
});

test("a restore of a released season and of one half released can bring back", async () => {
  const second = `${SHOW}/Season 02`;
  const words = `${second}/S02E01.es.srt`;
  const series = home.world.addSeries();
  await home.finish(await home.archiveSeasons(series.id, 1, 2));
  // As after a `clean-source` by hand that did not end, of the second one.
  home.world.disk.get(second)!.manifest.status = "verified";
  await readDisk();
  const restore = await home.ofUnits("restore", SEASON, second);
  await home.until(restore, "checking_library");
  home.world.library.delete(words);
  await home.until(restore, "failed");
  expect(home.job(restore).error).toEqual({
    code: "only_copy",
    data: { files: [words] },
  });

  await home.finish(await home.ask(`/jobs/${restore}/bring-back`));
  expect(home.world.under(SEASON)).toHaveLength(3);
  expect(home.world.under(second)).toHaveLength(3);
  expect(home.world.disk.size).toBe(0);
});

test("a subtitle that is gone does not keep a released copy that came back", async () => {
  const movie = home.world.addMovie();
  await home.finish(await home.archiveMovie(movie.id));
  const restore = await home.ofUnits("restore", MOVIE);
  await home.until(restore, "checking_library");
  home.world.library.delete(WORDS);
  await home.until(restore, "awaiting_confirmation");
  expect(confirmation(restore).missing).toEqual([WORDS]);
  await home.finish(restore);
  expect(home.world.disk.size).toBe(0);
});

test("a task answered twice does nothing the second time", async () => {
  const movie = home.world.addMovie();
  const id = await home.archiveMovie(movie.id);
  await home.until(id, "inspecting");
  await home.runner.cycle();
  const task = (await home.worker.poll())!;
  await home.worker.answer(task);
  const files = () =>
    home.db.query("SELECT count(*) AS n FROM job_files").get();
  const before = [jobById(home.db, id), files()];
  home.world.write(`${MOVIE}/new.srt`, "late");
  await home.worker.answer(task);
  expect([jobById(home.db, id), files()]).toEqual(before);
});
