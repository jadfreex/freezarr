// The history of a job. It keeps codes, so that it reads in either language.

import type { Database } from "bun:sqlite";

import type { Coded } from "./codes";

export interface JobEvent {
  /** Milliseconds since 1970. */
  at: number;
  event: Coded;
}

export function addEvent(
  db: Database,
  job: number,
  at: number,
  event: Coded,
): void {
  db.query(
    "INSERT INTO events (job_id, at, code, data) VALUES (?, ?, ?, ?)",
  ).run(job, at, event.code, JSON.stringify(event.data));
}

/** In the order they happened. */
export function eventsOf(db: Database, job: number): JobEvent[] {
  return db
    .query("SELECT at, code, data FROM events WHERE job_id = ? ORDER BY id")
    .all(job)
    .map((row) => {
      const { at, code, data } = row as {
        at: number;
        code: string;
        data: string;
      };
      return { at, event: { code, data: JSON.parse(data) } as Coded };
    });
}
