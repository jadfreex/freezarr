// What every page of a session says on top: the worker, the disk and what waits for the person.

import type { Database } from "bun:sqlite";

import type { PollRequest } from "../generated/PollRequest";
import { PROTOCOL } from "../jobs/parse";

export interface Header {
  /** `null` while no worker has ever asked. */
  worker: {
    seenAt: number;
    protocol: number;
    disk: PollRequest["disk"] | null;
  } | null;
  /** The jobs that wait for a confirmation. */
  awaiting: number[];
  now: number;
}

export function headerOf(db: Database, now: number): Header {
  const worker = db
    .query("SELECT last_seen_at, protocol, disk FROM worker")
    .get() as {
    last_seen_at: number;
    protocol: number;
    disk: string | null;
  } | null;
  const awaiting = db
    .query(
      "SELECT id FROM jobs WHERE state = 'awaiting_confirmation' ORDER BY id",
    )
    .all() as { id: number }[];
  return {
    worker:
      worker === null
        ? null
        : {
            seenAt: worker.last_seen_at,
            protocol: worker.protocol,
            disk:
              worker.disk === null
                ? null
                : (JSON.parse(worker.disk) as PollRequest["disk"]),
          },
    awaiting: awaiting.map(({ id }) => id),
    now,
  };
}

/** Which side to update, if the worker speaks another protocol. */
export function outdated(header: Header | undefined): "web" | "worker" | null {
  const protocol = header?.worker?.protocol;
  if (protocol === undefined || protocol === PROTOCOL) return null;
  return protocol > PROTOCOL ? "web" : "worker";
}
