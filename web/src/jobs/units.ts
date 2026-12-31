// Which folder of the library a movie or a season is, and why one is refused. The
// whole folder is what gets copied and then cleaned, so a doubtful one is refused.

import type { Movie } from "../clients/radarr";
import type { EpisodeFile, Series } from "../clients/sonarr";
import { type Coded, coded } from "../codes";

export interface Video {
  /** Relative to the unit. */
  path: string;
  /** The id of the file in the app. */
  fileId: number;
  bytes: number;
}

export interface Unit {
  /** Relative to the media folder. */
  unit: string;
  /** What the app knows as videos. */
  videos: Video[];
}

export type Found = Unit | { refused: Coded };

/**
 * `path`, which is as the app sees it, relative to the media folder; `null` if it is not inside
 * it. `prefix` is `LIBRARY_PREFIX`, without a slash at the end.
 */
export function libraryPath(prefix: string, path: string): string | null {
  if (!path.startsWith(`${prefix}/`)) return null;
  const rest = path.slice(prefix.length + 1).replace(/\/+$/, "");
  const bad =
    !rest.isWellFormed() ||
    rest.includes("\0") ||
    rest
      .split("/")
      .some((part) => part === "" || part === "." || part === "..");
  return bad ? null : rest;
}

const folderOf = (path: string): string =>
  path.slice(0, Math.max(path.lastIndexOf("/"), 0));

const outside = (path: string): Found => ({
  refused: coded("path_outside_library", { path }),
});

/** A folder as it is compared: without the slashes that say nothing. */
const tidy = (path: string): string =>
  path.replace(/\/{2,}/g, "/").replace(/\/+$/, "");

/**
 * The refusal if another title of the same app is at `folder`, above it or under it, by whole
 * folders: `X` does not hold `X 2`. Its video would be cleaned as a leftover, without passing
 * through its app.
 */
function ofAnother(
  prefix: string,
  media: "movie" | "series",
  folder: string,
  id: number,
  library: { id: number; path: string }[],
): Coded | null {
  // Compared as the app says them: another title may even be at the media folder.
  const own = `${tidy(`${prefix}/${folder}`)}/`;
  for (const other of library) {
    if (other.id === id) continue;
    const path = tidy(other.path);
    const theirs = `${path}/`;
    const inside = own.startsWith(theirs);
    const contains = theirs.startsWith(own);
    if (!inside && !contains) continue;
    return coded("folder_of_another", {
      media,
      relation: inside && contains ? "same" : inside ? "inside" : "contains",
      folder,
      other: libraryPath(prefix, path) ?? path,
    });
  }
  return null;
}

/**
 * `library` is every series of Sonarr, with files or without, and `files` those of every season
 * of this one.
 */
export function seasonUnit(
  prefix: string,
  series: Pick<Series, "id" | "path">,
  library: Pick<Series, "id" | "path">[],
  files: EpisodeFile[],
  season: number,
): Found {
  const own = files.filter((file) => file.season === season);
  if (own.length === 0) return { refused: coded("no_files", {}) };
  const root = libraryPath(prefix, series.path);
  if (root === null) return outside(series.path);

  const located: { file: EpisodeFile; path: string }[] = [];
  for (const file of own) {
    const path = libraryPath(prefix, file.path);
    if (path === null) return outside(file.path);
    located.push({ file, path });
  }
  const folders = [...new Set(located.map(({ path }) => folderOf(path)))];
  const [folder = "", ...more] = folders.sort();
  if (more.length > 0) {
    return { refused: coded("season_in_several_folders", { folders }) };
  }
  // Also never a folder above it.
  if (!folder.startsWith(`${root}/`)) {
    return { refused: coded("season_in_series_folder", { folder }) };
  }
  // All that is under the folder goes with the season.
  const shared = files.some(
    (file) =>
      file.season !== season &&
      libraryPath(prefix, file.path)?.startsWith(`${folder}/`),
  );
  if (shared) return { refused: coded("season_folder_shared", { folder }) };
  const taken = ofAnother(prefix, "series", folder, series.id, library);
  if (taken !== null) return { refused: taken };

  return {
    unit: folder,
    videos: located.map(({ file, path }) => ({
      path: path.slice(folder.length + 1),
      fileId: file.id,
      bytes: file.bytes,
    })),
  };
}

/** `library` is every movie of Radarr, with a file or without. */
export function movieUnit(
  prefix: string,
  movie: Movie,
  library: Movie[],
): Found {
  if (movie.file === null) return { refused: coded("no_files", {}) };
  const folder = libraryPath(prefix, movie.path);
  if (folder === null) return outside(movie.path);
  const path = libraryPath(prefix, movie.file.path);
  if (path === null) return outside(movie.file.path);
  if (!path.startsWith(`${folder}/`)) {
    const detail = "the file is not in the folder of the movie";
    return { refused: coded("app_bad_answer", { app: "radarr", detail }) };
  }
  const taken = ofAnother(prefix, "movie", folder, movie.id, library);
  if (taken !== null) return { refused: taken };

  const { id: fileId, bytes } = movie.file;
  return {
    unit: folder,
    videos: [{ path: path.slice(folder.length + 1), fileId, bytes }],
  };
}
