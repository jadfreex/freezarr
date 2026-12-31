// The states of a job as a pure function. An event that does not belong to the state is
// an error: nothing is ignored.
//
//   archive: queued → inspecting → copying → awaiting_confirmation → rechecking → releasing →
//            cleaning → checking_library → done
//   restore: queued → copying → importing → checking_library → awaiting_confirmation →
//            deleting_archive → done
//   discard: queued → inspecting → awaiting_confirmation → deleting_archive → done
//
// A restore whose files are already back goes from queued to inspecting, to ask again.

import type { JobKind } from "../codes";
import type { JobState } from "../db";

export const MACHINE_EVENTS = [
  /** A queued job starts. */
  "start",
  /** A restore that already brought its files back only has to ask again. */
  "relist",
  "inspected",
  "copied",
  "imported",
  /** What a deletion of a copy would delete has been looked at. */
  "listed",
  "confirmed",
  /** The confirmation no longer holds. */
  "invalidated",
  "rechecked",
  /** Nothing has been deleted yet and the recheck is not to be trusted any more. */
  "stale",
  "released",
  "cleaned",
  "checked",
  "deleted",
  /** The copy was already deleted. */
  "gone",
  "fail",
  "cancel",
  "retry",
] as const;
export type MachineEvent = (typeof MACHINE_EVENTS)[number];

export interface Movable {
  kind: JobKind;
  state: JobState;
  attempt: number;
  /** `release_started_at` is set: the deletion of the originals has begun. */
  releaseStarted: boolean;
  /** The cleaning has been ordered, so a retry goes on there. */
  cleaning: boolean;
}

export class TransitionError extends Error {}

type Targets = Partial<Record<JobKind, JobState>>;

const TABLE: Partial<Record<JobState, Partial<Record<MachineEvent, Targets>>>> =
  {
    queued: {
      start: {
        archive: "inspecting",
        restore: "copying",
        discard: "inspecting",
      },
      relist: { restore: "inspecting" },
    },
    inspecting: {
      inspected: { archive: "copying" },
      listed: {
        restore: "awaiting_confirmation",
        discard: "awaiting_confirmation",
      },
      gone: { restore: "done", discard: "done" },
    },
    copying: {
      copied: { archive: "awaiting_confirmation", restore: "importing" },
    },
    importing: { imported: { restore: "checking_library" } },
    checking_library: {
      checked: { archive: "done" },
      listed: { restore: "awaiting_confirmation" },
    },
    awaiting_confirmation: {
      confirmed: {
        archive: "rechecking",
        restore: "deleting_archive",
        discard: "deleting_archive",
      },
    },
    rechecking: {
      rechecked: { archive: "releasing" },
      invalidated: { archive: "queued" },
    },
    releasing: {
      released: { archive: "cleaning" },
      stale: { archive: "rechecking" },
      invalidated: { archive: "queued" },
    },
    cleaning: { cleaned: { archive: "checking_library" } },
    deleting_archive: {
      deleted: { restore: "done", discard: "done" },
      invalidated: { restore: "queued", discard: "queued" },
    },
  };

const CLOSED: ReadonlySet<JobState> = new Set(["done", "failed", "cancelled"]);
/** From these on there is only going on: the deletion is under way. */
const DELETING: ReadonlySet<JobState> = new Set([
  "releasing",
  "cleaning",
  "deleting_archive",
]);
/** What only happens before the first deletion, and what only after it. */
const BEFORE: ReadonlySet<MachineEvent> = new Set(["stale", "invalidated"]);
const AFTER: ReadonlySet<MachineEvent> = new Set([
  "released",
  "cleaned",
  "checked",
]);

/**
 * Where the job goes. `attempt` goes up when the user retries and when a confirmation is
 * invalidated, so that the notices of the new attempt go out too.
 */
export function next(
  job: Movable,
  event: MachineEvent,
): { state: JobState; attempt: number } {
  const { kind, state, attempt, releaseStarted, cleaning } = job;
  const refuse = (): never => {
    throw new TransitionError(`a ${kind} job in ${state} has no ${event}`);
  };
  if (event === "fail") {
    return CLOSED.has(state) ? refuse() : { state: "failed", attempt };
  }
  // Until the deleting starts.
  if (event === "cancel") {
    const open = state === "failed" || !CLOSED.has(state);
    return open && !DELETING.has(state) && !releaseStarted
      ? { state: "cancelled", attempt }
      : refuse();
  }
  if (event === "retry") {
    if (state !== "failed") return refuse();
    const target = !releaseStarted
      ? "queued"
      : cleaning
        ? "cleaning"
        : "releasing";
    return { state: target, attempt: attempt + 1 };
  }
  const target = TABLE[state]?.[event]?.[kind];
  if (target === undefined) return refuse();
  if (releaseStarted ? BEFORE.has(event) : AFTER.has(event)) return refuse();
  return {
    state: target,
    attempt: event === "invalidated" ? attempt + 1 : attempt,
  };
}
