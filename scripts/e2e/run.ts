// The cases of the end-to-end test. Jobs are asked for and confirmed through the forms
// of the pages. Each case leaves the library as it found it, but for what it says.

import {
  appendFileSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  BUNNY,
  RELEASE,
  ROOT,
  SERIES,
  sleep,
  SINTEL,
  TEARS,
  until,
  World,
} from "./apps";
import { formsOf, said, Web } from "./web";

const argv = process.argv.slice(2);
/** With what is installed instead of the code. */
const packaged = argv.includes("--packaged");
/** The apps for an installation by hand, and no case. */
const appsOnly = argv.includes("--apps");
if (appsOnly && argv.length > 1) {
  console.error("e2e: --apps takes neither --packaged nor cases");
  process.exit(2);
}
// What gets installed is what was packaged.
const world = new World(packaged || appsOnly);
const web = new Web(world);

const SEASON_2 = `tv/${SERIES}/Season 02`;
const SEASON_1 = `tv/${SERIES}/Season 01`;
const SINTEL_UNIT = `movies/${SINTEL}`;
const TEARS_UNIT = `movies/${TEARS}`;

function check(holds: unknown, what: string): asserts holds {
  if (!holds) throw new Error(what);
}
const same = (found: unknown, wanted: unknown, what: string) =>
  check(
    JSON.stringify(found) === JSON.stringify(wanted),
    `${what}: ${JSON.stringify(found)} instead of ${JSON.stringify(wanted)}`,
  );

const sintel = async () =>
  (await world.app("radarr", "GET", "/movie")).find((m: any) =>
    m.path.endsWith(SINTEL),
  );
const fawlty = async () => (await world.app("sonarr", "GET", "/series"))[0];
const episodes = async (season: number) => {
  const series = await fawlty();
  return world.app(
    "sonarr",
    "GET",
    `/episode?seriesId=${series.id}&seasonNumber=${season}`,
  );
};
const manifest = (unit: string) =>
  JSON.parse(
    readFileSync(join(world.disk(), unit, ".freezarr.json"), "utf8"),
  );
const archivedPage = async () => (await web.get("/archived")).page;
/** Whether `/archived` offers to do that with the unit. */
const offered = async (kind: string, unit: string) =>
  formsOf(await archivedPage()).some((form) => {
    const fields = new Map(form.fields);
    return fields.get("kind") === kind && fields.get("unit") === unit;
  });
/** The files on the disk, but those of `hardlink`, which goes on beside the other cases. */
const onDisk = () =>
  world.list(world.disk()).filter((path) => !path.startsWith(`${TEARS_UNIT}/`));
const sameUnits = (unit: string) =>
  world.list(join(world.media(), unit)).map((p) => `${unit}/${p}`);

/** Asks to discard the unfinished copy of a unit, which `/archived` has to show by itself. */
async function discard(unit: string) {
  await until(`the unfinished copy of ${unit}`, () => offered("discard", unit));
  await web.finish(await web.ofUnit("discard", unit));
  check(!existsSync(join(world.disk(), unit)), `the disk still has ${unit}`);
}

/** Archives Sintel unless it is archived already. */
async function archived() {
  if (await offered("restore", SINTEL_UNIT)) return;
  await web.finish(await web.archive(SINTEL));
}

async function bringBack(unit: string) {
  await web.finish(await web.ofUnit("restore", unit));
}

type Case = () => Promise<void>;

const roundtrip: Case = async () => {
  const items = await world.items();
  const item = (path: string) => {
    const found = items.get(path);
    check(found, `Jellyfin does not have ${path}`);
    return found;
  };
  const user = `userId=${world.jellyfinUser}`;
  for (const path of [world.episode(2, 1), world.movie(SINTEL)]) {
    await world.jellyfin("POST", `/UserPlayedItems/${item(path).Id}?${user}`);
  }
  const half = 100_000_000;
  await world.jellyfin(
    "POST",
    `/UserItems/${item(world.episode(2, 2)).Id}/UserData?${user}`,
    { PlaybackPositionTicks: half },
  );
  const third = (await episodes(2)).find((e: any) => e.episodeNumber === 3);
  await world.app("sonarr", "PUT", "/episode/monitor", {
    episodeIds: [third.id],
    monitored: false,
  });

  const units = [SEASON_2, SINTEL_UNIT];
  const files = units.flatMap(sameUnits).sort();
  check(files.filter((f) => f.endsWith(".srt")).length === 2, "no subtitles");
  const before = files.map((f) => world.fingerprint(f));
  const untouched = sameUnits(SEASON_1).map((f) => world.fingerprint(f));
  const monitored = async () =>
    (await episodes(2)).map((e: any) => [e.episodeNumber, e.monitored]);
  const monitoredBefore = await monitored();

  const season = await web.archive(SERIES, 2);
  const movie = await web.archive(SINTEL);
  await web.finish(season);
  await web.finish(movie);

  for (const unit of units) {
    check(!existsSync(join(world.media(), unit)), `${unit} is still there`);
    same(manifest(unit).status, "released", `the manifest of ${unit}`);
  }
  same(
    sameUnits(SEASON_1).map((f) => world.fingerprint(f)),
    untouched,
    "season 1",
  );
  const series = await fawlty();
  same(
    series.seasons.find((s: any) => s.seasonNumber === 2).monitored,
    false,
    "season 2 monitored",
  );
  same((await sintel()).monitored, false, "Sintel monitored");
  await until("Jellyfin to drop them", async () => {
    const now = await world.items();
    return files.every((f) => !now.has(f));
  });

  await bringBack(SEASON_2);
  await bringBack(SINTEL_UNIT);

  same(files.map((f) => world.fingerprint(f)), before, "what came back");
  same(await monitored(), monitoredBefore, "monitored episodes");
  same((await sintel()).monitored, true, "Sintel monitored");
  await until("Jellyfin to show them as they were", async () => {
    const now = await world.items();
    const data = (path: string) => now.get(path)?.UserData;
    return (
      data(world.episode(2, 1))?.Played === true &&
      data(world.movie(SINTEL))?.Played === true &&
      data(world.episode(2, 2))?.PlaybackPositionTicks === half
    );
  });
  same(onDisk(), [".freezarr-disk.json"], "files on the disk");
};

/** Looked at again every 10 minutes: it is started first and looked at later. */
let hardlinkJob: number | null = null;
const link = () => join(world.dir, "extra-link.mkv");
async function startHardlink() {
  linkSync(join(world.media(), world.movie(TEARS)), link());
  hardlinkJob = await web.archive(TEARS);
  await web.reaches(hardlinkJob, "inspecting", 180, (why) =>
    why.includes("A torrent is still seeding"),
  );
  rmSync(link());
}

const hardlink: Case = async () => {
  check(hardlinkJob !== null, "it did not start");
  await web.reaches(hardlinkJob, "awaiting_confirmation", 11 * 60 + 30);
  await web.cancel(hardlinkJob);
  hardlinkJob = null;
  await discard(TEARS_UNIT);
};

const torrent: Case = async () => {
  const { file, hash } = world.torrent();
  const form = new FormData();
  form.set("torrents", file, `${RELEASE}.torrent`);
  form.set("savepath", "/data/media/dl");
  form.set("category", "radarr");
  form.set("skip_checking", "true");
  await world.qb("/torrents/add", form);
  const movie = await until(
    "Radarr to import the torrent",
    async () => {
      const found = (await world.app("radarr", "GET", "/movie")).find((m: any) =>
        m.path.endsWith(BUNNY),
      );
      return found.hasFile ? found : null;
    },
    480,
  );
  const imported = movie.movieFile.path.replace("/data/media/", "");
  const links = Bun.spawnSync(["stat", "-c", "%h", join(world.media(), imported)]);
  same(links.stdout.toString().trim(), "2", "links of the imported file");
  const history = await world.app(
    "radarr",
    "GET",
    `/history/movie?movieId=${movie.id}`,
  );
  const record = history.find(
    (h: any) => h.eventType === "downloadFolderImported",
  );
  same(record?.downloadId?.toLowerCase(), hash, "downloadId in the history");

  const first = await web.archive(BUNNY);
  await web.reaches(first, "inspecting", 180, (why) =>
    why.includes("A torrent is still seeding"),
  );
  await web.cancel(first);
  await world.qb("/torrents/stop", { hashes: hash });
  const second = await web.archive(BUNNY);
  const page = await web.confirmation(second);
  check(
    page.includes("The torrent is still in the client"),
    `no warning of the torrent: ${said(page)}`,
  );
  await web.cancel(second);
  await discard(`movies/${BUNNY}`);
};

const appDown: Case = async () => {
  const form = await web.archiveForm(SINTEL);
  await world.docker("kill", "radarr");
  try {
    const answer = await web.send(form);
    same(answer.status, 502, "with Radarr stopped");
    check(
      said(answer.page).includes("Radarr cannot be reached"),
      `the page does not say it: ${said(answer.page)}`,
    );
  } finally {
    await world.docker("start", "radarr");
  }
  await world.ready("radarr");
  const id = await web.archive(SINTEL);
  await world.docker("kill", "radarr");
  try {
    await until("the job to wait for Radarr", async () =>
      (await web.job(id)).why.includes("An app is not answering"),
    );
  } finally {
    await world.docker("start", "radarr");
  }
  await world.ready("radarr");
  await web.reaches(id, "awaiting_confirmation");
  await web.cancel(id);
  await discard(SINTEL_UNIT);
};

const discardCase: Case = async () => {
  const before = sameUnits(SINTEL_UNIT).map((f) => world.fingerprint(f));
  const id = await web.archive(SINTEL);
  await web.reaches(id, "awaiting_confirmation");
  await web.cancel(id);
  await discard(SINTEL_UNIT);
  same(
    sameUnits(SINTEL_UNIT).map((f) => world.fingerprint(f)),
    before,
    "the library",
  );
  await until("the copy to leave the page", async () =>
    !(await offered("discard", SINTEL_UNIT)),
  );
};

const reread: Case = async () => {
  await archived();
  await world.startWeb("data-new");
  await web.signIn();
  check(
    !(await offered("restore", SINTEL_UNIT)),
    "a new database already has it",
  );
  await web.readDisk();
  await until("the archive to be listed", () => offered("restore", SINTEL_UNIT));
  await bringBack(SINTEL_UNIT);
};

const requestedAgain: Case = async () => {
  await archived();
  check(
    !(await archivedPage()).includes("Someone asked for it again"),
    "it is said before anyone asked",
  );
  const movie = await sintel();
  await world.app("radarr", "PUT", "/movie/editor", {
    movieIds: [movie.id],
    monitored: true,
  });
  check(
    (await archivedPage()).includes("Someone asked for it again"),
    "/archived does not say that it was asked for again",
  );
  await world.app("radarr", "PUT", "/movie/editor", {
    movieIds: [movie.id],
    monitored: false,
  });
  await bringBack(SINTEL_UNIT);
};

const proxy: Case = async () => {
  const base = `https://localhost:${world.ports.caddy}`;
  let cookie = "";
  const ask = async (path: string, form?: Record<string, string>, origin = base) => {
    const answer = await fetch(`${base}${path}`, {
      method: form ? "POST" : "GET",
      redirect: "manual",
      headers: { cookie, ...(form && { origin }) },
      ...(form && { body: new URLSearchParams(form) }),
      tls: { rejectUnauthorized: false },
    } as RequestInit);
    return {
      status: answer.status,
      location: answer.headers.get("location"),
      set: answer.headers.get("set-cookie"),
      page: await answer.text(),
    };
  };
  const login = await ask("/login", { password: world.password });
  same(login.status, 303, "sign-in");
  cookie = login.set!.split(";")[0]!;
  world.secrets.push(cookie.slice(cookie.indexOf("=") + 1));
  const csrf = async () =>
    /name="_csrf" value="([^"]+)"/.exec((await ask("/jobs")).page)![1]!;
  const spanish = { _csrf: await csrf(), language: "es" };
  same((await ask("/language", spanish, "https://elsewhere.invalid")).status, 403, "another origin");
  same((await ask("/language", spanish)).status, 303, "to Spanish");
  check((await ask("/jobs")).page.includes('<html lang="es">'), "not Spanish");
  same((await ask("/language", { _csrf: await csrf(), language: "en" })).status, 303, "to English");
  check((await ask("/jobs")).page.includes('<html lang="en">'), "not English");
  same((await ask("/logout", { _csrf: await csrf() })).status, 303, "sign-out");
  const after = await ask("/");
  same([after.status, after.location], [303, "/login"], "after signing out");
  if (world.packaged) await untrustedCertificate();
};

/** Without the CA of the web the worker says why and is not seen; with it, it is. */
async function untrustedCertificate() {
  const seenNow = async () =>
    /Worker seen \d+ seconds? ago/.test((await web.get("/jobs")).page);
  await world.kill("worker");
  await until("the last sight of the worker to age", async () => !(await seenNow()), 90);
  const before = readFileSync(world.log("worker"), "utf8").length;
  await world.startWorker(0, [], false);
  try {
    await until("the worker to refuse the certificate", async () =>
      readFileSync(world.log("worker"), "utf8")
        .slice(before)
        .includes("certificate is not trusted"),
    );
    await sleep(3000);
    check(!(await seenNow()), "the web saw a worker that does not trust it");
  } finally {
    await world.startWorker();
  }
  await until("the header to show the worker", seenNow, 60);
}

const browser: Case = async () => {
  await world.browser("plain", { title: SINTEL });
  // Slow enough to watch, with something that takes a while to copy.
  const extra = join(world.media(), SINTEL_UNIT, "extras.bin");
  writeFileSync(extra, Buffer.alloc(48 << 20, "freezarr"));
  await world.startWorker(2);
  try {
    await sleep(2000);
    const id = await web.archive(SINTEL);
    await world.browser("live", { job: id });
    await web.cancel(id);
    // Cancelled in the middle of the copy: its temporaries go, and there is no copy to discard.
    await until("the temporaries to go", async () =>
      onDisk().every((path) => path === ".freezarr-disk.json"),
    );
  } finally {
    rmSync(extra, { force: true });
    await world.startWorker();
  }
};

/** `--packaged` only: the SSH connection goes in the middle of a copy. */
const sshCut: Case = async () => {
  // Copied first, being first by name, and big enough to have time to cut.
  const big = join(world.media(), SINTEL_UNIT, "0-big.mkv");
  copyFileSync(join(world.media(), world.movie(SINTEL)), big);
  appendFileSync(big, Buffer.alloc(200 << 20, "freezarr"));
  try {
    await world.startWorker(10);
    await sleep(2000);
    const id = await web.archive(SINTEL);
    await until("the copy to be under way", async () =>
      (await web.job(id)).page.includes('class="speed"'),
    );
    await world.docker("stop", "sshd");
    try {
      await web.reaches(id, "copying", 180, (why) =>
        why.includes("The library cannot be reached"),
      );
    } finally {
      await world.docker("start", "sshd");
    }
    await web.reaches(id, "awaiting_confirmation");
    await web.cancel(id);
    await discard(SINTEL_UNIT);
  } finally {
    rmSync(big, { force: true });
    await world.startWorker();
  }
};

interface View {
  name: string;
  path: string;
  /** What has to be on the page for it to be in the state that is captured. */
  shows: string[];
  signedOut?: true;
}

const capture = (views: View[]) => world.browser("screens", { views });
const jobView = (name: string, id: number, ...shows: string[]): View => ({
  name,
  path: `/jobs/${id}`,
  shows,
});

async function captureConfirmation(name: string, id: number) {
  await web.reaches(id, "awaiting_confirmation", 900);
  await capture([
    { name, path: `/jobs/${id}/confirm`, shows: ['form[action$="/confirm"]'] },
  ]);
}

/** Something of each: archived and asked for again, and an unfinished copy. */
async function capturePages() {
  const done = await web.archive(SERIES, 1);
  await web.finish(done);
  const series = await fawlty();
  const monitor = async (monitored: boolean) => {
    const now = await fawlty();
    await world.app("sonarr", "PUT", `/series/${series.id}`, {
      ...now,
      seasons: now.seasons.map((s: any) =>
        s.seasonNumber === 1 ? { ...s, monitored } : s,
      ),
    });
  };
  await monitor(true);
  const given = await web.archive(SINTEL);
  await web.reaches(given, "awaiting_confirmation");
  await web.cancel(given);
  await until("the unfinished copy", () => offered("discard", SINTEL_UNIT));
  await capture([
    { name: "login", path: "/login", shows: ["#password"], signedOut: true },
    { name: "library", path: "/", shows: ["main h3"] },
    { name: "jobs", path: "/jobs", shows: ['main a[href^="/jobs/"]'] },
    jobView("job", done, ".state-done"),
    {
      name: "archived",
      path: "/archived",
      shows: [".warning", 'input[value="discard"]', 'input[value="restore"]'],
    },
  ]);
  await monitor(false);
}

async function captureConfirmations() {
  const discarding = await web.ofUnit("discard", SINTEL_UNIT);
  await captureConfirmation("confirm-discard", discarding);
  await web.finish(discarding);

  const restoring = await web.ofUnit("restore", SEASON_1);
  await captureConfirmation("confirm-restore", restoring);
  await web.finish(restoring);

  const asked = await web.archive(SERIES, 2);
  await captureConfirmation("confirm-archive", asked);
  await web.cancel(asked);
  await discard(SEASON_2);
}

async function captureWaitingAndFailed() {
  linkSync(join(world.media(), world.movie(TEARS)), link());
  try {
    const waiting = await web.archive(TEARS);
    await web.reaches(waiting, "inspecting", 180, (why) =>
      why.includes("A torrent is still seeding"),
    );
    await capture([jobView("job-waiting", waiting, "p.wait")]);
    await web.cancel(waiting);
  } finally {
    rmSync(link(), { force: true });
  }

  const foreign = join(world.disk(), TEARS_UNIT, `${TEARS}.mkv`);
  mkdirSync(join(foreign, ".."), { recursive: true });
  writeFileSync(foreign, "another content");
  try {
    const failing = await web.archive(TEARS);
    await web.reaches(failing, "failed");
    await capture([jobView("job-failed", failing, ".state-failed", "p.error + .detail")]);
    await web.cancel(failing);
  } finally {
    rmSync(foreign, { force: true });
  }
}

async function captureCopyingAndPaused() {
  // Copied first, being first by name, and slow enough for the eight captures.
  const extra = join(world.media(), SINTEL_UNIT, "0-extra.bin");
  writeFileSync(extra, Buffer.alloc(200 << 20, "freezarr"));
  try {
    await world.startWorker(2, [["test", "!", "-e", world.busy()]]);
    await sleep(2000);
    const id = await web.archive(SINTEL);
    const shows = async (what: string) => (await web.job(id)).page.includes(what);
    await until("the copy to have a speed", () => shows('class="speed"'));
    await capture([jobView("job-copying", id, ".state-copying", ".speed", ".eta")]);
    // The pause starts when the worker gets to the next file.
    writeFileSync(world.busy(), "");
    await until("the pause", () => shows("the computer of the disk is busy"), 240);
    await capture([jobView("job-paused", id, "p.wait .detail")]);
    await web.cancel(id);
  } finally {
    rmSync(world.busy(), { force: true });
    rmSync(extra, { force: true });
    await world.startWorker();
  }
  await until("the temporaries to go", async () =>
    onDisk().every((path) => path === ".freezarr-disk.json"),
  );
}

const screens: Case = async () => {
  const folder = join(ROOT, ".cache/screens");
  mkdirSync(folder, { recursive: true });
  const pictures = () => readdirSync(folder).filter((f) => f.endsWith(".png"));
  for (const old of pictures()) rmSync(join(folder, old));
  await capturePages();
  await captureConfirmations();
  await captureWaitingAndFailed();
  await captureCopyingAndPaused();
  same(pictures().length, 96, "captures");
};

const secrets: Case = async () => {
  if (world.packaged) await world.keepWebLog();
  for (const name of ["web", "worker"]) {
    const log = readFileSync(world.log(name), "utf8");
    check(log.length > 0, `the log of the ${name} is empty`);
    const found = world.secrets.filter((s) => s && log.includes(s)).length;
    same(found, 0, `secrets in the log of the ${name}`);
  }
};

/** In the order they run: `hardlink` is started first and ends before the database is new. */
const CASES: Record<string, Case> = {
  roundtrip,
  torrent,
  "app-down": appDown,
  discard: discardCase,
  "requested-again": requestedAgain,
  proxy,
  browser,
  hardlink,
  reread,
  screens,
  ...(packaged && { "ssh-cut": sshCut }),
  secrets,
};

/** `--packaged`: the web, with nobody asking it anything for a minute, uses less than 128 MiB. */
async function atRest() {
  const LIMIT = 128;
  await world.kill("worker");
  await sleep(60_000);
  const container = (await world.compose("ps", "--quiet", "freezarr")).trim();
  const health = await world.run([
    "docker",
    "inspect",
    "--format",
    "{{.State.Health.Status}}",
    container,
  ]);
  same(health.trim(), "healthy", "the container of the web");
  const stats = await world.run([
    "docker",
    "stats",
    "--no-stream",
    "--format",
    "{{.MemUsage}}",
    container,
  ]);
  const found = /^([\d.]+)(KiB|MiB|GiB)/.exec(stats);
  check(found, `docker stats says ${stats}`);
  const scale = { KiB: 1 / 1024, MiB: 1, GiB: 1024 }[found[2] as "MiB"];
  const used = Number(found[1]) * scale;
  console.log(`e2e: the web at rest uses ${used.toFixed(1)} MiB`);
  check(used < LIMIT, `the web at rest uses ${used} MiB, not less than ${LIMIT}`);
}

/** What a case that failed may have left open. */
async function tidy() {
  const { page } = await web.get("/jobs");
  for (const [, id] of page.matchAll(/href="\/jobs\/(\d+)"/g)) {
    if (Number(id) === hardlinkJob) continue;
    const { page: job } = await web.get(`/jobs/${id}`);
    const cancel = formsOf(job).find((f) => f.action.endsWith("/cancel"));
    if (cancel !== undefined) await web.send(cancel);
  }
}

async function main(): Promise<number> {
  const asked = argv.filter((name) => name !== "--packaged");
  const unknown = asked.filter((name) => !Object.hasOwn(CASES, name));
  if (unknown.length > 0) {
    console.error(`e2e: unknown case ${unknown.join(", ")}: ${Object.keys(CASES).join(" ")}`);
    return 2;
  }
  const names = Object.keys(CASES).filter(
    (name) => asked.length === 0 || asked.includes(name),
  );
  let failed = 0;
  await world.start();
  await web.signIn();
  let early: Error | null = null;
  if (names.includes("hardlink")) {
    await startHardlink().catch((error: Error) => (early = error));
  }
  for (const name of names) {
    // What fails because it is being stopped says nothing.
    if (stopping) break;
    try {
      if (name === "hardlink" && early !== null) throw early;
      await CASES[name]!();
      if (stopping) break;
      console.log(`ok ${name}`);
    } catch (error) {
      if (stopping) break;
      failed += 1;
      console.log(`FAIL ${name}: ${(error as Error).message}`);
      await tidy().catch(() => {});
    }
  }
  if (packaged && !stopping) {
    await atRest().catch((error: Error) => {
      if (stopping) return;
      failed += 1;
      console.log(`FAIL memory: ${error.message}`);
    });
  }
  // A run that was cut says nothing of how it ended.
  if (stopping) return 130;
  console.log(
    failed === 0
      ? `e2e: ok (${names.length} cases)`
      : `e2e: ${failed} of ${names.length} cases failed`,
  );
  return failed === 0 ? 0 : 1;
}

/** `--apps`: leaves everything up until a signal, which is what ends it. */
async function serveApps(): Promise<never> {
  const folder = await world.startForInstaller();
  console.log(`e2e: apps ready\n${folder}\nstop with: kill ${process.pid}`);
  // A signal handler does not keep the process alive.
  setInterval(() => {}, 3600_000);
  return new Promise<never>(() => {});
}

let stopping = false;
// Closing the terminal sends SIGHUP, and after it there is nowhere to write: the way out goes on.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", () => {});
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.error("e2e: stopping");
    world.stop().finally(() => process.exit(130));
  });
}

let status = 1;
try {
  status = appsOnly ? await serveApps() : await main();
} catch (error) {
  if (!stopping) console.error(`e2e: ${(error as Error).message}`);
} finally {
  if (!stopping) await world.stop();
}
if (!stopping) process.exit(status);
