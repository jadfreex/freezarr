// Every text that the interface shows, in its two languages. Both have the same type, so a text
// that is missing in one of them does not type check.

import type { Code, Coded, Codes, WaitReason } from "./codes";
import type { JobState } from "./db";
import type { Format } from "./format";
import type { ErrorCode } from "./generated/ErrorCode";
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
  forbidden: string;
  forbiddenWhy: string;
  notFound: string;
  badRequest: string;
  tooLarge: string;
  broken: string;
  toStart: string;
  states: Record<JobState, string>;
  waits: Record<WaitReason, string>;
  errors: Record<ErrorCode, string>;
  /** Texts with data are functions, so that each language orders its sentence. */
  codes: { [C in Code]: (data: Codes[C], format: Format) => string };
}

/** Each language is named in itself. */
export const languageNames: Record<Language, string> = {
  en: "English",
  es: "Español",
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
  forbidden: "Not allowed",
  forbiddenWhy:
    "The page was open too long, or the request did not come from freezarr.",
  notFound: "Page not found",
  badRequest: "That request is not valid",
  tooLarge: "Too much was sent",
  broken: "Something went wrong",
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
  },
  errors: errorsEn,
  codes: {
    note: ({ text }) => text,
    worker_failed: ({ error }) => errorsEn[error],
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
  forbidden: "No permitido",
  forbiddenWhy:
    "La página llevaba demasiado tiempo abierta, o la petición no venía de freezarr.",
  notFound: "Página no encontrada",
  badRequest: "Esa petición no es válida",
  tooLarge: "Se envió demasiado",
  broken: "Algo ha fallado",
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
  },
  errors: errorsEs,
  codes: {
    note: ({ text }) => text,
    worker_failed: ({ error }) => errorsEs[error],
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
