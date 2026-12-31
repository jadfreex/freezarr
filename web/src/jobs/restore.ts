// The web's steps of bringing a copy back, and of asking before a copy is deleted: after
// a restore, or to discard the copy of an archive that was given up.

import { type Coded, coded } from "../codes";
import { addEvent } from "../events";
import type { Ids } from "../generated/Ids";
import type { Manifest } from "../generated/Manifest";
import type { Monitoring } from "../generated/Monitoring";
import { asCopied, deleteSelection, deletions, videosOf } from "./confirmation";
import type { Context } from "./context";
import { awaitJellyfin } from "./jellyfin-check";
import { appFiles, need } from "./release";
import {
  copyOf,
  current,
  deletionAsked,
  failJob,
  filesOf,
  type Job,
  type JobFile,
  type Listing,
  listingOf,
  type Media,
  move,
  setFiles,
  tasksOf,
  unitsOf,
} from "./store";
import { libraryPath } from "./units";

export interface Known {
  appId: number;
  title: string;
  year: number | null;
  ids: Ids;
}

export const mediaOf = (copy: Manifest): Media =>
  copy.kind === "movie" ? "movie" : "series";

/**
 * The title of those copies in the app: by its ids or, for a copy made by hand, which has none,
 * by its folder. Each copy has to be where the folder of the title is now.
 */
export async function findTitle(
  { apps, config }: Context,
  copies: Manifest[],
): Promise<Known | { refused: Coded }> {
  const [first] = copies as [Manifest, ...Manifest[]];
  const media = mediaOf(first);
  const { ids, unit } = first;
  const folder = (path: string) => libraryPath(config.libraryPrefix, path);
  const bare = ids.tvdb === null && ids.tmdb === null && ids.imdb === null;
  const same = (mine: number | string | null, theirs: unknown) =>
    mine !== null && mine === theirs;
  const gone = { refused: coded("title_missing", { media }) };
  const moved = (path: string, copy: string) => ({
    refused: coded("folder_moved", { library: folder(path) ?? path, copy }),
  });

  if (media === "movie") {
    const movies = await need(apps.radarr, "radarr").movies();
    const movie = movies.find((m) =>
      bare
        ? folder(m.path) === unit
        : same(ids.tmdb, m.tmdbId) || same(ids.imdb, m.imdbId),
    );
    if (movie === undefined) return gone;
    const elsewhere = copies.find((copy) => folder(movie.path) !== copy.unit);
    if (elsewhere !== undefined) return moved(movie.path, elsewhere.unit);
    const { id: appId, title, year, tmdbId: tmdb, imdbId: imdb } = movie;
    return { appId, title, year, ids: { tvdb: null, tmdb, imdb } };
  }

  const series = (await need(apps.sonarr, "sonarr").series()).find((s) =>
    bare
      ? unit.startsWith(`${folder(s.path)}/`)
      : same(ids.tvdb, s.tvdbId) ||
        same(ids.tmdb, s.tmdbId) ||
        same(ids.imdb, s.imdbId),
  );
  if (series === undefined) return gone;
  const root = `${folder(series.path)}/`;
  const elsewhere = copies.find((copy) => !copy.unit.startsWith(root));
  if (elsewhere !== undefined) return moved(series.path, elsewhere.unit);
  const { id: appId, title, year, tvdbId, tmdbId, imdbId } = series;
  return {
    appId,
    title,
    year,
    ids: { tvdb: tvdbId, tmdb: tmdbId, imdb: imdbId },
  };
}

/** The videos of the app, relative to the media folder. */
async function appVideos(ctx: Context, media: Media, appId: number) {
  const { libraryPrefix } = ctx.config;
  return (await appFiles(ctx, media, appId)).map(
    ({ id, path, bytes, season }) => ({
      id,
      path: libraryPath(libraryPrefix, path) ?? path,
      bytes,
      season,
    }),
  );
}

/**
 * Whether those copies can be brought back: their title is in the app, and it has no other
 * videos of them, as after downloading them again. Those that are the same are from an earlier
 * attempt.
 */
export async function restorable(
  ctx: Context,
  copies: Manifest[],
): Promise<Known | { refused: Coded }> {
  const known = await findTitle(ctx, copies);
  if ("refused" in known) return known;
  const media = mediaOf(copies[0] as Manifest);
  const seasons = new Set(copies.map((copy) => copy.season));
  const others = (await appVideos(ctx, media, known.appId))
    .filter(
      (video) =>
        media === "movie" ||
        (video.season !== null && seasons.has(video.season)) ||
        copies.some((copy) => video.path.startsWith(`${copy.unit}/`)),
    )
    .filter(
      (video) =>
        !copies.some((copy) =>
          copy.files.some(
            (f) =>
              `${copy.unit}/${f.path}` === video.path && f.size === video.bytes,
          ),
        ),
    );
  if (others.length === 0) return known;
  const files = others.map((video) => video.path);
  return { refused: coded("other_videos", { files }) };
}

/** `queued`. One that already brought its files back only has to ask again. */
export async function startRestore(ctx: Context, job: Job): Promise<void> {
  const { db, clock } = ctx;
  const asked = tasksOf(db, job.id).some(({ payload }) =>
    ["list_archives", "inspect", "delete_archive"].includes(payload.kind),
  );
  if (asked) {
    move(db, job, "relist", clock.now());
    return;
  }
  const copies: Manifest[] = [];
  for (const { unit } of unitsOf(db, job.id)) {
    const copy = copyOf(db, unit);
    if (copy === null) {
      const why = coded("not_archived", { unit });
      return failJob(db, job, why, clock.now());
    }
    copies.push(copy);
  }
  const found = await restorable(ctx, copies);
  const at = current(db, job);
  if (at === null) return;
  if ("refused" in found) return failJob(db, at, found.refused, clock.now());
  db.transaction(() => {
    db.query("UPDATE jobs SET app_id = ? WHERE id = ?").run(found.appId, at.id);
    move(db, at, "start", clock.now());
  })();
}

/** The season first, which monitors every episode, and then each episode as it was. */
async function monitorSeason(
  ctx: Context,
  appId: number,
  season: number,
  monitoring: Monitoring,
): Promise<void> {
  const sonarr = need(ctx.apps.sonarr, "sonarr");
  await sonarr.monitorSeasons(appId, [season], monitoring.unit);
  const episodes = await sonarr.episodes(appId, season);
  for (const monitored of [true, false]) {
    const ids = episodes
      .filter((episode) =>
        monitoring.episodes.some(
          (m) =>
            m.season === episode.season &&
            m.episode === episode.episode &&
            m.monitored === monitored,
        ),
      )
      .map((episode) => episode.id);
    await sonarr.monitorEpisodes(ids, monitored);
  }
}

/** `importing`: the app recognizes what came back, and watches it as before. */
export async function importStep(ctx: Context, job: Job): Promise<void> {
  const { db, clock, apps } = ctx;
  const appId = job.appId as number;
  if (job.media === "movie") await need(apps.radarr, "radarr").rescan(appId);
  else await need(apps.sonarr, "sonarr").rescan(appId);

  const videos = await appVideos(ctx, job.media, appId);
  const missing = filesOf(db, job.id)
    .filter((f) => f.tracked)
    .filter(
      (f) =>
        !videos.some(
          (v) => v.path === `${f.unit}/${f.path}` && v.bytes === f.size,
        ),
    )
    .map((f) => `${f.unit}/${f.path}`);
  let at = current(db, job);
  if (at === null) return;
  if (missing.length > 0) {
    const why = coded("not_recognized", { files: missing });
    return failJob(db, at, why, clock.now());
  }
  for (const { unit, season, monitoring } of unitsOf(db, job.id)) {
    // It may have been cancelled meanwhile.
    if (current(db, job) === null) return;
    const number = season ?? monitoring?.episodes[0]?.season;
    if (monitoring !== null && job.media === "movie") {
      await need(apps.radarr, "radarr").monitor([appId], monitoring.unit);
    } else if (monitoring !== null && number !== undefined) {
      await monitorSeason(ctx, appId, number, monitoring);
    } else {
      addEvent(db, job.id, clock.now(), coded("monitoring_unknown", { unit }));
    }
  }
  at = current(db, job);
  if (at !== null) move(db, at, "imported", clock.now());
}

/** Waits for Jellyfin to show the videos that came back. */
function jellyfinHas(
  { apps, config, clock }: Context,
  copies: Manifest[],
): Promise<Coded | null> {
  if (apps.jellyfin === null || config.jellyfin === null) {
    return Promise.resolve(null);
  }
  const units = copies.map((copy) => ({
    unit: copy.unit,
    videos: copy.files.filter((f) => f.tracked).map((f) => f.path),
  }));
  const change = { kind: "added" as const, units };
  return awaitJellyfin(apps.jellyfin, config.jellyfin.prefix, change, clock);
}

/**
 * The episodes that the confirmation says, as Sonarr counts them: those of its files that
 * are in a copy that is going to be deleted and are still as copied. A file with two counts two.
 */
async function episodesOf(
  { apps }: Context,
  appId: number,
  videos: Awaited<ReturnType<typeof appVideos>>,
  copies: Manifest[],
  files: JobFile[],
): Promise<number> {
  const copied = videos.filter((video) =>
    copies.some((copy) =>
      copy.files.some(
        (record) =>
          video.path === `${copy.unit}/${record.path}` &&
          files.some((f) => f.unit === copy.unit && asCopied(f, record)),
      ),
    ),
  );
  const ids = new Set<number | null>(copied.map((video) => video.id));
  let count = 0;
  for (const season of new Set(copied.map((video) => video.season as number))) {
    const found = await need(apps.sonarr, "sonarr").episodes(appId, season);
    count += found.filter((e) => ids.has(e.fileId)).length;
  }
  return count;
}

/**
 * Once the disk and the library have been read: asks before a copy is deleted, if every video is
 * back and recognized, as far as the web can tell. The worker checks it again.
 */
export async function askDelete(ctx: Context, job: Job): Promise<void> {
  const { db, clock } = ctx;
  const listing = listingOf(db, job.id) as Listing;
  const sent = tasksOf(db, job.id).filter(
    (task) => task.payload.kind === "delete_archive",
  );
  const copies: Manifest[] = [];
  for (const { unit } of unitsOf(db, job.id)) {
    const copy = listing.manifests.find((m) => m.unit === unit);
    const bad = listing.unreadable.find((u) => u.unit === unit);
    if (copy !== undefined) {
      copies.push(copy);
    } else if (bad !== undefined) {
      const why = coded("copy_unreadable", { unit, detail: bad.reason });
      return failJob(db, job, why, clock.now());
    } else if (sent.length === 0) {
      return failJob(db, job, coded("copy_missing", { unit }), clock.now());
    }
  }
  // A deletion that was cut already took them all.
  if (copies.length === 0) {
    move(db, job, "gone", clock.now());
    return;
  }

  const files = filesOf(db, job.id);
  // Before asking: a copy with the deletion of its original started may have the only one
  // of what the library lacks. Once a deletion of the unit was asked for, by this job or an
  // earlier one, the worker says: a cut one may have taken the file from the disk already.
  const missing = copies
    .filter(
      (copy) =>
        copy.status === "verified" &&
        copy.release_started &&
        !deletionAsked(db, copy.unit),
    )
    .flatMap(({ unit, files: recorded }) =>
      recorded
        .filter((r) => !files.some((f) => f.unit === unit && f.path === r.path))
        .map((r) => `${unit}/${r.path}`),
    );
  if (missing.length > 0) {
    const why = coded("only_copy", { files: missing });
    return failJob(db, job, why, clock.now());
  }

  const videos = await appVideos(ctx, job.media, job.appId as number);
  const known = new Set<JobFile>();
  const unknown: string[] = [];
  const lost: string[] = [];
  let released = false;
  let alone = false;
  for (const copy of copies) {
    const { unit } = copy;
    const own = files.filter((f) => f.unit === unit);
    const mine = own.filter((f) =>
      videos.some((v) => v.path === `${unit}/${f.path}` && v.bytes === f.size),
    );
    for (const file of mine) known.add(file);
    const tracked = new Set(mine.map((f) => f.path));
    const gone: string[] = [];
    for (const record of videosOf(copy, tracked)) {
      const there = own.some((f) => asCopied(f, record));
      if (!there) gone.push(`${unit}/${record.path}`);
      // The app has recognized it.
      else if (record.tracked && !tracked.has(record.path)) {
        unknown.push(`${unit}/${record.path}`);
      }
    }
    if (gone.length === 0) continue;
    lost.push(...gone);
    released ||= copy.release_started;
    // What the app has that is not of the copy is the other version.
    const other = mine.filter((f) => !copy.files.some((r) => asCopied(f, r)));
    alone ||=
      other.length === 0 ||
      (copy.kind === "movie" && other.length < gone.length);
  }
  const warning =
    job.state === "checking_library" ? await jellyfinHas(ctx, copies) : null;
  const episodes =
    job.media === "series"
      ? await episodesOf(ctx, job.appId as number, videos, copies, files)
      : null;
  const at = current(db, job);
  if (at === null) return;
  const refuse = (why: Coded) => failJob(db, at, why, clock.now());
  if (unknown.length > 0) {
    return refuse(coded("not_recognized", { files: unknown }));
  }
  // Only a discard may lose a video, and never once the deletion of the original started.
  if (lost.length > 0 && (at.kind === "restore" || released)) {
    return refuse(coded("videos_changed", { files: lost }));
  }
  if (lost.length > 0 && alone) {
    return refuse(coded("no_other_version", { files: lost }));
  }

  db.transaction(() => {
    setFiles(
      db,
      at.id,
      files.map((file) => ({ ...file, tracked: known.has(file) })),
    );
    const hash = deleteSelection(deletions(db, at));
    // The worker refused this very list: to ask for it again would go round for ever.
    const last = sent.at(-1)?.result;
    if (at.confirmedHash === hash && last?.status === "failed") {
      const data = { error: last.code, detail: last.message };
      refuse(coded("worker_failed", data));
      return;
    }
    db.query("UPDATE jobs SET selection_hash = ? WHERE id = ?").run(
      hash,
      at.id,
    );
    move(db, at, "listed", clock.now());
    const asked = episodes === null ? {} : { episodes };
    addEvent(db, at.id, clock.now(), coded("asked", asked));
    if (warning !== null) addEvent(db, at.id, clock.now(), warning);
  })();
}
