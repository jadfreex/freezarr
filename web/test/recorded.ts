// Answers of the apps, cut down. Their shapes come from the official source and OpenAPI
// description of each app; the titles, paths and ids are made up. They keep a few fields that
// freezarr does not use, as the apps send many more. Sonarr and Radarr leave out what is null.

const season = (seasonNumber: number, sizeOnDisk: number, files: number) => ({
  seasonNumber,
  monitored: true,
  statistics: {
    episodeFileCount: files,
    episodeCount: files,
    totalEpisodeCount: files,
    sizeOnDisk,
    releaseGroups: [],
    percentOfEpisodes: files > 0 ? 100 : 0,
  },
});

const SERIES = "/data/media/tv/Example Show (2001)";

export const sonarrSeries = {
  id: 7,
  title: "Example Show",
  sortTitle: "example show",
  status: "ended",
  year: 2001,
  path: SERIES,
  qualityProfileId: 1,
  seasonFolder: true,
  monitored: true,
  tvdbId: 1111,
  tmdbId: 0,
  imdbId: "tt0000007",
  tags: [3],
  seasons: [
    { seasonNumber: 0, monitored: false },
    season(1, 3_000_000_000, 2),
    season(2, 5_000_000_000, 2),
  ],
};

const episodeFile = (id: number, seasonNumber: number, name: string) => ({
  id,
  seriesId: 7,
  seasonNumber,
  relativePath: `Season 0${seasonNumber}/${name}`,
  path: `${SERIES}/Season 0${seasonNumber}/${name}`,
  size: 2_500_000_000,
  releaseGroup: "GROUP",
});

export const sonarrEpisodeFiles = [
  episodeFile(11, 1, "Example Show - S01E01.mkv"),
  episodeFile(21, 2, "Example Show - S02E01.mkv"),
  episodeFile(22, 2, "Example Show - S02E02.mkv"),
];

export const sonarrEpisodes = [
  {
    id: 201,
    seriesId: 7,
    episodeFileId: 21,
    seasonNumber: 2,
    episodeNumber: 1,
    title: "One",
    hasFile: true,
    monitored: true,
  },
  {
    id: 202,
    seriesId: 7,
    episodeFileId: 0,
    seasonNumber: 2,
    episodeNumber: 2,
    title: "Two",
    hasFile: false,
    monitored: false,
  },
];

export const sonarrQueue = [
  {
    id: 1,
    seriesId: 7,
    episodeId: 201,
    seasonNumber: 2,
    title: "Example.Show.S02E01.1080p",
    status: "downloading",
    trackedDownloadState: "downloading",
    downloadId: "0123456789ABCDEF0123456789ABCDEF01234567",
  },
  // A release that waits for its delay has no episode yet.
  { id: 2, seriesId: 7, title: "Example.Show.Pack", status: "delay" },
];

export const HASH = "0123456789ABCDEF0123456789ABCDEF01234567";

export const sonarrHistory = [
  {
    id: 900,
    seriesId: 7,
    episodeId: 201,
    sourceTitle: "Example.Show.S02E01.1080p",
    date: "2001-02-01T10:00:00Z",
    eventType: "grabbed",
    downloadId: HASH,
    data: { downloadClient: "qBittorrent" },
  },
  {
    id: 901,
    seriesId: 7,
    episodeId: 201,
    sourceTitle: "Example.Show.S02E01.1080p",
    date: "2001-02-01T11:00:00Z",
    eventType: "downloadFolderImported",
    downloadId: HASH,
    data: {
      droppedPath: "/data/torrents/Example.Show.S02E01.1080p.mkv",
      importedPath: `${SERIES}/Season 02/Example Show - S02E01.mkv`,
    },
  },
  {
    id: 902,
    seriesId: 7,
    episodeId: 202,
    sourceTitle: "Example.Show.S02E02.1080p",
    date: "2001-02-02T11:00:00Z",
    // Imported by hand: no download behind it.
    eventType: "downloadFolderImported",
    data: {
      importedPath: `${SERIES}/Season 02/Example Show - S02E02.mkv`,
    },
  },
];

export const command = (status: string, more: object = {}) => ({
  id: 55,
  name: "RescanSeries",
  commandName: "Rescan Series",
  status,
  result: "unknown",
  queued: "2001-02-03T00:00:00Z",
  ...more,
});

const MOVIE = "/data/media/movies/Invented Movie (2003)";

export const radarrMovie = {
  id: 3,
  title: "Invented Movie",
  year: 2003,
  path: MOVIE,
  qualityProfileId: 1,
  hasFile: true,
  movieFileId: 31,
  monitored: true,
  sizeOnDisk: 8_000_000_000,
  tmdbId: 2222,
  imdbId: "tt0000003",
  movieFile: {
    id: 31,
    movieId: 3,
    relativePath: "Invented Movie (2003).mkv",
    path: `${MOVIE}/Invented Movie (2003).mkv`,
    size: 8_000_000_000,
  },
};

export const radarrMovieWithoutFile = {
  id: 4,
  title: "Another Movie",
  year: 2004,
  path: "/data/media/movies/Another Movie (2004)",
  hasFile: false,
  monitored: false,
  sizeOnDisk: 0,
  tmdbId: 3333,
};

export const radarrQueue = [
  {
    id: 5,
    movieId: 3,
    title: "Invented.Movie.2003.2160p",
    status: "queued",
    trackedDownloadState: "downloading",
  },
];

export const radarrHistory = [
  {
    id: 700,
    movieId: 3,
    sourceTitle: "Invented.Movie.2003.1080p",
    date: "2001-03-01T11:00:00Z",
    eventType: "downloadFolderImported",
    downloadId: HASH,
    data: {
      droppedPath: "/data/torrents/Invented.Movie.2003.1080p.mkv",
      importedPath: `${MOVIE}/Invented Movie (2003).mkv`,
    },
  },
];

export const jellyfinItems = {
  Items: [
    {
      Name: "Invented Movie",
      Id: "a",
      Type: "Movie",
      Path: `${MOVIE}/Invented Movie (2003).mkv`,
    },
    {
      Name: "One",
      Id: "b",
      Type: "Episode",
      Path: `${SERIES}/Season 02/Example Show - S02E01.mkv`,
    },
    // An episode that is missing has no file.
    { Name: "Three", Id: "c", Type: "Episode" },
  ],
  TotalRecordCount: 3,
  StartIndex: 0,
};

export const torrent = (hash: string, state: string) => ({
  hash,
  infohash_v1: hash,
  name: "Example.Show.S02E01.1080p",
  state,
  progress: 1,
});

export const telegramSent = {
  ok: true,
  result: { message_id: 10, date: 981_000_000, text: "…" },
};
