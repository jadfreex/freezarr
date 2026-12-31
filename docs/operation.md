# Operating freezarr

Installation is in [install.md](install.md). **An archive is not a backup.**

## Jobs and their states

A job is about one title: a movie, or one or more seasons of a series. A title can be in only one open job.

```text
Archive:     queued → inspecting → copying → awaiting_confirmation → rechecking → releasing → cleaning → checking_library → done
Bring back:  queued → copying → importing → checking_library → awaiting_confirmation → deleting_archive → done
Discard:     queued → inspecting → awaiting_confirmation → deleting_archive → done
Any of them: → failed                  Before releasing or deleting_archive: → cancelled
```

| State in the web | What is happening |
|---|---|
| Queued | Waiting for its turn: only one job uses the worker at a time |
| Reading the files | The worker lists the files of the title |
| Copying | Copying and verifying, to the disk or back |
| Waiting for your confirmation | Nothing is deleted until you confirm on the page of the job |
| Checking again | Before deleting the original: that nothing changed since the copy |
| Removing the originals | The app deletes the videos |
| Cleaning up | The worker deletes what the app left, only what is in the verified list |
| Checking the library | Rescan of the app and, with Jellyfin, waiting until it shows the change (up to 6 minutes, then a warning) |
| Importing | The app recognizes what came back |
| Deleting the copy | The disk copy is being deleted |
| Done, Failed, Cancelled | Over. A failed job can be retried |

A job can be **cancelled until deleting starts**. After that it can only be retried. Cancelling keeps finished copies: an archive cancelled after copying shows up in **Archived** as an "unfinished copy", to archive again (what matches is reused) or to discard.

## When a job waits

A waiting job stays in its state and goes on by itself, checked every minute.

| It says | What to do |
|---|---|
| The worker is off | Start it: `systemctl --user start freezarr-worker` on the disk host, and look at `journalctl --user -u freezarr-worker` |
| The worker and the web are of different versions | Update the side the message names |
| The archive disk is not connected | Mount it. The worker asks for the mark that `init-disk` made, so a wrong or empty folder is not written |
| The library cannot be reached | Check SSH from the disk host: `freezarr-worker check` |
| There is not enough free space | Free space on the disk, or in the library when bringing back (`min_free_gib`) |
| The worker is busy | What `busy` of `worker.toml` watches is running. It goes on by itself |
| A torrent is still seeding | Stop the torrent or remove it from the client. It is checked every 10 minutes. The message says which file and why. Without qBittorrent configured, the file has to have a single hard link |
| A download is in progress | Wait for the queue of Sonarr or Radarr to finish. A release held by a delay profile counts too |
| An app is not answering | Start the app. The page says which one |

**What cannot be asked counts as busy.** If `systemctl` fails, or an `idle_command` does not start or does not end in 30 seconds, the worker waits. A **misspelled unit** in `busy.user_units` does not: systemd answers `inactive` for it. Check the name, while the unit exists, with `systemctl --user show -p LoadState --value <unit>`: `not-found` means it is not found.

## When a job fails

The page shows the reason and, under it, what the worker or the app said. Fix the cause and press **Retry**.

| Reason | What it means and what to do |
|---|---|
| A file changed | A file is not as it was recorded. Read the message: it names it. See "A deletion that stops with `changed`" below |
| Conflict | Something different is already where the file has to go. Nothing was overwritten. Look at both |
| Hash mismatch | The copy does not match, after a second try. Suspect the disk, its cable or the memory |
| Unsupported | A symbolic link, a special file or a name that is not UTF-8 in the folder, or a result too big for the web or its proxy (see the body limit in [install.md](install.md)) |
| Read or write error | Look at the disk and the log of the worker |
| An app refused the key (401, 403) | Fix the key in `.env` and `docker compose up -d` |
| An app has no such thing (404), or answered something odd, or a redirect | Check the URL of the app, and its version |
| qBittorrent refused the request (401) | Host header validation (the name or port of `QBITTORRENT_URL`), or a wrong key |

A title that cannot be archived at all says why in the library: its season is spread over several folders or loose in the folder of the series, or it shares a folder with another title, or it is outside `LIBRARY_PREFIX`.

"Not deleted, because they were not on the list" is a warning, not a failure: those files stay in the library. "Jellyfin does not show this title" asks you to check `JELLYFIN_PREFIX`.

### A deletion that stops with `changed`

After deleting has started, look at which file changed:

- **The original changed** (something replaced or edited it): move it out of the folder and retry.
- **The copy on the disk is damaged and the original is still there: do not retry, and do not delete the original.** It is the only good one. Sort it out by hand.

## Signing in

After 5 failures in a row the web makes you wait, from 1 to 15 minutes. The wait is for everyone, it does not close the sessions that are open, and restarting the web resets it (`docker compose restart web`). Changing the password closes every session.

## The list of what is archived

The disk is the source of truth: each archived unit has a manifest next to its files. If the database of the web is lost or new, press **Read the disk again** in **Archived** and the list comes back. The web also keeps a daily copy of its database in `/data/backups`, seven days.

A manifest that cannot be read (a newer schema, broken JSON) is shown with its reason and left alone.

## Getting a file out without freezarr

The copy on the disk is a plain copy, with the same folders and names as the library, under `movies/` and `tv/`. Copy it with any tool; `cp -p` keeps the date. The extra files are `.freezarr-disk.json`, the mark of the disk, and `.freezarr.json`, the manifest of each unit.

## The commands

On the disk host, with the service stopped (`systemctl --user stop freezarr-worker`); they do not use the web. A lock keeps two of them, or one and the service, from running at once. The two that delete ask you to type the name of the unit, and refuse without a terminal.

| Command | Does |
|---|---|
| `init-disk` | Tries the disk, marks it and prints its id |
| `check` | Configuration, disk, connection, versions and space. Writes nothing |
| `inspect <unit>` | Lists files, sizes and hard links |
| `archive <unit>` | Copies and verifies. Deletes nothing |
| `verify <unit>` | Reads the copy again and compares it with its manifest |
| `clean-source <unit>` | Deletes the originals that are safely copied. Delete the videos in Sonarr or Radarr first |
| `restore <unit>` | Copies a released unit back, or what an unfinished `clean-source` deleted |
| `delete-archive <unit>` | Deletes the copy. It cannot tell whether the apps recognized the files |
| `list` | What is archived |

A unit is the folder relative to the media folder, such as `"movies/Title (2001)"` or `"tv/Series (2001)/Season 02"`.

## Cases to know

**A cut between the renaming and the manifest.** If the copy was cut there and the original then changed, the disk has files without a manifest, which cannot be resumed or discarded. Look in the folder of the unit; if it is that half copy, delete it by hand.

**A copy whose original deletion had started** cannot be discarded while the library lacks any of its files: finish `clean-source`, or bring back what is missing with `restore` and then run `delete-archive`. If a file is missing and another differs, `restore` refuses: copy the missing one by hand from the disk, keeping the date (`cp -p`).

**"Bring back what is missing" refuses** because a cut deletion already took from the disk a file that the library lacks too: copy by hand, with `cp -p`, the rest of what is missing from the disk to the library, cancel that job and discard again. If the file that is in neither place is a video, freezarr does not delete the copy: copy by hand what is missing, check that the library has everything left on the disk, and remove the folder of that copy by hand.

**A file of the copy differs from its manifest** in size or date: freezarr does not delete the copy. Find out what happened and sort it out by hand. It also happens after a cut exactly while a subtitle was being replaced, if that subtitle or the video changes again before the retry.

**A subtitle or other file renamed or removed from the library** stays in the copy when archiving again, and comes back when bringing back: one file is left over, none is lost.

**A copy whose video was replaced** is discarded with `delete-archive`, which shows the version that will be lost. It is done by hand when the names do not say which episodes each video of a season has; when the new version is smaller than half the archived one (from the web it can still be discarded); and when the copy had two files of the same episode and only one was removed: the one that is still there was already in the copy and does not count as another version.

**Folders.** Empty folders are not kept, nor the dates and permissions of the folders of the library: what comes back gets folders with `--dir-mode`.

**A result too big.** The proxy has to accept 16 MiB in `/api/worker/`. If the worker logs that the result is too big, or repeats a connection error when delivering a result while `poll` works, look at that limit first.

## Limits

- One copy, on one disk.
- A series that is still airing: new episodes of an archived season are not downloaded.
- Seerr lets someone ask again for what was archived: Sonarr or Radarr monitor it again and it may be downloaded once more. **Archived** says so.
- Jellyfin keeps "watched" and playback position for archived titles, but its maintenance task *Cleanup User Data* deletes what was removed more than 90 days ago. It has no schedule by default.
