// The SQLite database: its tables, their migrations and the daily copy.
// Dates are milliseconds since 1970, but for `archived_at`, which is the manifest's.

import { Database } from "bun:sqlite";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";

/** The states of a job. The first migration spells them out for its `CHECK`. */
export type JobState =
  | "queued"
  | "inspecting"
  | "copying"
  | "awaiting_confirmation"
  | "rechecking"
  | "releasing"
  | "cleaning"
  | "checking_library"
  | "importing"
  | "deleting_archive"
  | "done"
  | "failed"
  | "cancelled";

// A migration that has been released never changes: a change of schema is a new one.
const FIRST = `
CREATE TABLE sessions (
  hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('archive', 'restore', 'discard')),
  media TEXT NOT NULL CHECK (media IN ('movie', 'series')),
  title TEXT NOT NULL,
  year INTEGER,
  app_id INTEGER,
  tvdb_id INTEGER,
  tmdb_id INTEGER,
  imdb_id TEXT,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (
    'queued', 'inspecting', 'copying', 'awaiting_confirmation', 'rechecking', 'releasing',
    'cleaning', 'checking_library', 'importing', 'deleting_archive', 'done', 'failed',
    'cancelled'
  )),
  wait_reason TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  selection_hash TEXT,
  confirmed_hash TEXT,
  verified_at INTEGER,
  release_started_at INTEGER,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE job_units (
  job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  unit TEXT NOT NULL,
  season INTEGER,
  monitoring TEXT CHECK (monitoring IS NULL OR json_valid(monitoring)),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  PRIMARY KEY (job_id, unit)
) STRICT;

-- A unit is never in two open jobs.
CREATE UNIQUE INDEX job_units_active ON job_units (unit) WHERE active = 1;

CREATE TABLE job_files (
  job_id INTEGER NOT NULL,
  unit TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ns TEXT NOT NULL,
  ino TEXT NOT NULL,
  nlink INTEGER NOT NULL,
  sha256 TEXT,
  tracked INTEGER NOT NULL CHECK (tracked IN (0, 1)),
  app_file_id INTEGER,
  PRIMARY KEY (job_id, unit, path),
  FOREIGN KEY (job_id, unit) REFERENCES job_units (job_id, unit) ON DELETE CASCADE
) STRICT;

CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER REFERENCES jobs (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'leased', 'done')),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  progress TEXT CHECK (progress IS NULL OR json_valid(progress)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (job_id IS NOT NULL OR kind = 'list_archives')
) STRICT;

CREATE INDEX tasks_job ON tasks (job_id);

CREATE TABLE archives (
  unit TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  season INTEGER,
  tvdb_id INTEGER,
  tmdb_id INTEGER,
  imdb_id TEXT,
  bytes INTEGER NOT NULL,
  archived_at TEXT NOT NULL,
  manifest TEXT NOT NULL CHECK (json_valid(manifest))
) STRICT;

CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  message TEXT NOT NULL
) STRICT;

CREATE INDEX events_job ON events (job_id);

CREATE TABLE notifications (
  job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (job_id, kind, attempt)
) STRICT;

CREATE TABLE worker (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seen_at INTEGER NOT NULL,
  protocol INTEGER NOT NULL,
  version TEXT,
  disk TEXT CHECK (disk IS NULL OR json_valid(disk)),
  busy TEXT
) STRICT;
`;

// Two languages: the chosen one is a setting, and the history is kept as codes. What
// was written as a phrase is kept as a note.
const SECOND = `
CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  language TEXT CHECK (language IN ('en', 'es'))
) STRICT;

INSERT INTO settings (id) VALUES (1);

CREATE TABLE events_new (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  code TEXT NOT NULL,
  data TEXT NOT NULL CHECK (json_valid(data))
) STRICT;

INSERT INTO events_new
  SELECT id, job_id, at, 'note', json_object('text', message) FROM events;
DROP TABLE events;
ALTER TABLE events_new RENAME TO events;

CREATE INDEX events_job ON events (job_id);
`;

// The jobs: the data of a wait and of a failure, and whether Jellyfin showed the title
// before it was deleted. A failure is a code with its data; a phrase that was kept is a note.
const THIRD = `
ALTER TABLE jobs ADD COLUMN wait_data TEXT CHECK (wait_data IS NULL OR json_valid(wait_data));
ALTER TABLE jobs ADD COLUMN error_data TEXT CHECK (error_data IS NULL OR json_valid(error_data));
ALTER TABLE jobs ADD COLUMN jellyfin_seen INTEGER CHECK (jellyfin_seen IN (0, 1));

INSERT INTO events (job_id, at, code, data)
  SELECT id, updated_at, 'note', json_object('text', error_message) FROM jobs
  WHERE error_message IS NOT NULL ORDER BY id;
ALTER TABLE jobs DROP COLUMN error_message;
`;

// The last task there was when a job last stopped or changed step. What was asked before is
// told from what was asked after by this, and not by the clock, which can be set back.
const FOURTH = `
ALTER TABLE jobs ADD COLUMN last_task INTEGER NOT NULL DEFAULT 0;
UPDATE jobs SET last_task = (SELECT coalesce(max(id), 0) FROM tasks);
`;

/** Migration n is at index n - 1; `user_version` says how many have run. */
export const MIGRATIONS: readonly string[] = [FIRST, SECOND, THIRD, FOURTH];

export function openDatabase(path: string, migrations = MIGRATIONS): Database {
  const db = new Database(path, { strict: true });
  try {
    db.run("PRAGMA journal_mode=WAL");
    db.run("PRAGMA synchronous=FULL");
    migrate(db, migrations);
    db.run("PRAGMA foreign_keys=ON");
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** Each migration runs whole in a transaction, or not at all. */
function migrate(db: Database, migrations: readonly string[]): void {
  const { user_version: version } = db.query("PRAGMA user_version").get() as {
    user_version: number;
  };
  if (version > migrations.length) {
    throw new Error(
      `the database is from a newer version of freezarr (schema ${version})`,
    );
  }
  // Off while migrating: to rebuild a table is to drop it, and that would delete every row
  // that hangs from one of its rows.
  db.run("PRAGMA foreign_keys=OFF");
  for (const [done, sql] of migrations.entries()) {
    if (done < version) continue;
    db.transaction(() => {
      db.run(sql);
      if (db.query("PRAGMA foreign_key_check").get() !== null) {
        throw new Error(
          `migration ${done + 1} leaves rows without their parent`,
        );
      }
      db.run(`PRAGMA user_version = ${done + 1}`);
    })();
  }
}

const BACKUP = /^freezarr-\d{4}-\d{2}-\d{2}\.sqlite$/;
const KEPT = 7;

/** The date at `now` in the time zone, as `2001-01-31`. */
function day(now: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function sync(path: string): void {
  const file = openSync(path, "r");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/**
 * Copies the database to `dir` once a day and keeps the last seven. Call it as often as wanted:
 * it does nothing more once today's copy is there.
 */
export function backup(
  db: Database,
  dir: string,
  now: number,
  timeZone: string,
): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `freezarr-${day(now, timeZone)}.sqlite`);
  if (!existsSync(path)) {
    // A copy that was cut must not pass for today's.
    const partial = `${path}.tmp`;
    rmSync(partial, { force: true });
    db.run("VACUUM INTO ?", [partial]);
    sync(partial);
    renameSync(partial, path);
    sync(dir);
  }
  const copies = readdirSync(dir).filter((name) => BACKUP.test(name));
  for (const name of copies.sort().slice(0, -KEPT)) rmSync(join(dir, name));
}
