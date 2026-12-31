// The calls of Radarr that freezarr makes. Nothing here deletes a movie: that would
// take its entry away, and it stays.

import type { App } from "../config";
import { arr, type ArrOptions, type Import, type QueueItem } from "./arr";

export interface MovieFile {
  id: number;
  /** As Radarr sees it. */
  path: string;
  bytes: number;
}

export interface Movie {
  id: number;
  title: string;
  year: number | null;
  /** Its folder, as Radarr sees it. */
  path: string;
  tmdbId: number | null;
  imdbId: string | null;
  monitored: boolean;
  hasFile: boolean;
  /** The size on disk. */
  bytes: number;
  file: MovieFile | null;
}

export function radarr(config: App, options?: ArrOptions) {
  const api = arr("radarr", config, options);
  const { object, list, text, count, flag, id, name } = api;

  const movieFile = (value: unknown): MovieFile | null => {
    if (value === undefined || value === null) return null;
    const file = object(value, "movie.movieFile");
    return {
      id: count(file["id"], "movie.movieFile.id"),
      path: text(file["path"], "movie.movieFile.path"),
      bytes: count(file["size"], "movie.movieFile.size"),
    };
  };

  const movie = (value: unknown): Movie => {
    const found = object(value, "movie");
    const file = movieFile(found["movieFile"]);
    return {
      id: count(found["id"], "movie.id"),
      title: text(found["title"], "movie.title"),
      year: id(found["year"], "movie.year"),
      path: text(found["path"], "movie.path"),
      tmdbId: id(found["tmdbId"], "movie.tmdbId"),
      imdbId: name(found["imdbId"], "movie.imdbId"),
      monitored: flag(found["monitored"], "movie.monitored"),
      hasFile: flag(found["hasFile"] ?? file !== null, "movie.hasFile"),
      bytes: count(found["sizeOnDisk"] ?? 0, "movie.sizeOnDisk"),
      file,
    };
  };

  return {
    async movies(): Promise<Movie[]> {
      return list(await api.json("GET", "/movie"), "movies").map(movie);
    },

    async movie(movieId: number): Promise<Movie> {
      return movie(await api.json("GET", `/movie/${movieId}`));
    },

    /** The downloads in progress of the movie. */
    queue: (movieId: number): Promise<QueueItem[]> =>
      api.queue(`movieId=${movieId}`),

    imports: (movieId: number): Promise<Import[]> =>
      api.imports(`/history/movie?movieId=${movieId}`),

    async monitor(movieIds: number[], monitored: boolean): Promise<void> {
      if (movieIds.length === 0) return;
      // The fields that are not sent stay as they are.
      await api.send("PUT", "/movie/editor", { movieIds, monitored });
    },

    async deleteMovieFile(fileId: number): Promise<void> {
      await api.send("DELETE", `/moviefile/${fileId}`);
    },

    rescan: (movieId: number): Promise<void> =>
      api.run({ name: "RescanMovie", movieId }),
  };
}

export type Radarr = ReturnType<typeof radarr>;
