import { expect, test } from "bun:test";

import type { Movie } from "../clients/radarr";
import type { EpisodeFile } from "../clients/sonarr";
import { type Found, libraryPath, movieUnit, seasonUnit } from "./units";

const PREFIX = "/data/media";

test("a path of the app, relative to the media folder", () => {
  const cases: [string, string, string | null][] = [
    [PREFIX, "/data/media/movies/A (2001)", "movies/A (2001)"],
    [PREFIX, "/data/media/movies/A (2001)/", "movies/A (2001)"],
    ["", "/movies/A", "movies/A"],
    [PREFIX, "/data/media", null],
    [PREFIX, "/data/media/", null],
    [PREFIX, "/data/mediaother/A", null],
    [PREFIX, "/elsewhere/A", null],
    [PREFIX, "data/media/A", null],
    [PREFIX, "/data/media/../secret", null],
    [PREFIX, "/data/media/a/./b", null],
    [PREFIX, "/data/media/a//b", null],
    [PREFIX, "/data/media/a\0b", null],
    [PREFIX, "/data/media/a\ud800", null],
  ];
  for (const [prefix, path, expected] of cases) {
    expect([path, libraryPath(prefix, path)]).toEqual([path, expected]);
  }
});

const movie = (id: number, folder: string, file = "video.mkv"): Movie => ({
  id,
  title: `Movie ${id}`,
  year: 2001,
  path: `${PREFIX}/${folder}`,
  tmdbId: id,
  imdbId: null,
  monitored: true,
  hasFile: true,
  bytes: 100,
  file: { id: id * 10, path: `${PREFIX}/${folder}/${file}`, bytes: 100 },
});

const refusal = (found: Found) => ("refused" in found ? found.refused : null);

test("a movie is its folder", () => {
  const mine = movie(1, "movies/A (2001)");
  const others = [
    // Its name starts the same, and that is all.
    movie(2, "movies/A (2001) Extended"),
    movie(3, "movies/A"),
    movie(4, "movies/B"),
  ];
  expect(movieUnit(PREFIX, mine, [mine, ...others])).toEqual({
    unit: "movies/A (2001)",
    videos: [{ path: "video.mkv", fileId: 10, bytes: 100 }],
  });
  const nested = movie(1, "movies/A (2001)", "Disc 1/video.mkv");
  expect(movieUnit(PREFIX, nested, [nested])).toMatchObject({
    videos: [{ path: "Disc 1/video.mkv" }],
  });
});

test("the movies that are refused", () => {
  const collection = movie(9, "movies/Collection");
  const inside = movie(1, "movies/Collection/A (2001)");
  const same = movie(2, "movies/Collection");
  const atRoot = { ...movie(3, "movies/C"), path: PREFIX };
  const mine = movie(1, "movies/A");

  const cases: [string, Movie, Movie[], string][] = [
    ["inside another", inside, [collection], "movie_in_another_folder"],
    ["the folder of another", same, [collection], "movie_in_another_folder"],
    ["another at the media folder", mine, [atRoot], "movie_in_another_folder"],
    ["without a file", { ...mine, file: null }, [], "no_files"],
    [
      "outside the library",
      { ...mine, path: "/other/movies/A" },
      [],
      "path_outside_library",
    ],
    [
      "its file outside the library",
      { ...mine, file: { id: 1, path: "/other/a.mkv", bytes: 1 } },
      [],
      "path_outside_library",
    ],
    [
      "its file outside its folder",
      { ...mine, file: { id: 1, path: `${PREFIX}/movies/a.mkv`, bytes: 1 } },
      [],
      "app_bad_answer",
    ],
    [
      "the media folder itself",
      { ...mine, path: PREFIX },
      [],
      "path_outside_library",
    ],
  ];
  for (const [name, subject, library, code] of cases) {
    const found = movieUnit(PREFIX, subject, [subject, ...library]);
    expect([name, refusal(found)?.code]).toEqual([name, code]);
  }
});

const SERIES = `${PREFIX}/tv/Serie (2001)`;

let next = 0;
const file = (season: number, path: string): EpisodeFile => ({
  id: ++next,
  season,
  path: path.startsWith("/") ? path : `${SERIES}/${path}`,
  bytes: 100,
});

test("a season is the folder that holds its files", () => {
  const files = [
    file(1, "Season 01/e1.mkv"),
    file(2, "Season 02/e1.mkv"),
    file(2, "Season 02/e2.mkv"),
    // Its folder starts like the one of season 2.
    file(3, "Season 02 specials/e1.mkv"),
  ];
  const found = seasonUnit(PREFIX, SERIES, files, 2);
  expect(found).toEqual({
    unit: "tv/Serie (2001)/Season 02",
    videos: [
      { path: "e1.mkv", fileId: files[1]!.id, bytes: 100 },
      { path: "e2.mkv", fileId: files[2]!.id, bytes: 100 },
    ],
  });
  // A trailing slash in the folder of the series changes nothing.
  expect(seasonUnit(PREFIX, `${SERIES}/`, files, 2)).toEqual(found);
});

test("the seasons that are refused", () => {
  const cases: [string, EpisodeFile[], string, string?][] = [
    ["no files", [file(1, "Season 01/e1.mkv")], "no_files"],
    [
      "in two folders",
      [file(2, "Season 02/e1.mkv"), file(2, "Season 2/e2.mkv")],
      "season_in_several_folders",
    ],
    [
      "in a folder and one inside it",
      [file(2, "Season 02/e1.mkv"), file(2, "Season 02/more/e2.mkv")],
      "season_in_several_folders",
    ],
    [
      "loose in the folder of the series",
      [file(2, "e1.mkv")],
      "season_in_series_folder",
    ],
    [
      "above the folder of the series",
      [file(2, `${PREFIX}/tv/e1.mkv`)],
      "season_in_series_folder",
    ],
    [
      "with another season",
      [file(2, "Season 02/e1.mkv"), file(1, "Season 02/s01e09.mkv")],
      "season_folder_shared",
    ],
    [
      "with another season under it",
      [file(2, "Season 02/e1.mkv"), file(1, "Season 02/old/s01e09.mkv")],
      "season_folder_shared",
    ],
    [
      "a file outside the library",
      [file(2, "/other/tv/Serie/Season 02/e1.mkv")],
      "path_outside_library",
    ],
    [
      "a path that climbs",
      [file(2, "Season 02/../../e1.mkv")],
      "path_outside_library",
    ],
    [
      "a series outside the library",
      [file(2, "Season 02/e1.mkv")],
      "path_outside_library",
      "/other/tv/Serie",
    ],
  ];
  for (const [name, files, code, series = SERIES] of cases) {
    const found = seasonUnit(PREFIX, series, files, 2);
    expect([name, refusal(found)?.code]).toEqual([name, code]);
  }
});
