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

/** A house whose worker is the program, not the fake one. */
async function real(bandwidth = 0) {
  if (!existsSync(WORKER)) {
    throw new Error("build the worker first: scripts/cargo.sh build");
  }
  const dir = mkdtempSync(join(tmpdir(), "freezarr-daemon."));
  cleanup.push(async () => rmSync(dir, { recursive: true }));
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
url = "http://127.0.0.1:${home.port}"
token_file = ${JSON.stringify(token)}
poll_seconds = 1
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
  const start = () => {
    const out = openSync(log, "a");
    const daemon = Bun.spawn([WORKER, "--config", config, "daemon"], {
      env: { PATH: process.env.PATH },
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

  /** Runs the cycle of the web until it holds, while the worker does what it is given. */
  const wait = async (holds: () => boolean) => {
    const end = Date.now() + PATIENCE_MS;
    let cycled = 0;
    while (!holds()) {
      if (Date.now() > end) {
        const said = readFileSync(log, "utf8");
        throw new Error(`it did not happen:\n${said}\n${home.logs.join("\n")}`);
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

  return { home, library, disk, asked, start, wait, reaches, copying };
}

/** A movie whose video takes a few seconds to copy at 8 MiB/s. */
function longMovie(at: Awaited<ReturnType<typeof real>>) {
  const movie = at.home.world.addMovie();
  const content = Buffer.alloc(24 * MIB, "freezarr");
  writeFileSync(join(at.library, VIDEO), content);
  return { movie, content };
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
    const at = await real(8);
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
    const at = await real(8);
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
