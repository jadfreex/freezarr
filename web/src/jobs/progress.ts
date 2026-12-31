// What the web keeps of the reports of a task: what the worker said, when, and the speed
// since the report before it.

import type { Database } from "bun:sqlite";

import type { Progress } from "../generated/Progress";

export interface KeptProgress extends Progress {
  /** When it arrived. */
  at: number;
  /** In bytes per second; `null` if it cannot be told. */
  rate: number | null;
}

/** One kept before `busy` existed has none: it reads as `null`. */
export function readProgress(text: string): KeptProgress {
  const kept = JSON.parse(text) as Partial<KeptProgress> & Progress;
  return {
    ...kept,
    busy: kept.busy ?? null,
    at: kept.at ?? 0,
    rate: kept.rate ?? null,
  };
}

/** A pause, or another count of bytes, makes no speed. */
export function rateOf(
  before: KeptProgress | null,
  now: Progress,
  at: number,
): number | null {
  if (before === null || before.busy !== null || now.busy !== null) return null;
  if (before.bytes_total !== now.bytes_total) return null;
  const bytes = now.bytes_done - before.bytes_done;
  const seconds = (at - before.at) / 1000;
  return bytes > 0 && seconds > 0 ? bytes / seconds : null;
}

/** Of the task of the job that the worker has in hand, if it said anything of it. */
export function progressOf(db: Database, job: number): KeptProgress | null {
  const found = db
    .query(
      `SELECT progress FROM tasks
       WHERE job_id = ? AND state = 'leased' AND progress IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
    )
    .get(job) as { progress: string } | null;
  return found === null ? null : readProgress(found.progress);
}
