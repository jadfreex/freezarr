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

/** A movie that Radarr knows of and has no file for. */
const fileless = (id: number, folder: string): Movie => ({
  ...movie(id, folder),
  hasFile: false,
  bytes: 0,
  file: null,
});

const refusal = (found: Found) => ("refused" in found ? found.refused : null);

test("a movie is its folder", () => {
  const mine = movie(1, "movies/A (2001)");
  expect(movieUnit(PREFIX, mine, [mine, movie(2, "movies/B")])).toEqual({
    unit: "movies/A (2001)",
    videos: [{ path: "video.mkv", fileId: 10, bytes: 100 }],
  });
  const nested = movie(1, "movies/A (2001)", "Disc 1/video.mkv");
  expect(movieUnit(PREFIX, nested, [nested])).toMatchObject({
    videos: [{ path: "Disc 1/video.mkv" }],
  });
});

test("a movie that shares its folder with another is refused", () => {
  const cases: [string, string, "same" | "inside" | "contains" | null][] = [
    ["movies/X", "movies/X", "same"],
    ["movies/X/A", "movies/X", "inside"],
    ["movies/X", "movies/X/B", "contains"],
    ["movies/X", "movies/X/B/C", "contains"],
    // By whole folders: these only start with the same letters.
    ["movies/X", "movies/X 2", null],
    ["movies/X 2", "movies/X", null],
    ["movies/X", "movies/Y", null],
  ];
  for (const [own, other, relation] of cases) {
    const mine = movie(1, own);
    // With a file or without it, it counts.
    for (const theirs of [movie(2, other), fileless(2, other)]) {
      const found = movieUnit(PREFIX, mine, [mine, theirs]);
      expect([own, other, refusal(found)]).toEqual([
        own,
        other,
        relation === null
          ? null
          : {
              code: "folder_of_another",
              data: { media: "movie", relation, folder: own, other },
            },
      ]);
    }
  }

  // One at the media folder holds them all.
  const mine = movie(1, "movies/A");
  const atRoot = { ...fileless(2, "movies/B"), path: `${PREFIX}/` };
  expect(refusal(movieUnit(PREFIX, mine, [mine, atRoot]))).toMatchObject({
    data: { relation: "inside", other: PREFIX },
  });
  // Doubled slashes do not hide a shared folder.
  const doubled = { ...fileless(2, "movies/B"), path: `${PREFIX}//movies/A/` };
  expect(refusal(movieUnit(PREFIX, mine, [mine, doubled]))).toMatchObject({
    data: { relation: "same", other: "movies/A" },
  });
});

test("the other movies that are refused", () => {
  const mine = movie(1, "movies/A");
  const cases: [string, Movie, string][] = [
    ["without a file", { ...mine, file: null }, "no_files"],
    [
      "outside the library",
      { ...mine, path: "/other/movies/A" },
      "path_outside_library",
    ],
    [
      "its file outside the library",
      { ...mine, file: { id: 1, path: "/other/a.mkv", bytes: 1 } },
      "path_outside_library",
    ],
    [
      "its file outside its folder",
      { ...mine, file: { id: 1, path: `${PREFIX}/movies/a.mkv`, bytes: 1 } },
      "app_bad_answer",
    ],
    [
      "the media folder itself",
      { ...mine, path: PREFIX },
      "path_outside_library",
    ],
  ];
  for (const [name, subject, code] of cases) {
    const found = movieUnit(PREFIX, subject, [subject]);
    expect([name, refusal(found)?.code]).toEqual([name, code]);
  }
});

const SERIES = { id: 7, path: `${PREFIX}/tv/Serie (2001)` };

let next = 0;
const file = (season: number, path: string): EpisodeFile => ({
  id: ++next,
  season,
  path: path.startsWith("/") ? path : `${SERIES.path}/${path}`,
  bytes: 100,
});

/** A season of `series`, with nothing else in Sonarr. */
const alone = (files: EpisodeFile[], series = SERIES) =>
  seasonUnit(PREFIX, series, [series], files, 2);

test("a season is the folder that holds its files", () => {
  const files = [
    file(1, "Season 01/e1.mkv"),
    file(2, "Season 02/e1.mkv"),
    file(2, "Season 02/e2.mkv"),
    // Its folder starts like the one of season 2.
    file(3, "Season 02 specials/e1.mkv"),
  ];
  const found = alone(files);
  expect(found).toEqual({
    unit: "tv/Serie (2001)/Season 02",
    videos: [
      { path: "e1.mkv", fileId: files[1]!.id, bytes: 100 },
      { path: "e2.mkv", fileId: files[2]!.id, bytes: 100 },
    ],
  });
  // A trailing slash in the folder of the series changes nothing.
  expect(alone(files, { ...SERIES, path: `${SERIES.path}/` })).toEqual(found);
});

test("a season that shares its folder with another series is refused", () => {
  const own = "tv/Serie (2001)/Season 02";
  const cases: [string, "same" | "inside" | "contains" | null][] = [
    [own, "same"],
    // Another entry at the folder of this series, or above it.
    ["tv/Serie (2001)", "inside"],
    ["tv", "inside"],
    [`${own}/Other`, "contains"],
    // By whole folders: these only start with the same letters.
    [`${own} 2`, null],
    ["tv/Serie (2001) 2", null],
    ["tv/Serie", null],
    ["tv/Serie (2001)/Season 01", null],
  ];
  const files = [file(2, "Season 02/e1.mkv")];
  for (const [other, relation] of cases) {
    const library = [SERIES, { id: 8, path: `${PREFIX}/${other}` }];
    const found = seasonUnit(PREFIX, SERIES, library, files, 2);
    expect([other, refusal(found)]).toEqual([
      other,
      relation === null
        ? null
        : {
            code: "folder_of_another",
            data: { media: "series", relation, folder: own, other },
          },
    ]);
  }
});

test("the other seasons that are refused", () => {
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
  for (const [name, files, code, path = SERIES.path] of cases) {
    const found = alone(files, { ...SERIES, path });
    expect([name, refusal(found)?.code]).toEqual([name, code]);
  }
});
