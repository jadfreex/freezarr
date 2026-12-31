// Which seasons may still get new episodes.

import { describe, expect, test } from "bun:test";

import { airing, type Series } from "./sonarr";

const series = (
  status: string | null,
  seasons: [number, string | null][],
): Series => ({
  id: 1,
  title: "Invented Show",
  year: 2001,
  path: "/data/media/tv/Invented Show (2001)",
  tvdbId: 1,
  tmdbId: null,
  imdbId: null,
  monitored: true,
  status,
  seasons: seasons.map(([number, nextAiring]) => ({
    number,
    nextAiring,
    monitored: true,
    bytes: 1,
    files: 1,
  })),
});

describe("airing", () => {
  test("a season with a date for its next episode", () => {
    const show = series("ended", [
      [0, "2030-01-01T00:00:00Z"],
      [1, "2030-01-01T00:00:00Z"],
      [2, null],
    ]);
    expect([airing(show, 0), airing(show, 1)]).toEqual([true, true]);
  });

  test("the last season of a series that goes on, and no earlier one", () => {
    const show = series("continuing", [
      [2, null],
      [0, null],
      [1, null],
    ]);
    expect([airing(show, 2), airing(show, 1), airing(show, 0)]).toEqual([
      true,
      false,
      false,
    ]);
    // Only specials: season 0 is never the last one.
    expect(airing(series("continuing", [[0, null]]), 0)).toBe(false);
  });

  test("none of a series that ended, or of a status that is not known", () => {
    for (const status of ["ended", "upcoming", "made up", null]) {
      expect(airing(series(status, [[1, null]]), 1)).toBe(false);
    }
    expect(airing(series("continuing", [[1, null]]), 7)).toBe(false);
  });
});
