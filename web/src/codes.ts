// What is stored and what a failure says is a code with its data, never a phrase. `texts.ts`
// puts it into words in either language.

import type { ErrorCode } from "./generated/ErrorCode";

export type JobKind = "archive" | "restore" | "discard";

export type AppName =
  "sonarr" | "radarr" | "jellyfin" | "qbittorrent" | "telegram";

/** Why a job waits without leaving its state. */
export type WaitReason =
  | "worker_offline"
  | "disk_missing"
  | "library_unreachable"
  | "no_space"
  | "busy"
  | "seeding"
  | "download_in_progress"
  | "app_unreachable";

/** The data of each code. A `detail` is what the worker or an app said, in its own words. */
export interface Codes {
  /** A line of history written before it was kept as codes. */
  note: { text: string };
  worker_failed: { error: ErrorCode; detail: string | null };

  // What went wrong with an app.
  app_unreachable: { app: AppName };
  app_timeout: { app: AppName };
  app_unauthorized: { app: AppName; status: number };
  app_not_found: { app: AppName; detail: string | null };
  app_failed: { app: AppName; status: number; detail: string | null };
  app_bad_answer: { app: AppName; detail: string | null };
  command_failed: { app: AppName; command: string; detail: string | null };
  command_timeout: { app: AppName; command: string };

  // Why a title cannot be archived.
  path_outside_library: { path: string };
  no_files: Record<never, never>;
  season_in_several_folders: { folders: string[] };
  season_in_series_folder: { folder: string };
  season_folder_shared: { folder: string };
  /** `other` is the folder of another title of the same app, which `folder` shares. */
  folder_of_another: {
    media: "movie" | "series";
    relation: "same" | "inside" | "contains";
    folder: string;
    other: string;
  };

  // Why a unit waits for a torrent, and what deleting it will not free.
  links_without_client: { file: string };
  links_without_download: { file: string };
  torrent_active: { file: string; state: string };
  torrent_in_client: { bytes: number };
  link_left: { bytes: number };
  download_in_progress: Record<never, never>;
  /** Seasons that may still get new episodes. */
  season_airing: { seasons: number[] };

  jellyfin_not_updated: { detail: string | null };
  jellyfin_not_shown: Record<never, never>;

  // Why something that was asked for is not done, or why a job fails.
  app_missing: { app: AppName };
  already_archived: { unit: string };
  unit_in_job: { unit: string };
  not_archived: { unit: string };
  confirmation_changed: Record<never, never>;
  too_late: Record<never, never>;
  not_failed: Record<never, never>;
  no_bring_back: Record<never, never>;
  title_missing: { media: "movie" | "series" };
  folder_moved: { library: string; copy: string };
  other_videos: { files: string[] };
  videos_not_listed: { files: string[] };
  release_left: { files: string[] };
  not_recognized: { files: string[] };
  videos_changed: { files: string[] };
  no_other_version: { files: string[] };
  /** The library lacks them, and the deletion of the original had started. */
  only_copy: { files: string[] };
  copy_missing: { unit: string };
  copy_unreadable: { unit: string; detail: string | null };

  // What happened to a job, and what else is worth a warning.
  /** `episodes` is how many episodes have a file in what was asked about. */
  asked: { episodes?: number };
  confirmed: Record<never, never>;
  cancelled: Record<never, never>;
  retried: Record<never, never>;
  /** `attempt` is the one that starts over, and its notice goes out once. */
  invalidated: { attempt: number; detail: string | null };
  leftover: { files: string[] };
  monitoring_unknown: { unit: string };
}

export type Code = keyof Codes;
export type Coded = { [C in Code]: { code: C; data: Codes[C] } }[Code];

export const coded = <C extends Code>(code: C, data: Codes[C]): Coded =>
  ({ code, data }) as Coded;

/** The technical words that go under the translated ones, if there are any. */
export const detailOf = ({ data }: Coded): string | null =>
  "detail" in data ? data.detail : null;
