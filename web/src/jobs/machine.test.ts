// Every pair of state and event, valid or not.

import { expect, test } from "bun:test";

import type { JobKind } from "../codes";
import type { JobState } from "../db";
import {
  MACHINE_EVENTS,
  type MachineEvent,
  type Movable,
  next,
  TransitionError,
} from "./machine";

const KINDS: JobKind[] = ["archive", "restore", "discard"];
const STATES: Record<JobState, true> = {
  queued: true,
  inspecting: true,
  copying: true,
  awaiting_confirmation: true,
  rechecking: true,
  releasing: true,
  cleaning: true,
  checking_library: true,
  importing: true,
  deleting_archive: true,
  done: true,
  failed: true,
  cancelled: true,
};

// Each line is `kind state event target`.

/** Whether or not the deletion of the originals has started. */
const EITHER_WAY = `
  archive queued start inspecting
  restore queued start copying
  discard queued start inspecting
  restore queued relist inspecting
  archive inspecting inspected copying
  restore inspecting listed awaiting_confirmation
  discard inspecting listed awaiting_confirmation
  restore inspecting gone done
  discard inspecting gone done
  archive copying copied awaiting_confirmation
  restore copying copied importing
  restore importing imported checking_library
  restore checking_library listed awaiting_confirmation
  archive awaiting_confirmation confirmed rechecking
  restore awaiting_confirmation confirmed deleting_archive
  discard awaiting_confirmation confirmed deleting_archive
  archive rechecking rechecked releasing
  restore deleting_archive deleted done
  discard deleting_archive deleted done
`;

/** Only while nothing has been deleted. */
const BEFORE_DELETING = `
  archive rechecking invalidated queued
  archive releasing stale rechecking
  archive releasing invalidated queued
  restore deleting_archive invalidated queued
  discard deleting_archive invalidated queued
`;

/** Only once the deletion of the originals has started. */
const AFTER_DELETING = `
  archive releasing released cleaning
  archive cleaning cleaned checking_library
  archive checking_library checked done
`;

const rows = (table: string) =>
  table
    .split("\n")
    .map((line) => line.trim().split(" "))
    .filter((row) => row.length === 4);

/** Where `next` should take a job, or `null` if it should refuse. */
function expected(job: Movable, event: MachineEvent): string | null {
  const { kind, state, releaseStarted, cleaning } = job;
  const open = !["done", "failed", "cancelled"].includes(state);
  if (event === "fail") return open ? "failed" : null;
  if (event === "cancel") {
    const deleting = ["releasing", "cleaning", "deleting_archive"];
    const may = (open && !deleting.includes(state)) || state === "failed";
    return may && !releaseStarted ? "cancelled" : null;
  }
  if (event === "retry") {
    if (state !== "failed") return null;
    if (!releaseStarted) return "queued";
    return cleaning ? "cleaning" : "releasing";
  }
  const table = [
    ...rows(EITHER_WAY),
    ...rows(releaseStarted ? AFTER_DELETING : BEFORE_DELETING),
  ];
  const found = table.find(
    (row) => row[0] === kind && row[1] === state && row[2] === event,
  );
  return found?.[3] ?? null;
}

test("every pair of state and event goes where it should, or is an error", () => {
  let valid = 0;
  let refused = 0;
  const flags = [false, true];
  const jobs = KINDS.flatMap((kind) =>
    (Object.keys(STATES) as JobState[]).flatMap((state) =>
      flags.flatMap((releaseStarted) =>
        flags.map((cleaning) => ({
          kind,
          state,
          attempt: 3,
          releaseStarted,
          cleaning,
        })),
      ),
    ),
  );
  for (const job of jobs) {
    for (const event of MACHINE_EVENTS) {
      const target = expected(job, event);
      const at = `${JSON.stringify(job)} ${event}`;
      if (target === null) {
        refused += 1;
        expect(() => next(job, event), at).toThrow(TransitionError);
        continue;
      }
      valid += 1;
      // Only a retry and an invalidated confirmation start a new attempt.
      const attempt = event === "retry" || event === "invalidated" ? 4 : 3;
      expect([at, next(job, event) as { state: string }]).toEqual([
        at,
        { state: target, attempt } as { state: string },
      ]);
    }
  }
  // The tables are read, not skipped.
  expect(valid).toBeGreaterThan(100);
  expect(refused).toBeGreaterThan(valid);
});

test("every line of the tables names a pair that the machine takes", () => {
  for (const [table, releaseStarted] of [
    [EITHER_WAY, false],
    [BEFORE_DELETING, false],
    [AFTER_DELETING, true],
  ] as const) {
    for (const [kind, state, event, target] of rows(table)) {
      const job = {
        kind: kind as JobKind,
        state: state as JobState,
        attempt: 1,
        releaseStarted,
        cleaning: false,
      };
      expect(next(job, event as MachineEvent).state).toBe(target as JobState);
    }
  }
});

test("a job is never cancelled once deleting has started", () => {
  for (const kind of KINDS) {
    for (const state of Object.keys(STATES) as JobState[]) {
      const job = {
        kind,
        state,
        attempt: 1,
        releaseStarted: true,
        cleaning: false,
      };
      expect(() => next(job, "cancel")).toThrow(TransitionError);
    }
  }
});
