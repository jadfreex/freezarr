// After a change in the library, waits for Jellyfin to show it. If it never does, the
// job ends with a warning: it does not fail.

import { AppError } from "../clients/http";
import type { Jellyfin } from "../clients/jellyfin";
import { type Clock, realClock } from "../clock";
import { type Coded, coded } from "../codes";

const STEP_MS = 10_000;
/** How long Jellyfin takes to notice by itself, with room to spare. */
const WAIT_MS = 180_000;

export interface Change {
  kind: "added" | "removed";
  /** Each unit, relative to the media folder, and its videos, relative to it. */
  units: { unit: string; videos: string[] }[];
}

/**
 * `null` once Jellyfin shows the change, and the warning if it does not. `prefix` is
 * `JELLYFIN_PREFIX`: where Jellyfin sees the media folder.
 */
export async function awaitJellyfin(
  jellyfin: Jellyfin,
  prefix: string,
  { kind, units }: Change,
  clock: Clock = realClock,
): Promise<Coded | null> {
  const folders = units.map(({ unit }) => `${prefix}/${unit}`);
  const videos = units.flatMap(({ unit, videos }) =>
    videos.map((video) => `${prefix}/${unit}/${video}`),
  );
  const shown = (paths: string[]): boolean => {
    if (kind === "added") {
      const known = new Set(paths);
      return videos.every((video) => known.has(video));
    }
    return !paths.some((path) =>
      folders.some((folder) => path.startsWith(`${folder}/`)),
    );
  };

  /** The last thing that went wrong, to say it under the warning. */
  let trouble: string | null = null;
  const attempt = async (call: () => Promise<boolean>): Promise<boolean> => {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      trouble = error.message;
      return false;
    }
  };
  const wait = async (): Promise<boolean> => {
    const end = clock.now() + WAIT_MS;
    for (;;) {
      if (await attempt(async () => shown(await jellyfin.paths()))) return true;
      if (clock.now() >= end) return false;
      await clock.sleep(STEP_MS);
    }
  };

  if (await wait()) return null;
  await attempt(async () => {
    await jellyfin.report(folders, kind === "added" ? "Created" : "Deleted");
    return true;
  });
  if (await wait()) return null;
  return coded("jellyfin_not_updated", { detail: trouble });
}
