// The cycle that moves the jobs: the steps of the web, one for each job, and the tasks of
// the worker, which is busy with one job at a time, in the order they were asked for.

import { AppError } from "../clients/http";
import { type Coded, coded, type WaitReason } from "../codes";
import type { CopyUnit } from "../generated/CopyUnit";
import type { Manifest } from "../generated/Manifest";
import type { PollRequest } from "../generated/PollRequest";
import type { UnitMeta } from "../generated/UnitMeta";
import { deletions, deleteSelection } from "./confirmation";
import { type Context, passing } from "./context";
import { type NoticeKind, notify } from "./notify";
import { PROTOCOL } from "./parse";
import {
  askArchive,
  block,
  evaluate,
  finishArchive,
  need,
  reassess,
  recent,
  release,
} from "./release";
import { askDelete, findTitle, importStep, startRestore } from "./restore";
import { downloading } from "./seeding";
import {
  addTask,
  clearWait,
  current,
  failJob,
  filesOf,
  invalidate,
  type Job,
  jobById,
  type JobFile,
  jobsIn,
  keepArchive,
  lastTask,
  move,
  type NewTask,
  openJobs,
  openTasks,
  setFiles,
  tasksOf,
  unitsOf,
  unverified,
  waitFor,
} from "./store";

/** How often a wait is looked at again, and the one that needs the worker to list. */
const AGAIN_MS = 60_000;
const SEEDING_AGAIN_MS = 10 * 60_000;
/** The worker is off when it says nothing for this long. */
const SILENT_MS = 60_000;

const WORKER_WAITS = ["worker_offline", "disk_missing", "busy"];

/** Waiting for the person, or doing what only the web does: the worker is free meanwhile. */
const webOnly = (job: Job) =>
  job.state === "awaiting_confirmation" ||
  (job.kind === "archive" && job.state === "checking_library");

export class Runner {
  private running = new Map<number, Promise<void>>();
  /** When the titles that are missing were last asked for. */
  private titledAt = Number.NEGATIVE_INFINITY;

  /** What was checked before the web started is not trusted. */
  private startedTask: number;

  constructor(private ctx: Context) {
    this.startedTask = lastTask(ctx.db);
  }

  /**
   * One step of every open job that is not already in one. A step that takes long does not stop
   * the others: it is only skipped until it ends. Waits for those it started.
   */
  async cycle(): Promise<void> {
    const started: Promise<void>[] = [];
    for (const job of openJobs(this.ctx.db)) {
      if (this.running.has(job.id)) continue;
      const step = this.step(job.id).finally(() => this.running.delete(job.id));
      this.running.set(job.id, step);
      started.push(step);
    }
    this.cleanUp();
    await Promise.all(started);
    // After the steps, so that what they reached is told in the same cycle.
    await Promise.all([this.notices(), this.titles()]);
  }

  /** It never throws: one job does not stop the cycle. */
  private async step(id: number): Promise<void> {
    const { db, log } = this.ctx;
    const job = jobById(db, id);
    if (job === null) return;
    try {
      await this.advance(job);
    } catch (error) {
      try {
        this.failed(job, error);
      } catch (other) {
        log(`freezarr: job ${id}: ${(other as Error).message}`);
      }
    }
  }

  /** An app that failed: the job waits for it, or fails. */
  private failed(job: Job, error: unknown): void {
    const { db, clock, log } = this.ctx;
    if (!(error instanceof AppError)) {
      const { name, message } = error as Error;
      log(`freezarr: job ${job.id}: ${name}: ${message}`);
      return;
    }
    const at = current(db, job);
    if (at === null) return;
    const { problem } = error;
    if (!passing(problem)) {
      failJob(db, at, problem, clock.now());
      return;
    }
    const listed =
      at.state === "inspecting" ||
      (at.state === "checking_library" && at.kind === "restore");
    db.transaction(() => {
      // The step is repeated from its start, listing again.
      if (listed) {
        setFiles(db, at.id, []);
        db.query(
          `DELETE FROM tasks WHERE job_id = ? AND state = 'done'
             AND kind IN ('inspect', 'list_archives')`,
        ).run(at.id);
      }
      block(this.ctx, at, "app_unreachable", problem);
    })();
  }

  /** Why the worker cannot be given a task now. */
  private blocked(): WaitReason | null {
    const { db, clock } = this.ctx;
    const worker = db
      .query("SELECT last_seen_at, protocol, disk, busy FROM worker")
      .get() as {
      last_seen_at: number;
      protocol: number;
      disk: string | null;
      busy: string | null;
    } | null;
    if (
      worker === null ||
      worker.protocol !== PROTOCOL ||
      clock.now() - worker.last_seen_at > SILENT_MS
    ) {
      return "worker_offline";
    }
    const disk =
      worker.disk === null
        ? null
        : (JSON.parse(worker.disk) as PollRequest["disk"]);
    if (disk?.state === "missing") return "disk_missing";
    return worker.busy ? "busy" : null;
  }

  /** A job keeps the worker until it needs it no more, or has to wait. */
  private turnOf(job: Job): boolean {
    const { db } = this.ctx;
    if (openTasks(db).length > 0) return false;
    const first = openJobs(db).find(
      (other) => other.waitReason === null && !webOnly(other),
    );
    return first === undefined || first.id >= job.id;
  }

  /** Creates the task that the job needs, if it can have it now. */
  private give(job: Job, task: () => NewTask): void {
    const { db, clock } = this.ctx;
    const reason = this.blocked();
    if (reason !== null) {
      waitFor(db, job.id, reason, null, clock.now());
    } else if (this.turnOf(job)) {
      addTask(db, task(), clock.now());
    }
  }

  private async advance(job: Job): Promise<void> {
    const { db, clock } = this.ctx;
    const open = tasksOf(db, job.id).some((task) => task.state !== "done");
    if (open) {
      const off = this.blocked() === "worker_offline";
      if (off && job.waitReason !== "worker_offline") {
        waitFor(db, job.id, "worker_offline", null, clock.now());
      } else if (!off && job.waitReason === "worker_offline") {
        clearWait(db, job.id, clock.now());
      }
      return;
    }
    if (job.waitReason !== null) return this.lookAgain(job);
    return this.act(job);
  }

  /** A job that waits: whether what it waits for is over. */
  private async lookAgain(job: Job): Promise<void> {
    const { db, clock } = this.ctx;
    const reason = job.waitReason as WaitReason;
    const deleting = job.state === "rechecking" || job.state === "releasing";
    // The torrents are looked at again once the listing that was asked for arrives.
    if (
      reason === "seeding" &&
      deleting &&
      tasksOf(db, job.id).some(
        (t) =>
          t.payload.kind === "inspect" &&
          t.result?.status === "ok" &&
          t.id > job.lastTask,
      )
    ) {
      return reassess(this.ctx, job);
    }
    const every = reason === "seeding" ? SEEDING_AGAIN_MS : AGAIN_MS;
    if (clock.now() - job.updatedAt < every) return;

    if (reason === "seeding" && job.state !== "inspecting") {
      // Without a new listing the links are those of before.
      if (this.blocked() === null && openTasks(db).length === 0) {
        addTask(db, this.inspection(job), clock.now());
      }
      return;
    }
    if (reason === "download_in_progress") {
      if (deleting) return reassess(this.ctx, job);
      if (await this.queued(job)) {
        const why = coded("download_in_progress", {});
        waitFor(db, job.id, reason, why, clock.now());
        return;
      }
    }
    if (WORKER_WAITS.includes(reason)) {
      const now = this.blocked();
      if (now !== null) {
        waitFor(db, job.id, now, null, clock.now());
        return;
      }
    }
    const at = current(db, job);
    if (at === null) return;
    clearWait(db, at.id, clock.now());
    await this.act({ ...at, waitReason: null, waitData: null });
  }

  private async queued(job: Job): Promise<boolean> {
    const { apps, db } = this.ctx;
    const appId = job.appId as number;
    const movie = job.media === "movie";
    const queue = movie
      ? await need(apps.radarr, "radarr").queue(appId)
      : await need(apps.sonarr, "sonarr").queue(appId);
    const seasons = unitsOf(db, job.id).flatMap(({ season }) => season ?? []);
    return downloading(queue, movie ? null : seasons);
  }

  /** The step of a job that neither waits nor has a task. */
  private async act(job: Job): Promise<void> {
    const { db, clock } = this.ctx;
    const files = filesOf(db, job.id);
    switch (job.state) {
      case "queued":
        if (job.kind !== "restore") move(db, job, "start", clock.now());
        else await startRestore(this.ctx, job);
        return;
      case "inspecting":
        if (job.kind !== "archive") return this.round(job);
        if (files.length > 0) return evaluate(this.ctx, job);
        this.give(job, () => this.inspection(job));
        return;
      case "copying":
        if (job.kind === "restore") {
          this.give(job, () => this.unitTask(job, "restore_copy"));
        } else if (files.some((f) => f.sha256 === null)) {
          this.give(job, () => this.copy(job, files));
        } else {
          return askArchive(this.ctx, job);
        }
        return;
      case "rechecking":
        if (this.checked(job, files)) move(db, job, "rechecked", clock.now());
        return;
      case "releasing": {
        // Nothing is deleted while the disk with the other copy is not known to be there.
        const reason = this.blocked();
        if (reason === "worker_offline" || reason === "disk_missing") {
          block(this.ctx, job, reason, null);
          return;
        }
        // One that goes on after it stopped looks again first.
        if (job.releaseStartedAt !== null) {
          if (!this.checked(job, files)) return;
        } else if (!this.recheckedSince(job, this.startedTask)) {
          // Checked before the web started. A wait already sends it back (`block`).
          move(db, job, "stale", clock.now());
          return;
        }
        return release(this.ctx, job);
      }
      case "cleaning":
        // `clean_source` compares the originals, but does not read the copy again.
        this.give(job, () =>
          unverified(job, clock.now())
            ? this.recheck(job, files)
            : this.clean(job, files),
        );
        return;
      case "checking_library":
        if (job.kind === "archive") return finishArchive(this.ctx, job);
        return this.round(job);
      case "importing":
        return importStep(this.ctx, job);
      case "deleting_archive":
        this.deleteTask(job);
        return;
    }
  }

  /**
   * Before anything is deleted: the originals and the copy are compared, and then the
   * library is listed, as the check of seeding needs the links that there are now.
   * Whether both were done; if not, the one that is missing is asked for.
   *
   * A check counts only if it was asked for after the job last stopped (a retry, a wait) and after
   * the web started, as anything may have been done by hand meanwhile, and ended a short while
   * ago. `lastTask` is the newest task there was when it last stopped or changed step.
   */
  private checked(job: Job, files: JobFile[]): boolean {
    const asked = Math.max(job.lastTask, this.startedTask);
    const now = this.ctx.clock.now();
    const tasks = tasksOf(this.ctx.db, job.id);
    const done = tasks.filter((t) => t.result?.status === "ok");
    const recheck = done.findLast(
      (t) =>
        t.payload.kind === "recheck_source" &&
        t.id > asked &&
        recent(t.updatedAt, now),
    );
    if (recheck === undefined) {
      this.give(job, () => this.recheck(job, files));
      return false;
    }
    const listed = done.some(
      (t) => t.id > recheck.id && t.payload.kind === "inspect",
    );
    if (!listed) this.give(job, () => this.inspection(job));
    return listed;
  }

  /** Whether a check asked for after that task ended well. */
  private recheckedSince(job: Job, task: number): boolean {
    return tasksOf(this.ctx.db, job.id).some(
      (t) =>
        t.id > task &&
        t.payload.kind === "recheck_source" &&
        t.result?.status === "ok",
    );
  }

  /** Before asking to delete a copy: the disk is read, then the library. */
  private async round(job: Job): Promise<void> {
    const { db } = this.ctx;
    const done = (kind: string) =>
      tasksOf(db, job.id).some(
        (t) => t.payload.kind === kind && t.result?.status === "ok",
      );
    if (done("inspect")) return askDelete(this.ctx, job);
    this.give(job, () =>
      done("list_archives")
        ? this.inspection(job)
        : { kind: "list_archives", job_id: job.id },
    );
  }

  private inspection(job: Job): NewTask {
    const units = unitsOf(this.ctx.db, job.id).map(({ unit }) => ({ unit }));
    return { kind: "inspect", job_id: job.id, units };
  }

  private unitTask(job: Job, kind: "restore_copy"): NewTask {
    const units = unitsOf(this.ctx.db, job.id).map(({ unit }) => ({ unit }));
    return { kind, job_id: job.id, units };
  }

  private copy(job: Job, files: JobFile[]): NewTask {
    const units: CopyUnit[] = unitsOf(this.ctx.db, job.id).map(
      ({ unit, season }) => {
        const own = files.filter((f) => f.unit === unit);
        const meta: UnitMeta = {
          kind: job.media === "movie" ? "movie" : "season",
          title: job.title,
          year: job.year,
          season,
          ids: { tvdb: job.tvdbId, tmdb: job.tmdbId, imdb: job.imdbId },
        };
        return {
          unit,
          meta,
          tracked: own.filter((f) => f.tracked).map((f) => f.path),
          files: own.map(fileInfo),
        };
      },
    );
    return { kind: "archive_copy", job_id: job.id, units };
  }

  private recheck(job: Job, files: JobFile[]): NewTask {
    const units = unitsOf(this.ctx.db, job.id).map(({ unit }) => ({
      unit,
      files: files.filter((f) => f.unit === unit).map(fileInfo),
    }));
    const rehash = unverified(job, this.ctx.clock.now());
    const release_started = job.releaseStartedAt !== null;
    const task = { kind: "recheck_source" as const, job_id: job.id, units };
    return { ...task, rehash, release_started };
  }

  private clean(job: Job, files: JobFile[]): NewTask {
    const units = unitsOf(this.ctx.db, job.id).map(({ unit, monitoring }) => ({
      unit,
      files: files.filter((f) => f.unit === unit).map(fileInfo),
      monitoring: monitoring ?? { unit: false, episodes: [] },
    }));
    return { kind: "clean_source", job_id: job.id, units };
  }

  private deleteTask(job: Job): void {
    const { db, clock } = this.ctx;
    const list = deletions(db, job);
    // Only what was confirmed.
    if (job.confirmedHash !== deleteSelection(list)) {
      invalidate(db, job, null, clock.now());
      return;
    }
    // Always read again. The library is not only ours, and what was put there with the size
    // and the date of the copy is not told apart without reading it.
    this.give(job, () => ({
      kind: "delete_archive",
      job_id: job.id,
      units: list.map(({ task }) => task),
      rehash: true,
    }));
  }

  /**
   * The temporaries of a cancelled archive whose removal failed for something that passes: it is
   * asked again.
   */
  private cleanUp(): void {
    const { db, clock } = this.ctx;
    for (const job of jobsIn(db, "cancelled")) {
      if (job.kind !== "archive") continue;
      const latest = new Map(
        tasksOf(db, job.id)
          .filter((t) => t.payload.kind === "delete_archive")
          .map((t) => [JSON.stringify(t.payload), t]),
      );
      for (const task of latest.values()) {
        const { result } = task;
        if (
          result?.status === "failed" &&
          result.retryable &&
          clock.now() - task.updatedAt >= AGAIN_MS &&
          this.blocked() === null
        ) {
          addTask(db, task.payload, clock.now());
        }
      }
    }
  }

  /** One notice for each thing that happens to a job, however often the cycle runs. */
  private async notices(): Promise<void> {
    const { db, clock, config, apps, log } = this.ctx;
    const due = db
      .query(
        `SELECT job, notice, attempt FROM (
           SELECT id AS job,
             CASE state WHEN 'awaiting_confirmation' THEN 'confirm' ELSE state END AS notice,
             attempt
           FROM jobs WHERE state IN ('awaiting_confirmation', 'done', 'failed')
           UNION
           SELECT j.id, 'changed', j.attempt FROM jobs j JOIN events e ON e.job_id = j.id
           WHERE e.code = 'invalidated' AND json_extract(e.data, '$.attempt') = j.attempt
         ) AS due
         WHERE NOT EXISTS (SELECT 1 FROM notifications n
           WHERE n.job_id = due.job AND n.kind = due.notice AND n.attempt = due.attempt)`,
      )
      .all() as { job: number; notice: NoticeKind; attempt: number }[];
    for (const { job: id, notice, attempt } of due) {
      const inserted = db
        .query(
          `INSERT OR IGNORE INTO notifications (job_id, kind, attempt, sent_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(id, notice, attempt, clock.now());
      if (inserted.changes === 0) continue;
      const job = jobById(db, id) as Job;
      const seasons = unitsOf(db, id).flatMap(({ season }) => season ?? []);
      const why: Coded | null = notice === "failed" ? job.error : null;
      await notify({ config, db, telegram: apps.telegram, log }, notice, {
        id,
        kind: job.kind,
        title: job.title,
        seasons,
        ...(why !== null && { why }),
      });
    }
  }

  /** A copy made by hand has no title: the app has it, by the folder. */
  private async titles(): Promise<void> {
    const { db, clock, log } = this.ctx;
    if (clock.now() - this.titledAt < AGAIN_MS) return;
    this.titledAt = clock.now();
    const untitled = db
      .query("SELECT manifest FROM archives WHERE title = ''")
      .all() as { manifest: string }[];
    for (const row of untitled) {
      const manifest = JSON.parse(row.manifest) as Manifest;
      try {
        const known = await findTitle(this.ctx, [manifest]);
        if ("refused" in known) continue;
        const { title, year, ids } = known;
        keepArchive(db, { ...manifest, title, year, ids });
      } catch (error) {
        if (!(error instanceof AppError)) {
          log(`freezarr: ${(error as Error).message}`);
        }
      }
    }
  }
}

/** A file of a job as the worker takes it. */
function fileInfo({ path, size, mtime_ns, ino, nlink, sha256 }: JobFile) {
  return { path, size, mtime_ns, ino, nlink, sha256 };
}
