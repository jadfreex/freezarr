// The web can stop at any moment: started again, the jobs end as if it had not. It is cut
// before and after every call of the release and of the restore to an app, and before every cycle.

import { afterEach, expect, test } from "bun:test";

import { HASH } from "../../test/recorded";
import { type House, house } from "../../test/house";
import type { Apps } from "./context";
import { confirmationOf } from "./confirmation";

let home: House;
afterEach(() => home.stop());

const SEASON = "tv/Example Show (2001)/Season 01";

interface Cut {
  /** The call of the jobs at which the web dies, from 1. */
  at: number;
  /** Whether the call is made first, and its answer lost. */
  after: boolean;
}

/** Counts the calls of the jobs to the apps, and dies at one of them. */
function cutting({ at, after }: Cut, count: { calls: number }) {
  return (apps: Apps): Apps =>
    Object.fromEntries(
      Object.entries(apps).map(([name, client]) => [
        name,
        // A notice that was cut is not sent again, and changes nothing.
        name === "telegram" || client === null
          ? client
          : new Proxy(client as object, {
              get(target, key) {
                const call = Reflect.get(target, key) as unknown;
                if (typeof call !== "function") return call;
                return async (...args: unknown[]) => {
                  if (!home.cycling || ++count.calls !== at) {
                    return call.apply(target, args);
                  }
                  if (after) await call.apply(target, args);
                  home.die();
                  return new Promise(() => {});
                };
              },
            }),
      ]),
    ) as unknown as Apps;
}

/**
 * Archives season 1 and brings it back, with a torrent that holds one of its files stopped, so
 * that every step asks everything it can. Returns what is left and the calls that were made.
 */
async function roundTrip(cut: Cut, every: () => void = () => {}) {
  const count = { calls: 0 };
  home = await house({ wrap: cutting(cut, count) });
  const { world } = home;
  const series = world.addSeries();
  const video = `${SEASON}/S01E01.mkv`;
  world.library.get(video)!.nlink = 2;
  world.history.push({
    app: "sonarr",
    id: series.id,
    season: 1,
    path: video,
    downloadId: HASH,
    at: 1,
  });
  world.torrents.set(HASH.toLowerCase(), "stoppedUP");

  const end = async (id: number) => {
    for (let ticks = 0; home.job(id).state !== "done"; ticks++) {
      const { state, error } = home.job(id);
      if (ticks > 300 || state === "failed") {
        throw new Error(`cut ${JSON.stringify(cut)}: ${state} ${error?.code}`);
      }
      if (state === "awaiting_confirmation") {
        const { selectionHash } = confirmationOf(home.db, id)!;
        await home.ask(`/jobs/${id}/confirm`, [
          ["selection_hash", selectionHash],
        ]);
      }
      every();
      await home.tick();
    }
  };
  const archive = await home.archiveSeasons(series.id, 1);
  await end(archive);
  const restore = await home.ofUnits("restore", SEASON);
  await end(restore);
  // The last notice goes out with the cycle after the end.
  await home.tick();

  const left = {
    library: [...world.library]
      .map(([path, f]) => [path, f.content, f.mtime_ns])
      .sort(),
    disk: [...world.disk.keys()],
    seasons: series.seasons.map((s) => s.monitored),
    episodes: series.episodes.map((e) => e.monitored),
    archives: home.db.query("SELECT unit FROM archives").all(),
    jobs: home.db.query("SELECT kind, state, attempt FROM jobs").all(),
    told: home.db
      .query(
        "SELECT job_id, kind, attempt FROM notifications ORDER BY job_id, kind",
      )
      .all(),
  };
  return { left, calls: count.calls };
}

/** The library is made the same every time, but for its dates and ids. */
const comparable = ({
  library,
  ...rest
}: Awaited<ReturnType<typeof roundTrip>>["left"]) => ({
  ...rest,
  library: library.map(([path, content]) => [path, content]),
});

const NEVER = { at: 0, after: false };

test("cut at any call to an app, the jobs end the same", async () => {
  const whole = await roundTrip(NEVER);
  expect(whole.calls).toBeGreaterThan(25);
  const expected = comparable(whole.left);
  expect(expected.disk).toEqual([]);
  expect(expected.seasons).toEqual([true, true]);
  expect(expected.episodes).toEqual([true, false, true, false]);
  for (let at = 1; at <= whole.calls; at++) {
    for (const after of [false, true]) {
      home.stop();
      const { left } = await roundTrip({ at, after });
      expect([at, after, comparable(left)]).toEqual([at, after, expected]);
    }
  }
}, 300_000);

test("started again before every cycle, the jobs end the same", async () => {
  const whole = await roundTrip(NEVER);
  home.stop();
  let restarts = 0;
  const { left } = await roundTrip(NEVER, () => {
    home.restart();
    restarts++;
  });
  expect(restarts).toBeGreaterThan(15);
  expect(comparable(left)).toEqual(comparable(whole.left));
}, 60_000);
