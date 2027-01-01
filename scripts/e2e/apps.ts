// The throwaway world of the end-to-end test: Sonarr, Radarr, Jellyfin, qBittorrent and Caddy in
// containers. The web, the worker and its agent run from the code or, with `packaged`,
// as they are installed: the image with the example of Compose, the release binary, and the agent
// behind SSH. Everything lives in one folder of /var/tmp, and what was made is removed by name on
// the way out.

import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const ROOT = join(import.meta.dir, "../..");
const WEB_IMAGE = "ghcr.io/jadfreex/freezarr-web:0.1.1";
export const LABEL = "freezarr-e2e";

const IMAGES = {
  sonarr: "linuxserver/sonarr:4.0.20.3014-ls11",
  radarr: "linuxserver/radarr:7.0.3.10918-ls331",
  jellyfin: "jellyfin/jellyfin:12.4",
  qbittorrent: "linuxserver/qbittorrent:5.3.2_v2.1.3-ls497",
  caddy: "caddy:2.11.9-alpine",
  playwright: "mcr.microsoft.com/playwright:v1.66.1-noble",
};
const PLAYWRIGHT_CORE = "playwright-core@1.66.1";

export const uid = process.getuid!();
export const gid = process.getgid!();
const secret = () => randomBytes(24).toString("hex");

export const SERIES = "Fawlty Towers (1975)";
export const SINTEL = "Sintel (2010)";
export const TEARS = "Tears of Steel (2012)";
export const BUNNY = "Big Buck Bunny (2008)";
/** The name of the release in the client, from which Radarr tells the movie. */
export const RELEASE = "Big.Buck.Bunny.2008.1080p.WEB-DL.x264-E2E";

export const sleep = (ms: number) => Bun.sleep(ms);

/** Runs until `look` gives something, or fails saying what it waited for. */
export async function until<T>(
  what: string,
  look: () => Promise<T | null | false | undefined>,
  seconds = 180,
  state: () => Promise<string> | string = () => "",
): Promise<T> {
  const end = Date.now() + seconds * 1000;
  let last = "";
  for (;;) {
    try {
      const found = await look();
      if (found !== null && found !== false && found !== undefined) {
        return found;
      }
      last = "";
    } catch (error) {
      if (error instanceof Fatal) throw error;
      last = ` (${(error as Error).message})`;
    }
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}${last} ${await state()}`);
    }
    await sleep(1000);
  }
}

/** What no waiting will mend. */
export class Fatal extends Error {}

export class World {
  dir = "";
  readonly id = `${LABEL}-${randomBytes(4).toString("hex")}`;
  readonly password = secret();
  readonly secrets: string[] = [this.password];
  readonly keys = { sonarr: secret().slice(0, 32), radarr: secret().slice(0, 32) };
  jellyfinKey = "";
  jellyfinToken = "";
  jellyfinUser = "";
  qbKey = "";
  readonly qbPassword = secret();
  qbCookie = "";
  ports = { web: 0, caddy: 0, qb: 0, sonarr: 0, radarr: 0, jellyfin: 0, ssh: 0 };
  private env: Record<string, string> = {};
  private processes = new Map<string, ReturnType<typeof Bun.spawn>>();
  private containers: string[] = [];
  private network = false;
  private composed = false;
  /** Commands in flight, which the way out waits for. */
  private running = new Set<Promise<unknown>>();
  private closing = false;
  private readonly binary: string;

  constructor(readonly packaged = false) {
    const build = packaged ? "release" : "debug";
    this.binary = join(ROOT, "worker/target", build, "freezarr-worker");
  }

  media = () => join(this.dir, "media");
  disk = () => join(this.dir, "disk");
  log = (name: string) => join(this.dir, `${name}.log`);
  name = (app: string) => `${this.id}-${app}`;

  /** Where the web is asked: with what was packaged, only its proxy reaches it. */
  webUrl = () =>
    this.packaged
      ? `https://localhost:${this.ports.caddy}`
      : `http://127.0.0.1:${this.ports.web}`;

  private rootCertificate = () => join(this.dir, "caddy-root.crt");

  /** What a request to the web needs: the CA of the test's Caddy. */
  tls = (): object =>
    this.packaged ? { tls: { ca: readFileSync(this.rootCertificate(), "utf8") } } : {};

  // Processes and containers.

  /** Nothing is started nor made once the way out has begun: it would be left behind. */
  private alive() {
    if (this.closing) throw new Fatal("stopping");
  }

  async run(
    command: string[],
    options: {
      cwd?: string;
      env?: Record<string, string>;
      /** The whole environment, instead of this one with `env`. */
      only?: Record<string, string>;
    } = {},
  ): Promise<string> {
    this.alive();
    const child = Bun.spawn(command, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...(options.cwd !== undefined && { cwd: options.cwd }),
      env: options.only ?? { ...process.env, ...options.env },
    });
    const done = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    this.running.add(done);
    const [out, err, code] = await done;
    this.running.delete(done);
    if (code !== 0) {
      throw new Error(`${command.slice(0, 3).join(" ")}: ${code}: ${err}${out}`);
    }
    return out + err;
  }

  private async container(
    app: string,
    args: string[],
    image: string,
    command: string[] = [],
  ) {
    const name = this.name(app);
    this.containers.push(name);
    await this.run([
      "docker",
      "run",
      "-d",
      "--name",
      name,
      "--label",
      LABEL,
      ...args,
      image,
      ...command,
    ]);
  }

  docker = (verb: "start" | "stop" | "kill", app: string) =>
    this.run(["docker", verb, this.name(app)]);

  private free(): number {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(),
    });
    const { port } = server;
    server.stop(true);
    return port!;
  }

  private spawn(name: string, command: string[], env: Record<string, string>) {
    this.alive();
    const out = openSync(this.log(name), "a");
    const child = Bun.spawn(command, {
      cwd: ROOT,
      env: { PATH: process.env["PATH"]!, ...env },
      stdin: "ignore",
      stdout: out,
      stderr: out,
    });
    closeSync(out);
    this.processes.set(name, child);
  }

  async kill(name: string) {
    const child = this.processes.get(name);
    if (child === undefined) return;
    child.kill("SIGTERM");
    await child.exited;
    this.processes.delete(name);
  }

  // The web and the worker.

  /** Starts the web, on a new database if `data` is one that it did not have. */
  async startWeb(data = "data") {
    if (!this.packaged) {
      await this.kill("web");
      this.spawn("web", ["bun", "web/src/server.ts"], {
        ...this.env,
        DATA_DIR: join(this.dir, data),
      });
      await this.webAnswers();
      return;
    }
    if (this.composed) {
      await this.keepWebLog();
      // With its volume: the database is new.
      await this.compose("down", "--volumes");
    }
    this.composed = true;
    await this.compose("up", "--detach");
    // The first time, Caddy and its CA do not exist yet: the setup waits after them.
    if (existsSync(this.rootCertificate())) await this.webAnswers();
  }

  webAnswers = () =>
    until("the web", async () =>
      (await fetch(`${this.webUrl()}/healthz`, this.tls())).ok,
    );

  /** `docker compose` on the example and the file of the test, without the variables of here. */
  compose(...args: string[]): Promise<string> {
    const kept = Object.entries(process.env).filter(([name]) =>
      /^(PATH|HOME|XDG_\w+|DOCKER_\w+)$/.test(name),
    );
    return this.run(
      [
        "docker",
        "compose",
        "--project-name",
        this.id,
        "--env-file",
        join(this.dir, "compose.env"),
        "--file",
        join(ROOT, "deploy/compose.example.yml"),
        "--file",
        join(this.dir, "compose.e2e.yml"),
        ...args,
      ],
      { only: Object.fromEntries(kept) as Record<string, string> },
    );
  }

  /** Adds what the container of the web has logged to the log of the web. */
  async keepWebLog() {
    appendFileSync(
      this.log("web"),
      await this.compose("logs", "--no-color", "--no-log-prefix", "freezarr"),
    );
  }

  private writeCompose() {
    const env = {
      ...this.env,
      PASSWORD_HASH_PATH: join(this.dir, "password_hash"),
    };
    writeFileSync(env.PASSWORD_HASH_PATH, this.env["PASSWORD_HASH"]!);
    // The folder of the test is closed to others; the user of the image has to read the file.
    chmodSync(env.PASSWORD_HASH_PATH, 0o644);
    const lines = Object.entries(env)
      .filter(([name]) => name !== "PASSWORD_HASH")
      .map(([name, value]) => `${name}=${value}\n`);
    writeFileSync(join(this.dir, "compose.env"), lines.join(""), { mode: 0o600 });
    // It joins the web to the network of the test. The labels are for the clean-up.
    writeFileSync(
      join(this.dir, "compose.e2e.yml"),
      `services:
  freezarr:
    labels: ["${LABEL}"]
volumes:
  data:
    labels: ["${LABEL}"]
networks:
  apps:
    name: ${this.id}
`,
    );
  }

  /** While it is there, the worker is busy, if it was started to look at it. */
  busy = () => join(this.dir, "busy");

  /** `library.command`: the agent of here or, packaged, the SSH of the example of the worker. */
  private libraryCommand(): string[] {
    if (!this.packaged) {
      return [this.binary, "agent", "--root", this.media()];
    }
    const example = readFileSync(join(ROOT, "deploy/worker.example.toml"), "utf8");
    const { command } = (Bun.TOML.parse(example) as any).library;
    const own = new Map([
      ["/home/user/.ssh/id_freezarr", [join(this.dir, "ssh/id_freezarr")]],
      [
        "user@library-host",
        [
          "-p",
          String(this.ports.ssh),
          "-o",
          `UserKnownHostsFile=${join(this.dir, "ssh/known_hosts")}`,
          "lib@127.0.0.1",
        ],
      ],
    ]);
    const replaced = (command as string[]).filter((part) => own.has(part));
    if (replaced.length !== own.size) {
      throw new Fatal("the command of worker.example.toml is not the one expected");
    }
    return (command as string[]).flatMap((part) => own.get(part) ?? [part]);
  }

  private workerConfig(bandwidth: number, disk = "", idle: string[][] = []) {
    const command = this.libraryCommand();
    writeFileSync(
      join(this.dir, "worker.toml"),
      `[library]
command = ${JSON.stringify(command)}
bandwidth_mib_s = ${bandwidth}
[archive]
root = ${JSON.stringify(this.disk())}
disk_id = ${JSON.stringify(disk)}
min_free_gib = 1
[library_limits]
min_free_gib = 1
[web]
url = "${this.webUrl()}"
token_file = ${JSON.stringify(join(this.dir, "token"))}
poll_seconds = 1
[busy]
idle_commands = ${JSON.stringify(idle)}
[power]
inhibit_sleep = false
`,
    );
  }

  private diskId = "";

  /** `trusting`: whether the packaged worker is told of the CA of the web. */
  async startWorker(bandwidth = 0, idle: string[][] = [], trusting = true) {
    await this.kill("worker");
    this.workerConfig(bandwidth, this.diskId, idle);
    const config = join(this.dir, "worker.toml");
    const env: Record<string, string> =
      this.packaged && trusting ? { SSL_CERT_FILE: this.rootCertificate() } : {};
    this.spawn("worker", [this.binary, "--config", config, "daemon"], env);
  }

  // The apps.

  async app(
    app: "sonarr" | "radarr",
    method: string,
    path: string,
    body?: unknown,
  ): Promise<any> {
    const answer = await fetch(
      `http://127.0.0.1:${this.ports[app]}/api/v3${path}`,
      {
        method,
        headers: {
          "X-Api-Key": this.keys[app],
          "content-type": "application/json",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      },
    );
    const text = await answer.text();
    if (!answer.ok) {
      throw new Error(`${app} ${method} ${path}: ${answer.status} ${text}`);
    }
    return text === "" ? null : JSON.parse(text);
  }

  ready = (app: "sonarr" | "radarr") =>
    until(`${app} to answer`, () => this.app(app, "GET", "/system/status"));

  async jellyfin(method: string, path: string, body?: unknown): Promise<any> {
    const client =
      'MediaBrowser Client="e2e", Device="e2e", DeviceId="e2e", Version="1"';
    const answer = await fetch(
      `http://127.0.0.1:${this.ports.jellyfin}${path}`,
      {
        method,
        headers: {
          Authorization: this.jellyfinToken
            ? `MediaBrowser Token="${this.jellyfinToken}"`
            : client,
          "content-type": "application/json",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      },
    );
    const text = await answer.text();
    if (!answer.ok) {
      throw new Error(`jellyfin ${method} ${path}: ${answer.status} ${text}`);
    }
    return text === "" ? null : JSON.parse(text);
  }

  /** Movies and episodes, with their user data, by their path under the media folder. */
  async items(): Promise<Map<string, any>> {
    const found = await this.jellyfin(
      "GET",
      `/Items?userId=${this.jellyfinUser}&Recursive=true&IncludeItemTypes=Movie,Episode&Fields=Path&enableUserData=true`,
    );
    return new Map(
      found.Items.map((item: any) => [
        String(item.Path).replace("/data/media/", ""),
        item,
      ]),
    );
  }

  async qb(path: string, form: Record<string, string> | FormData = {}) {
    const answer = await fetch(`http://127.0.0.1:${this.ports.qb}/api/v2${path}`, {
      method: "POST",
      headers: {
        Referer: `http://127.0.0.1:${this.ports.qb}`,
        ...(this.qbCookie && { cookie: this.qbCookie }),
      },
      body: form instanceof FormData ? form : new URLSearchParams(form),
    });
    const text = await answer.text();
    if (!answer.ok) {
      throw new Error(`qbittorrent ${path}: ${answer.status} ${text}`);
    }
    const cookie = answer.headers.get("set-cookie");
    if (cookie !== null) this.qbCookie = cookie.split(";")[0]!;
    return text;
  }

  // Setting it all up.

  private video(path: string, seconds = 20, rate = 24) {
    this.alive();
    mkdirSync(join(path, ".."), { recursive: true });
    return this.run([
      "ffmpeg",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc=s=1280x720:d=${seconds}:r=${rate}`,
      "-f",
      "lavfi",
      "-i",
      `sine=d=${seconds}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      "-metadata",
      `title=${path.slice(path.lastIndexOf("/") + 1)}`,
      path,
    ]);
  }

  episode = (season: number, episode: number) =>
    `tv/${SERIES}/Season 0${season}/${SERIES} - S0${season}E0${episode}.mkv`;
  movie = (title: string) => `movies/${title}/${title}.mkv`;

  private async files() {
    for (const season of [1, 2]) {
      for (const episode of [1, 2, 3]) {
        await this.video(join(this.media(), this.episode(season, episode)));
      }
    }
    for (const title of [SINTEL, TEARS]) {
      await this.video(join(this.media(), this.movie(title)));
    }
    this.alive();
    mkdirSync(join(this.media(), "dl"), { recursive: true });
    await this.video(join(this.media(), "dl", `${RELEASE}.mkv`), 600, 1);
  }

  private linuxserver(app: string, port: number, extra: string[] = []) {
    this.alive();
    mkdirSync(join(this.dir, app), { recursive: true });
    return this.container(
      app,
      [
        "--network",
        this.id,
        "-e",
        `PUID=${uid}`,
        "-e",
        `PGID=${gid}`,
        "-e",
        "TZ=UTC",
        "-v",
        `${join(this.dir, app)}:/config:z`,
        "-v",
        `${this.media()}:/data/media:z`,
        "-p",
        `127.0.0.1:${this.ports[app === "qbittorrent" ? "qb" : (app as "sonarr")]}:${port}`,
        ...extra,
      ],
      IMAGES[app as "sonarr"],
    );
  }

  private async startApps() {
    this.network = true;
    await this.run([
      "docker",
      "network",
      "create",
      "--label",
      LABEL,
      this.id,
    ]);
    // Chosen here: one that Docker picks changes when its container starts again.
    for (const app of ["qb", "sonarr", "radarr", "jellyfin"] as const) {
      this.ports[app] = this.free();
    }
    const arr = (app: "sonarr" | "radarr") => [
      "-e",
      `${app.toUpperCase()}__AUTH__APIKEY=${this.keys[app]}`,
    ];
    this.secrets.push(this.keys.sonarr, this.keys.radarr);
    await this.linuxserver("sonarr", 8989, arr("sonarr"));
    await this.linuxserver("radarr", 7878, arr("radarr"));
    await this.linuxserver("qbittorrent", this.ports.qb, [
      "-e",
      `WEBUI_PORT=${this.ports.qb}`,
    ]);
    for (const dir of ["jellyfin", "jellyfin-cache"]) {
      mkdirSync(join(this.dir, dir));
    }
    await this.container(
      "jellyfin",
      [
        "--network",
        this.id,
        "--user",
        `${uid}:${gid}`,
        "-v",
        `${join(this.dir, "jellyfin")}:/config:z`,
        "-v",
        `${join(this.dir, "jellyfin-cache")}:/cache:z`,
        "-v",
        `${this.media()}:/data/media:z`,
        "-p",
        `127.0.0.1:${this.ports.jellyfin}:8096`,
      ],
      IMAGES.jellyfin,
    );
    await this.ready("sonarr");
    await this.ready("radarr");
  }

  private async setUpJellyfin() {
    await until("jellyfin to start", async () =>
      (await fetch(`http://127.0.0.1:${this.ports.jellyfin}/health`)).ok,
    );
    const password = secret();
    this.secrets.push(password);
    const user = { Name: "e2e", Password: password };
    await until("jellyfin to take its setup", async () => {
      await this.jellyfin("POST", "/Startup/Configuration", {
        UICulture: "en-US",
        MetadataCountryCode: "US",
        PreferredMetadataLanguage: "en",
      });
      return true;
    });
    await this.jellyfin("GET", "/Startup/User");
    await this.jellyfin("POST", "/Startup/User", user);
    await this.jellyfin("POST", "/Startup/Complete");
    const session = await this.jellyfin("POST", "/Users/AuthenticateByName", {
      Username: user.Name,
      Pw: password,
    });
    this.jellyfinToken = session.AccessToken;
    this.jellyfinUser = session.User.Id;
    this.secrets.push(this.jellyfinToken);
    for (const [name, type] of [
      ["movies", "movies"],
      ["tv", "tvshows"],
    ]) {
      await this.jellyfin(
        "POST",
        `/Library/VirtualFolders?name=${name}&collectionType=${type}&refreshLibrary=true`,
        {
          LibraryOptions: {
            EnableRealtimeMonitor: true,
            PathInfos: [{ Path: `/data/media/${name}` }],
          },
        },
      );
    }
    await this.jellyfin("POST", "/Auth/Keys?app=e2e");
    const keys = await this.jellyfin("GET", "/Auth/Keys");
    this.jellyfinKey = keys.Items.find((k: any) => k.AppName === "e2e").AccessToken;
    this.secrets.push(this.jellyfinKey);
  }

  private async setUpQbittorrent() {
    const temporary = await until("qBittorrent's password", async () => {
      const logs = await this.run(["docker", "logs", this.name("qbittorrent")]);
      return /temporary password is provided for this session: (\S+)/.exec(logs)?.[1];
    });
    this.secrets.push(temporary, this.qbPassword);
    await until("qBittorrent to take the password", async () => {
      await this.qb("/auth/login", { username: "admin", password: temporary });
      return this.qbCookie !== "";
    });
    const rotated = await this.qb("/app/rotateAPIKey");
    this.qbKey = rotated.trim().startsWith("{")
      ? Object.values<string>(JSON.parse(rotated))[0]!
      : rotated.trim();
    this.secrets.push(this.qbKey);
    await this.qb("/app/setPreferences", {
      json: JSON.stringify({ dht: false, web_ui_password: this.qbPassword }),
    });
    await this.qb("/torrents/createCategory", {
      category: "radarr",
      savePath: "/data/media/dl",
    });
  }

  private async setUpArr() {
    await this.app("sonarr", "POST", "/rootfolder", { path: "/data/media/tv" });
    await this.app("radarr", "POST", "/rootfolder", {
      path: "/data/media/movies",
    });
    await until("the series to be found", async () => {
      const [series] = await this.app(
        "sonarr",
        "GET",
        "/series/lookup?term=tvdb:75932",
      );
      await this.app("sonarr", "POST", "/series", {
        ...series,
        path: `/data/media/tv/${SERIES}`,
        qualityProfileId: 1,
        monitored: true,
        seasonFolder: true,
        addOptions: { monitor: "all", searchForMissingEpisodes: false },
      });
      return true;
    });
    for (const [tmdb, title] of [
      [45745, SINTEL],
      [133701, TEARS],
      [10378, BUNNY],
    ] as const) {
      await until(`${title} to be found`, async () => {
        const movie = await this.app(
          "radarr",
          "GET",
          `/movie/lookup/tmdb?tmdbId=${tmdb}`,
        );
        await this.app("radarr", "POST", "/movie", {
          ...movie,
          path: `/data/media/movies/${title}`,
          qualityProfileId: 1,
          monitored: true,
          minimumAvailability: "released",
          addOptions: { searchForMovie: false },
        });
        return true;
      });
    }
    const fields = Object.entries({
      host: this.name("qbittorrent"),
      port: this.ports.qb,
      username: "admin",
      password: this.qbPassword,
      movieCategory: "radarr",
    }).map(([name, value]) => ({ name, value }));
    await this.app("radarr", "POST", "/downloadclient", {
      name: "qBittorrent",
      implementation: "QBittorrent",
      configContract: "QBittorrentSettings",
      protocol: "torrent",
      enable: true,
      priority: 1,
      fields,
    });
    await until("the apps to see the files", async () => {
      const [series] = await this.app("sonarr", "GET", "/series");
      const episodes = await this.app(
        "sonarr",
        "GET",
        `/episodefile?seriesId=${series.id}`,
      );
      const movies = await this.app("radarr", "GET", "/movie");
      return (
        episodes.length === 6 &&
        movies.filter((m: any) => m.hasFile).length === 2
      );
    });
  }

  /** The subtitles arrive after the import, as they do from Bazarr. */
  private async subtitles() {
    for (const path of [this.movie(SINTEL), this.episode(2, 1)]) {
      writeFileSync(
        join(this.media(), path.replace(/\.mkv$/, ".es.srt")),
        "1\n00:00:01,000 --> 00:00:02,000\nHola.\n",
      );
    }
  }

  /** The image of `sshd.Dockerfile`, built if it is not there. */
  private async sshdImage(): Promise<string> {
    const image =
      "freezarr-sshd:" +
      createHash("sha256")
        .update(readFileSync(join(import.meta.dir, "sshd.Dockerfile")))
        .digest("hex")
        .slice(0, 12);
    try {
      await this.run(["docker", "image", "inspect", image]);
    } catch {
      await this.run([
        "docker",
        "build",
        "-t",
        image,
        "-f",
        join(import.meta.dir, "sshd.Dockerfile"),
        import.meta.dir,
      ]);
    }
    return image;
  }

  /** The library behind SSH: the media folder and the release binary, in a container. */
  private async startSshd() {
    const image = await this.sshdImage();
    const [mine, theirs] = [join(this.dir, "ssh"), join(this.dir, "sshd")];
    mkdirSync(mine, { mode: 0o700 });
    mkdirSync(theirs);
    for (const file of [join(mine, "id_freezarr"), join(theirs, "host_key")]) {
      await this.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "freezarr", "-f", file]);
    }
    const key = (file: string) => readFileSync(file, "utf8").trim();
    // The line of docs/install.md.
    writeFileSync(
      join(theirs, "authorized_keys"),
      `restrict,command="/usr/local/bin/freezarr-worker agent --root /srv/media" ${key(join(mine, "id_freezarr.pub"))}\n`,
    );
    this.ports.ssh = this.free();
    const [type, host] = key(join(theirs, "host_key.pub")).split(" ");
    writeFileSync(
      join(mine, "known_hosts"),
      `[127.0.0.1]:${this.ports.ssh} ${type} ${host}\n`,
    );
    cpSync(this.binary, join(theirs, "freezarr-worker"));
    cpSync(join(import.meta.dir, "ssh-serve.sh"), join(theirs, "serve.sh"));
    await this.container(
      "sshd",
      [
        "--init",
        "--network",
        this.id,
        "-p",
        `127.0.0.1:${this.ports.ssh}:22`,
        "-v",
        `${theirs}:/keys:ro,z`,
        "-v",
        `${join(theirs, "freezarr-worker")}:/usr/local/bin/freezarr-worker:ro,z`,
        "-v",
        `${this.media()}:/srv/media:z`,
      ],
      image,
      ["sh", "/keys/serve.sh", String(uid), String(gid)],
    );
    await until("sshd to answer", () =>
      this.run(["ssh-keyscan", "-p", String(this.ports.ssh), "127.0.0.1"]).then(
        (said) => said.includes("ssh-ed25519"),
      ),
    );
  }

  /**
   * The HTTPS proxy, with a CA of its own. `upstream` is who it asks in the network of the test;
   * with `null` it is on the network of here, before the web run from the code.
   */
  private async startCaddy(upstream: string | null) {
    const caddyfile = join(this.dir, "Caddyfile");
    writeFileSync(
      caddyfile,
      `{
  admin off
  auto_https disable_redirects
  skip_install_trust
}
https://localhost:${this.ports.caddy} {
  ${upstream === null ? "bind 127.0.0.1" : ""}
  tls internal
  reverse_proxy ${upstream ?? `127.0.0.1:${this.ports.web}`}
}
`,
    );
    const network =
      upstream === null
        ? ["--network", "host"]
        : ["--network", this.id, "-p", `127.0.0.1:${this.ports.caddy}:${this.ports.caddy}`];
    await this.container(
      "caddy",
      [...network, "-v", `${caddyfile}:/etc/caddy/Caddyfile:ro,z`],
      IMAGES.caddy,
    );
    if (upstream === null) return;
    await until("Caddy to make its CA", async () => {
      await this.run([
        "docker",
        "cp",
        `${this.name("caddy")}:/data/caddy/pki/authorities/local/root.crt`,
        this.rootCertificate(),
      ]);
      return true;
    });
  }

  private async startWebAndWorker() {
    const token = secret();
    const session = secret();
    this.secrets.push(token, session);
    writeFileSync(join(this.dir, "token"), token, { mode: 0o600 });
    this.ports.web = this.free();
    this.ports.caddy = this.free();
    // Packaged, the web is in the network of the apps and asks them by their names.
    const at = (app: string, inside: number, port: number) =>
      this.packaged
        ? `http://${this.name(app)}:${inside}`
        : `http://127.0.0.1:${port}`;
    this.env = {
      PUBLIC_URL: `https://localhost:${this.ports.caddy}`,
      PASSWORD_HASH: await Bun.password.hash(this.password, {
        algorithm: "argon2id",
      }),
      SESSION_SECRET: session,
      WORKER_TOKEN: token,
      LIBRARY_PREFIX: "/data/media",
      PORT: String(this.ports.web),
      SONARR_URL: at("sonarr", 8989, this.ports.sonarr),
      SONARR_API_KEY: this.keys.sonarr,
      RADARR_URL: at("radarr", 7878, this.ports.radarr),
      RADARR_API_KEY: this.keys.radarr,
      JELLYFIN_URL: at("jellyfin", 8096, this.ports.jellyfin),
      JELLYFIN_API_KEY: this.jellyfinKey,
      QBITTORRENT_URL: at("qbittorrent", this.ports.qb, this.ports.qb),
      QBITTORRENT_API_KEY: this.qbKey,
    };
    if (this.packaged) this.writeCompose();
    await this.startWeb();

    // Packaged, it reaches the web by the network they share, as in an installation.
    await this.startCaddy(this.packaged ? "freezarr:8080" : null);
    if (this.packaged) {
      await this.webAnswers();
      await this.startSshd();
    }

    mkdirSync(this.disk());
    this.workerConfig(0);
    const made = await this.run([
      this.binary,
      "--config",
      join(this.dir, "worker.toml"),
      "init-disk",
    ]);
    this.diskId = /^disk_id = "(.+)"$/m.exec(made)![1]!;
    await this.startWorker();
  }

  /** The browser library, only in the folder of the test. */
  private async playwright() {
    const dir = join(this.dir, "pw");
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), "{}");
    await this.run(["bun", "add", "--exact", PLAYWRIGHT_CORE], {
      cwd: dir,
      env: { BUN_INSTALL_CACHE_DIR: join(this.dir, "bun-cache") },
    });
    cpSync(join(import.meta.dir, "browser.mjs"), join(dir, "browser.mjs"));
  }

  /** Runs `browser.mjs` in its container, with what it has to know. */
  async browser(mode: string, told: object): Promise<void> {
    const dir = join(this.dir, "pw");
    const screens = join(ROOT, ".cache/screens");
    mkdirSync(screens, { recursive: true });
    writeFileSync(
      join(dir, "told.json"),
      JSON.stringify({
        url: `https://localhost:${this.ports.caddy}`,
        password: this.password,
        ...told,
      }),
    );
    const name = this.name("browser");
    this.containers.push(name);
    await this.run([
      "docker",
      "run",
      "--rm",
      "--init",
      "--ipc=host",
      "--name",
      name,
      "--label",
      LABEL,
      "--network",
      "host",
      "--user",
      `${uid}:${gid}`,
      "-e",
      "HOME=/tmp",
      "-v",
      `${dir}:/pw:z`,
      "-v",
      `${screens}:/screens:z`,
      IMAGES.playwright,
      "node",
      "/pw/browser.mjs",
      mode,
    ]);
    // The sessions of the browser, which no log may have either.
    const sessions = readFileSync(join(dir, "cookies.json"), "utf8");
    this.secrets.push(...(JSON.parse(sessions) as string[]));
  }

  private async prepare(images: string[]) {
    this.dir = mkdtempSync(`/var/tmp/${LABEL}.`);
    for (const image of images) {
      try {
        await this.run(["docker", "image", "inspect", image]);
      } catch {
        console.error(`e2e: downloading ${image}`);
        await this.run(["docker", "pull", "-q", image]);
      }
    }
    await this.run([
      join(ROOT, "scripts/cargo.sh"),
      "build",
      ...(this.packaged ? ["--release"] : []),
    ]);
    if (this.packaged) {
      await this.run(["docker", "build", "-t", WEB_IMAGE, join(ROOT, "web")]);
    }
  }

  /** The four apps with their titles. */
  private async setUpApps() {
    await this.files();
    await this.startApps();
    await this.setUpQbittorrent();
    await this.setUpJellyfin();
    await this.setUpArr();
    await this.subtitles();
  }

  private jellyfinListsTheFiles() {
    return until("jellyfin to list the files", async () => {
      const items = await this.items();
      return items.size === 8;
    }, 300);
  }

  async start() {
    await this.prepare(Object.values(IMAGES));
    await this.playwright();
    await this.setUpApps();
    await this.startWebAndWorker();
    await this.jellyfinListsTheFiles();
  }

  /**
   * `--apps`: what docs/install.md takes for granted, and nothing of what it installs.
   * Gives the folder with all that whoever installs receives.
   */
  async startForInstaller(): Promise<string> {
    const { playwright: _, ...images } = IMAGES;
    await this.prepare(Object.values(images));
    await this.setUpApps();
    await this.jellyfinListsTheFiles();
    const fingerprint = await this.startLibraryHost();
    this.ports.caddy = this.free();
    // The name of the service in deploy/compose.example.yml. Until the web is installed it answers 502.
    await this.startCaddy("freezarr:8080");
    await until("the proxy to answer", async () =>
      (await fetch(`${this.webUrl()}/healthz`, this.tls())).status === 502,
    );
    // Once everything is in place: the agent writes there by the group.
    for (const folder of this.folders(this.media())) chmodSync(folder, 0o2775);
    return this.handOver(fingerprint);
  }

  /** The library host of `--apps`: `sshd` with the media folder. Gives the print of its key. */
  private async startLibraryHost(): Promise<string> {
    const image = await this.sshdImage();
    const keys = join(this.dir, "library");
    mkdirSync(keys);
    const key = join(keys, "host_key");
    await this.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "library", "-f", key]);
    cpSync(join(import.meta.dir, "library-serve.sh"), join(keys, "serve.sh"));
    this.ports.ssh = this.free();
    await this.container(
      "library",
      [
        "--init",
        "--network",
        this.id,
        "-p",
        `127.0.0.1:${this.ports.ssh}:22`,
        "-v",
        `${keys}:/keys:ro,z`,
        "-v",
        `${this.media()}:/srv/media:z`,
      ],
      image,
      ["sh", "/keys/serve.sh", String(uid), String(gid)],
    );
    await until("sshd to answer", () =>
      this.run(["ssh-keyscan", "-p", String(this.ports.ssh), "127.0.0.1"]).then(
        (said) => said.includes("ssh-ed25519"),
      ),
    );
    return (await this.run(["ssh-keygen", "-l", "-f", `${key}.pub`])).trim();
  }

  private handOver(fingerprint: string): string {
    const folder = join(this.dir, "installer");
    mkdirSync(join(folder, "disk"), { recursive: true });
    for (const name of ["docs", "deploy"]) {
      cpSync(join(ROOT, name), join(folder, name), { recursive: true });
    }
    cpSync(this.binary, join(folder, "freezarr-worker"));
    cpSync(this.rootCertificate(), join(folder, "ca.crt"));
    const app = (name: string, port: number) => `http://${this.name(name)}:${port}`;
    writeFileSync(
      join(folder, "site.txt"),
      `Docker network: ${this.id}
PUBLIC_URL: ${this.webUrl()}
Sonarr URL: ${app("sonarr", 8989)}
Sonarr API key: ${this.keys.sonarr}
Radarr URL: ${app("radarr", 7878)}
Radarr API key: ${this.keys.radarr}
Jellyfin URL: ${app("jellyfin", 8096)}
Jellyfin API key: ${this.jellyfinKey}
qBittorrent URL: ${app("qbittorrent", this.ports.qb)}
qBittorrent API key: ${this.qbKey}
LIBRARY_PREFIX: /data/media
Library host container: ${this.name("library")}
Library host SSH address: 127.0.0.1
Library host SSH port: ${this.ports.ssh}
Library host SSH key: ${fingerprint}
Archive disk folder: ${join(folder, "disk")}
`,
      { mode: 0o600 },
    );
    return folder;
  }

  /** Removes what was made, and only that. */
  async stop() {
    if (this.closing) return;
    this.closing = true;
    for (const child of this.processes.values()) child.kill("SIGKILL");
    await Promise.allSettled([...this.running]);
    const quietly = async (command: string[]) => {
      const child = Bun.spawn(command, { stdout: "ignore", stderr: "ignore" });
      await child.exited;
    };
    for (const name of this.containers) {
      await quietly(["docker", "rm", "-f", "-v", name]);
    }
    if (this.composed) {
      await quietly([
        "docker",
        "compose",
        "--project-name",
        this.id,
        "--env-file",
        join(this.dir, "compose.env"),
        "--file",
        join(ROOT, "deploy/compose.example.yml"),
        "--file",
        join(this.dir, "compose.e2e.yml"),
        "down",
        "--volumes",
      ]);
    }
    if (this.network) await quietly(["docker", "network", "rm", this.id]);
    if (this.dir === "") return;
    try {
      rmSync(this.dir, { recursive: true, force: true });
    } catch {
      // What a container left as another user: a container can take it away.
      await quietly([
        "docker",
        "run",
        "--rm",
        "--label",
        LABEL,
        "-v",
        `${this.dir}:/x:z`,
        "--entrypoint",
        "sh",
        IMAGES.caddy,
        "-c",
        "find /x -mindepth 1 -delete",
      ]);
      rmSync(this.dir, { recursive: true, force: true });
    }
  }

  // What the cases look at.

  torrent(): { file: Blob; hash: string } {
    const data = readFileSync(join(this.media(), "dl", `${RELEASE}.mkv`));
    const piece = 1 << 18;
    const pieces: Buffer[] = [];
    for (let at = 0; at < data.length; at += piece) {
      pieces.push(
        createHash("sha1").update(data.subarray(at, at + piece)).digest(),
      );
    }
    const text = (value: string) =>
      Buffer.from(`${Buffer.byteLength(value)}:${value}`);
    const hashes = Buffer.concat(pieces);
    // The keys of a bencoded dictionary go in order.
    const info = Buffer.concat([
      Buffer.from("d6:length"),
      Buffer.from(`i${data.length}e`),
      text("name"),
      text(`${RELEASE}.mkv`),
      text("piece length"),
      Buffer.from(`i${piece}e`),
      text("pieces"),
      Buffer.from(`${hashes.length}:`),
      hashes,
      text("private"),
      Buffer.from("i1ee"),
    ]);
    const torrent = Buffer.concat([
      Buffer.from("d"),
      text("announce"),
      text("http://127.0.0.1:9/announce"),
      text("info"),
      info,
      Buffer.from("e"),
    ]);
    return {
      file: new Blob([torrent]),
      hash: createHash("sha1").update(info).digest("hex"),
    };
  }

  /** A folder and every folder under it. */
  private folders(folder: string): string[] {
    const inside = readdirSync(folder, { withFileTypes: true }).filter((e) => e.isDirectory());
    return [folder, ...inside.flatMap((e) => this.folders(join(folder, e.name)))];
  }

  /** Every file under a folder, relative to it. */
  list(folder: string): string[] {
    const walk = (at: string): string[] =>
      readdirSync(join(folder, at), { withFileTypes: true }).flatMap((entry) => {
        const path = at === "" ? entry.name : `${at}/${entry.name}`;
        return entry.isDirectory() ? walk(path) : [path];
      });
    return walk("");
  }

  /** What has to come back the same: content, size and date. */
  fingerprint(path: string): string {
    const at = join(this.media(), path);
    const { size, mtimeNs } = statSync(at, { bigint: true });
    const sha = createHash("sha256").update(readFileSync(at)).digest("hex");
    return `${path} ${size} ${mtimeNs} ${sha}`;
  }
}
