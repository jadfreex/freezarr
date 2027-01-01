// The web and the real worker with its real agent, both on folders that go away. Only the apps
// are made up. It needs the worker built: `scripts/check.sh` builds it before this runs.

import { afterEach, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { progressOf } from "../src/jobs/progress";
import type { Job } from "../src/jobs/store";
import { type House, house } from "./house";
import type { LibraryFile, Shelf } from "./world";

const WORKER = join(
  import.meta.dir,
  "../../worker/target/debug/freezarr-worker",
);
const MOVIE = "movies/Invented Movie (2003)";
const VIDEO = `${MOVIE}/Invented Movie (2003).mkv`;
const WORDS = `${MOVIE}/Invented Movie (2003).es.srt`;
const MIB = 1 << 20;
const HOUR = 3600_000;
/** How often the cycle of the web runs here. Each time, its clock goes 5 s on. */
const CYCLE_MS = 700;
const PATIENCE_MS = 60_000;
const TEST_MS = 120_000;

/** The library as the fake apps see it: what is in the folder that the agent serves. */
class Folder implements Shelf {
  constructor(private root: string) {}

  keys(folder = ""): string[] {
    const found = readdirSync(join(this.root, folder), { withFileTypes: true });
    return found.flatMap((entry) => {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      return entry.isDirectory() ? this.keys(path) : [path];
    });
  }

  get(path: string): LibraryFile | undefined {
    const at = join(this.root, path);
    if (!existsSync(at)) return undefined;
    const stat = statSync(at, { bigint: true });
    return {
      size: Number(stat.size),
      mtime_ns: String(stat.mtimeNs),
      ino: String(stat.ino),
      nlink: Number(stat.nlink),
      content: readFileSync(at, "latin1"),
    };
  }

  has(path: string): boolean {
    return existsSync(join(this.root, path));
  }

  set(path: string, file: LibraryFile): void {
    mkdirSync(dirname(join(this.root, path)), { recursive: true });
    writeFileSync(join(this.root, path), file.content);
  }

  delete(path: string): void {
    rmSync(join(this.root, path), { force: true });
  }

  *[Symbol.iterator](): Iterator<[string, LibraryFile]> {
    for (const path of this.keys()) {
      const file = this.get(path);
      if (file !== undefined) yield [path, file];
    }
  }
}

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const each of cleanup.reverse()) await each();
  cleanup = [];
});

/** A folder that goes away with the test. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "freezarr-daemon."));
  cleanup.push(async () => rmSync(dir, { recursive: true }));
  return dir;
}

interface Setup {
  /** In MiB/s; 0 is as fast as it goes. */
  bandwidth?: number;
  /** Where the worker asks, if not the web itself. */
  url?: (port: number) => string;
  /** A script that fails while the machine is busy. It gets the folder of the test. */
  idle?: string;
}

/** A house whose worker is the program, not the fake one. */
async function real({ bandwidth = 0, url, idle }: Setup = {}) {
  if (!existsSync(WORKER)) {
    throw new Error("build the worker first: scripts/cargo.sh build");
  }
  const dir = scratch();
  const library = join(dir, "library");
  const disk = join(dir, "disk");
  mkdirSync(library);
  mkdirSync(disk);
  const home: House = await house({ library: new Folder(library) });
  cleanup.push(async () => home.stop());
  home.worker.on = false;

  const token = join(dir, "token");
  writeFileSync(token, home.bearer.replace("Bearer ", ""), { mode: 0o600 });
  // What the agent is asked is kept, to see where a copy goes on from.
  const asked = join(dir, "agent.log");
  const command = [
    "sh",
    "-c",
    'tee -a "$1" | "$0" agent --root "$2"',
    WORKER,
    asked,
    library,
  ];
  const script = join(dir, "idle.sh");
  if (idle !== undefined) writeFileSync(script, idle);
  const busy = idle === undefined ? [] : [["sh", script, dir]];
  const web = url?.(home.port!) ?? `http://127.0.0.1:${home.port}`;
  const config = join(dir, "worker.toml");
  const configure = (id: string) =>
    writeFileSync(
      config,
      `[library]
command = ${JSON.stringify(command)}
bandwidth_mib_s = ${bandwidth}
[archive]
root = ${JSON.stringify(disk)}
disk_id = ${JSON.stringify(id)}
min_free_gib = 0
[library_limits]
min_free_gib = 0
[web]
url = ${JSON.stringify(web)}
token_file = ${JSON.stringify(token)}
poll_seconds = 1
[busy]
idle_commands = ${JSON.stringify(busy)}
[power]
inhibit_sleep = false
`,
    );
  configure("");
  const made = Bun.spawnSync([WORKER, "--config", config, "init-disk"]);
  const id = /^disk_id = "(.+)"$/m.exec(made.stdout.toString())?.[1];
  if (id === undefined) throw new Error(made.stderr.toString());
  configure(id);

  const log = join(dir, "worker.log");
  const start = (env: Record<string, string> = {}, ...args: string[]) => {
    const out = openSync(log, "a");
    const daemon = Bun.spawn([WORKER, "--config", config, "daemon", ...args], {
      env: { PATH: process.env.PATH, ...env },
      stdin: "ignore",
      stdout: "ignore",
      stderr: out,
    });
    closeSync(out);
    cleanup.push(async () => {
      daemon.kill("SIGKILL");
      await daemon.exited;
    });
    return daemon;
  };
  /** What the worker has logged. */
  const said = () => readFileSync(log, "utf8");

  /** Runs the cycle of the web until it holds, while the worker does what it is given. */
  const wait = async (holds: () => boolean) => {
    const end = Date.now() + PATIENCE_MS;
    let cycled = 0;
    while (!holds()) {
      if (Date.now() > end) {
        throw new Error(
          `it did not happen:\n${said()}\n${home.logs.join("\n")}`,
        );
      }
      if (Date.now() - cycled >= CYCLE_MS) {
        await home.tick();
        cycled = Date.now();
      }
      await Bun.sleep(50);
    }
  };
  const reaches = (job: number, is: (job: Job) => boolean) =>
    wait(() => is(home.job(job)));

  /** The bytes of the temporary on the disk that is furthest on, or 0. */
  const copying = () => {
    const folder = join(disk, MOVIE);
    if (!existsSync(folder)) return 0;
    const sizes = readdirSync(folder)
      .filter((name) => name.endsWith(".tmp"))
      .map((name) => statSync(join(folder, name), { throwIfNoEntry: false }));
    return Math.max(0, ...sizes.map((stat) => stat?.size ?? 0));
  };

  const at = { home, dir, library, disk, asked };
  return { ...at, start, said, wait, reaches, copying };
}

/** A movie whose video takes a few seconds to copy at 8 MiB/s. */
function longMovie(at: Awaited<ReturnType<typeof real>>) {
  const movie = at.home.world.addMovie();
  const content = Buffer.alloc(24 * MIB, "freezarr");
  writeFileSync(join(at.library, VIDEO), content);
  return { movie, content };
}

interface Front {
  tls?: { cert: string; key: string };
  /** What it answers 502 to, by the body. */
  down?: (body: string) => boolean;
}

/** A server in front of the web, as a proxy is; returns where it listens. */
function front(port: number, { tls, down }: Front): string {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    ...(tls !== undefined && { tls }),
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      const body = await request.text();
      if (down?.(body)) return new Response("made up", { status: 502 });
      const { method, headers } = request;
      return fetch(`http://127.0.0.1:${port}${pathname}`, {
        method,
        headers,
        body,
      });
    },
  });
  cleanup.push(async () => void server.stop(true));
  return `${tls ? "https" : "http"}://127.0.0.1:${server.port}`;
}

/** A CA of the test's own and a certificate of this machine that it signs, made now. */
function certificates() {
  const dir = scratch();
  const openssl = (...args: string[]) => {
    const run = Bun.spawnSync(["openssl", ...args], { cwd: dir });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  };
  const key = "-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes";
  const request = (...args: string[]) =>
    openssl("req", ...key.split(" "), ...args);
  writeFileSync(
    join(dir, "server.ext"),
    "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n",
  );
  request(
    ...["-x509", "-days", "2", "-subj", "/CN=freezarr test CA"],
    ...["-keyout", "ca.key", "-out", "ca.pem"],
  );
  request(
    ...["-subj", "/CN=127.0.0.1"],
    ...["-keyout", "server.key", "-out", "server.csr"],
  );
  openssl(
    ...["x509", "-req", "-days", "2", "-extfile", "server.ext"],
    ...["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial"],
    ...["-in", "server.csr", "-out", "server.pem"],
  );
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  const tls = { cert: read("server.pem"), key: read("server.key") };
  return { ca: join(dir, "ca.pem"), tls };
}

/** Another video in the place of the one that was copied, with its name and size. */
function replaced(library: string): string {
  const at = join(library, VIDEO);
  const other = readFileSync(at, "latin1").toUpperCase();
  writeFileSync(`${at}.new`, other, "latin1");
  renameSync(`${at}.new`, at);
  return other;
}

const confirmable = (job: Job) => job.state === "awaiting_confirmation";

test(
  "a movie goes to the disk and comes back with nobody but the worker",
  async () => {
    const at = await real();
    const { home, library, disk } = at;
    const movie = home.world.addMovie();
    const files = () =>
      [VIDEO, WORDS].map((path) => home.world.library.get(path));
    const before = files();

    const id = await home.archiveMovie(movie.id);
    expect(home.job(id).state).toBe("queued");
    at.start();
    await at.reaches(id, confirmable);
    expect(readFileSync(join(disk, VIDEO), "utf8")).toBe(before[0]!.content);

    await home.confirm(id);
    await at.reaches(id, (job) => job.state === "done");
    expect(existsSync(join(library, VIDEO))).toBe(false);
    expect(existsSync(join(library, WORDS))).toBe(false);

    const back = await home.ofUnits("restore", MOVIE);
    await at.reaches(back, confirmable);
    const restored = files().map((f) => [f?.content, f?.mtime_ns]);
    expect(restored).toEqual(before.map((f) => [f?.content, f?.mtime_ns]));

    await home.confirm(back);
    await at.reaches(back, (job) => job.state === "done");
    expect(existsSync(join(disk, VIDEO))).toBe(false);
  },
  TEST_MS,
);

test(
  "a worker killed in the middle of a copy goes on where it was",
  async () => {
    const at = await real({ bandwidth: 8 });
    const { movie, content } = longMovie(at);
    const id = await at.home.archiveMovie(movie.id);
    const daemon = at.start();
    await at.wait(() => at.copying() >= 12 * MIB);
    daemon.kill("SIGKILL");
    await daemon.exited;
    expect(at.copying()).toBeGreaterThanOrEqual(12 * MIB);

    const already = statSync(at.asked).size;
    at.start();
    await at.reaches(id, confirmable);
    expect(readFileSync(join(at.disk, VIDEO)).equals(content)).toBe(true);
    const asked = readFileSync(at.asked).subarray(already).toString("latin1");
    const reads = [
      ...asked.matchAll(/"op":"read","path":"([^"]+)","offset":(\d+)/g),
    ].filter(([, path]) => path === VIDEO);
    expect(reads.length).toBeGreaterThan(0);
    expect(Number(reads[0]![2])).toBeGreaterThanOrEqual(8 * MIB);
  },
  TEST_MS,
);

test(
  "without the mark of the disk the job waits, and goes on once it is back",
  async () => {
    const at = await real({ bandwidth: 8 });
    const { movie, content } = longMovie(at);
    const id = await at.home.archiveMovie(movie.id);
    at.start();
    await at.wait(() => at.copying() > 0);
    const mark = join(at.disk, ".freezarr-disk.json");
    renameSync(mark, `${at.disk}.mark`);

    await at.reaches(id, (job) => job.waitReason === "disk_missing");
    expect(at.home.job(id).state).toBe("copying");
    expect(existsSync(join(at.disk, VIDEO))).toBe(false);

    renameSync(`${at.disk}.mark`, mark);
    await at.reaches(id, confirmable);
    expect(at.home.job(id).waitReason).toBeNull();
    expect(readFileSync(join(at.disk, VIDEO)).equals(content)).toBe(true);
  },
  TEST_MS,
);

test(
  "a web with a certificate of a private CA is reached only with its root",
  async () => {
    const { ca, tls } = certificates();
    const at = await real({ url: (port) => front(port, { tls }) });
    const polled = () =>
      at.home.db.query("SELECT 1 FROM worker").get() !== null;

    const without = at.start();
    await at.wait(() => at.said().includes("certificate is not trusted"));
    expect(polled()).toBe(false);
    without.kill("SIGKILL");
    await without.exited;

    at.start({ SSL_CERT_FILE: ca });
    await at.wait(polled);
  },
  TEST_MS,
);

test(
  "the web takes a list that is under 16 MiB compact, and is told of one that is over",
  async () => {
    const at = await real();
    const { home, disk } = at;
    const records = Array.from({ length: 30_000 }, (_, i) => ({
      path: `${String(i).padStart(6, "0")}.mkv`,
      size: 1,
      mtime_ns: "1",
      sha256: "0".repeat(64),
      tracked: false,
    }));
    const unit = (n: number) => `movies/Invented ${n} (2003)`;
    const manifest = (n: number) => {
      mkdirSync(join(disk, unit(n)), { recursive: true });
      const said = {
        schema: 1,
        status: "verified",
        release_started: false,
        unit: unit(n),
        kind: "movie",
        title: "Invented",
        year: 2003,
        season: null,
        ids: { tvdb: null, tmdb: n, imdb: null },
        archived_at: "2001-01-01T00:00:00Z",
        files: records,
        monitoring: null,
      };
      writeFileSync(
        join(disk, unit(n), ".freezarr.json"),
        JSON.stringify(said),
      );
    };
    const results = () =>
      (
        home.db
          .query(
            `SELECT result FROM tasks
             WHERE kind = 'list_archives' AND result IS NOT NULL ORDER BY id`,
          )
          .all() as { result: string }[]
      ).map(({ result }) => JSON.parse(result));
    /** Asks for the list of the disk, and returns what the web got. */
    const read = async () => {
      const before = results().length;
      await home.post("/archived/read");
      await at.wait(() => results().length > before);
      return results()[before];
    };
    at.start();

    for (const n of [0, 1, 2]) manifest(n);
    const taken = await read();
    expect(taken.status).toBe("ok");
    expect(taken.output.manifests.length).toBe(3);
    // With indentation it would not fit: it is sent compact.
    expect(JSON.stringify(taken).length).toBeLessThan(16 * MIB);
    expect(JSON.stringify(taken, null, 2).length).toBeGreaterThan(16 * MIB);

    for (const n of [3, 4]) manifest(n);
    expect(await read()).toEqual({
      status: "failed",
      code: "unsupported",
      retryable: false,
      message: "the result is bigger than what the web or its proxy accepts",
    });

    // And it goes on working.
    for (const n of [3, 4]) rmSync(join(disk, unit(n)), { recursive: true });
    expect((await read()).status).toBe("ok");
  },
  TEST_MS,
);

test(
  "a video replaced while a recheck waits for the machine is not deleted",
  async () => {
    // Busy from the first listing of the library after the test arms it, until it disarms.
    // The pause lets `tee` write what the agent was asked.
    const idle = `sleep 0.2
[ -e "$1/armed" ] || exit 0
tail -c "+$(($(cat "$1/armed") + 1))" "$1/agent.log" | grep -q '"op":"list"' && exit 1
exit 0
`;
    const at = await real({ idle });
    const { home, library } = at;
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    at.start();
    await at.reaches(id, confirmable);

    // More than a day after the copy, so the recheck reads it again, and waits to do so.
    home.world.now += 25 * HOUR;
    const armed = join(at.dir, "armed");
    writeFileSync(armed, String(statSync(at.asked).size));
    await home.confirm(id);
    await at.wait(() => at.said().includes("waiting: sh says it is busy"));
    const other = replaced(library);
    rmSync(armed);

    const video = join(library, VIDEO);
    await at.wait(
      () => home.codes(id).includes("invalidated") || !existsSync(video),
    );
    expect(readFileSync(video, "latin1")).toBe(other);
    expect(home.job(id).attempt).toBe(2);
  },
  TEST_MS,
);

test(
  "a recheck that could not be delivered in time is done again",
  async () => {
    let down = false;
    let held = 0;
    const at = await real({
      url: (port) =>
        front(port, {
          down: (body) => {
            const it = down && body.includes('"recheck_source"');
            if (it) held++;
            return it;
          },
        }),
    });
    const { home, library } = at;
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    // 2 s instead of the 5 minutes: less than the wait before trying again.
    at.start({}, "--recheck-expires-after", "2");
    await at.reaches(id, confirmable);

    down = true;
    await home.confirm(id);
    await at.wait(() => held > 0);
    // Hours go by with the web unreachable, and meanwhile the video is another one.
    const other = replaced(library);
    home.world.now += 3 * HOUR;
    down = false;

    const video = join(library, VIDEO);
    await at.wait(
      () => home.codes(id).includes("invalidated") || !existsSync(video),
    );
    expect(readFileSync(video, "latin1")).toBe(other);
    expect(at.said()).toContain(
      "the check expired before it could be delivered",
    );
  },
  TEST_MS,
);

test(
  "a video copied back by hand with other content keeps the copy",
  async () => {
    const at = await real();
    const { home, dir, library, disk } = at;
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    at.start();
    await at.reaches(id, confirmable);
    await home.confirm(id);
    await at.reaches(id, (job) => job.state === "done");

    const back = await home.ofUnits("restore", MOVIE);
    await at.reaches(back, (job) => job.state === "checking_library");
    const video = join(library, VIDEO);
    const aside = join(dir, "aside");
    renameSync(video, aside);
    await at.reaches(back, (job) => job.state === "failed");
    expect(home.job(back).error?.code).toBe("videos_changed");

    // Another content, with the size and the date of the one that was copied.
    const other = readFileSync(aside, "latin1").toUpperCase();
    writeFileSync(video, other, "latin1");
    Bun.spawnSync(["touch", "-r", aside, video]);
    expect(statSync(video, { bigint: true }).mtimeNs).toBe(
      statSync(aside, { bigint: true }).mtimeNs,
    );
    await home.ask(`/jobs/${back}/retry`);
    await at.reaches(back, confirmable);
    await home.confirm(back);

    const copy = join(disk, VIDEO);
    await at.wait(
      () => home.codes(back).includes("invalidated") || !existsSync(copy),
    );
    expect(existsSync(copy)).toBe(true);
    expect(readFileSync(video, "latin1")).toBe(other);
  },
  TEST_MS,
);

test(
  "a video changed by hand while the confirmation waits keeps the copy",
  async () => {
    const at = await real();
    const { home, dir, library, disk } = at;
    const movie = home.world.addMovie();
    const id = await home.archiveMovie(movie.id);
    at.start();
    await at.reaches(id, confirmable);
    await home.confirm(id);
    await at.reaches(id, (job) => job.state === "done");

    const back = await home.ofUnits("restore", MOVIE);
    await at.reaches(back, confirmable);
    // Written over, as `cp -p` does: the size, the date and the inode are those of before.
    const video = join(library, VIDEO);
    const aside = join(dir, "aside");
    Bun.spawnSync(["cp", "-p", video, aside]);
    const before = statSync(video, { bigint: true });
    const other = readFileSync(video, "latin1").toUpperCase();
    writeFileSync(video, other, "latin1");
    Bun.spawnSync(["touch", "-r", aside, video]);
    const after = statSync(video, { bigint: true });
    expect([after.ino, after.size, after.mtimeNs]).toEqual([
      before.ino,
      before.size,
      before.mtimeNs,
    ]);
    await home.confirm(back);

    const copy = join(disk, VIDEO);
    await at.reaches(back, (job) => ["failed", "done"].includes(job.state));
    expect(existsSync(copy)).toBe(true);
    expect(home.job(back).state).toBe("failed");
    expect(readFileSync(video, "latin1")).toBe(other);
  },
  TEST_MS,
);

test(
  "busy between two files: the page says the pause, and the job goes on",
  async () => {
    // The worker asks this while it works: busy while the flag is there.
    const at = await real({ bandwidth: 8, idle: 'test ! -e "$1/busy"\n' });
    const { home, dir, library } = at;
    const { movie, content } = longMovie(at);
    // A third file, after the video, long enough to be seen moving once it goes on.
    const last = `${MOVIE}/Invented Movie (2003).nfo`;
    writeFileSync(join(library, last), Buffer.alloc(80 * MIB, "extras"));
    const id = await home.archiveMovie(movie.id);
    at.start();
    await at.wait(() => at.copying() >= 8 * MIB);
    writeFileSync(join(dir, "busy"), "");

    await at.wait(() => progressOf(home.db, id)?.busy != null);
    const paused = (await home.get(`/jobs/${id}`)).text;
    expect(paused).toContain("Paused: the computer of the disk is busy");
    expect(paused).toContain("says it is busy");
    expect(paused).not.toContain("MB/s");
    expect(paused).not.toContain(" left<");
    expect(home.job(id).waitReason).toBeNull();
    expect(home.job(id).state).toBe("copying");

    rmSync(join(dir, "busy"));
    await at.wait(() => progressOf(home.db, id)?.rate != null);
    const going = (await home.get(`/jobs/${id}`)).text;
    expect(going).not.toContain("Paused");
    expect(going).toContain("MB/s");
    expect(going).toContain(" left<");

    await at.reaches(id, confirmable);
    expect(readFileSync(join(at.disk, VIDEO))).toEqual(content);
    await home.confirm(id);
    await at.reaches(id, (job) => job.state === "done");
  },
  TEST_MS,
);
