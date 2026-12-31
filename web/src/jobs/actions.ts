// What the person asks for: a job, its confirmation, to give it up or try it again, and to read
// the disk again. Each one checks on its own: a page may be old.

import { AppError } from "../clients/http";
import { type Coded, coded, type JobKind } from "../codes";
import { addEvent } from "../events";
import type { Ids } from "../generated/Ids";
import type { Manifest } from "../generated/Manifest";
import type { Monitoring } from "../generated/Monitoring";
import { selectionOf } from "./confirmation";
import type { Context } from "./context";
import { TransitionError } from "./machine";
import { resolveTitle } from "./release";
import { findTitle, mediaOf, restorable } from "./restore";
import {
  addTask,
  copyOf,
  filesOf,
  finishTask,
  type Job,
  jobById,
  type Media,
  move,
  openTasks,
  tasksOf,
  unitsOf,
} from "./store";

/** The job that was made or changed, why nothing was, or that there is no such job. */
export type Outcome =
  { job: number } | { refused: Coded; status: 409 | 502 } | { unknown: true };

const refused = (why: Coded, status: 409 | 502 = 409): Outcome => ({
  refused: why,
  status,
});

/** An app that does not answer is said, like any other reason. */
async function asking(look: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await look();
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return refused(error.problem, 502);
  }
}

interface NewJob {
  kind: JobKind;
  media: Media;
  title: string;
  year: number | null;
  appId: number;
  ids: Ids;
  units: {
    unit: string;
    season: number | null;
    monitoring: Monitoring | null;
  }[];
}

/** A unit is in one open job at most, and one that is archived is not archived again. */
function create({ db, clock }: Context, job: NewJob): Outcome {
  return db.transaction((): Outcome => {
    for (const { unit } of job.units) {
      const busy = db
        .query("SELECT 1 FROM job_units WHERE unit = ? AND active = 1")
        .get(unit);
      if (busy !== null) return refused(coded("unit_in_job", { unit }));
      const archived = db
        .query("SELECT 1 FROM archives WHERE unit = ?")
        .get(unit);
      if (job.kind === "archive" && archived !== null) {
        return refused(coded("already_archived", { unit }));
      }
    }
    const { id } = db
      .query(
        `INSERT INTO jobs (kind, media, title, year, app_id, tvdb_id, tmdb_id, imdb_id,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        job.kind,
        job.media,
        job.title,
        job.year,
        job.appId,
        job.ids.tvdb,
        job.ids.tmdb,
        job.ids.imdb,
        clock.now(),
        clock.now(),
      ) as { id: number };
    for (const { unit, season, monitoring } of job.units) {
      db.query(
        "INSERT INTO job_units (job_id, unit, season, monitoring) VALUES (?, ?, ?, ?)",
      ).run(
        id,
        unit,
        season,
        monitoring === null ? null : JSON.stringify(monitoring),
      );
    }
    return { job: id };
  })();
}

/** The units are those of the app now, not those of the form. */
export function createArchive(
  ctx: Context,
  media: Media,
  appId: number,
  seasons: number[],
): Promise<Outcome> {
  const asked = [...new Set(seasons)].sort((a, b) => a - b);
  return asking(async () => {
    const found = await resolveTitle(ctx, media, appId, asked);
    if ("refused" in found) return refused(found.refused);
    const { title, year, ids, units } = found;
    const job = { media, title, year, ids, appId, units };
    return create(ctx, { kind: "archive", ...job });
  });
}

/** The copies of those units, or the first that has none that will do. */
function copiesOf(
  { db }: Context,
  units: string[],
  will: (copy: Manifest) => boolean,
): Manifest[] | Coded {
  const copies: Manifest[] = [];
  for (const unit of new Set(units)) {
    const copy = copyOf(db, unit);
    // Of one title.
    if (
      copy === null ||
      !will(copy) ||
      copy.kind !== (copies[0] ?? copy).kind
    ) {
      return coded("not_archived", { unit });
    }
    copies.push(copy);
  }
  return copies;
}

const jobOf = (
  kind: JobKind,
  copies: Manifest[],
  known: {
    appId: number;
    title: string;
    year: number | null;
    ids: Ids;
  },
): NewJob => {
  const [first] = copies as [Manifest, ...Manifest[]];
  return {
    kind,
    media: mediaOf(first),
    // A copy made by hand has no title of its own.
    title: first.title || known.title,
    year: first.year ?? known.year,
    appId: known.appId,
    ids: known.ids,
    units: copies.map(({ unit, season, monitoring }) => ({
      unit,
      season,
      monitoring,
    })),
  };
};

/** One whose original is gone, or may be: `released`, or with the deletion started. */
const comesBack = (copy: Manifest) =>
  copy.status === "released" || copy.release_started;

export function createRestore(ctx: Context, units: string[]): Promise<Outcome> {
  return asking(async () => {
    const copies = copiesOf(ctx, units, comesBack);
    if (!Array.isArray(copies)) return refused(copies);
    const known = await restorable(ctx, copies);
    if ("refused" in known) return refused(known.refused);
    return create(ctx, jobOf("restore", copies, known));
  });
}

/** Of a copy that is only `verified`: of an archive that was given up. */
export function createDiscard(ctx: Context, units: string[]): Promise<Outcome> {
  return asking(async () => {
    const copies = copiesOf(ctx, units, (copy) => copy.status === "verified");
    if (!Array.isArray(copies)) return refused(copies);
    const known = await findTitle(ctx, copies);
    if ("refused" in known) return refused(known.refused);
    return create(ctx, jobOf("discard", copies, known));
  });
}

const unknownJob: Outcome = { unknown: true };

/** The list that was shown is the one there is now. */
export function confirmJob(ctx: Context, id: number, hash: string): Outcome {
  const { db, clock } = ctx;
  return db.transaction((): Outcome => {
    const job = jobById(db, id);
    if (job === null) return unknownJob;
    if (
      job.state !== "awaiting_confirmation" ||
      job.selectionHash === null ||
      job.selectionHash !== hash ||
      selectionOf(db, job) !== hash
    ) {
      return refused(coded("confirmation_changed", {}));
    }
    db.query("UPDATE jobs SET confirmed_hash = ? WHERE id = ?").run(hash, id);
    move(db, job, "confirmed", clock.now());
    addEvent(db, id, clock.now(), coded("confirmed", {}));
    return { job: id };
  })();
}

/** Gives a job up; `null` if the machine does not allow it any more. */
function giveUp({ db, clock }: Context, job: Job): Job | null {
  const tasks = tasksOf(db, job.id);
  const copying = tasks.some(
    (t) =>
      t.payload.kind === "archive_copy" &&
      (t.state === "leased" || t.result !== null),
  );
  const finished = filesOf(db, job.id).some((f) => f.sha256 !== null);
  let after: Job;
  try {
    after = move(db, job, "cancel", clock.now());
  } catch (error) {
    if (!(error instanceof TransitionError)) throw error;
    return null;
  }
  for (const task of openTasks(db)) {
    if (task.jobId === job.id) finishTask(db, task.id, null, clock.now());
  }
  // A copy that was not finished leaves temporaries, which take space on the disk. Without a
  // manifest this removes only them; with one, the worker refuses and nothing is deleted.
  // One task for each unit, as one that refuses stops the rest of its task.
  if (job.kind === "archive" && copying && !finished) {
    for (const { unit } of unitsOf(db, job.id)) {
      const units = [{ unit, tracked: [], files: [], replaced: [] }];
      const task = { kind: "delete_archive" as const, job_id: job.id, units };
      addTask(db, { ...task, rehash: false }, clock.now());
    }
  }
  addEvent(db, job.id, clock.now(), coded("cancelled", {}));
  return after;
}

export function cancelJob(ctx: Context, id: number): Outcome {
  return ctx.db.transaction((): Outcome => {
    const job = jobById(ctx.db, id);
    if (job === null) return unknownJob;
    return giveUp(ctx, job) ? { job: id } : refused(coded("too_late", {}));
  })();
}

export function retryJob({ db, clock }: Context, id: number): Outcome {
  return db.transaction((): Outcome => {
    const job = jobById(db, id);
    if (job === null) return unknownJob;
    if (job.state !== "failed") return refused(coded("not_failed", {}));
    move(db, job, "retry", clock.now());
    addEvent(db, id, clock.now(), coded("retried", {}));
    return { job: id };
  })();
}

/**
 * A copy that cannot be deleted because the deletion of its original started, and something is
 * missing: the discard, or the restore that found it gone again, is given up and the files are
 * brought back, after which the copy may go. A restore of `released` copies only does not need
 * it: what is missing does not keep them.
 */
export function bringBack(ctx: Context, id: number): Promise<Outcome> {
  const { db } = ctx;
  return asking(async () => {
    const job = jobById(db, id);
    if (job === null) return unknownJob;
    const units = unitsOf(db, id).map(({ unit }) => unit);
    if (job.kind === "archive" || job.state !== "failed") {
      return refused(coded("not_failed", {}));
    }
    const copies = copiesOf(ctx, units, (copy) => copy.release_started);
    if (!Array.isArray(copies)) return refused(copies);
    if (
      job.kind === "restore" &&
      copies.every((copy) => copy.status === "released")
    ) {
      const { unit } = copies[0] as Manifest;
      return refused(coded("not_archived", { unit }));
    }
    const known = await restorable(ctx, copies);
    if ("refused" in known) return refused(known.refused);
    return db.transaction((): Outcome => {
      const now = jobById(db, id) as Job;
      if (now.state !== "failed" || !giveUp(ctx, now)) {
        return refused(coded("not_failed", {}));
      }
      return create(ctx, jobOf("restore", copies, known));
    })();
  });
}

/** Asks the worker for every manifest, unless it is already asked. */
export function readDisk({ db, clock }: Context): void {
  db.transaction(() => {
    const asked = openTasks(db).some(
      (t) => t.payload.kind === "list_archives" && t.jobId === null,
    );
    if (!asked) {
      addTask(db, { kind: "list_archives", job_id: null }, clock.now());
    }
  })();
}
