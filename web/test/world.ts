// A made-up house for the end-to-end tests of the jobs: a library with its apps, served on this
// machine only, and a disk with a worker that does with both what the real one does, as far as
// the web can tell. Every title, path and id is invented.

import { createHash } from "node:crypto";

import type { AppName } from "../src/codes";
import type { FileInfo } from "../src/generated/FileInfo";
import type { Manifest } from "../src/generated/Manifest";
import type { Output } from "../src/generated/Output";
import type { SourceUnit } from "../src/generated/SourceUnit";
import type { Task } from "../src/generated/Task";
import type { TaskResult } from "../src/generated/TaskResult";

export const PREFIX = "/data/media";
export const BOT = "123:made-up";

export interface LibraryFile {
  size: number;
  mtime_ns: string;
  ino: string;
  nlink: number;
  content: string;
}

/** The files of the library by path: in memory, or a folder that a real agent serves. */
export interface Shelf extends Iterable<[string, LibraryFile]> {
  get(path: string): LibraryFile | undefined;
  set(path: string, file: LibraryFile): unknown;
  has(path: string): boolean;
  delete(path: string): unknown;
  keys(): Iterable<string>;
}

export interface Copy {
  manifest: Manifest;
  /** By path in the unit. */
  files: Map<string, string>;
}

interface AppFile {
  id: number;
  /** Relative to the media folder. */
  path: string;
}

export interface FakeMovie {
  id: number;
  title: string;
  year: number;
  folder: string;
  tmdbId: number;
  imdbId: string;
  monitored: boolean;
  file: AppFile | null;
}

export interface FakeSeries {
  id: number;
  title: string;
  year: number;
  folder: string;
  tvdbId: number;
  seasons: { number: number; monitored: boolean; nextAiring?: string }[];
  status?: string;
  episodes: {
    id: number;
    season: number;
    episode: number;
    monitored: boolean;
  }[];
  files: (AppFile & { season: number })[];
}

export const sha = (content: string): string =>
  createHash("sha256").update(content).digest("hex");

const isVideo = (path: string) => /\.(mkv|m2ts)$/.test(path);

/** Whether the name of a file says it holds that episode, as `S01E01E02.mkv` holds two. */
function holds(path: string, season: number, episode: number): boolean {
  const found = /S(\d+)((?:E\d+)+)[^/]*$/.exec(path);
  const numbers = found?.[2]?.split("E").slice(1).map(Number) ?? [];
  return Number(found?.[1]) === season && numbers.includes(episode);
}

export class World {
  now = 1_000_000_000_000;
  constructor(readonly library: Shelf = new Map<string, LibraryFile>()) {}
  disk = new Map<string, Copy>();
  unreadable: { unit: string; reason: string }[] = [];
  movies: FakeMovie[] = [];
  series: FakeSeries[] = [];
  queue: {
    app: "sonarr" | "radarr";
    id: number;
    season: number | null;
  }[] = [];
  history: {
    app: "sonarr" | "radarr";
    id: number;
    season: number | null;
    path: string;
    downloadId: string | null;
    at: number;
  }[] = [];
  torrents = new Map<string, string>();
  /** The notices. */
  sent: string[] = [];
  /** Each request to an app, as `radarr DELETE /moviefile/3`. */
  requests: string[] = [];
  /** A status to answer with, in place of the app. */
  fault: (app: AppName, request: string) => number | undefined = () =>
    undefined;
  /** Called just before an app deletes something. */
  deleting: () => void = () => {};
  /** Whether Radarr and Sonarr do delete what they are asked to. */
  deletes = true;
  jellyfinRoot = PREFIX;
  private last = 100;

  next(): number {
    return ++this.last;
  }

  write(path: string, content: string, size = content.length): LibraryFile {
    const file = {
      size,
      mtime_ns: String(this.next() * 1000),
      ino: String(this.next()),
      nlink: 1,
      content,
    };
    this.library.set(path, file);
    return file;
  }

  /** The files under a folder, by name. */
  under(folder: string): [string, LibraryFile][] {
    return [...this.library]
      .filter(([path]) => path.startsWith(`${folder}/`))
      .sort(([a], [b]) => a.localeCompare(b));
  }

  /** A movie with its video and a subtitle, imported from a torrent. */
  addMovie(name = "Invented Movie (2003)", tmdbId = 2222): FakeMovie {
    const folder = `movies/${name}`;
    const video = `${folder}/${name}.mkv`;
    this.write(video, `video of ${name}`, 8_000_000_000);
    this.write(`${folder}/${name}.es.srt`, `words of ${name}`, 4000);
    const movie = {
      id: this.next(),
      title: name.replace(/ \(\d+\)$/, ""),
      year: 2003,
      folder,
      tmdbId,
      imdbId: `tt${tmdbId}`,
      monitored: true,
      file: { id: this.next(), path: video },
    };
    this.movies.push(movie);
    return movie;
  }

  /** A series with two seasons of two episodes, one of them not monitored. */
  addSeries(name = "Example Show (2001)"): FakeSeries {
    const folder = `tv/${name}`;
    const series: FakeSeries = {
      id: this.next(),
      title: name.replace(/ \(\d+\)$/, ""),
      year: 2001,
      folder,
      tvdbId: 1111,
      seasons: [1, 2].map((number) => ({ number, monitored: true })),
      episodes: [],
      files: [],
    };
    for (const season of [1, 2]) {
      for (const episode of [1, 2]) {
        const path = `${folder}/Season 0${season}/S0${season}E0${episode}.mkv`;
        this.write(path, `episode ${season}x${episode}`, 2_000_000_000);
        series.files.push({ id: this.next(), path, season });
        series.episodes.push({
          id: this.next(),
          season,
          episode,
          monitored: episode === 1,
        });
      }
      this.write(`${folder}/Season 0${season}/S0${season}E01.es.srt`, "words");
    }
    this.series.push(series);
    return series;
  }

  /** The app looks at the folder of a title again. */
  rescan(app: "sonarr" | "radarr", id: number): void {
    if (app === "radarr") {
      const movie = this.movies.find((m) => m.id === id) as FakeMovie;
      if (movie.file !== null && this.library.has(movie.file.path)) return;
      const video = this.under(movie.folder).find(([path]) => isVideo(path));
      movie.file =
        video === undefined ? null : { id: this.next(), path: video[0] };
      return;
    }
    const series = this.series.find((s) => s.id === id) as FakeSeries;
    series.files = series.files.filter((f) => this.library.has(f.path));
    for (const [path] of this.under(series.folder)) {
      if (!isVideo(path) || series.files.some((f) => f.path === path)) continue;
      const season = Number(/Season (\d+)\//.exec(path)?.[1] ?? 0);
      series.files.push({ id: this.next(), path, season });
    }
  }

  private full = (path: string) => `${PREFIX}/${path}`;
  private sizeOf = (path: string) => this.library.get(path)?.size ?? 0;

  private movieJson(movie: FakeMovie) {
    const { file, folder, ...rest } = movie;
    return {
      ...rest,
      path: this.full(folder),
      hasFile: file !== null,
      sizeOnDisk: file === null ? 0 : this.sizeOf(file.path),
      ...(file !== null && {
        movieFile: {
          id: file.id,
          path: this.full(file.path),
          size: this.sizeOf(file.path),
        },
      }),
    };
  }

  private seriesJson(series: FakeSeries) {
    const { id, title, year, folder, tvdbId } = series;
    return {
      id,
      title,
      year,
      path: this.full(folder),
      tvdbId,
      monitored: true,
      ...(series.status !== undefined && { status: series.status }),
      seasons: series.seasons.map(({ number, monitored, nextAiring }) => ({
        seasonNumber: number,
        monitored,
        statistics: {
          sizeOnDisk: series.files
            .filter((f) => f.season === number)
            .reduce((sum, f) => sum + this.sizeOf(f.path), 0),
          episodeFileCount: series.files.filter((f) => f.season === number)
            .length,
          ...(nextAiring !== undefined && { nextAiring }),
        },
      })),
    };
  }

  /** What an app answers, or a status if it has no such thing. */
  answer(app: AppName, method: string, url: URL, body: unknown): unknown {
    const path = url.pathname;
    const id = (name: string) => Number(url.searchParams.get(name));
    if (app === "telegram") {
      this.sent.push((body as { text: string }).text);
      return { ok: true };
    }
    if (app === "qbittorrent") {
      const hashes = url.searchParams.get("hashes")?.split("|") ?? [];
      return hashes.flatMap((hash) => {
        const state = this.torrents.get(hash);
        return state === undefined ? [] : [{ hash, state }];
      });
    }
    if (app === "jellyfin") {
      if (method === "POST") return {};
      const videos = [...this.library.keys()].filter(isVideo);
      return {
        Items: videos.map((p) => ({ Path: `${this.jellyfinRoot}/${p}` })),
      };
    }

    if (path === "/command") {
      const command = body as { seriesId?: number; movieId?: number };
      this.rescan(app, (command.movieId ?? command.seriesId) as number);
      return { id: 1, status: "queued" };
    }
    if (path === "/command/1") {
      return { id: 1, status: "completed", result: "successful" };
    }
    if (path === "/queue/details") {
      const of = id(app === "radarr" ? "movieId" : "seriesId");
      return this.queue
        .filter((item) => item.app === app && item.id === of)
        .map((item) =>
          item.season === null ? {} : { seasonNumber: item.season },
        );
    }
    if (path.startsWith("/history/")) {
      const movie = app === "radarr";
      const of = id(movie ? "movieId" : "seriesId");
      return this.history
        .filter((h) => h.app === app && h.id === of)
        .filter((h) => movie || h.season === id("seasonNumber"))
        .map((h) => ({
          eventType: "downloadFolderImported",
          date: new Date(h.at).toISOString(),
          ...(h.downloadId !== null && { downloadId: h.downloadId }),
          data: { importedPath: this.full(h.path) },
        }));
    }
    return app === "radarr"
      ? this.radarr(method, path, body)
      : this.sonarr(method, url, body);
  }

  private radarr(method: string, path: string, body: unknown): unknown {
    if (path === "/movie") return this.movies.map((m) => this.movieJson(m));
    if (path === "/movie/editor") {
      const sent = body as { movieIds: number[]; monitored: boolean };
      for (const movie of this.movies) {
        if (sent.movieIds.includes(movie.id)) movie.monitored = sent.monitored;
      }
      return [];
    }
    const [, kind, number] = path.split("/");
    if (kind === "movie") {
      const movie = this.movies.find((m) => m.id === Number(number));
      return movie === undefined ? 404 : this.movieJson(movie);
    }
    if (kind === "moviefile" && method === "DELETE") {
      const movie = this.movies.find((m) => m.file?.id === Number(number));
      if (movie?.file == null) return 404;
      this.deleting();
      if (this.deletes) {
        this.library.delete(movie.file.path);
        movie.file = null;
      }
      return {};
    }
    return 404;
  }

  private sonarr(method: string, url: URL, body: unknown): unknown {
    const path = url.pathname;
    const seriesId = Number(url.searchParams.get("seriesId"));
    const season = Number(url.searchParams.get("seasonNumber"));
    if (path === "/series") {
      return this.series.map((s) => this.seriesJson(s));
    }
    if (path.startsWith("/series/")) {
      const series = this.series.find((s) => `/series/${s.id}` === path);
      if (series === undefined) return 404;
      if (method === "PUT") {
        const sent = body as {
          seasons: { seasonNumber: number; monitored: boolean }[];
        };
        for (const { seasonNumber, monitored } of sent.seasons) {
          const own = series.seasons.find((s) => s.number === seasonNumber);
          if (own === undefined || own.monitored === monitored) continue;
          own.monitored = monitored;
          // As Sonarr does: the episodes follow their season.
          for (const episode of series.episodes) {
            if (episode.season === seasonNumber) episode.monitored = monitored;
          }
        }
      }
      return this.seriesJson(series);
    }
    if (path === "/episodefile/bulk") {
      const { episodeFileIds } = body as { episodeFileIds: number[] };
      const series = this.series.find((s) =>
        s.files.some((f) => f.id === episodeFileIds[0]),
      );
      const found = episodeFileIds.map((id) =>
        series?.files.find((f) => f.id === id),
      );
      // One that is gone and none is deleted.
      if (series === undefined || found.includes(undefined)) return 404;
      this.deleting();
      if (this.deletes) {
        for (const file of found) this.library.delete((file as AppFile).path);
        series.files = series.files.filter(
          (f) => !episodeFileIds.includes(f.id),
        );
      }
      return {};
    }
    if (path === "/episode/monitor") {
      const sent = body as { episodeIds: number[]; monitored: boolean };
      for (const series of this.series) {
        for (const episode of series.episodes) {
          if (sent.episodeIds.includes(episode.id)) {
            episode.monitored = sent.monitored;
          }
        }
      }
      return [];
    }
    const series = this.series.find((s) => s.id === seriesId);
    if (series === undefined) return 404;
    if (path === "/episodefile") {
      return series.files.map((f) => ({
        id: f.id,
        seasonNumber: f.season,
        path: this.full(f.path),
        size: this.sizeOf(f.path),
      }));
    }
    if (path === "/episode") {
      return series.episodes
        .filter((e) => e.season === season)
        .map((e) => ({
          id: e.id,
          seasonNumber: e.season,
          episodeNumber: e.episode,
          monitored: e.monitored,
          episodeFileId:
            series.files.find((f) => holds(f.path, e.season, e.episode))?.id ??
            0,
        }));
    }
    return 404;
  }

  /** Every app, each under its name. */
  serve() {
    return Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const url = new URL(request.url);
        const [, name] = url.pathname.split("/");
        const app = name as AppName;
        url.pathname = url.pathname.slice(app.length + 1);
        if (app === "sonarr" || app === "radarr") {
          url.pathname = url.pathname.replace(/^\/api\/v3/, "");
        }
        if (app === "qbittorrent") {
          url.pathname = url.pathname.replace(/^\/api\/v2/, "");
        }
        const asked = `${app} ${request.method} ${url.pathname}`;
        this.requests.push(asked);
        const sent = await request.text();
        const status = this.fault(app, asked);
        if (status !== undefined) return new Response("made up", { status });
        const body = sent === "" ? null : (JSON.parse(sent) as unknown);
        const found = this.answer(app, request.method, url, body);
        return typeof found === "number"
          ? new Response("no", { status: found })
          : Response.json(found);
      },
    });
  }
}

/** What tells whether a file is still the one that was listed. */
const identity = (f: FileInfo) =>
  JSON.stringify([f.path, f.size, f.mtime_ns, f.ino]);

class Refused extends Error {
  constructor(
    readonly code: "changed" | "conflict" | "unsupported",
    message: string,
  ) {
    super(message);
  }
}

type Failure = Extract<TaskResult, { status: "failed" }>;

export class FakeWorker {
  on = true;
  disk: "ready" | "missing" = "ready";
  busy: string | null = null;
  /** The next task of that kind fails like this. */
  fails = new Map<Task["kind"], Pick<Failure, "code" | "retryable">>();
  /** Every task that it was given. */
  tasks: Task[] = [];

  constructor(
    private world: World,
    private post: (path: string, body: unknown) => Promise<Response>,
  ) {}

  /** Asks for a task; does it and answers, if it got one. */
  async step(): Promise<Task | null> {
    if (!this.on) return null;
    const task = await this.poll();
    if (task === null) return null;
    await this.post(`/api/worker/tasks/${task.id}/progress`, {
      phase: "listing",
      bytes_done: 0,
      bytes_total: 0,
      file: null,
      busy: null,
    });
    await this.answer(task);
    return task;
  }

  async poll(): Promise<Task | null> {
    const disk =
      this.disk === "missing"
        ? { state: "missing" }
        : { state: "ready", id: "disk", free_bytes: 1e12, total_bytes: 2e12 };
    const poll = { protocol: 1, version: "0.1.0", disk, busy: this.busy };
    const answer = await this.post("/api/worker/poll", poll);
    if (answer.status !== 200) throw new Error(`poll: ${answer.status}`);
    return ((await answer.json()) as { task: Task | null }).task;
  }

  /** Does the task and sends the result. */
  async answer(task: Task): Promise<void> {
    this.tasks.push(task);
    const path = `/api/worker/tasks/${task.id}/result`;
    const answer = await this.post(path, this.run(task));
    if (answer.status !== 204) throw new Error(`result: ${answer.status}`);
  }

  private run(task: Task): TaskResult {
    const failure = this.fails.get(task.kind);
    if (failure !== undefined) {
      this.fails.delete(task.kind);
      return { status: "failed", ...failure, message: "made up" };
    }
    try {
      return { status: "ok", output: this.output(task) };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      const { code, message } = error;
      return { status: "failed", code, retryable: false, message };
    }
  }

  private list(unit: string): FileInfo[] {
    return this.world.under(unit).map(([path, file]) => {
      const { size, mtime_ns, ino, nlink } = file;
      const own = path.slice(unit.length + 1);
      return { path: own, size, mtime_ns, ino, nlink, sha256: null };
    });
  }

  private hashed(unit: string): FileInfo[] {
    return this.list(unit).map((file) => ({
      ...file,
      sha256: sha(this.world.library.get(`${unit}/${file.path}`)!.content),
    }));
  }

  private copy(unit: string): Copy {
    const copy = this.world.disk.get(unit);
    if (copy === undefined) throw new Refused("changed", "there is no copy");
    return copy;
  }

  private same(unit: string, files: FileInfo[]): void {
    const now = this.list(unit);
    const known = new Set(files.map(identity));
    if (
      now.length !== files.length ||
      !now.every((f) => known.has(identity(f)))
    ) {
      throw new Refused("changed", `${unit} changed`);
    }
  }

  /**
   * As the worker: once the deletion started, what is gone or is not on the list is no change.
   * The copy of every file of the list is looked at, also of those that are gone.
   */
  private recheck(
    { unit, files }: SourceUnit,
    rehash: boolean,
    started: boolean,
  ): void {
    if (started) {
      const listed = new Map(files.map((f) => [f.path, identity(f)]));
      for (const now of this.list(unit)) {
        const known = listed.get(now.path);
        if (known !== undefined && known !== identity(now)) {
          throw new Refused("changed", `${unit}/${now.path} changed`);
        }
      }
    } else {
      this.same(unit, files);
    }
    const copy = this.copy(unit);
    for (const { path } of files) {
      const content = copy.files.get(path);
      const record = copy.manifest.files.find((r) => r.path === path);
      if (
        content === undefined ||
        (rehash && sha(content) !== record?.sha256)
      ) {
        throw new Refused(
          "changed",
          `${unit}/${path}: the copy is not as it was`,
        );
      }
    }
  }

  private output(task: Task): Output {
    const { world } = this;
    switch (task.kind) {
      case "inspect":
        return {
          kind: task.kind,
          units: task.units.map(({ unit }) => ({
            unit,
            files: this.list(unit),
          })),
        };
      case "archive_copy": {
        const units = task.units.map(({ unit, meta, tracked, files }) => {
          this.same(unit, files);
          const before = world.disk.get(unit)?.manifest;
          const copied = this.hashed(unit);
          const manifest: Manifest = {
            schema: 1,
            status: "verified",
            release_started: before?.release_started ?? false,
            unit,
            ...meta,
            archived_at: new Date(world.now).toISOString(),
            files: copied.map(({ path, size, mtime_ns, sha256 }) => ({
              path,
              size,
              mtime_ns,
              sha256: sha256 as string,
              tracked: tracked.includes(path),
            })),
            monitoring: before?.monitoring ?? null,
          };
          const content = new Map(
            copied.map(({ path }) => [
              path,
              world.library.get(`${unit}/${path}`)!.content,
            ]),
          );
          world.disk.set(unit, { manifest, files: content });
          return { unit, files: copied };
        });
        return { kind: task.kind, units };
      }
      case "recheck_source":
        for (const unit of task.units) {
          this.recheck(unit, task.rehash, task.release_started);
        }
        return { kind: task.kind };
      case "clean_source": {
        const leftover: string[] = [];
        for (const { unit, files, monitoring } of task.units) {
          const { manifest } = this.copy(unit);
          for (const record of manifest.files) {
            if (record.tracked && world.library.has(`${unit}/${record.path}`)) {
              throw new Refused("changed", "a video is still there");
            }
          }
          manifest.release_started = true;
          manifest.monitoring = monitoring;
          for (const file of files) {
            const path = `${unit}/${file.path}`;
            if (world.library.get(path)?.ino === file.ino) {
              world.library.delete(path);
            }
          }
          manifest.status = "released";
          leftover.push(...world.under(unit).map(([path]) => path));
        }
        return { kind: task.kind, leftover };
      }
      case "restore_copy": {
        const units = task.units.map(({ unit }) => {
          const copy = this.copy(unit);
          const { status, release_started, files } = copy.manifest;
          if (status !== "released" && !release_started) {
            throw new Refused("unsupported", "not released");
          }
          for (const record of files) {
            const path = `${unit}/${record.path}`;
            const there = world.library.get(path);
            if (there === undefined) {
              const content = copy.files.get(record.path) as string;
              const written = world.write(path, content, record.size);
              written.mtime_ns = record.mtime_ns;
            } else if (sha(there.content) !== record.sha256) {
              throw new Refused("conflict", `${path} is different`);
            }
          }
          const known = new Set(files.map((f) => f.path));
          return {
            unit,
            files: this.hashed(unit).filter((f) => known.has(f.path)),
          };
        });
        return { kind: task.kind, units };
      }
      case "delete_archive":
        this.deleteArchive(task.units);
        return { kind: task.kind };
      case "list_archives":
        return {
          kind: task.kind,
          manifests: [...world.disk.values()].map((c) =>
            structuredClone(c.manifest),
          ),
          unreadable: world.unreadable,
        };
    }
  }

  /** As the engine looks at it: every unit before anything is deleted. */
  private deleteArchive(
    units: Extract<Task, { kind: "delete_archive" }>["units"],
  ): void {
    const { world } = this;
    for (const { unit, tracked, files, replaced } of units) {
      const copy = world.disk.get(unit);
      if (copy === undefined) continue;
      const { manifest } = copy;
      const there = (path: string) => world.library.get(`${unit}/${path}`);
      // One that a cut deletion already took from the disk is not there to be lost.
      const lacks = manifest.files.some(
        (r) => there(r.path) === undefined && copy.files.has(r.path),
      );
      if (manifest.status === "verified" && manifest.release_started && lacks) {
        throw new Refused("changed", "the library lacks a file of the copy");
      }
      const known = manifest.files.filter(
        (r) => r.tracked || tracked.includes(r.path),
      );
      for (const video of known.length > 0 ? known : manifest.files) {
        if (replaced.includes(video.path)) continue;
        const found = there(video.path);
        const confirmed = files.some(
          (f) => f.path === video.path && f.ino === found?.ino,
        );
        if (
          found?.size !== video.size ||
          found.mtime_ns !== video.mtime_ns ||
          !confirmed
        ) {
          throw new Refused("changed", `${video.path} is not as copied`);
        }
      }
      for (const file of files) {
        if (!manifest.files.some((r) => r.path === file.path)) continue;
        const found = there(file.path);
        if (found?.ino !== file.ino || found.size !== file.size) {
          throw new Refused("changed", "it changed after the confirmation");
        }
      }
    }
    for (const { unit } of units) world.disk.delete(unit);
  }
}
