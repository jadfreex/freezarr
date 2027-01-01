// The web's steps of archiving: what a title is in the app, whether something still uses
// it, what its confirmation warns about, and the release of the originals.

import type { Database } from "bun:sqlite";

import type { Import } from "../clients/arr";
import { AppError } from "../clients/http";
import { airing } from "../clients/sonarr";
import { type AppName, type Coded, coded, type WaitReason } from "../codes";
import { addEvent } from "../events";
import type { Ids } from "../generated/Ids";
import type { Monitoring } from "../generated/Monitoring";
import { archiveSelection } from "./confirmation";
import type { Context } from "./context";
import { awaitJellyfin } from "./jellyfin-check";
import { checkSeeding, downloading } from "./seeding";
import {
  clearWait,
  current,
  failJob,
  filesOf,
  invalidate,
  type Job,
  type JobFile,
  type JobUnit,
  LAST_TASK,
  type Media,
  move,
  setFiles,
  unitsOf,
  waitFor,
} from "./store";
import { libraryPath, movieUnit, seasonUnit, type Video } from "./units";

/** A recheck older than this is done again before anything is deleted. */
const RECHECK_GOOD_MS = 10 * 60_000;

/** Whether a check that ended then is still good. Not if the clock was set back since. */
export const recent = (ended: number, now: number): boolean =>
  ended <= now && now - ended <= RECHECK_GOOD_MS;

/** An app that a job needs may have been taken out of the configuration. */
export function need<T>(client: T | null, app: AppName): T {
  if (client === null) throw new AppError(coded("app_missing", { app }));
  return client;
}

export interface Resolved {
  unit: string;
  season: number | null;
  videos: Video[];
  monitoring: Monitoring;
}

export interface Title {
  title: string;
  year: number | null;
  ids: Ids;
  units: Resolved[];
}

/** A title and its units, as the app has them now, or why it cannot be archived. */
export async function resolveTitle(
  { apps, config }: Context,
  media: Media,
  appId: number,
  seasons: number[],
): Promise<Title | { refused: Coded }> {
  const prefix = config.libraryPrefix;
  const gone = { refused: coded("title_missing", { media }) };
  if (media === "movie") {
    const radarr = need(apps.radarr, "radarr");
    const movies = await radarr.movies();
    if (!movies.some((movie) => movie.id === appId)) return gone;
    const movie = await radarr.movie(appId);
    const found = movieUnit(prefix, movie, movies);
    if ("refused" in found) return found;
    const monitoring = { unit: movie.monitored, episodes: [] };
    return {
      title: movie.title,
      year: movie.year,
      ids: { tvdb: null, tmdb: movie.tmdbId, imdb: movie.imdbId },
      units: [{ ...found, season: null, monitoring }],
    };
  }

  const sonarr = need(apps.sonarr, "sonarr");
  const library = await sonarr.series();
  const series = library.find((each) => each.id === appId);
  if (series === undefined) return gone;
  const files = await sonarr.episodeFiles(appId);
  const units: Resolved[] = [];
  for (const season of seasons) {
    const found = seasonUnit(prefix, series, library, files, season);
    if ("refused" in found) return found;
    const episodes = await sonarr.episodes(appId, season);
    const monitoring = {
      unit: series.seasons.find((s) => s.number === season)?.monitored ?? false,
      episodes: episodes.map(({ season, episode, monitored }) => ({
        season,
        episode,
        monitored,
      })),
    };
    units.push({ ...found, season, monitoring });
  }
  const { title, year, tvdbId, tmdbId, imdbId } = series;
  return {
    title,
    year,
    ids: { tvdb: tvdbId, tmdb: tmdbId, imdb: imdbId },
    units,
  };
}

/** Whether something still uses the files, or what deleting them will not free. */
export type Use =
  | { reason: null; warnings: Coded[] }
  | { reason: "download_in_progress" | "seeding"; why: Coded };

/** The bytes of every unit in one warning of each kind. */
function added(warnings: Coded[]): Coded[] {
  const bytes = new Map<"torrent_in_client" | "link_left", number>();
  for (const warning of warnings) {
    if (warning.code !== "torrent_in_client" && warning.code !== "link_left") {
      continue;
    }
    const before = bytes.get(warning.code) ?? 0;
    bytes.set(warning.code, before + warning.data.bytes);
  }
  return [...bytes].map(([code, sum]) => coded(code, { bytes: sum }));
}

export async function inUse(
  { apps, config }: Context,
  job: Job,
  units: JobUnit[],
  files: JobFile[],
): Promise<Use> {
  const appId = job.appId as number;
  const movie = job.media === "movie";
  const seasons = units.flatMap(({ season }) => season ?? []);
  const queue = movie
    ? await need(apps.radarr, "radarr").queue(appId)
    : await need(apps.sonarr, "sonarr").queue(appId);
  if (downloading(queue, movie ? null : seasons)) {
    const why = coded("download_in_progress", {});
    return { reason: "download_in_progress", why };
  }
  const warnings: Coded[] = [];
  for (const { unit, season } of units) {
    const imports: Import[] = movie
      ? await need(apps.radarr, "radarr").imports(appId)
      : await need(apps.sonarr, "sonarr").imports(appId, season as number);
    const own = files.filter((file) => file.unit === unit);
    const looked = {
      prefix: config.libraryPrefix,
      unit,
      files: own,
      imports,
    };
    const found = await checkSeeding(looked, apps.qbittorrent);
    if (found.wait !== null) return { reason: "seeding", why: found.wait };
    warnings.push(...found.warnings);
  }
  return { reason: null, warnings: added(warnings) };
}

/**
 * The job waits. Before the first deletion it goes back to the recheck, where it can still be
 * cancelled and whence nothing is deleted without looking again.
 */
export function block(
  { db, clock }: Context,
  job: Job,
  reason: WaitReason,
  why: Coded | null,
): void {
  db.transaction(() => {
    if (job.state === "releasing" && job.releaseStartedAt === null) {
      move(db, job, "stale", clock.now());
    }
    waitFor(db, job.id, reason, why, clock.now());
  })();
}

/** Looks again at what made a job wait for something that uses its files. */
export async function reassess(ctx: Context, job: Job): Promise<void> {
  const { db, clock } = ctx;
  const use = await inUse(ctx, job, unitsOf(db, job.id), filesOf(db, job.id));
  if (current(db, job) === null) return;
  if (use.reason === null) clearWait(db, job.id, clock.now());
  else waitFor(db, job.id, use.reason, use.why, clock.now());
}

/** `inspecting`: the listing arrived. The videos are those of the app, asked again. */
export async function evaluate(ctx: Context, job: Job): Promise<void> {
  const { db, clock } = ctx;
  const units = unitsOf(db, job.id);
  const files = filesOf(db, job.id);
  const seasons = units.flatMap(({ season }) => season ?? []);
  const found = await resolveTitle(
    ctx,
    job.media,
    job.appId as number,
    seasons,
  );
  const use = "refused" in found ? null : await inUse(ctx, job, units, files);
  const at = current(db, job);
  if (at === null) return;
  if ("refused" in found) return failJob(db, at, found.refused, clock.now());

  const missing: string[] = [];
  const videos = new Map<JobFile, number>();
  for (const { unit, season } of units) {
    const now = found.units.find((r) => r.season === season) as Resolved;
    if (now.unit !== unit) {
      const why = coded("folder_moved", { library: now.unit, copy: unit });
      return failJob(db, at, why, clock.now());
    }
    for (const video of now.videos) {
      const file = files.find(
        (f) =>
          f.unit === unit && f.path === video.path && f.size === video.bytes,
      );
      if (file === undefined) missing.push(`${unit}/${video.path}`);
      else videos.set(file, video.fileId);
    }
  }
  // Videos are deleted only through their app, which rests on knowing every
  // one: one that is not listed would go unnoticed.
  if (missing.length > 0) {
    const why = coded("videos_not_listed", { files: missing });
    return failJob(db, at, why, clock.now());
  }
  db.transaction(() => {
    if (use !== null && use.reason !== null) {
      // To be listed again: it may change while it waits.
      setFiles(db, at.id, []);
      waitFor(db, at.id, use.reason, use.why, clock.now());
      return;
    }
    setFiles(
      db,
      at.id,
      files.map((file) => ({
        ...file,
        tracked: videos.has(file),
        appFileId: videos.get(file) ?? null,
      })),
    );
    move(db, at, "inspected", clock.now());
  })();
}

/** 1 if Jellyfin shows any of the videos, 0 if none, `null` if it did not say. */
async function jellyfinShows(
  { apps, config }: Context,
  files: JobFile[],
): Promise<number | null> {
  if (apps.jellyfin === null || config.jellyfin === null) return null;
  const { prefix } = config.jellyfin;
  try {
    const paths = new Set(await apps.jellyfin.paths());
    const shown = files.some(
      (f) => f.tracked && paths.has(`${prefix}/${f.unit}/${f.path}`),
    );
    return shown ? 1 : 0;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return null;
  }
}

/**
 * What the confirmation says of the seasons of a series: how many episodes have a file, and which
 * seasons may still get new ones.
 */
async function ofSeasons(
  { apps, db }: Context,
  job: Job,
): Promise<{ episodes: number; airing: number[] } | null> {
  if (job.media !== "series") return null;
  const sonarr = need(apps.sonarr, "sonarr");
  const series = (await sonarr.series()).find((s) => s.id === job.appId);
  let episodes = 0;
  const onAir: number[] = [];
  for (const { season } of unitsOf(db, job.id)) {
    const number = season as number;
    const found = await sonarr.episodes(job.appId as number, number);
    episodes += found.filter((e) => e.fileId !== null).length;
    if (series !== undefined && airing(series, number)) onAir.push(number);
  }
  return { episodes, airing: onAir };
}

/** `copying`, with the copy made: asks for the confirmation. */
export async function askArchive(ctx: Context, job: Job): Promise<void> {
  const { db, clock } = ctx;
  const files = filesOf(db, job.id);
  const use = await inUse(ctx, job, unitsOf(db, job.id), files);
  const seen = await jellyfinShows(ctx, files);
  const seasons = await ofSeasons(ctx, job);
  const at = current(db, job);
  if (at === null) return;
  // Whatever it says, the release looks again.
  const warnings = use.reason === null ? use.warnings : [use.why];
  if (seen === 0) warnings.push(coded("jellyfin_not_shown", {}));
  db.transaction(() => {
    db.query(
      "UPDATE jobs SET selection_hash = ?, jellyfin_seen = ? WHERE id = ?",
    ).run(archiveSelection(files), seen, at.id);
    move(db, at, "copied", clock.now());
    const asked = coded(
      "asked",
      seasons === null ? {} : { episodes: seasons.episodes },
    );
    if (seasons !== null && seasons.airing.length > 0) {
      warnings.push(coded("season_airing", { seasons: seasons.airing }));
    }
    for (const event of [asked, ...warnings]) {
      addEvent(db, at.id, clock.now(), event);
    }
  })();
}

/** When the recheck of the originals last ended well, or 0. */
function recheckedAt(db: Database, job: number): number {
  const found = db
    .query(
      `SELECT updated_at FROM tasks WHERE job_id = ? AND kind = 'recheck_source'
         AND result IS NOT NULL AND json_extract(result, '$.status') = 'ok'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(job) as { updated_at: number } | null;
  return found?.updated_at ?? 0;
}

/** The video files that the app has now: of the movie, or of the whole series. */
export async function appFiles(
  { apps }: Context,
  media: Media,
  appId: number,
): Promise<
  { id: number; path: string; bytes: number; season: number | null }[]
> {
  if (media === "movie") {
    const { file } = await need(apps.radarr, "radarr").movie(appId);
    return file === null ? [] : [{ ...file, season: null }];
  }
  return need(apps.sonarr, "sonarr").episodeFiles(appId);
}

/** The same ids, paths and sizes that were copied and confirmed. */
function sameVideos(
  now: Resolved[],
  units: JobUnit[],
  files: JobFile[],
): boolean {
  return units.every(({ unit, season }) => {
    const found = now.find((r) => r.season === season);
    const recorded = files.filter((f) => f.unit === unit && f.tracked);
    return (
      found?.unit === unit &&
      found.videos.length === recorded.length &&
      found.videos.every((video) =>
        recorded.some(
          (f) =>
            f.appFileId === video.fileId &&
            f.path === video.path &&
            f.size === video.bytes,
        ),
      )
    );
  });
}

/** `releasing`. Every step can be done again: after a restart it goes on where it was. */
export async function release(ctx: Context, job: Job): Promise<void> {
  const { db, clock, apps, config } = ctx;
  const prefix = config.libraryPrefix;
  const appId = job.appId as number;
  const units = unitsOf(db, job.id);
  const files = filesOf(db, job.id);
  const seasons = units.flatMap(({ season }) => season ?? []);

  // 1. Again, whether something still uses the files.
  const use = await inUse(ctx, job, units, files);
  let at = current(db, job);
  if (at === null) return;
  if (use.reason !== null) return block(ctx, at, use.reason, use.why);

  if (at.releaseStartedAt === null) {
    if (!recent(recheckedAt(db, at.id), clock.now())) {
      move(db, at, "stale", clock.now());
      return;
    }
    // What is about to be deleted is what was confirmed.
    if (at.confirmedHash !== archiveSelection(files)) {
      return invalidate(db, at, null, clock.now());
    }
    // 2. The app has the files that were copied.
    const found = await resolveTitle(ctx, at.media, appId, seasons);
    at = current(db, job);
    if (at === null) return;
    if ("refused" in found || !sameVideos(found.units, units, files)) {
      const detail = "the app does not have the files as they were copied";
      return invalidate(db, at, detail, clock.now());
    }
    // 3. Before the first deletion, with the monitoring as it is now. Only once: what is
    // there afterwards has been changed by this job.
    db.transaction(() => {
      for (const { unit, season, monitoring } of found.units) {
        db.query(
          "UPDATE job_units SET season = ?, monitoring = ? WHERE job_id = ? AND unit = ?",
        ).run(season, JSON.stringify(monitoring), job.id, unit);
      }
      db.query(
        `UPDATE jobs SET release_started_at = ?, updated_at = ?, last_task = ${LAST_TASK}
         WHERE id = ?`,
      ).run(clock.now(), clock.now(), job.id);
    })();
  }

  // 4. Not monitored any more, so that nothing is downloaded again.
  if (job.media === "movie") {
    await need(apps.radarr, "radarr").monitor([appId], false);
  } else {
    await need(apps.sonarr, "sonarr").monitorSeasons(appId, seasons, false);
  }

  // 5. Through the app, and only the files that were registered and are still those.
  const videos = files.filter((f) => f.tracked);
  const place = (path: string) => libraryPath(prefix, path) ?? path;
  const mine = (await appFiles(ctx, job.media, appId)).filter((found) =>
    videos.some(
      (v) =>
        v.appFileId === found.id &&
        v.size === found.bytes &&
        `${v.unit}/${v.path}` === place(found.path),
    ),
  );
  if (job.media === "movie") {
    for (const file of mine) {
      await need(apps.radarr, "radarr").deleteMovieFile(file.id);
    }
  } else {
    const ids = mine.map((file) => file.id);
    await need(apps.sonarr, "sonarr").deleteEpisodeFiles(ids);
  }

  // 6. None of them is left, under its id or its name.
  const left = (await appFiles(ctx, job.media, appId)).filter((found) =>
    videos.some(
      (v) =>
        v.appFileId === found.id || `${v.unit}/${v.path}` === place(found.path),
    ),
  );
  at = current(db, job);
  if (at === null) return;
  if (left.length > 0) {
    const why = coded("release_left", {
      files: left.map((file) => place(file.path)),
    });
    return failJob(db, at, why, clock.now());
  }
  move(db, at, "released", clock.now());
}

/** `checking_library`, the last step: Jellyfin no longer shows what was archived. */
export async function finishArchive(ctx: Context, job: Job): Promise<void> {
  const { db, clock, apps, config } = ctx;
  const files = filesOf(db, job.id);
  let warning: Coded | null = null;
  if (apps.jellyfin !== null && config.jellyfin !== null) {
    // If it did not show it before, there is nothing to wait for.
    if (job.jellyfinSeen === 0) {
      warning = coded("jellyfin_not_shown", {});
    } else {
      const units = unitsOf(db, job.id).map(({ unit }) => ({
        unit,
        videos: files
          .filter((f) => f.unit === unit && f.tracked)
          .map((f) => f.path),
      }));
      warning = await awaitJellyfin(
        apps.jellyfin,
        config.jellyfin.prefix,
        { kind: "removed", units },
        clock,
      );
    }
  }
  const at = current(db, job);
  if (at === null) return;
  db.transaction(() => {
    if (warning !== null) addEvent(db, at.id, clock.now(), warning);
    move(db, at, "checked", clock.now());
  })();
}
