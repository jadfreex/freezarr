// What a confirmation is about: the list that is shown and hashed, and what deleting a copy
// would lose.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import type { Coded } from "../codes";
import { eventsOf } from "../events";
import type { DeleteUnit } from "../generated/DeleteUnit";
import type { FileInfo } from "../generated/FileInfo";
import type { Manifest } from "../generated/Manifest";
import type { ManifestFile } from "../generated/ManifestFile";
import {
  filesOf,
  type Job,
  jobById,
  type JobFile,
  listingOf,
  unitsOf,
} from "./store";

/** The same whatever order they come in. */
function hashOf(entries: unknown[][]): string {
  const lines = entries.map((entry) => JSON.stringify(entry)).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export const archiveSelection = (files: JobFile[]): string =>
  hashOf(
    files.map((f) => [f.unit, f.path, f.size, f.mtime_ns, f.ino, f.sha256]),
  );

/** Whether a file of the library is as the copy recorded it. */
export const asCopied = (
  file: { path: string; size: number; mtime_ns: string },
  record: ManifestFile,
): boolean =>
  file.path === record.path &&
  file.size === record.size &&
  file.mtime_ns === record.mtime_ns;

/**
 * The videos of a copy, told apart as the worker does: those it knew as videos and those
 * the app knows now. Without any, every file counts as one.
 */
export function videosOf(
  manifest: Manifest,
  known: ReadonlySet<string>,
): ManifestFile[] {
  const video = (r: ManifestFile) => r.tracked || known.has(r.path);
  return manifest.files.some(video)
    ? manifest.files.filter(video)
    : manifest.files;
}

/** What `delete_archive` is told about one unit, and the copy that it deletes. */
export interface Deletion {
  manifest: Manifest;
  task: DeleteUnit;
}

const info = (f: JobFile): FileInfo => ({
  path: f.path,
  size: f.size,
  mtime_ns: f.mtime_ns,
  ino: f.ino,
  nlink: f.nlink,
  sha256: f.sha256,
});

/**
 * From the last reading of the disk and of the library that the job made. A unit whose copy is
 * gone is left out.
 */
export function deletions(db: Database, job: Job): Deletion[] {
  const listing = listingOf(db, job.id);
  const files = filesOf(db, job.id);
  return unitsOf(db, job.id).flatMap(({ unit }) => {
    const manifest = listing?.manifests.find((m) => m.unit === unit);
    if (manifest === undefined) return [];
    const own = files.filter((f) => f.unit === unit);
    const tracked = own.filter((f) => f.tracked).map((f) => f.path);
    // Only a discard may lose a video: a restore is refused before it asks.
    const replaced =
      job.kind === "discard"
        ? videosOf(manifest, new Set(tracked))
            .filter((r) => !own.some((f) => asCopied(f, r)))
            .map((r) => r.path)
        : [];
    const task = { unit, tracked, files: own.map(info), replaced };
    return [{ manifest, task }];
  });
}

export const deleteSelection = (list: Deletion[]): string =>
  hashOf(
    list.flatMap(({ manifest, task }) => [
      ...task.files.map((f) => [
        task.unit,
        "library",
        f.path,
        f.size,
        f.mtime_ns,
        f.ino,
        f.sha256,
      ]),
      ...manifest.files.map((r) => [
        task.unit,
        "copy",
        r.path,
        r.size,
        r.mtime_ns,
        r.sha256,
      ]),
      ...task.replaced.map((path) => [task.unit, "replaced", path]),
    ]),
  );

/** The hash of the list as it is now. */
export const selectionOf = (db: Database, job: Job): string =>
  job.kind === "archive"
    ? archiveSelection(filesOf(db, job.id))
    : deleteSelection(deletions(db, job));

export interface Listed {
  /** Relative to the media folder. */
  path: string;
  size: number;
}

/** What the page of a confirmation shows. */
export interface Confirmation {
  /** The form sends it back. */
  selectionHash: string;
  /** What gets deleted: of the library when archiving, of the disk otherwise. */
  files: Listed[];
  bytes: number;
  warnings: Coded[];
  /** Files that are not videos and that the library has, but not as they were copied. */
  differ: string[];
  /** And those it does not have: only the disk has them, and deleting them is for good. */
  missing: string[];
  /** Videos of the copy that only the disk has, and what the library has instead. */
  replaced: Listed[];
  instead: Listed[];
}

/** The warnings are what was written after asking, and what is left of bringing files back. */
function warningsOf(db: Database, job: number): Coded[] {
  const events = eventsOf(db, job).map(({ event }) => event);
  const asked = events.findLastIndex((event) => event.code === "asked");
  if (asked < 0) return [];
  const all = [
    ...events.slice(0, asked).filter((e) => e.code === "monitoring_unknown"),
    ...events.slice(asked + 1),
  ];
  const once = new Map(all.map((event) => [JSON.stringify(event), event]));
  return [...once.values()];
}

/** `null` while the job does not wait for one. */
export function confirmationOf(db: Database, id: number): Confirmation | null {
  const job = jobById(db, id);
  if (job?.state !== "awaiting_confirmation" || job.selectionHash === null) {
    return null;
  }
  const files: Listed[] = [];
  const differ: string[] = [];
  const missing: string[] = [];
  const replaced: Listed[] = [];
  const instead: Listed[] = [];
  if (job.kind === "archive") {
    for (const file of filesOf(db, id)) {
      files.push({ path: `${file.unit}/${file.path}`, size: file.size });
    }
  }
  for (const { manifest, task } of job.kind === "archive"
    ? []
    : deletions(db, job)) {
    const at = (path: string) => `${task.unit}/${path}`;
    const tracked = new Set(task.tracked);
    const videos = new Set(videosOf(manifest, tracked).map((r) => r.path));
    for (const record of manifest.files) {
      const listed = { path: at(record.path), size: record.size };
      files.push(listed);
      if (task.replaced.includes(record.path)) replaced.push(listed);
      if (videos.has(record.path)) continue;
      const there = task.files.find((f) => f.path === record.path);
      if (there === undefined) missing.push(listed.path);
      else if (!asCopied(there, record)) differ.push(listed.path);
    }
    if (task.replaced.length > 0) {
      for (const file of task.files) {
        const copied = manifest.files.some((r) => asCopied(file, r));
        if (tracked.has(file.path) && !copied) {
          instead.push({ path: at(file.path), size: file.size });
        }
      }
    }
  }
  return {
    selectionHash: job.selectionHash,
    files,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    warnings: warningsOf(db, id),
    differ,
    missing,
    replaced,
    instead,
  };
}
