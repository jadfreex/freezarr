// The web can stop at any moment: started again, the jobs end as if it had not. It is cut
// before and after every call of the release and of the restore to an app, and before every cycle.

import { afterEach, expect, test } from "bun:test";

import { HASH } from "../../test/recorded";
import { type House, house } from "../../test/house";
import type { Apps } from "./context";
import { confirmationOf } from "./confirmation";

let home: House;
afterEach(() => home.stop());

const MOVIE = "movies/Invented Movie (2003)";
const SEASON = "tv/Example Show (2001)/Season 01";

type Media = "movie" | "series";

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

/** The title of a round trip, with a torrent, stopped, that holds one of its videos. */
function title(media: Media) {
  const { world } = home;
  const movie = media === "movie" ? world.addMovie() : null;
  const series = media === "series" ? world.addSeries() : null;
  const unit = movie ? MOVIE : SEASON;
  const video = movie
    ? `${MOVIE}/Invented Movie (2003).mkv`
    : `${SEASON}/S01E01.mkv`;
  const id = (movie ?? series)!.id;
  world.library.get(video)!.nlink = 2;
  world.history.push({
    app: movie ? "radarr" : "sonarr",
    id,
    season: movie ? null : 1,
    path: video,
    downloadId: HASH,
    at: 1,
  });
  world.torrents.set(HASH.toLowerCase(), "stoppedUP");
  const monitored = () =>
    movie
      ? [movie.monitored]
      : [
          ...series!.seasons.map((s) => s.monitored),
          ...series!.episodes.map((e) => e.monitored),
        ];
  const archive = () =>
    movie ? home.archiveMovie(id) : home.archiveSeasons(id, 1);
  return { unit, monitored, archive };
}

/** Archives and brings back. Returns what is left and the calls that were made. */
async function roundTrip(media: Media, cut: Cut, every: () => void = () => {}) {
  const count = { calls: 0 };
  home = await house({ wrap: cutting(cut, count) });
  const { world } = home;
  const { unit, monitored, archive } = title(media);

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
  await end(await archive());
  await end(await home.ofUnits("restore", unit));
  // The last notice goes out with the cycle after the end.
  await home.tick();

  const left = {
    // The same every time, but for its dates and ids.
    library: [...world.library].map(([path, f]) => [path, f.content]).sort(),
    disk: [...world.disk.keys()],
    monitored: monitored(),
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

const NEVER = { at: 0, after: false };

const WATCHED = {
  movie: [true],
  series: [true, true, true, false, true, false],
};

test.each(["movie", "series"] as const)(
  "cut at any call to an app, the jobs of a %s end the same",
  async (media) => {
    const whole = await roundTrip(media, NEVER);
    expect(whole.calls).toBeGreaterThan(20);
    expect(whole.left.disk).toEqual([]);
    expect(whole.left.monitored).toEqual(WATCHED[media]);
    for (let at = 1; at <= whole.calls; at++) {
      for (const after of [false, true]) {
        home.stop();
        const { left } = await roundTrip(media, { at, after });
        expect([at, after, left]).toEqual([at, after, whole.left]);
      }
    }
  },
  300_000,
);

test("started again before every cycle, the jobs end the same", async () => {
  const whole = await roundTrip("series", NEVER);
  home.stop();
  let restarts = 0;
  let calm = 0;
  const { left } = await roundTrip("series", NEVER, () => {
    const checking = home.db
      .query("SELECT 1 FROM jobs WHERE state IN ('rechecking', 'releasing')")
      .get();
    if (checking !== null && calm++ % 4 !== 0) return;
    home.restart();
    restarts++;
  });
  expect(restarts).toBeGreaterThan(10);
  expect(left).toEqual(whole.left);
}, 60_000);
