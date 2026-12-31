// Checks by hand what the executor sends: the generated types check nothing at run time.
// Whatever is unknown is rejected, so it never reaches a delete.

import type { ErrorCode } from "../generated/ErrorCode";
import type { FileInfo } from "../generated/FileInfo";
import type { Manifest } from "../generated/Manifest";
import type { ManifestStatus } from "../generated/ManifestStatus";
import type { Output } from "../generated/Output";
import type { Phase } from "../generated/Phase";
import type { PollRequest } from "../generated/PollRequest";
import type { Progress } from "../generated/Progress";
import type { TaskResult } from "../generated/TaskResult";
import type { UnitFiles } from "../generated/UnitFiles";
import type { UnitKind } from "../generated/UnitKind";
import type { UnreadableManifest } from "../generated/UnreadableManifest";

export const PROTOCOL = 1;
export const SCHEMA = 1;

export class ParseError extends Error {}

/** The executor speaks another protocol: the web answers 426 and says which side to update. */
export class ProtocolMismatch extends ParseError {
  constructor(readonly theirs: number) {
    super(`protocol ${theirs}, expected ${PROTOCOL}`);
  }
}

type Parser<T> = (value: unknown, at: string) => T;
/** One parser for each field: a type that changes in Rust stops compiling here. */
type Shape<T> = { [K in keyof T]: Parser<T[K]> };

function fail(at: string, problem: string): never {
  throw new ParseError(`${at}: ${problem}`);
}

const text: Parser<string> = (value, at) =>
  typeof value === "string" ? value : fail(at, "expected a string");

const flag: Parser<boolean> = (value, at) =>
  typeof value === "boolean" ? value : fail(at, "expected true or false");

/** Rust's unsigned integers. Past 2^53 a JSON number would lose digits. */
const count: Parser<number> = (value, at) =>
  Number.isSafeInteger(value) && (value as number) >= 0
    ? (value as number)
    : fail(at, "expected a non-negative integer");

/** The same rules as `UnitPath` and `RelPath` in Rust. */
const path: Parser<string> = (value, at) => {
  const s = text(value, at);
  const bad =
    !s.isWellFormed() ||
    s.includes("\0") ||
    s.split("/").some((part) => part === "" || part === "." || part === "..");
  return bad ? fail(at, "invalid path") : s;
};

function version(name: string, ours: number): Parser<number> {
  return (value, at) =>
    value === ours
      ? ours
      : fail(at, `${name} ${String(value)}, expected ${ours}`);
}

function nullable<T>(parser: Parser<T>): Parser<T | null> {
  return (value, at) => (value === null ? null : parser(value, at));
}

function list<T>(parser: Parser<T>): Parser<T[]> {
  return (value, at) =>
    Array.isArray(value)
      ? value.map((item, i) => parser(item, `${at}[${i}]`))
      : fail(at, "expected a list");
}

/** A Rust enum without data. The record makes the compiler ask for every name. */
function oneOf<T extends string>(names: Record<T, true>): Parser<T> {
  return (value, at) =>
    typeof value === "string" && Object.hasOwn(names, value)
      ? (value as T)
      : fail(at, `unknown variant ${JSON.stringify(value)}`);
}

function record(value: unknown, at: string): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail(at, "expected an object");
}

/** An object with exactly the fields of `shape`. */
function object<T extends object>(shape: Shape<T>): Parser<T> {
  const fields = Object.entries(shape as Record<string, Parser<unknown>>);
  return (value, at) => {
    const input = record(value, at);
    for (const key of Object.keys(input)) {
      if (!Object.hasOwn(shape, key)) fail(at, `unknown field ${key}`);
    }
    return Object.fromEntries(
      fields.map(([key, parser]) => {
        if (!Object.hasOwn(input, key)) fail(at, `missing field ${key}`);
        return [key, parser(input[key], `${at}.${key}`)];
      }),
    ) as T;
  };
}

/** A Rust enum tagged by the field `tag`: one shape for each variant. */
function tagged<K extends string, T extends Record<K, string>>(
  tag: K,
  variants: { [V in T[K]]: Shape<Omit<Extract<T, Record<K, V>>, K>> },
): Parser<T> {
  return (value, at) => {
    const { [tag]: name, ...rest } = record(value, at);
    if (typeof name !== "string" || !Object.hasOwn(variants, name)) {
      fail(at, `unknown variant ${JSON.stringify(name)} of ${tag}`);
    }
    const shape = variants[name as T[K]] as Shape<object>;
    return { [tag]: name, ...object(shape)(rest, at) } as T;
  };
}

const pollRequest = object<PollRequest>({
  protocol: version("protocol", PROTOCOL),
  version: text,
  disk: tagged<"state", PollRequest["disk"]>("state", {
    ready: { id: text, free_bytes: count, total_bytes: count },
    missing: {},
  }),
  busy: nullable(text),
});

const progress = object<Progress>({
  phase: oneOf<Phase>({
    listing: true,
    copying: true,
    verifying: true,
    deleting: true,
  }),
  bytes_done: count,
  bytes_total: count,
  file: nullable(path),
  busy: nullable(text),
});

const fileInfo = object<FileInfo>({
  path,
  size: count,
  mtime_ns: text,
  ino: text,
  nlink: count,
  sha256: nullable(text),
});

const unitFiles = list(
  object<UnitFiles>({ unit: path, files: list(fileInfo) }),
);

const manifest = object<Manifest>({
  schema: version("schema", SCHEMA),
  status: oneOf<ManifestStatus>({ verified: true, released: true }),
  release_started: flag,
  unit: path,
  kind: oneOf<UnitKind>({ movie: true, season: true }),
  title: text,
  year: nullable(count),
  season: nullable(count),
  ids: object<Manifest["ids"]>({
    tvdb: nullable(count),
    tmdb: nullable(count),
    imdb: nullable(text),
  }),
  archived_at: text,
  files: list(
    object<Manifest["files"][number]>({
      path,
      size: count,
      mtime_ns: text,
      sha256: text,
      tracked: flag,
    }),
  ),
  monitoring: nullable(
    object<NonNullable<Manifest["monitoring"]>>({
      unit: flag,
      episodes: list(
        object<NonNullable<Manifest["monitoring"]>["episodes"][number]>({
          season: count,
          episode: count,
          monitored: flag,
        }),
      ),
    }),
  ),
});

const output = tagged<"kind", Output>("kind", {
  inspect: { units: unitFiles },
  archive_copy: { units: unitFiles },
  recheck_source: {},
  clean_source: { leftover: list(path) },
  restore_copy: { units: unitFiles },
  delete_archive: {},
  list_archives: {
    manifests: list(manifest),
    unreadable: list(object<UnreadableManifest>({ unit: path, reason: text })),
  },
});

const taskResult = tagged<"status", TaskResult>("status", {
  ok: { output },
  failed: {
    code: oneOf<ErrorCode>({
      disk_missing: true,
      library_unreachable: true,
      busy: true,
      no_space: true,
      cancelled: true,
      changed: true,
      conflict: true,
      hash_mismatch: true,
      unsupported: true,
      io: true,
    }),
    retryable: flag,
    message: text,
  },
});

export function parsePollRequest(value: unknown): PollRequest {
  // Looked at first: another version may well have other fields.
  const { protocol } = record(value, "poll");
  if (typeof protocol === "number" && protocol !== PROTOCOL)
    throw new ProtocolMismatch(protocol);
  return pollRequest(value, "poll");
}

export const parseProgress = (value: unknown): Progress =>
  progress(value, "progress");

export const parseTaskResult = (value: unknown): TaskResult =>
  taskResult(value, "result");
