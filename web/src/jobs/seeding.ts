// Whether a unit can be archived now, or a download or a torrent still uses it.
// Whatever is not known for sure makes it wait.

import type { Import, QueueItem } from "../clients/arr";
import { AppError } from "../clients/http";
import type { QBittorrent } from "../clients/qbittorrent";
import { type Coded, coded } from "../codes";
import type { FileInfo } from "../generated/FileInfo";

/** The only state of a torrent that lets its files go. */
const STOPPED = "stoppedUP";

/**
 * Whether the queue has a download of the unit. `seasons` is `null` for a movie. One that does
 * not say its season counts.
 */
export const downloading = (
  queue: QueueItem[],
  seasons: number[] | null,
): boolean =>
  queue.some(
    ({ season }) =>
      seasons === null || season === null || seasons.includes(season),
  );

/** Either the reason to wait, or what the confirmation has to warn about. */
export type Seeding = { wait: Coded } | { wait: null; warnings: Coded[] };

export interface Looked {
  /** `LIBRARY_PREFIX`. */
  prefix: string;
  unit: string;
  /** What `inspect` returned. */
  files: FileInfo[];
  /** The imports of the history of the app. */
  imports: Import[];
}

export async function checkSeeding(
  { prefix, unit, files, imports }: Looked,
  qbittorrent: QBittorrent | null,
): Promise<Seeding> {
  // With one link, nothing else uses the file.
  const linked = files.filter((file) => file.nlink > 1);
  const [first] = linked;
  if (first === undefined) return { wait: null, warnings: [] };
  if (qbittorrent === null) {
    const file = `${unit}/${first.path}`;
    return { wait: coded("links_without_client", { file }) };
  }

  const latest = new Map<string, Import>();
  for (const each of imports) {
    const known = latest.get(each.path);
    if (known === undefined || each.at >= known.at) latest.set(each.path, each);
  }
  const wanted: { file: string; bytes: number; hash: string }[] = [];
  for (const { path, size } of linked) {
    const file = `${unit}/${path}`;
    const hash = latest.get(`${prefix}/${file}`)?.downloadId;
    if (hash === undefined || hash === null) {
      return { wait: coded("links_without_download", { file }) };
    }
    wanted.push({ file, bytes: size, hash: hash.toLowerCase() });
  }

  let states: Map<string, string>;
  try {
    states = await qbittorrent.states(wanted.map(({ hash }) => hash));
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return { wait: error.problem };
  }

  let kept = 0;
  let gone = 0;
  for (const { file, bytes, hash } of wanted) {
    const state = states.get(hash);
    if (state === undefined) gone += bytes;
    else if (state === STOPPED) kept += bytes;
    else return { wait: coded("torrent_active", { file, state }) };
  }
  const warnings: Coded[] = [];
  if (kept > 0) warnings.push(coded("torrent_in_client", { bytes: kept }));
  if (gone > 0) warnings.push(coded("link_left", { bytes: gone }));
  return { wait: null, warnings };
}
