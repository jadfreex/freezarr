import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { backup, type JobState, MIGRATIONS, openDatabase } from "./db";

let dir = "";
const open: Database[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "freezarr-db."));
});
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  rmSync(dir, { recursive: true });
});

/** Closed after the test. */
function database(migrations = MIGRATIONS): Database {
  const db = openDatabase(join(dir, "freezarr.sqlite"), migrations);
  open.push(db);
  return db;
}

const version = (db: Database) =>
  (db.query("PRAGMA user_version").get() as { user_version: number })
    .user_version;

const tables = (db: Database) =>
  db
    .query(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => (row as { name: string }).name);

function addJob(db: Database, state: JobState = "queued"): number {
  const added = db
    .query(
      `INSERT INTO jobs (kind, media, title, state, created_at, updated_at)
       VALUES ('archive', 'series', 'Serie', ?, 1, 1) RETURNING id`,
    )
    .get(state) as { id: number };
  return added.id;
}

const addUnit = (db: Database, job: number, unit: string, active = 1) =>
  db
    .query("INSERT INTO job_units (job_id, unit, active) VALUES (?, ?, ?)")
    .run(job, unit, active);

const columns = (db: Database, table: string) =>
  db
    .query(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => (row as { name: string }).name);

/** One row in every table of the first migration, whichever have run. */
function fill(db: Database): void {
  const job = addJob(db, "awaiting_confirmation");
  addUnit(db, job, "tv/Serie (2001)/Season 02");
  db.run(`
    INSERT INTO sessions VALUES ('ab', 2);
    INSERT INTO job_files VALUES (${job}, 'tv/Serie (2001)/Season 02', 'S02E01.mkv',
      5000000000, '1500000000123456789', '18446744073709551615', 1, NULL, 1, 7);
    INSERT INTO tasks (job_id, kind, payload, created_at, updated_at)
      VALUES (${job}, 'inspect', '{}', 1, 1);
    INSERT INTO archives VALUES ('movies/Título (2001)', 'Título', NULL, NULL, 2, 'tt3',
      5000000000, '2001-01-01T00:00:00Z', '{"schema":1}');
    INSERT INTO notifications VALUES (${job}, 'confirm', 1, 1);
    INSERT INTO worker VALUES (1, 1, 1, '0.1.0', '{"state":"missing"}', NULL);
  `);
  db.run(
    columns(db, "events").includes("message")
      ? `INSERT INTO events (job_id, at, message) VALUES (${job}, 1, 'it''s queued')`
      : `INSERT INTO events (job_id, at, code, data)
         VALUES (${job}, 1, 'note', '{"text":"it''s queued"}')`,
  );
}

/** The rows of every table, by the columns it had when `taken` was taken. */
function dump(db: Database, taken: Map<string, string[]>) {
  return [...taken].map(([table, names]) => [
    table,
    db.query(`SELECT ${names.join(", ")} FROM ${table} ORDER BY 1, 2`).all(),
  ]);
}

const columnsOf = (db: Database) =>
  new Map(tables(db).map((table) => [table, columns(db, table)]));

test("a new database is current, strict, in WAL and with foreign keys", () => {
  const db = database();
  expect(version(db)).toBe(MIGRATIONS.length);
  expect(tables(db)).toEqual([
    "archives",
    "events",
    "job_files",
    "job_units",
    "jobs",
    "notifications",
    "sessions",
    "settings",
    "tasks",
    "worker",
  ]);
  const loose = db
    .query("PRAGMA table_list")
    .all()
    .filter((row) => {
      const { name, strict } = row as { name: string; strict: number };
      return !name.startsWith("sqlite_") && strict !== 1;
    });
  expect(loose).toEqual([]);
  for (const [pragma, expected] of [
    ["journal_mode", "wal"],
    ["foreign_keys", 1],
    // FULL.
    ["synchronous", 2],
  ] as const) {
    const found = db.query(`PRAGMA ${pragma}`).get() as object;
    expect(Object.values(found)).toEqual([expected]);
  }
  // No language chosen, in the only row that there can be.
  expect(db.query("SELECT * FROM settings").all()).toEqual([
    { id: 1, language: null },
  ]);
  expect(() => db.run("INSERT INTO settings (id) VALUES (2)")).toThrow("CHECK");
  expect(() => db.run("UPDATE settings SET language = 'fr'")).toThrow("CHECK");
});

test("a database of migration 1 reaches the current one with its data", () => {
  const old = openDatabase(
    join(dir, "freezarr.sqlite"),
    MIGRATIONS.slice(0, 1),
  );
  fill(old);
  const taken = columnsOf(old);
  // The two columns that change: the phrase of an event and that of a failure.
  taken.set("events", ["id", "job_id", "at"]);
  taken.set(
    "jobs",
    columns(old, "jobs").filter((name) => name !== "error_message"),
  );
  const before = dump(old, taken);
  for (const [, rows] of before) expect(rows).toHaveLength(1);
  old.close();

  const db = database();
  expect(version(db)).toBe(MIGRATIONS.length);
  expect(dump(db, taken)).toEqual(before);
  expect(columns(db, "events")).toEqual(["id", "job_id", "at", "code", "data"]);
  expect(db.query("SELECT code, data FROM events").all()).toEqual([
    { code: "note", data: '{"text":"it\'s queued"}' },
  ]);
  // They still hang from their job.
  db.run("DELETE FROM jobs");
  expect(db.query("SELECT * FROM events").all()).toEqual([]);
});

test("migration 4 counts every task there was as asked before the last stop", () => {
  const old = openDatabase(
    join(dir, "freezarr.sqlite"),
    MIGRATIONS.slice(0, 3),
  );
  fill(old);
  const taken = columnsOf(old);
  const before = dump(old, taken);
  const { id } = old.query("SELECT max(id) AS id FROM tasks").get() as {
    id: number;
  };
  old.close();

  const db = database();
  expect(version(db)).toBe(MIGRATIONS.length);
  expect(dump(db, taken)).toEqual(before);
  expect(db.query("SELECT last_task FROM jobs").all()).toEqual([
    { last_task: id },
  ]);
});

test("migration 3 keeps the data of a database of migration 2", () => {
  const old = openDatabase(
    join(dir, "freezarr.sqlite"),
    MIGRATIONS.slice(0, 2),
  );
  fill(old);
  old.run(`UPDATE jobs SET wait_reason = 'seeding', attempt = 3, selection_hash = 'aa',
    confirmed_hash = 'bb', verified_at = 4, release_started_at = 5, updated_at = 6,
    error_code = 'note', error_message = 'it broke'`);
  const taken = columnsOf(old);
  taken.set(
    "jobs",
    columns(old, "jobs").filter((name) => name !== "error_message"),
  );
  // It gets one more row: the phrase of the failure.
  taken.delete("events");
  const before = dump(old, taken);
  for (const [, rows] of before) expect(rows).toHaveLength(1);
  old.close();

  const db = database();
  expect(version(db)).toBe(MIGRATIONS.length);
  expect(dump(db, taken)).toEqual(before);
  expect(columns(db, "jobs")).not.toContain("error_message");
  expect(
    db.query("SELECT wait_data, error_data, jellyfin_seen FROM jobs").all(),
  ).toEqual([{ wait_data: null, error_data: null, jellyfin_seen: null }]);
  expect(
    db.query("SELECT at, code, data FROM events ORDER BY id").all(),
  ).toEqual([
    { at: 1, code: "note", data: '{"text":"it\'s queued"}' },
    { at: 6, code: "note", data: '{"text":"it broke"}' },
  ]);
  for (const column of ["wait_data", "error_data"]) {
    expect(() => db.run(`UPDATE jobs SET ${column} = 'not json'`)).toThrow(
      "CHECK",
    );
  }
  expect(() => db.run("UPDATE jobs SET jellyfin_seen = 2")).toThrow("CHECK");
});

test("a later migration may rebuild a table without losing what hangs from it", () => {
  const first = database(MIGRATIONS);
  fill(first);
  const taken = columnsOf(first);
  const before = dump(first, taken);
  const { sql } = first
    .query("SELECT sql FROM sqlite_schema WHERE name = 'jobs'")
    .get() as { sql: string };
  first.close();
  open.length = 0;

  // What it takes to change a `CHECK`.
  const rebuild = `${sql.replace("TABLE jobs", "TABLE jobs_new")};
    INSERT INTO jobs_new SELECT * FROM jobs;
    DROP TABLE jobs;
    ALTER TABLE jobs_new RENAME TO jobs;`;
  const db = database([...MIGRATIONS, rebuild]);
  expect(version(db)).toBe(MIGRATIONS.length + 1);
  expect(dump(db, taken)).toEqual(before);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  // And the foreign keys are on again.
  db.run("DELETE FROM jobs");
  expect(db.query("SELECT * FROM job_files").all()).toEqual([]);
});

test("a migration that fails, or orphans rows, leaves the database as it was", () => {
  const first = database();
  fill(first);
  const taken = columnsOf(first);
  const before = dump(first, taken);
  first.close();
  open.length = 0;

  const broken = [
    "CREATE TABLE more (a TEXT) STRICT; DELETE FROM events; INSERT INTO nowhere VALUES (1);",
    "CREATE TABLE more (a TEXT) STRICT; DELETE FROM jobs;",
  ];
  for (const sql of broken) {
    expect(() => database([...MIGRATIONS, sql])).toThrow();
    const db = database();
    expect(version(db)).toBe(MIGRATIONS.length);
    expect(tables(db)).not.toContain("more");
    expect(dump(db, taken)).toEqual(before);
  }
});

test("a database of a newer version is refused and left alone", () => {
  database([...MIGRATIONS, "CREATE TABLE more (a TEXT) STRICT"]).close();
  open.length = 0;
  expect(() => database()).toThrow("newer version");
  const db = new Database(join(dir, "freezarr.sqlite"), { readonly: true });
  open.push(db);
  expect(version(db)).toBe(MIGRATIONS.length + 1);
});

test("a job only takes a known state, and every one of them", () => {
  const db = database();
  const states: Record<JobState, true> = {
    queued: true,
    inspecting: true,
    copying: true,
    awaiting_confirmation: true,
    rechecking: true,
    releasing: true,
    cleaning: true,
    checking_library: true,
    importing: true,
    deleting_archive: true,
    done: true,
    failed: true,
    cancelled: true,
  };
  for (const state of Object.keys(states) as JobState[]) addJob(db, state);
  expect(() => addJob(db, "paused" as JobState)).toThrow("CHECK");
  expect(() => db.run("UPDATE jobs SET state = 'paused'")).toThrow("CHECK");
});

test("a unit is in one open job at most", () => {
  const db = database();
  const [first, second] = [addJob(db), addJob(db)];
  addUnit(db, first, "movies/A");
  expect(() => addUnit(db, second, "movies/A")).toThrow("UNIQUE");
  addUnit(db, second, "movies/B");
  db.run(`UPDATE job_units SET active = 0 WHERE job_id = ${first}`);
  db.run(`UPDATE job_units SET unit = 'movies/A' WHERE job_id = ${second}`);
});

test("a notice is recorded once, and only reading the disk has no job", () => {
  const db = database();
  const job = addJob(db);
  const notice = () =>
    db.run(`INSERT INTO notifications VALUES (${job}, 'failed', 1, 1)`);
  notice();
  expect(notice).toThrow("UNIQUE");
  db.run(`INSERT INTO notifications VALUES (${job}, 'failed', 2, 1)`);

  const task = (kind: string) =>
    db.run(
      `INSERT INTO tasks (kind, payload, created_at, updated_at) VALUES ('${kind}', '{}', 1, 1)`,
    );
  task("list_archives");
  expect(() => task("clean_source")).toThrow("CHECK");
});

test("one copy a day, the last seven, and nothing else is touched", () => {
  const db = database();
  addJob(db);
  const backups = join(dir, "backups");
  const noon = (date: number) => Date.UTC(2001, 0, date, 12);
  backup(db, backups, noon(1), "UTC");
  writeFileSync(join(backups, "mine.sqlite"), "not ours");
  writeFileSync(join(backups, "freezarr-2001-01-02.sqlite.tmp"), "cut");

  for (let date = 2; date <= 10; date++) {
    backup(db, backups, noon(date), "UTC");
    // Later the same day.
    backup(db, backups, noon(date) + 3600_000, "UTC");
  }
  expect(readdirSync(backups).sort()).toEqual([
    ...[4, 5, 6, 7, 8, 9, 10].map(
      (date) => `freezarr-2001-01-${String(date).padStart(2, "0")}.sqlite`,
    ),
    "mine.sqlite",
  ]);
  const copy = new Database(join(backups, "freezarr-2001-01-10.sqlite"), {
    readonly: true,
  });
  open.push(copy);
  expect(copy.query("SELECT title FROM jobs").all()).toEqual([
    { title: "Serie" },
  ]);
});

test("the day of a copy is the one of the time zone", () => {
  const db = database();
  const backups = join(dir, "backups");
  const late = Date.UTC(2001, 0, 1, 23, 30);
  backup(db, backups, late, "Europe/Madrid");
  expect(readdirSync(backups)).toEqual(["freezarr-2001-01-02.sqlite"]);
});
