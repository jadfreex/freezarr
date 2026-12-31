// The three routes of the worker. What a result changes is saved with it, in one
// transaction: a restart never finds one without the other.

import type { Database } from "bun:sqlite";

import { type Coded, coded } from "../codes";
import { addEvent } from "../events";
import type { ErrorCode } from "../generated/ErrorCode";
import type { FileInfo } from "../generated/FileInfo";
import type { Manifest } from "../generated/Manifest";
import type { Output } from "../generated/Output";
import type { PollResponse } from "../generated/PollResponse";
import type { TaskResult } from "../generated/TaskResult";
import type { Context } from "./context";
import {
  ParseError,
  parsePollRequest,
  parseProgress,
  parseTaskResult,
  PROTOCOL,
  ProtocolMismatch,
  SCHEMA,
} from "./parse";
import { rateOf, readProgress } from "./progress";
import {
  askReading,
  clearWait,
  copyOf,
  failJob,
  filesOf,
  finishTask,
  invalidate,
  type Job,
  jobById,
  type JobFile,
  keepArchive,
  move,
  openTasks,
  setFiles,
  taskById,
  type TaskRow,
  unitsOf,
  unverified,
  waitFor,
} from "./store";

/** A retry of the task can get past these: the job waits. */
const PASSING = [
  "disk_missing",
  "library_unreachable",
  "busy",
  "no_space",
] as const;

const passes = (code: ErrorCode): code is (typeof PASSING)[number] =>
  (PASSING as readonly string[]).includes(code);

const CLOSED = ["done", "failed", "cancelled"];

/** The disk has only what was listed, and the list of the released is built from it. */
export function rebuildArchives(db: Database, manifests: Manifest[]): void {
  db.query("DELETE FROM archives").run();
  for (const manifest of manifests) {
    if (manifest.status === "released") keepArchive(db, manifest);
  }
}

/** What a task asks for, by unit, has to be what the result answers. */
function sameUnits(row: TaskRow, output: Output): boolean {
  if (!("units" in output)) return true;
  if (row.payload.kind === "list_archives") return false;
  const asked = row.payload.units.map((u) => u.unit);
  const answered = new Set(output.units.map((u) => u.unit));
  return asked.length === answered.size && asked.every((u) => answered.has(u));
}

const bare = (unit: string, file: FileInfo): JobFile => ({
  ...file,
  unit,
  tracked: false,
  appFileId: null,
});

/** The videos of a unit as they were registered before. */
const registered = (files: JobFile[], unit: string, path: string) =>
  files.find((f) => f.unit === unit && f.path === path);

function inspected(
  { db, clock }: Context,
  job: Job,
  output: Extract<Output, { kind: "inspect" }>,
): void {
  if (job.state === "rechecking" || job.state === "releasing") {
    // Only to look at the torrents again: what was copied stays as it was recorded.
    const links = new Map(
      output.units.flatMap(({ unit, files }) =>
        files.map((f) => [`${unit}/${f.path}`, f.nlink] as const),
      ),
    );
    setFiles(
      db,
      job.id,
      filesOf(db, job.id).map((file) => ({
        ...file,
        nlink: links.get(`${file.unit}/${file.path}`) ?? 1,
      })),
    );
    return;
  }
  if (job.state !== "inspecting" && job.state !== "checking_library") return;
  clearWait(db, job.id, clock.now());
  const files = output.units.flatMap(({ unit, files }) =>
    files.map((file) => bare(unit, file)),
  );
  setFiles(db, job.id, files);
  if (job.kind === "archive" && files.length === 0) {
    failJob(db, job, coded("no_files", {}), clock.now());
  }
}

function copied(
  { db, clock }: Context,
  job: Job,
  output: Extract<Output, { kind: "archive_copy" }>,
): void {
  const videos = filesOf(db, job.id).filter((f) => f.tracked);
  const files = output.units.flatMap(({ unit, files }) =>
    files.map((file) => {
      const video = registered(videos, unit, file.path);
      return {
        ...file,
        unit,
        tracked: video !== undefined,
        appFileId: video?.appFileId ?? null,
      };
    }),
  );
  const missing = videos
    .filter((v) => !registered(files, v.unit, v.path))
    .map((v) => `${v.unit}/${v.path}`);
  if (missing.length > 0) {
    const why = coded("videos_not_listed", { files: missing });
    failJob(db, job, why, clock.now());
    return;
  }
  setFiles(db, job.id, files);
  db.query("UPDATE jobs SET verified_at = ? WHERE id = ?").run(
    clock.now(),
    job.id,
  );
}

function cleaned(
  { db, clock }: Context,
  job: Job,
  output: Extract<Output, { kind: "clean_source" }>,
): void {
  const files = filesOf(db, job.id);
  const at = new Date(clock.now()).toISOString();
  for (const { unit, season, monitoring } of unitsOf(db, job.id)) {
    keepArchive(db, {
      schema: SCHEMA,
      unit,
      kind: job.media === "movie" ? "movie" : "season",
      title: job.title,
      year: job.year,
      season,
      ids: { tvdb: job.tvdbId, tmdb: job.tmdbId, imdb: job.imdbId },
      status: "released",
      release_started: true,
      archived_at: at,
      monitoring,
      files: files
        .filter((f) => f.unit === unit)
        .map(({ path, size, mtime_ns, sha256, tracked }) => ({
          path,
          size,
          mtime_ns,
          sha256: sha256 as string,
          tracked,
        })),
    });
  }
  if (output.leftover.length > 0) {
    const data = { files: output.leftover };
    addEvent(db, job.id, clock.now(), coded("leftover", data));
  }
  move(db, job, "cleaned", clock.now());
}

function restored(
  { db, clock }: Context,
  job: Job,
  output: Extract<Output, { kind: "restore_copy" }>,
): void {
  const files = output.units.flatMap(({ unit, files }) => {
    const copy = copyOf(db, unit);
    const videos = new Set(
      copy?.files.filter((f) => f.tracked).map((f) => f.path) ?? [],
    );
    return files.map((file) => ({
      ...bare(unit, file),
      tracked: videos.has(file.path),
    }));
  });
  setFiles(db, job.id, files);
  db.query("UPDATE jobs SET verified_at = ? WHERE id = ?").run(
    clock.now(),
    job.id,
  );
  move(db, job, "copied", clock.now());
}

/** What the job makes of the result of its task. */
function applyOk(ctx: Context, row: TaskRow, job: Job, output: Output): void {
  const { db, clock } = ctx;
  if (job.waitReason !== null && job.waitReason !== "seeding") {
    clearWait(db, job.id, clock.now());
  }
  switch (output.kind) {
    case "inspect":
      inspected(ctx, job, output);
      break;
    case "archive_copy":
      if (job.state === "copying") copied(ctx, job, output);
      break;
    case "recheck_source":
      // The job goes on once the cycle sees it. A copy that was read again, in whichever step
      // asked for it, does not have to be read for another day.
      if (
        ["rechecking", "releasing", "cleaning"].includes(job.state) &&
        row.payload.kind === "recheck_source" &&
        row.payload.rehash
      ) {
        db.query("UPDATE jobs SET verified_at = ? WHERE id = ?").run(
          clock.now(),
          job.id,
        );
      }
      break;
    case "clean_source":
      if (job.state === "cleaning") cleaned(ctx, job, output);
      break;
    case "restore_copy":
      if (job.state === "copying") restored(ctx, job, output);
      break;
    case "delete_archive":
      // The cleanup of a cancelled archive changes nothing else.
      if (job.state !== "deleting_archive") break;
      for (const { unit } of unitsOf(db, job.id)) {
        db.query("DELETE FROM archives WHERE unit = ?").run(unit);
      }
      move(db, job, "deleted", clock.now());
      // The last reading still has the copy.
      askReading(db, clock.now());
      break;
    case "list_archives":
      rebuildArchives(db, output.manifests);
      break;
  }
}

function applyFailure(
  { db, clock }: Context,
  row: TaskRow,
  job: Job,
  failure: { code: ErrorCode; retryable: boolean; message: string },
): void {
  // A job that is closed or failed does not change.
  if (CLOSED.includes(job.state)) return;
  const { code, message } = failure;
  const why: Coded = coded("worker_failed", { error: code, detail: message });
  const kind = row.payload.kind;
  if (failure.retryable && passes(code)) {
    waitFor(db, job.id, code, why, clock.now());
  } else if (
    code === "changed" &&
    ((kind === "recheck_source" && job.state === "rechecking") ||
      (kind === "delete_archive" && job.state === "deleting_archive"))
  ) {
    invalidate(db, job, message, clock.now());
  } else {
    failJob(db, job, why, clock.now());
  }
}

function apply(ctx: Context, row: TaskRow, result: TaskResult): void {
  const { db, clock } = ctx;
  finishTask(db, row.id, result, clock.now());
  const job = row.jobId === null ? null : (jobById(db, row.jobId) as Job);
  if (job === null) {
    if (result.status === "ok" && result.output.kind === "list_archives") {
      rebuildArchives(db, result.output.manifests);
    }
    return;
  }
  if (result.status === "failed") {
    applyFailure(ctx, row, job, result);
    return;
  }
  const { output } = result;
  if (output.kind !== row.payload.kind || !sameUnits(row, output)) {
    if (CLOSED.includes(job.state)) return;
    const why = coded("worker_failed", {
      error: "unsupported",
      detail: "it answered another task",
    });
    failJob(db, job, why, clock.now());
    return;
  }
  applyOk(ctx, row, job, output);
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** The body, or `null` if it is not the message that was expected. */
async function read<T>(
  request: Request,
  parse: (value: unknown) => T,
): Promise<T | null> {
  try {
    return parse(await request.json());
  } catch (error) {
    if (error instanceof ProtocolMismatch) throw error;
    if (error instanceof ParseError || error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
}

const invalid = () => new Response("Invalid message", { status: 400 });

function seen(
  { db, clock }: Context,
  protocol: number,
  version: string,
  disk: unknown,
  busy: string | null,
): void {
  db.query(
    `INSERT INTO worker (id, last_seen_at, protocol, version, disk, busy)
     VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET last_seen_at = excluded.last_seen_at,
       protocol = excluded.protocol, version = excluded.version, disk = excluded.disk,
       busy = excluded.busy`,
  ).run(
    clock.now(),
    protocol,
    version,
    disk === null ? null : JSON.stringify(disk),
    busy,
  );
}

/**
 * A worker of another protocol is remembered, to say why its jobs wait, and said once in the log
 * with the side to update. It gets no tasks.
 */
function otherProtocol(ctx: Context, theirs: number): void {
  const before = ctx.db.query("SELECT protocol FROM worker").get() as {
    protocol: number;
  } | null;
  if (before?.protocol !== theirs) {
    const behind = theirs > PROTOCOL ? "web" : "worker";
    ctx.log(
      `freezarr: the worker speaks protocol ${theirs} and this web ${PROTOCOL}: update the ${behind}`,
    );
  }
  seen(ctx, theirs, "", null, null);
}

/**
 * The next task, marked as taken: the same one until it has a result. The day after which a copy is
 * read again is counted now, not when the task was made, as the worker may have been off since then. A recheck or a
 * deletion of a copy that got old reads it again too. A `clean_source` has no way to ask for
 * that: it is closed, and the cycle has the copy read before making another.
 */
function handOut({ db, clock }: Context): PollResponse["task"] {
  return db.transaction(() => {
    const [row] = openTasks(db);
    if (row === undefined) return null;
    let { payload } = row;
    const job = row.jobId === null ? null : (jobById(db, row.jobId) as Job);
    if (job !== null && unverified(job, clock.now())) {
      if (payload.kind === "clean_source") {
        finishTask(db, row.id, null, clock.now());
        return null;
      }
      // Removing the temporaries of a cancelled archive deletes no copy.
      if (
        payload.kind === "recheck_source" ||
        (payload.kind === "delete_archive" && job.state === "deleting_archive")
      ) {
        payload = { ...payload, rehash: true };
      }
    }
    // Saved as it goes out: its result is taken for what was asked.
    db.query(
      "UPDATE tasks SET state = 'leased', payload = ?, updated_at = ? WHERE id = ?",
    ).run(JSON.stringify(payload), clock.now(), row.id);
    return { id: row.id, ...payload };
  })();
}

export async function poll(ctx: Context, request: Request): Promise<Response> {
  const none: PollResponse = { protocol: PROTOCOL, task: null };
  let message: ReturnType<typeof parsePollRequest> | null;
  try {
    message = await read(request, parsePollRequest);
  } catch (error) {
    if (!(error instanceof ProtocolMismatch)) throw error;
    otherProtocol(ctx, error.theirs);
    return json(none, 426);
  }
  if (message === null) return invalid();
  const { version, disk, busy } = message;
  seen(ctx, PROTOCOL, version, disk, busy);
  if (busy !== null) return json(none);
  const task = handOut(ctx);
  return json({ protocol: PROTOCOL, task } satisfies PollResponse);
}

export async function progress(
  ctx: Context,
  request: Request,
  id: number,
): Promise<Response> {
  const message = await read(request, parseProgress);
  if (message === null) return invalid();
  const { db, clock } = ctx;
  const row = taskById(db, id);
  // A task that is not waited for any more is to be left.
  if (row === null || row.state === "done") return json({ cancel: true });
  const now = clock.now();
  const before = db
    .query("SELECT progress FROM tasks WHERE id = ?")
    .get(id) as {
    progress: string | null;
  };
  const kept = before.progress === null ? null : readProgress(before.progress);
  db.query("UPDATE tasks SET progress = ?, updated_at = ? WHERE id = ?").run(
    JSON.stringify({ ...message, at: now, rate: rateOf(kept, message, now) }),
    now,
    id,
  );
  db.query("UPDATE worker SET last_seen_at = ?").run(clock.now());
  return json({ cancel: false });
}

export async function result(
  ctx: Context,
  request: Request,
  id: number,
): Promise<Response> {
  const message = await read(request, parseTaskResult);
  if (message === null) return invalid();
  const { db } = ctx;
  db.transaction(() => {
    const row = taskById(db, id);
    // One that was already answered, or given up: nothing to do.
    if (row === null || row.state === "done") return;
    apply(ctx, row, message);
  })();
  return new Response(null, { status: 204 });
}
