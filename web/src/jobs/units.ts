// Which folder of the library a movie or a season is, and why one is refused. The
// whole folder is what gets copied and then cleaned, so a doubtful one is refused.

import type { Movie } from "../clients/radarr";
import type { EpisodeFile } from "../clients/sonarr";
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

/** `files` are those of every season of the series. */
export function seasonUnit(
  prefix: string,
  seriesPath: string,
  files: EpisodeFile[],
  season: number,
): Found {
  const own = files.filter((file) => file.season === season);
  if (own.length === 0) return { refused: coded("no_files", {}) };
  const series = libraryPath(prefix, seriesPath);
  if (series === null) return outside(seriesPath);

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
  if (!folder.startsWith(`${series}/`)) {
    return { refused: coded("season_in_series_folder", { folder }) };
  }
  // All that is under the folder goes with the season.
  const shared = files.some(
    (file) =>
      file.season !== season &&
      libraryPath(prefix, file.path)?.startsWith(`${folder}/`),
  );
  if (shared) return { refused: coded("season_folder_shared", { folder }) };

  return {
    unit: folder,
    videos: located.map(({ file, path }) => ({
      path: path.slice(folder.length + 1),
      fileId: file.id,
      bytes: file.bytes,
    })),
  };
}

/** `library` is every movie of Radarr. */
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

  // Compared as Radarr says them: another movie may even be at the media folder.
  const own = `${prefix}/${folder}`;
  for (const other of library) {
    const theirs = other.path.replace(/\/+$/, "");
    if (other.id !== movie.id && `${own}/`.startsWith(`${theirs}/`)) {
      const data = { folder, other: theirs };
      return { refused: coded("movie_in_another_folder", data) };
    }
  }

  const { id: fileId, bytes } = movie.file;
  return {
    unit: folder,
    videos: [{ path: path.slice(folder.length + 1), fileId, bytes }],
  };
}
