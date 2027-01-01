# Protocols

Version `1`, for both protocols: web ↔ worker and worker ↔ agent. The types are in `worker/src/protocol/`; those of the web are also generated as TypeScript in `web/src/generated/`, and `fixtures/protocol/` has examples that the tests of both sides read.

**Whatever a type does not know (a field, a task, a state, a version) is an error**, so it never reaches the code that deletes.

## Paths

A **unit** is named by its path relative to the media folder: `movies/Title (2001)` or `tv/Series (2001)/Season 02`. It is the same in the library and on the disk. Every path of the protocols is UTF-8, relative, without empty, `.` or `..` parts, and without NUL. A name that is not UTF-8 makes the unit be refused.

## Web ↔ worker

All `POST`, JSON, with `Authorization: Bearer <WORKER_TOKEN>`. The worker asks; the web never connects to it.

| Route | Sends | Receives |
|---|---|---|
| `/api/worker/poll` | `{ protocol, version, disk, busy }` | `{ protocol, task }` (`task` or `null`) |
| `/api/worker/tasks/:id/progress` | `{ phase, bytes_done, bytes_total, file, busy }` | `{ cancel }` |
| `/api/worker/tasks/:id/result` | the result | `204` |

- `disk` is `{ "state": "ready", "id", "free_bytes", "total_bytes" }` or `{ "state": "missing" }`. `busy` is why the worker is not taking work, or `null`.
- `phase` is `listing`, `copying`, `verifying` or `deleting`. `file` is relative to the media folder, or `null`. In progress, `busy` is why the task is held between two files.
- **Another protocol:** the web answers `426` and gives no task, and the worker takes none if `protocol` is not its own. The web says which side to update.
- **The same task is given until its result arrives**, so the worker can restart in the middle. A repeated result answers `204` and does nothing. When a copy was verified more than 24 hours before the task is handed over, or the job has been retried since, `recheck_source` is sent with `rehash: true` and the same `id`; a `clean_source` is closed and made again after a `recheck_source`. A `delete_archive` always has `rehash: true`, except when it only removes the temporaries of a cancelled archive.
- The worker reports progress every 5 seconds from receiving a task until its result is delivered. `cancel` stops copying at the end of the block; it is ignored by `clean_source` and `delete_archive`.
- A result is compact JSON, of at most 16 MiB. A bigger one, or a `413`, is replaced by a `failed` with `unsupported`; a `400`, likewise. If the replacement is refused too, the worker stops asking for tasks.
- A successful `recheck_source` is good for 5 minutes after its last look; one that could not be delivered in time becomes a `failed`, `busy`, retryable. And the web has an app delete videos only after a check that it asked for after the job last stopped (a retry or a wait) and after the web started; which came first is told by the number of the task, not by the clock. This does not go for `clean_source`, which deletes the other files of the list: the check is asked for again only after 24 hours or a retry, and the worker compares the originals, and the presence and size of the copy, before it deletes.

### Tasks

Each task has `kind`, `id` and `job_id` (`null` only for a `list_archives` of no job).

| `kind` | Does | Returns |
|---|---|---|
| `inspect { units }` | Lists the files of each unit | `FileInfo[]` per unit |
| `archive_copy { units }` | Copies to the disk, verifies, writes the `verified` manifest | `FileInfo[]` with `sha256` |
| `recheck_source { units, rehash, release_started }` | Checks that original and copy are as they were; deletes nothing | `ok` or `changed` |
| `clean_source { units }` | Deletes the listed leftovers and the empty folders; manifest to `released` | `leftover[]`: not deleted because not on the list |
| `restore_copy { units }` | Copies back, verifies and renames | `FileInfo[]` |
| `delete_archive { units, rehash }` | Checks the library and deletes the copy | `ok` |
| `list_archives` | Reads every manifest | `manifests` and `unreadable` |

`FileInfo` is `{ path, size, mtime_ns, ino, nlink, sha256 }`: `path` relative to the unit; `mtime_ns` and `ino` as text, because they do not fit in a JavaScript number.

A result is `{ "status": "ok", "output": { "kind": …} }` or `{ "status": "failed", "code", "retryable", "message" }`.

| `code` | Retryable | When |
|---|---|---|
| `disk_missing`, `library_unreachable`, `busy`, `no_space` | yes | The job waits and the task is made again |
| `cancelled` | no | The web asked to cancel |
| `changed` | no | A file does not match what was recorded |
| `conflict` | no | Something different is already at the destination |
| `hash_mismatch` | no | The copy does not match, after a second try |
| `unsupported` | no | Symbolic links, special files, names that are not UTF-8 |
| `io` | no | Any other read or write error |

## Worker ↔ agent

Over the standard input and output of one `ssh`, one connection per task. Each message is a JSON line, `{"body_len": n, "message": {"op": …}}`, followed by exactly `n` bytes. One request, one answer. A line is at most 1 MiB and a body 8 MiB. The logs of the agent go to the standard error, never to the output.

- A request that fails is answered with `{"op": "failed", "code": …, "message": …}`, with a `code` of the table above.
- Nothing is answered before a correct `hello`. Another `protocol`, a message that is not understood or a limit exceeded answer `failed` and end the session with an error. After the `failed` of an operation, the session goes on.
- An answer that does not fit in the 1 MiB line is `failed` with `unsupported`. That is what limits `list` to a few thousand files per folder.

| `op` | Request | Answer |
|---|---|---|
| `hello` | `protocol` | `protocol`, `version` |
| `list` | `dir` | `files`: recursive and sorted. A missing folder is an empty list. Symbolic links and special files are `unsupported` |
| `space` | `dir` | `free_bytes`. A missing `dir` is measured at the first folder above that exists, up to the root. A symbolic link is `unsupported` |
| `read` | `path, offset, len` | the bytes |
| `hash` | `path` | `sha256`, read from the disk |
| `write` | `path, offset` + bytes | `written`. Only temporaries of freezarr, with a single link. `offset` may not pass the current size; what was after it is cut; with 0 the temporary is created or started again |
| `commit` | `tmp, path, size, sha256, mtime_ns` | `tmp` has to be a temporary of freezarr with a single link, as in `write`. Syncs, reads back from the disk, compares, sets permissions and date, renames without overwriting. If `path` exists with the same content, it takes the date and the temporary goes; if it differs, or the date cannot be set, `conflict` and both stay |
| `mkdir` | `dir` | creates what is missing |
| `remove` | `path, size, mtime_ns, ino` | `removed` or `missing`, or `changed` |
| `rmdir_empty` | `dir` | `removed` or `not_empty`. Never recursive. A missing folder is `removed` |

**There is no recursive deletion.** The agent never leaves its root or follows a symbolic link (`openat2` with `BENEATH` and `NO_SYMLINKS`). Temporaries are named `.freezarr-<job>-<n>.tmp`.

## On the disk

```text
/mnt/archive/
  .freezarr-disk.json                      mark with an id; without it nothing is written
  movies/Title (2001)/…files…
  movies/Title (2001)/.freezarr.json       manifest
  tv/Series (2001)/Season 02/…files…
  tv/Series (2001)/Season 02/.freezarr.json
```

### Manifest

```json
{
  "schema": 1,
  "status": "verified",
  "release_started": false,
  "unit": "tv/Series (2001)/Season 02",
  "kind": "season",
  "title": "Series", "year": 2001, "season": 2,
  "ids": { "tvdb": 1, "tmdb": null, "imdb": null },
  "archived_at": "2026-12-30T00:00:00Z",
  "files": [{ "path": "….mkv", "size": 1, "mtime_ns": "1", "sha256": "…", "tracked": true }],
  "monitoring": { "unit": true, "episodes": [{ "season": 2, "episode": 1, "monitored": true }] }
}
```

- `verified`: the copy is good, but the original may still be in the library. `released`: the original was deleted and this is the only copy.
- `release_started` is set before the first original is deleted, and never unset: from then on the copy may be the only one of some file.
- `monitoring` is `null` until `clean_source` writes it, and stays `null` when archiving by hand, where title, year and ids are empty too.
- `tracked`: a file that Sonarr or Radarr know as a video. Episodes are kept by number, not by the id of the app.
- It is written to a temporary, synced and renamed. A manifest with an unknown `schema` is neither changed nor deleted.
