// What is stored and what a failure says is a code with its data, never a phrase. `texts.ts`
// puts it into words in either language.

import type { ErrorCode } from "./generated/ErrorCode";

/** Why a job waits without leaving its state. */
export type WaitReason =
  | "worker_offline"
  | "disk_missing"
  | "library_unreachable"
  | "no_space"
  | "busy"
  | "seeding"
  | "download_in_progress";

/** The data of each code. A `detail` is what the worker or an app said, in its own words. */
export interface Codes {
  /** A line of history written before it was kept as codes. */
  note: { text: string };
  worker_failed: { error: ErrorCode; detail: string | null };
}

export type Code = keyof Codes;
export type Coded = { [C in Code]: { code: C; data: Codes[C] } }[Code];

export const coded = <C extends Code>(code: C, data: Codes[C]): Coded =>
  ({ code, data }) as Coded;

/** The technical words that go under the translated ones, if there are any. */
export const detailOf = ({ data }: Coded): string | null =>
  "detail" in data ? data.detail : null;
