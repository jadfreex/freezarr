// Every text that the interface and the notices show, in its two languages. Both have the same
// type, so a text that is missing in one of them does not type check.

import type { AppName, Code, Coded, Codes, JobKind, WaitReason } from "./codes";
import type { JobState } from "./db";
import type { Format } from "./format";
import type { ErrorCode } from "./generated/ErrorCode";
import type { Phase } from "./generated/Phase";
import type { Language } from "./language";

export interface Texts {
  appName: string;
  signIn: string;
  signOut: string;
  password: string;
  /** The same words whatever was wrong, also while waiting. */
  signInFailed: string;
  /** Names the selector. */
  language: string;
  library: string;
  libraryEmpty: string;
  jobs: string;
  archived: string;
  noJobs: string;
  noArchived: string;
  header: {
    never: string;
    seen(ago: string): string;
    free(size: string): string;
    noDisk: string;
    diskUnknown: string;
    awaiting(count: number, format: Format): string;
    outdated: Record<"web" | "worker", string>;
  };
  search: string;
  sortBy: string;
  sorts: Record<"size" | "name", string>;
  apply: string;
  noMatch: string;
  movies: string;
  series: string;
  season(number: number, format: Format): string;
  seasonList(numbers: number[], format: Format): string;
  episodes(count: number, format: Format): string;
  onAir: string;
  archive: string;
  chooseSeason: string;
  openJob: string;
  appDown(why: string): string;
  kinds: Record<JobKind, string>;
  waiting: string;
  paused: string;
  phases: Record<Phase, string>;
  progress: string;
  done(done: string, total: string): string;
  left(time: string): string;
  review: string;
  bringBack: string;
  retry: string;
  cancel: string;
  files: string;
  noFiles: string;
  history: string;
  seasonsLabel(count: number): string;
  episodesLabel: string;
  sizeLabel: string;
  /** What each kind of job deletes and keeps; `button` names the title. */
  confirm: Record<
    JobKind,
    {
      deletes: string;
      stays: string;
      list: string;
      button(title: string): string;
    }
  >;
  otherFiles(count: number, format: Format): string;
  replaced: string;
  instead: string;
  differ: string;
  missing: string;
  notNow: string;
  restore: string;
  discard: string;
  readDisk: string;
  reading: string;
  readFailed: string;
  askedAgain: string;
  unfinished: string;
  unfinishedStarted: string;
  unreadable: string;
  forbidden: string;
  forbiddenWhy: string;
  notFound: string;
  badRequest: string;
  tooLarge: string;
  broken: string;
  /** Over the reason why something that was asked for is not done. */
  refused: string;
  toStart: string;
  states: Record<JobState, string>;
  waits: Record<WaitReason, string>;
  errors: Record<ErrorCode, string>;
  /** Texts with data are functions, so that each language orders its sentence. */
  codes: { [C in Code]: (data: Codes[C], format: Format) => string };
  /** What Telegram says. `title` is what `titled` returns. */
  notices: {
    titled(title: string, seasons: number[], format: Format): string;
    confirm: Record<JobKind, (title: string) => string>;
    done: Record<JobKind, (title: string) => string>;
    failed: Record<JobKind, (title: string) => string>;
    /** A confirmation no longer holds, and it will be asked again. */
    changed: Record<JobKind, (title: string) => string>;
  };
}

/** Each language is named in itself. */
export const languageNames: Record<Language, string> = {
  en: "English",
  es: "Español",
};

const apps: Record<AppName, string> = {
  sonarr: "Sonarr",
  radarr: "Radarr",
  jellyfin: "Jellyfin",
  qbittorrent: "qBittorrent",
  telegram: "Telegram",
};

const errorsEn: Texts["errors"] = {
  disk_missing: "The archive disk is not connected",
  library_unreachable: "The library cannot be reached",
  busy: "The worker was busy",
  no_space: "There is not enough free space",
  cancelled: "Cancelled",
  changed: "A file is not as it was recorded",
  conflict: "Something different is already there",
  hash_mismatch: "The copy does not match the original",
  unsupported:
    "There is something that freezarr does not handle, like a symbolic link",
  io: "A file could not be read or written",
};

const errorsEs: Texts["errors"] = {
  disk_missing: "El disco de archivo no está conectado",
  library_unreachable: "No se llega a la biblioteca",
  busy: "El ejecutor estaba ocupado",
  no_space: "No hay espacio suficiente",
  cancelled: "Cancelado",
  changed: "Un archivo no está como se registró",
  conflict: "En el destino ya hay algo distinto",
  hash_mismatch: "La copia no coincide con el original",
  unsupported: "Hay algo que freezarr no admite, como un enlace simbólico",
  io: "No se pudo leer o escribir un archivo",
};

const en: Texts = {
  appName: "freezarr",
  signIn: "Sign in",
  signOut: "Sign out",
  password: "Password",
  signInFailed:
    "Could not sign in. After several failures, wait a few minutes.",
  language: "Language",
  library: "Library",
  libraryEmpty: "There is nothing to show here yet.",
  jobs: "Jobs",
  archived: "Archived",
  noJobs: "Nothing has been asked for yet.",
  noArchived: "Nothing is archived.",
  header: {
    never: "The worker has never connected",
    seen: (ago) => `Worker seen ${ago}`,
    free: (size) => `${size} free on the disk`,
    noDisk: "The archive disk is not connected",
    diskUnknown: "Free space unknown",
    awaiting: (count, format) =>
      count === 1
        ? "1 job waits for your confirmation"
        : `${format.number(count)} jobs wait for your confirmation`,
    outdated: {
      web: "The worker and the web are of different versions: update the web",
      worker:
        "The worker and the web are of different versions: update the worker",
    },
  },
  search: "Search",
  sortBy: "Sort by",
  sorts: { size: "Size", name: "Name" },
  apply: "Show",
  noMatch: "No title matches.",
  movies: "Movies",
  series: "Series",
  season: (number, format) =>
    number === 0 ? "Specials" : `Season ${format.number(number)}`,
  seasonList: (numbers, format) =>
    `${numbers.length === 1 ? "season" : "seasons"} ` +
    format.list(numbers.map((n) => format.number(n))),
  episodes: (count, format) =>
    `${format.number(count)} ${count === 1 ? "episode" : "episodes"}`,
  onAir: "Still airing",
  archive: "Archive",
  chooseSeason: "Choose at least one season.",
  openJob: "It is in an open job",
  appDown: (why) => `${why} Its titles are not listed.`,
  kinds: { archive: "Archive", restore: "Bring back", discard: "Discard copy" },
  waiting: "Waiting:",
  paused: "Paused: the computer of the disk is busy",
  phases: {
    listing: "Listing",
    copying: "Copying",
    verifying: "Verifying",
    deleting: "Deleting",
  },
  progress: "Progress",
  done: (done, total) => `${done} of ${total}`,
  left: (time) => `about ${time} left`,
  review: "Review and confirm",
  bringBack: "Bring back what is missing",
  retry: "Retry",
  cancel: "Cancel",
  files: "Files",
  noFiles: "No files are listed yet.",
  history: "History",
  seasonsLabel: (count) => (count === 1 ? "Season" : "Seasons"),
  episodesLabel: "Episodes",
  sizeLabel: "Size",
  confirm: {
    archive: {
      deletes: "The original is deleted from the library.",
      stays:
        "Only one copy will remain, on the disk; it is not a backup. The title stays in the app, not monitored.",
      list: "Files that will be deleted from the library",
      button: (title) => `Delete the original of ${title}`,
    },
    restore: {
      deletes: "The copy is deleted from the disk.",
      stays: "The title stays in the library, where it was brought back.",
      list: "Files that will be deleted from the disk",
      button: (title) => `Delete the copy of ${title}`,
    },
    discard: {
      deletes: "The copy is deleted from the disk.",
      stays: "The library is left as it is.",
      list: "Files that will be deleted from the disk",
      button: (title) => `Delete the copy of ${title}`,
    },
  },
  otherFiles: (count, format) =>
    count === 1
      ? "1 of the files is not a video that the app knows, like a subtitle."
      : `${format.number(count)} of the files are not videos that the app knows, like subtitles.`,
  replaced: "Videos of the copy that only the disk has",
  instead: "What the library has instead",
  differ: "The library has another content in these",
  missing: "Only the disk has these: deleting them is for good",
  notNow: "Not now",
  restore: "Bring back",
  discard: "Discard copy",
  readDisk: "Read the disk again",
  reading: "Waiting for the worker to read the disk.",
  readFailed: "The last reading of the disk failed:",
  askedAgain: "Someone asked for it again: it may be downloaded once more.",
  unfinished: "Unfinished copy; the original may still be in the library.",
  unfinishedStarted: "Unfinished: the deletion of the original had started.",
  unreadable: "Manifests that cannot be read",
  forbidden: "Not allowed",
  forbiddenWhy:
    "The page was open too long, or the request did not come from freezarr.",
  notFound: "Page not found",
  badRequest: "That request is not valid",
  tooLarge: "Too much was sent",
  broken: "Something went wrong",
  refused: "That cannot be done",
  toStart: "Go to the start page",
  states: {
    queued: "Queued",
    inspecting: "Reading the files",
    copying: "Copying",
    awaiting_confirmation: "Waiting for your confirmation",
    rechecking: "Checking again",
    releasing: "Removing the originals",
    cleaning: "Cleaning up",
    checking_library: "Checking the library",
    importing: "Importing",
    deleting_archive: "Deleting the copy",
    done: "Done",
    failed: "Failed",
    cancelled: "Cancelled",
  },
  waits: {
    worker_offline: "The worker is off",
    disk_missing: "The archive disk is not connected",
    library_unreachable: "The library cannot be reached",
    no_space: "There is not enough free space",
    busy: "The worker is busy",
    seeding: "A torrent is still seeding",
    download_in_progress: "A download is in progress",
    app_unreachable: "An app is not answering",
  },
  errors: errorsEn,
  codes: {
    note: ({ text }) => text,
    worker_failed: ({ error }) => errorsEn[error],

    app_unreachable: ({ app }) => `${apps[app]} cannot be reached.`,
    app_timeout: ({ app }) => `${apps[app]} did not answer in time.`,
    app_unauthorized: ({ app, status }) =>
      app === "qbittorrent" && status === 401
        ? "qBittorrent refused the request (401). It may not accept the name or the port " +
          "of QBITTORRENT_URL (Host header validation), or it may be the API key."
        : `${apps[app]} refused the key (${status}).`,
    app_not_found: ({ app }) => `${apps[app]} has no such thing (404).`,
    app_failed: ({ app, status }) =>
      `${apps[app]} answered with an error (${status}).`,
    app_bad_answer: ({ app }) =>
      `${apps[app]} answered something that freezarr does not understand.`,
    command_failed: ({ app, command }) =>
      `${apps[app]} could not finish the command ${command}.`,
    command_timeout: ({ app, command }) =>
      `${apps[app]} did not finish the command ${command} in 5 minutes.`,

    path_outside_library: ({ path }) =>
      `${path} is not inside the media folder (LIBRARY_PREFIX).`,
    no_files: () => "There are no files to archive.",
    season_in_several_folders: ({ folders }, format) =>
      `The files of this season are in more than one folder: ${format.list(folders)}.`,
    season_in_series_folder: ({ folder }) =>
      `The files of this season are loose in the folder of the series, ${folder}.`,
    season_folder_shared: ({ folder }) =>
      `The folder ${folder} also has files of another season.`,
    folder_of_another: ({ media, relation, folder, other }) => {
      const how = {
        same: "is also",
        inside: "is inside",
        contains: "contains",
      };
      return `The folder ${folder} ${how[relation]} the folder of another ${media}, ${other}.`;
    },

    links_without_client: ({ file }) =>
      `${file} has more than one hard link, so something else still uses it. Without ` +
      "qBittorrent configured, freezarr waits until it has only one.",
    links_without_download: ({ file }) =>
      `${file} has more than one hard link, and the history does not say which torrent ` +
      "it came from. freezarr waits until it has only one.",
    torrent_active: ({ file, state }) =>
      `${file} has more than one hard link, and a torrent of this title is not stopped ` +
      `(${state}).`,
    torrent_in_client: ({ bytes }, format) =>
      `The torrent is still in the client: deleting does not free ${format.size(bytes)} ` +
      "until it is removed there.",
    link_left: ({ bytes }, format) =>
      "Another link is left on the disk, probably among the downloads: deleting does " +
      `not free ${format.size(bytes)} until it is removed.`,
    download_in_progress: () => "The queue has a download of this title.",
    season_airing: ({ seasons }, format) =>
      `If new episodes of ${seasons.length === 1 ? "season" : "seasons"} ` +
      `${format.list(seasons.map((n) => format.number(n)))} come out, they will not be downloaded.`,

    jellyfin_not_updated: () =>
      "Jellyfin has not shown the change yet. It will after its next library scan.",
    jellyfin_not_shown: () =>
      "Jellyfin does not show this title: check JELLYFIN_PREFIX.",

    app_missing: ({ app }) => `${apps[app]} is not configured.`,
    already_archived: ({ unit }) =>
      `${unit} is already archived: bring it back first.`,
    unit_in_job: ({ unit }) => `${unit} is already in an open job.`,
    not_archived: ({ unit }) => `There is no copy of ${unit} to work with.`,
    confirmation_changed: () =>
      "The list changed since the page was shown. Look at it again and confirm.",
    too_late: () =>
      "This job can no longer be cancelled: deleting has started, or it is over. A job " +
      "that failed can be retried.",
    not_failed: () => "Only a job that failed can be retried.",
    no_bring_back: () =>
      "This job does not offer to bring back what is missing: it may have been asked " +
      "already, or the job changed since the page was shown.",
    title_missing: ({ media }) =>
      media === "movie"
        ? "The movie is not in Radarr. Add it first, without searching for downloads."
        : "The series is not in Sonarr. Add it first, without searching for downloads.",
    folder_moved: ({ library, copy }) =>
      `Its folder in the library is now ${library}, and the copy is of ${copy}.`,
    other_videos: ({ files }, format) =>
      `The library has other videos of it: ${format.list(files)}. The copy on the disk ` +
      "stays.",
    videos_not_listed: ({ files }, format) =>
      `The app has videos that the worker did not find: ${format.list(files)}. Check ` +
      "that the library folder of the worker is the one of LIBRARY_PREFIX.",
    release_left: ({ files }, format) =>
      `The app still has files that were to be deleted: ${format.list(files)}.`,
    not_recognized: ({ files }, format) =>
      `The app does not recognize these videos: ${format.list(files)}.`,
    videos_changed: ({ files }, format) =>
      `The library does not have these videos as they were archived: ${format.list(files)}.`,
    no_other_version: ({ files }, format) =>
      "The library does not have these videos as they were archived, nor another " +
      `version of them: ${format.list(files)}.`,
    only_copy: ({ files }, format) =>
      "The library does not have these files, and the copy may be the only one there is: " +
      `${format.list(files)}. Nothing of the copy was deleted: bring back what is missing first.`,
    copy_missing: ({ unit }) => `The disk has no copy of ${unit}.`,
    copy_unreadable: ({ unit }) => `The manifest of ${unit} cannot be read.`,

    asked: () => "Asked for your confirmation.",
    confirmed: () => "Confirmed.",
    cancelled: () => "Cancelled.",
    retried: () => "Retried.",
    invalidated: () => "The confirmation no longer holds.",
    leftover: ({ files }, format) =>
      `Not deleted, because they were not on the list: ${format.list(files)}.`,
    monitoring_unknown: ({ unit }) =>
      `The monitoring of ${unit} is not known, and was left as it is.`,
  },
  notices: {
    titled: (title, seasons, format) =>
      seasons.length === 0
        ? `“${title}”`
        : `“${title}”, ${seasons.length === 1 ? "season" : "seasons"} ` +
          format.list(seasons.map((season) => format.number(season))),
    confirm: {
      archive: (title) =>
        `${title}: the copy is verified. Confirm that the original can be deleted.`,
      restore: (title) =>
        `${title} is back in the library. Confirm that the copy can be deleted.`,
      discard: (title) =>
        `${title}: confirm that the copy on the disk can be deleted.`,
    },
    done: {
      archive: (title) => `${title} is archived.`,
      restore: (title) => `${title} is restored.`,
      discard: (title) => `${title}: the copy was discarded.`,
    },
    failed: {
      archive: (title) => `${title}: archiving failed.`,
      restore: (title) => `${title}: restoring failed.`,
      discard: (title) => `${title}: discarding the copy failed.`,
    },
    changed: {
      archive: (title) =>
        `${title}: something changed after your confirmation. It will be asked again.`,
      restore: (title) =>
        `${title}: the copy was not deleted as confirmed. It is being checked again.`,
      discard: (title) =>
        `${title}: the copy was not discarded as confirmed. It is being checked again.`,
    },
  },
};

const es: Texts = {
  appName: "freezarr",
  signIn: "Entrar",
  signOut: "Salir",
  password: "Contraseña",
  signInFailed:
    "No se pudo entrar. Tras varios fallos, hay que esperar unos minutos.",
  language: "Idioma",
  library: "Biblioteca",
  libraryEmpty: "Todavía no hay nada que mostrar.",
  jobs: "Pedidos",
  archived: "Archivados",
  noJobs: "Todavía no se ha pedido nada.",
  noArchived: "No hay nada archivado.",
  header: {
    never: "El ejecutor no se ha conectado nunca",
    seen: (ago) => `Ejecutor visto ${ago}`,
    free: (size) => `${size} libres en el disco`,
    noDisk: "El disco de archivo no está conectado",
    diskUnknown: "Espacio libre desconocido",
    awaiting: (count, format) =>
      count === 1
        ? "1 pedido espera tu confirmación"
        : `${format.number(count)} pedidos esperan tu confirmación`,
    outdated: {
      web: "El ejecutor y la web son de versiones distintas: actualiza la web",
      worker:
        "El ejecutor y la web son de versiones distintas: actualiza el ejecutor",
    },
  },
  search: "Buscar",
  sortBy: "Ordenar por",
  sorts: { size: "Tamaño", name: "Nombre" },
  apply: "Mostrar",
  noMatch: "Ningún título coincide.",
  movies: "Películas",
  series: "Series",
  season: (number, format) =>
    number === 0 ? "Especiales" : `Temporada ${format.number(number)}`,
  seasonList: (numbers, format) =>
    `${numbers.length === 1 ? "temporada" : "temporadas"} ` +
    format.list(numbers.map((n) => format.number(n))),
  episodes: (count, format) =>
    `${format.number(count)} ${count === 1 ? "episodio" : "episodios"}`,
  onAir: "En emisión",
  archive: "Archivar",
  chooseSeason: "Elige al menos una temporada.",
  openJob: "Está en un pedido abierto",
  appDown: (why) => `${why} Sus títulos no se muestran.`,
  kinds: {
    archive: "Archivar",
    restore: "Desarchivar",
    discard: "Descartar copia",
  },
  waiting: "Esperando:",
  paused: "En pausa: el equipo del disco está ocupado",
  phases: {
    listing: "Listando",
    copying: "Copiando",
    verifying: "Verificando",
    deleting: "Borrando",
  },
  progress: "Progreso",
  done: (done, total) => `${done} de ${total}`,
  left: (time) => `quedan unos ${time}`,
  review: "Revisar y confirmar",
  bringBack: "Devolver lo que falta",
  retry: "Reintentar",
  cancel: "Cancelar",
  files: "Archivos",
  noFiles: "Todavía no hay archivos en la lista.",
  history: "Historial",
  seasonsLabel: (count) => (count === 1 ? "Temporada" : "Temporadas"),
  episodesLabel: "Episodios",
  sizeLabel: "Tamaño",
  confirm: {
    archive: {
      deletes: "Se borra el original de la biblioteca.",
      stays:
        "Quedará una sola copia, en el disco; no es un backup. El título queda en la app, sin monitorizar.",
      list: "Archivos que se borrarán de la biblioteca",
      button: (title) => `Borrar el original de ${title}`,
    },
    restore: {
      deletes: "Se borra la copia del disco.",
      stays: "El título queda en la biblioteca, donde se devolvió.",
      list: "Archivos que se borrarán del disco",
      button: (title) => `Borrar la copia de ${title}`,
    },
    discard: {
      deletes: "Se borra la copia del disco.",
      stays: "La biblioteca queda como está.",
      list: "Archivos que se borrarán del disco",
      button: (title) => `Borrar la copia de ${title}`,
    },
  },
  otherFiles: (count, format) =>
    count === 1
      ? "1 de los archivos no es un video que la app conozca, como un subtítulo."
      : `${format.number(count)} de los archivos no son videos que la app conozca, como los subtítulos.`,
  replaced: "Videos de la copia que solo tiene el disco",
  instead: "Lo que la biblioteca tiene en su lugar",
  differ: "La biblioteca tiene otro contenido en estos",
  missing: "Solo el disco tiene estos: borrarlos es definitivo",
  notNow: "Ahora no",
  restore: "Desarchivar",
  discard: "Descartar copia",
  readDisk: "Volver a leer el disco",
  reading: "Esperando a que el ejecutor lea el disco.",
  readFailed: "La última lectura del disco falló:",
  askedAgain: "Alguien lo volvió a pedir; se puede descargar de nuevo.",
  unfinished: "Copia sin terminar; el original puede seguir en la biblioteca.",
  unfinishedStarted: "Sin terminar: el borrado del original ya empezó.",
  unreadable: "Manifiestos que no se pueden leer",
  forbidden: "No permitido",
  forbiddenWhy:
    "La página llevaba demasiado tiempo abierta, o la petición no venía de freezarr.",
  notFound: "Página no encontrada",
  badRequest: "Esa petición no es válida",
  tooLarge: "Se envió demasiado",
  broken: "Algo ha fallado",
  refused: "No se puede hacer",
  toStart: "Ir al inicio",
  states: {
    queued: "En cola",
    inspecting: "Leyendo los archivos",
    copying: "Copiando",
    awaiting_confirmation: "Esperando tu confirmación",
    rechecking: "Comprobando de nuevo",
    releasing: "Borrando los originales",
    cleaning: "Limpiando",
    checking_library: "Comprobando la biblioteca",
    importing: "Importando",
    deleting_archive: "Borrando la copia",
    done: "Terminado",
    failed: "Fallido",
    cancelled: "Cancelado",
  },
  waits: {
    worker_offline: "El ejecutor está apagado",
    disk_missing: "El disco de archivo no está conectado",
    library_unreachable: "No se llega a la biblioteca",
    no_space: "No hay espacio suficiente",
    busy: "El ejecutor está ocupado",
    seeding: "Un torrent sigue sembrando",
    download_in_progress: "Hay una descarga en curso",
    app_unreachable: "Una app no responde",
  },
  errors: errorsEs,
  codes: {
    note: ({ text }) => text,
    worker_failed: ({ error }) => errorsEs[error],

    app_unreachable: ({ app }) => `No se llega a ${apps[app]}.`,
    app_timeout: ({ app }) => `${apps[app]} no respondió a tiempo.`,
    app_unauthorized: ({ app, status }) =>
      app === "qbittorrent" && status === 401
        ? "qBittorrent rechazó la petición (401). Puede que no acepte el nombre o el " +
          "puerto de QBITTORRENT_URL (Host header validation), o que sea la llave."
        : `${apps[app]} rechazó la llave (${status}).`,
    app_not_found: ({ app }) => `${apps[app]} no tiene eso (404).`,
    app_failed: ({ app, status }) =>
      `${apps[app]} respondió con un error (${status}).`,
    app_bad_answer: ({ app }) =>
      `${apps[app]} respondió algo que freezarr no entiende.`,
    command_failed: ({ app, command }) =>
      `${apps[app]} no pudo terminar la orden ${command}.`,
    command_timeout: ({ app, command }) =>
      `${apps[app]} no terminó la orden ${command} en 5 minutos.`,

    path_outside_library: ({ path }) =>
      `${path} no está dentro de la carpeta de medios (LIBRARY_PREFIX).`,
    no_files: () => "No hay archivos que archivar.",
    season_in_several_folders: ({ folders }, format) =>
      `Los archivos de esta temporada están en más de una carpeta: ${format.list(folders)}.`,
    season_in_series_folder: ({ folder }) =>
      `Los archivos de esta temporada están sueltos en la carpeta de la serie, ${folder}.`,
    season_folder_shared: ({ folder }) =>
      `La carpeta ${folder} tiene además archivos de otra temporada.`,
    folder_of_another: ({ media, relation, folder, other }) => {
      const how = {
        same: "es también la",
        inside: "está dentro de la",
        contains: "contiene la",
      };
      const what = media === "movie" ? "película" : "serie";
      return `La carpeta ${folder} ${how[relation]} de otra ${what}, ${other}.`;
    },

    links_without_client: ({ file }) =>
      `${file} tiene más de un enlace, así que algo más lo sigue usando. Sin qBittorrent ` +
      "configurado, freezarr espera a que solo tenga uno.",
    links_without_download: ({ file }) =>
      `${file} tiene más de un enlace y el historial no dice de qué torrent vino. ` +
      "freezarr espera a que solo tenga uno.",
    torrent_active: ({ file, state }) =>
      `${file} tiene más de un enlace y un torrent de este título no está parado ` +
      `(${state}).`,
    torrent_in_client: ({ bytes }, format) =>
      `El torrent sigue en el cliente: borrar no libera ${format.size(bytes)} hasta ` +
      "quitarlo de ahí.",
    link_left: ({ bytes }, format) =>
      "Queda otro enlace en el disco, seguramente en descargas: borrar no libera " +
      `${format.size(bytes)} hasta quitarlo.`,
    download_in_progress: () => "La cola tiene una descarga de este título.",
    season_airing: ({ seasons }, format) =>
      `Si salen episodios nuevos de ${seasons.length === 1 ? "la temporada" : "las temporadas"} ` +
      `${format.list(seasons.map((n) => format.number(n)))}, no se descargarán.`,

    jellyfin_not_updated: () =>
      "Jellyfin todavía no muestra el cambio. Lo hará en su próximo escaneo de la biblioteca.",
    jellyfin_not_shown: () =>
      "Jellyfin no muestra este título: revisa JELLYFIN_PREFIX.",

    app_missing: ({ app }) => `${apps[app]} no está configurado.`,
    already_archived: ({ unit }) =>
      `${unit} ya está archivado: primero hay que traerlo.`,
    unit_in_job: ({ unit }) => `${unit} ya está en un pedido abierto.`,
    not_archived: ({ unit }) =>
      `No hay ninguna copia de ${unit} con la que trabajar.`,
    confirmation_changed: () =>
      "La lista cambió desde que se mostró la página. Revísala otra vez y confirma.",
    too_late: () =>
      "Este pedido ya no se puede cancelar: el borrado empezó, o ya terminó. Si falló, " +
      "se puede reintentar.",
    not_failed: () => "Solo se puede reintentar un pedido que ha fallado.",
    no_bring_back: () =>
      "Este pedido no ofrece devolver lo que falta: puede que ya se haya pedido, " +
      "o que el pedido haya cambiado desde que se mostró la página.",
    title_missing: ({ media }) =>
      media === "movie"
        ? "La película no está en Radarr. Agrégala primero, sin buscar descargas."
        : "La serie no está en Sonarr. Agrégala primero, sin buscar descargas.",
    folder_moved: ({ library, copy }) =>
      `Su carpeta en la biblioteca ahora es ${library} y la copia es de ${copy}.`,
    other_videos: ({ files }, format) =>
      `La biblioteca tiene otros videos suyos: ${format.list(files)}. La copia del disco ` +
      "se queda.",
    videos_not_listed: ({ files }, format) =>
      `La app tiene videos que el ejecutor no encontró: ${format.list(files)}. Revisa ` +
      "que la carpeta de la biblioteca del ejecutor sea la de LIBRARY_PREFIX.",
    release_left: ({ files }, format) =>
      `La app todavía tiene archivos que había que borrar: ${format.list(files)}.`,
    not_recognized: ({ files }, format) =>
      `La app no reconoce estos videos: ${format.list(files)}.`,
    videos_changed: ({ files }, format) =>
      `La biblioteca no tiene estos videos como se archivaron: ${format.list(files)}.`,
    no_other_version: ({ files }, format) =>
      "La biblioteca no tiene estos videos como se archivaron, ni otra versión de " +
      `ellos: ${format.list(files)}.`,
    only_copy: ({ files }, format) =>
      "La biblioteca no tiene estos archivos y la copia puede ser la única que queda: " +
      `${format.list(files)}. No se borró nada de la copia: devuelve primero lo que falta.`,
    copy_missing: ({ unit }) => `El disco no tiene ninguna copia de ${unit}.`,
    copy_unreadable: ({ unit }) => `El manifiesto de ${unit} no se puede leer.`,

    asked: () => "Se pidió tu confirmación.",
    confirmed: () => "Confirmado.",
    cancelled: () => "Cancelado.",
    retried: () => "Reintentado.",
    invalidated: () => "La confirmación dejó de valer.",
    leftover: ({ files }, format) =>
      `No se borraron porque no estaban en la lista: ${format.list(files)}.`,
    monitoring_unknown: ({ unit }) =>
      `No se sabe qué monitorización tenía ${unit} y se dejó como está.`,
  },
  notices: {
    titled: (title, seasons, format) =>
      seasons.length === 0
        ? `«${title}»`
        : `«${title}», ${seasons.length === 1 ? "temporada" : "temporadas"} ` +
          format.list(seasons.map((season) => format.number(season))),
    confirm: {
      archive: (title) =>
        `${title}: la copia está verificada. Confirma que se puede borrar el original.`,
      restore: (title) =>
        `${title} ya está en la biblioteca. Confirma que se puede borrar la copia.`,
      discard: (title) =>
        `${title}: confirma que se puede borrar la copia del disco.`,
    },
    done: {
      archive: (title) => `${title}: archivado.`,
      restore: (title) => `${title}: de vuelta en la biblioteca.`,
      discard: (title) => `${title}: copia descartada.`,
    },
    failed: {
      archive: (title) => `${title}: no se pudo archivar.`,
      restore: (title) => `${title}: no se pudo desarchivar.`,
      discard: (title) => `${title}: no se pudo descartar la copia.`,
    },
    changed: {
      archive: (title) =>
        `${title}: algo cambió después de tu confirmación. Se pedirá otra vez.`,
      restore: (title) =>
        `${title}: la copia no se borró como se confirmó. Se está revisando.`,
      discard: (title) =>
        `${title}: la copia no se descartó como se confirmó. Se está revisando.`,
    },
  },
};

export const texts: Record<Language, Texts> = { en, es };

/** A stored code, in words. One that this version does not know still says which it is. */
export function phrase(
  language: Language,
  format: Format,
  { code, data }: Coded,
): string {
  const { codes } = texts[language];
  if (!Object.hasOwn(codes, code)) return code;
  return (codes[code] as (data: unknown, format: Format) => string)(
    data,
    format,
  );
}
