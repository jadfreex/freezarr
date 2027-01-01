// The jobs in the database. Every change of state goes through the machine, in one
// transaction with all that it drags along.

import type { Database } from "bun:sqlite";

import { type Coded, coded, type JobKind, type WaitReason } from "../codes";
import type { JobState } from "../db";
import { addEvent } from "../events";
import type { FileInfo } from "../generated/FileInfo";
import type { Manifest } from "../generated/Manifest";
import type { Monitoring } from "../generated/Monitoring";
import type { Output } from "../generated/Output";
import type { Task } from "../generated/Task";
import type { TaskResult } from "../generated/TaskResult";
import { type MachineEvent, next } from "./machine";

export type Media = "movie" | "series";

export interface Job {
  id: number;
  kind: JobKind;
  media: Media;
  title: string;
  year: number | null;
  /** The id of the title in Sonarr or Radarr. */
  appId: number | null;
  tvdbId: number | null;
  tmdbId: number | null;
  imdbId: string | null;
  state: JobState;
  waitReason: WaitReason | null;
  /** Which app, file or torrent it waits for. */
  waitData: Coded | null;
  attempt: number;
  /** Of the list that is to be confirmed, and of the one that was. */
  selectionHash: string | null;
  confirmedHash: string | null;
  /** When the copy was last read and compared. */
  verifiedAt: number | null;
  releaseStartedAt: number | null;
  error: Coded | null;
  /** Before deleting: 1 if Jellyfin showed a video of it, 0 if none, `null` if it is not known. */
  jellyfinSeen: number | null;
  updatedAt: number;
  /** The newest task there was when it last stopped or changed step. */
  lastTask: number;
}

export interface JobUnit {
  unit: string;
  season: number | null;
  monitoring: Monitoring | null;
}

export type JobFile = FileInfo & {
  unit: string;
  /** The app knows it as a video. */
  tracked: boolean;
  appFileId: number | null;
};

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A task as it is kept: its id is that of its row. */
export type NewTask = Without<Task, "id">;

export interface TaskRow {
  id: number;
  jobId: number | null;
  state: "pending" | "leased" | "done";
  payload: NewTask;
  /** `null` while it has none, also if it is done because nobody wants it any more. */
  result: TaskResult | null;
  createdAt: number;
  updatedAt: number;
}

export type Listing = Extract<Output, { kind: "list_archives" }>;

const COLUMNS = `
  id, kind, media, title, year, app_id AS appId, tvdb_id AS tvdbId, tmdb_id AS tmdbId,
  imdb_id AS imdbId, state, wait_reason AS waitReason, wait_data AS waitData, attempt,
  selection_hash AS selectionHash, confirmed_hash AS confirmedHash, verified_at AS verifiedAt,
  release_started_at AS releaseStartedAt, error_code AS errorCode, error_data AS errorData,
  jellyfin_seen AS jellyfinSeen, updated_at AS updatedAt, last_task AS lastTask`;

function toJob(row: unknown): Job {
  const { waitData, errorCode, errorData, ...job } = row as Omit<
    Job,
    "waitData" | "error"
  > & {
    waitData: string | null;
    errorCode: string | null;
    errorData: string | null;
  };
  return {
    ...job,
    waitData: waitData === null ? null : (JSON.parse(waitData) as Coded),
    error:
      errorCode === null
        ? null
        : ({
            code: errorCode,
            data: JSON.parse(errorData ?? "{}"),
          } as Coded),
  };
}

export function jobById(db: Database, id: number): Job | null {
  const row = db.query(`SELECT ${COLUMNS} FROM jobs WHERE id = ?`).get(id);
  return row === null ? null : toJob(row);
}

/** Those that may still move by themselves, in the order they were asked for. */
export function openJobs(db: Database): Job[] {
  return db
    .query(
      `SELECT ${COLUMNS} FROM jobs
       WHERE state NOT IN ('done', 'failed', 'cancelled') ORDER BY id`,
    )
    .all()
    .map(toJob);
}

export function jobsIn(db: Database, state: JobState): Job[] {
  return db
    .query(`SELECT ${COLUMNS} FROM jobs WHERE state = ? ORDER BY id`)
    .all(state)
    .map(toJob);
}

/** The job as it is now, or `null` if it moved on while something else was awaited. */
export function current(db: Database, job: Job): Job | null {
  const now = jobById(db, job.id);
  return now?.state === job.state && now.attempt === job.attempt ? now : null;
}

export function unitsOf(db: Database, job: number): JobUnit[] {
  return db
    .query(
      "SELECT unit, season, monitoring FROM job_units WHERE job_id = ? ORDER BY season, unit",
    )
    .all(job)
    .map((row) => {
      const { monitoring, ...unit } = row as {
        unit: string;
        season: number | null;
        monitoring: string | null;
      };
      return {
        ...unit,
        monitoring:
          monitoring === null ? null : (JSON.parse(monitoring) as Monitoring),
      };
    });
}

export function filesOf(db: Database, job: number): JobFile[] {
  return db
    .query(
      `SELECT unit, path, size, mtime_ns, ino, nlink, sha256, tracked,
         app_file_id AS appFileId
       FROM job_files WHERE job_id = ? ORDER BY unit, path`,
    )
    .all(job)
    .map((row) => {
      const file = row as Omit<JobFile, "tracked"> & { tracked: number };
      return { ...file, tracked: file.tracked === 1 };
    });
}

/** In place of whatever the job had. */
export function setFiles(db: Database, job: number, files: JobFile[]): void {
  const insert = db.query(
    `INSERT INTO job_files (job_id, unit, path, size, mtime_ns, ino, nlink, sha256, tracked,
       app_file_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    db.query("DELETE FROM job_files WHERE job_id = ?").run(job);
    for (const file of files) {
      insert.run(
        job,
        file.unit,
        file.path,
        file.size,
        file.mtime_ns,
        file.ino,
        file.nlink,
        file.sha256,
        file.tracked ? 1 : 0,
        file.appFileId,
      );
    }
  })();
}

/** A copy verified longer ago than this is read again before anything is deleted. */
const VERIFIED_GOOD_MS = 24 * 3600_000;

/** Whether the copy of the job has to be read again. */
export const unverified = (job: Job, now: number): boolean =>
  now - (job.verifiedAt ?? 0) > VERIFIED_GOOD_MS;

const TASK_COLUMNS = `
  id, job_id AS jobId, state, payload, result, created_at AS createdAt, updated_at AS updatedAt`;

function toTask(row: unknown): TaskRow {
  const { payload, result, ...task } = row as Omit<
    TaskRow,
    "payload" | "result"
  > & { payload: string; result: string | null };
  return {
    ...task,
    payload: JSON.parse(payload) as NewTask,
    result: result === null ? null : (JSON.parse(result) as TaskResult),
  };
}

export function taskById(db: Database, id: number): TaskRow | null {
  const row = db
    .query(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`)
    .get(id);
  return row === null ? null : toTask(row);
}

/** In the order they were given. */
export function tasksOf(db: Database, job: number): TaskRow[] {
  return db
    .query(`SELECT ${TASK_COLUMNS} FROM tasks WHERE job_id = ? ORDER BY id`)
    .all(job)
    .map(toTask);
}

/** Those without a result: the one that the worker has first, then the oldest. */
export function openTasks(db: Database): TaskRow[] {
  return db
    .query(
      `SELECT ${TASK_COLUMNS} FROM tasks WHERE state != 'done'
       ORDER BY state = 'leased' DESC, id`,
    )
    .all()
    .map(toTask);
}

/**
 * Whether a discard or a restore, of any time, asked the worker to delete the copy of the unit.
 * What an archive that was cancelled asks for only removes temporaries.
 */
export function deletionAsked(db: Database, unit: string): boolean {
  const found = db
    .query(
      `SELECT 1 FROM tasks t JOIN jobs j ON j.id = t.job_id
         JOIN json_each(t.payload, '$.units') u
       WHERE t.kind = 'delete_archive' AND j.kind IN ('discard', 'restore')
         AND json_extract(u.value, '$.unit') = ? LIMIT 1`,
    )
    .get(unit);
  return found !== null;
}

/** The id of the newest task. Ids only grow, whatever the clock does. */
export const LAST_TASK = "(SELECT coalesce(max(id), 0) FROM tasks)";

export const lastTask = (db: Database): number =>
  (db.query(`SELECT ${LAST_TASK} AS id`).get() as { id: number }).id;

export function addTask(db: Database, task: NewTask, now: number): void {
  db.query(
    `INSERT INTO tasks (job_id, kind, payload, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(task.job_id, task.kind, JSON.stringify(task), now, now);
}

export function finishTask(
  db: Database,
  id: number,
  result: TaskResult | null,
  now: number,
): void {
  db.query(
    "UPDATE tasks SET state = 'done', result = ?, updated_at = ? WHERE id = ?",
  ).run(result === null ? null : JSON.stringify(result), now, id);
}

/**
 * Asks the worker for every manifest, unless it is already asked: from the button, and by the
 * web itself once a copy may have appeared or gone.
 */
export function askReading(db: Database, now: number): void {
  db.transaction(() => {
    const asked = openTasks(db).some(
      (t) => t.payload.kind === "list_archives" && t.jobId === null,
    );
    if (!asked) addTask(db, { kind: "list_archives", job_id: null }, now);
  })();
}

/** The latest reading of the disk that ended well: of a job, or of anyone. */
export function listingOf(db: Database, job?: number): Listing | null {
  const found = db
    .query(
      `SELECT result FROM tasks
       WHERE kind = 'list_archives' AND state = 'done' AND result IS NOT NULL
         AND json_extract(result, '$.status') = 'ok' AND (?1 IS NULL OR job_id = ?1)
       ORDER BY id DESC LIMIT 1`,
    )
    .get(job ?? null) as { result: string } | null;
  if (found === null) return null;
  return (JSON.parse(found.result) as { output: Listing }).output;
}

/**
 * What the web knows of the copy of a unit: of an archived one, or of one that is `verified` as
 * the disk was last read.
 */
export function copyOf(db: Database, unit: string): Manifest | null {
  const archived = db
    .query("SELECT manifest FROM archives WHERE unit = ?")
    .get(unit) as { manifest: string } | null;
  if (archived !== null) return JSON.parse(archived.manifest) as Manifest;
  return (
    listingOf(db)?.manifests.find(
      (m) => m.unit === unit && m.status === "verified",
    ) ?? null
  );
}

/** Registers an archived unit, or what is now known of it. */
export function keepArchive(db: Database, manifest: Manifest): void {
  db.query(
    `INSERT OR REPLACE INTO archives
       (unit, title, season, tvdb_id, tmdb_id, imdb_id, bytes, archived_at, manifest)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    manifest.unit,
    manifest.title,
    manifest.season,
    manifest.ids.tvdb,
    manifest.ids.tmdb,
    manifest.ids.imdb,
    manifest.files.reduce((sum, file) => sum + file.size, 0),
    manifest.archived_at,
    JSON.stringify(manifest),
  );
}

/**
 * Takes a job where the machine says, and leaves behind what belonged to the step it was in: the
 * wait, the failure and, when it starts over or has to ask again, the list of files.
 */
export function move(
  db: Database,
  job: Job,
  event: MachineEvent,
  now: number,
): Job {
  return db.transaction(() => {
    const row = jobById(db, job.id) as Job;
    const cleaning =
      db
        .query("SELECT 1 FROM tasks WHERE job_id = ? AND kind = 'clean_source'")
        .get(row.id) !== null;
    const { state, attempt } = next(
      {
        kind: row.kind,
        state: row.state,
        attempt: row.attempt,
        releaseStarted: row.releaseStartedAt !== null,
        cleaning,
      },
      event,
    );
    db.query(
      `UPDATE jobs SET state = ?, attempt = ?, wait_reason = NULL, wait_data = NULL,
         error_code = NULL, error_data = NULL, updated_at = ?, last_task = ${LAST_TASK}
       WHERE id = ?`,
    ).run(state, attempt, now, job.id);
    if (event === "retry") {
      db.query("UPDATE jobs SET verified_at = NULL WHERE id = ?").run(job.id);
    }
    if (state === "done" || state === "cancelled") {
      db.query("UPDATE job_units SET active = 0 WHERE job_id = ?").run(job.id);
    }
    if (state === "queued") {
      db.query(
        "UPDATE jobs SET selection_hash = NULL, jellyfin_seen = NULL WHERE id = ?",
      ).run(job.id);
      db.query("DELETE FROM job_files WHERE job_id = ?").run(job.id);
      // What the worker refused to delete is remembered, so that the same list is not asked
      // over and over. Nothing is deleted with it: only a new confirmation goes on.
      if (row.state !== "deleting_archive") {
        db.query("UPDATE jobs SET confirmed_hash = NULL WHERE id = ?").run(
          job.id,
        );
      }
    }
    // What is read again is not taken from the last time.
    const listing =
      state === "inspecting" ||
      (state === "checking_library" && job.kind === "restore");
    if (listing) {
      db.query("DELETE FROM job_files WHERE job_id = ?").run(job.id);
    }
    if (listing || state === "rechecking") {
      db.query(
        `DELETE FROM tasks WHERE job_id = ? AND state = 'done'
           AND kind IN ('inspect', 'list_archives', 'recheck_source')`,
      ).run(job.id);
    }
    return jobById(db, job.id) as Job;
  })();
}

export function waitFor(
  db: Database,
  job: number,
  reason: WaitReason,
  why: Coded | null,
  now: number,
): void {
  db.query(
    `UPDATE jobs SET wait_reason = ?, wait_data = ?, updated_at = ?, last_task = ${LAST_TASK}
     WHERE id = ?`,
  ).run(reason, why === null ? null : JSON.stringify(why), now, job);
}

export function clearWait(db: Database, job: number, now: number): void {
  db.query(
    `UPDATE jobs SET wait_reason = NULL, wait_data = NULL, updated_at = ?,
       last_task = ${LAST_TASK} WHERE id = ?`,
  ).run(now, job);
}

export function failJob(db: Database, job: Job, why: Coded, now: number): void {
  db.transaction(() => {
    move(db, job, "fail", now);
    db.query("UPDATE jobs SET error_code = ?, error_data = ? WHERE id = ?").run(
      why.code,
      JSON.stringify(why.data),
      job.id,
    );
    addEvent(db, job.id, now, why);
  })();
}

/** The confirmation is thrown away and the job starts over, to ask again. */
export function invalidate(
  db: Database,
  job: Job,
  detail: string | null,
  now: number,
): void {
  db.transaction(() => {
    const { attempt } = move(db, job, "invalidated", now);
    addEvent(db, job.id, now, coded("invalidated", { attempt, detail }));
  })();
}
