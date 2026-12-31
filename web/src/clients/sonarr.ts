// The calls of Sonarr that freezarr makes. Nothing here deletes a series: that would
// take its entry away, and it stays.

import type { App } from "../config";
import { arr, type ArrOptions, type Import, type QueueItem } from "./arr";

export interface Season {
  number: number;
  monitored: boolean;
  /** The size on disk of its files. */
  bytes: number;
  /** How many episodes have a file. */
  files: number;
  /** When its next monitored episode airs, if Sonarr knows. */
  nextAiring: string | null;
}

export interface Series {
  id: number;
  title: string;
  year: number | null;
  /** Its folder, as Sonarr sees it. */
  path: string;
  tvdbId: number | null;
  tmdbId: number | null;
  imdbId: string | null;
  monitored: boolean;
  /** `continuing`, `ended`… as Sonarr says it. */
  status: string | null;
  seasons: Season[];
}

export interface EpisodeFile {
  id: number;
  season: number;
  /** As Sonarr sees it. */
  path: string;
  bytes: number;
}

export interface Episode {
  id: number;
  season: number;
  episode: number;
  monitored: boolean;
  /** `null` if it has no file. */
  fileId: number | null;
}

/**
 * Whether new episodes of a season may still come: Sonarr has a date for one, or the series goes
 * on and it is its last season. The specials, season 0, are never the last one.
 */
export function airing(series: Series, number: number): boolean {
  const season = series.seasons.find((s) => s.number === number);
  if (season === undefined) return false;
  if (season.nextAiring !== null) return true;
  return (
    series.status === "continuing" &&
    number > 0 &&
    series.seasons.every((s) => s.number <= number)
  );
}

export function sonarr(config: App, options?: ArrOptions) {
  const api = arr("sonarr", config, options);
  const { object, list, text, count, flag, id, name } = api;

  const season = (value: unknown): Season => {
    const {
      seasonNumber,
      monitored,
      statistics = null,
    } = object(value, "series.seasons[]");
    const { sizeOnDisk, episodeFileCount, nextAiring } =
      statistics === null
        ? { sizeOnDisk: 0, episodeFileCount: 0, nextAiring: null }
        : object(statistics, "series.seasons[].statistics");
    return {
      number: count(seasonNumber, "series.seasons[].seasonNumber"),
      monitored: flag(monitored, "series.seasons[].monitored"),
      bytes: count(sizeOnDisk, "series.seasons[].statistics.sizeOnDisk"),
      files: count(
        episodeFileCount,
        "series.seasons[].statistics.episodeFileCount",
      ),
      nextAiring: typeof nextAiring === "string" ? nextAiring : null,
    };
  };

  return {
    async series(): Promise<Series[]> {
      return list(await api.json("GET", "/series"), "series").map((value) => {
        const found = object(value, "series[]");
        return {
          id: count(found["id"], "series[].id"),
          title: text(found["title"], "series[].title"),
          year: id(found["year"], "series[].year"),
          path: text(found["path"], "series[].path"),
          tvdbId: id(found["tvdbId"], "series[].tvdbId"),
          tmdbId: id(found["tmdbId"], "series[].tmdbId"),
          imdbId: name(found["imdbId"], "series[].imdbId"),
          monitored: flag(found["monitored"], "series[].monitored"),
          status: typeof found["status"] === "string" ? found["status"] : null,
          seasons: list(found["seasons"], "series[].seasons").map(season),
        };
      });
    },

    /** Those of every season. */
    async episodeFiles(seriesId: number): Promise<EpisodeFile[]> {
      const found = await api.json("GET", `/episodefile?seriesId=${seriesId}`);
      return list(found, "episodefile").map((value) => {
        const file = object(value, "episodefile[]");
        return {
          id: count(file["id"], "episodefile[].id"),
          season: count(file["seasonNumber"], "episodefile[].seasonNumber"),
          path: text(file["path"], "episodefile[].path"),
          bytes: count(file["size"], "episodefile[].size"),
        };
      });
    },

    async episodes(seriesId: number, seasonNumber: number): Promise<Episode[]> {
      const found = await api.json(
        "GET",
        `/episode?seriesId=${seriesId}&seasonNumber=${seasonNumber}`,
      );
      return list(found, "episode").map((value) => {
        const episode = object(value, "episode[]");
        return {
          id: count(episode["id"], "episode[].id"),
          season: count(episode["seasonNumber"], "episode[].seasonNumber"),
          episode: count(episode["episodeNumber"], "episode[].episodeNumber"),
          monitored: flag(episode["monitored"], "episode[].monitored"),
          fileId: id(episode["episodeFileId"], "episode[].episodeFileId"),
        };
      });
    },

    /** The downloads in progress of the series, of any season. */
    queue: (seriesId: number): Promise<QueueItem[]> =>
      api.queue(`seriesId=${seriesId}`),

    imports: (seriesId: number, seasonNumber: number): Promise<Import[]> =>
      api.imports(
        `/history/series?seriesId=${seriesId}&seasonNumber=${seasonNumber}`,
      ),

    /** Changes those seasons; the rest of the series goes back as it was read. */
    async monitorSeasons(
      seriesId: number,
      seasons: number[],
      monitored: boolean,
    ): Promise<void> {
      const path = `/series/${seriesId}`;
      const found = object(await api.json("GET", path), "series");
      const missing = new Set(seasons);
      const changed = list(found["seasons"], "series.seasons").map((value) => {
        const each = object(value, "series.seasons[]");
        const number = count(
          each["seasonNumber"],
          "series.seasons[].seasonNumber",
        );
        return missing.delete(number) ? { ...each, monitored } : each;
      });
      if (missing.size > 0) throw api.bad("a season is not in the series");
      await api.send("PUT", path, { ...found, seasons: changed });
    },

    async monitorEpisodes(ids: number[], monitored: boolean): Promise<void> {
      if (ids.length === 0) return;
      await api.send("PUT", "/episode/monitor", {
        episodeIds: ids,
        monitored,
      });
    },

    /** One id that is gone makes Sonarr delete none: list them just before. */
    async deleteEpisodeFiles(ids: number[]): Promise<void> {
      // With an empty list Sonarr fails.
      if (ids.length === 0) return;
      await api.send("DELETE", "/episodefile/bulk", { episodeFileIds: ids });
    },

    rescan: (seriesId: number): Promise<void> =>
      api.run({ name: "RescanSeries", seriesId }),
  };
}

export type Sonarr = ReturnType<typeof sonarr>;
