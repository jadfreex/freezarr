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
| A torrent is still seeding | Stop the torrent or remove it from the client. It is checked every 10 minutes. The message says which file and why. Without qBittorrent configured, the file has to have a single hard link. It also waits with this while qBittorrent does not answer or refuses the request, and the message under it says so: with a 401, look at host header validation (the name or port of `QBITTORRENT_URL`) and at the API key; with a 403, at the key |
| A download is in progress | Wait for the queue of Sonarr or Radarr to finish. A release held by a delay profile counts too |
| An app is not answering | Start the app. The page says which one |

**What cannot be asked counts as busy.** If `systemctl` fails, or an `idle_command` does not start or does not end in 30 seconds, the worker waits. A **misspelled unit** in `busy.user_units` does not: systemd answers `inactive` for it. Check the name, while the unit exists, with `systemctl --user show -p LoadState --value <unit>`: `not-found` means it is not found.

## When a job fails

The page shows the reason and, under it, what the worker or the app said. Fix the cause and press **Retry**. What was verified or checked before counts no more: before anything else is deleted, one side is read again in full, which takes as long as verifying it did: the copy on the disk when archiving, the files of the library when bringing back or discarding.

| Reason | What it means and what to do |
|---|---|
| A file changed | A file is not as it was recorded. Read the message: it names it. See "A deletion that stops with `changed`" below |
| Conflict | Something different is already where the file has to go. Nothing was overwritten. Look at both |
| Hash mismatch | The copy does not match, after a second try. Suspect the disk, its cable or the memory |
| Unsupported | A symbolic link, a special file or a name that is not UTF-8 in the folder, or a result too big for the web or its proxy (see the body limit in [install.md](install.md)) |
| Read or write error | Look at the disk and the log of the worker |
| Sonarr or Radarr refused the key (401, 403) | Fix the key in `.env` and `docker compose up -d` |
| An app has no such thing (404), or answered something odd, or a redirect | Check the URL of the app, and its version |
| The app could not finish a command, or did not in 5 minutes | Look at the log of the app, then retry |
| The app still has files that were to be deleted | Find out in the app why it did not delete them (permissions, for one), then retry |
| The app does not recognize these videos | Coming back: the files are in the library and the copy stays. Look at them in the app, then retry, which rescans |
| The app has videos that the worker did not find | `--root` in the key of the library host is not the folder that Sonarr and Radarr see as `LIBRARY_PREFIX` |
| The movie or series is not in the app | Add it again, without searching for downloads, then ask again |
| Its folder in the library is now another one | Set the folder of the title in the app back to the one of the copy, which the message names |

Some messages have their own way out: see "Messages with their own way out" below.

A title that cannot be archived at all says why in the library: its season is spread over several folders or loose in the folder of the series, or it shares a folder with another title, or it is outside `LIBRARY_PREFIX`.

"Not deleted, because they were not on the list" is a warning, not a failure: those files stay in the library. "Jellyfin does not show this title" asks you to check `JELLYFIN_PREFIX`.

### A deletion that stops with `changed`

After deleting has started, look at which file changed:

- **The original changed** (something replaced or edited it): move it out of the folder and retry.
- **The copy on the disk is damaged and the original is still there: do not retry, and do not delete the original.** It is the only good one. Sort it out by hand.

## Messages with their own way out

A failed job still holds its title, so no other job can be asked for it: the web answers that it is already in an open job. If the message is that of a failed job and you want to go on, fix the cause and press **Retry**, except where it says to cancel; ask anew only if the message came up when asking and there is no job. If the job was bringing back or discarding and you sorted it out by deleting the folder on the disk by hand, **Retry** is of no use any more: press **Cancel** on that job and then **Read the disk again**. If the job was for several seasons, ask again for the others.

**"The library has other videos of it".** When bringing back, the library has videos that are not those of the copy, mostly because it was downloaded again. Nothing was touched. If you prefer the copy: remove those videos in Sonarr or Radarr and press **Retry**, or ask to bring it back again if the job never got created. If you prefer what the library has: check that it plays well, compare as in "Files without a manifest" below in case the disk has something else you want to keep, delete the folder of that unit on the disk by hand, cancel the job if there is one and press **Read the disk again**. This is final: that version is lost.

**"The library does not have these videos as they were archived".** At the end of bringing back, or when discarding, a video is missing or is not the one of the copy. Nothing of the copy was deleted. The same goes for a job that failed after the confirmation with "the library has another content now": the library is always read in full before a copy is deleted, and a file there has the size and the date of the copy but not its content. Stop the service of the worker, run `restore <unit>`, start it, refresh the title in Sonarr or Radarr and press **Retry**. If `restore` refuses because a file is missing in both places, copy what is missing as in "Copying by hand" and go on the same way. If it refuses because the library has another content under that name, decide which one stays: for the copy, move the one of the library out of the way and repeat; for the one of the library, do as in the message above. If the video is nowhere, see "\"Bring back what is missing\" refuses" below. When discarding, `restore` may also refuse because the copy "was never released": it is that of an archive that was cancelled. Then, to keep what the library has, delete the folder of that unit on the disk by hand, press **Cancel** and then **Read the disk again**; to keep the copy, move the file of the library out of the way, copy the one of the disk as in "Copying by hand", press **Retry** and confirm. Or press **Cancel** and leave the copy where it is.

**"…nor another version of them".** When discarding a copy whose original had not started to be deleted, the library does not have the video and the app knows no other version. The copy may be the only one. If the new version is there, refresh the title in Sonarr or Radarr and press **Retry**. If it is not, copy the video as in "Copying by hand", refresh the title and press **Retry**; or cancel and leave the copy where it is.

**"…the copy may be the only one there is"**, with the button **Bring back what is missing**. The deletion of the original had started and the library does not have every file of the copy. Nothing was deleted. The button cancels this job and makes another one that copies to the library only what is missing, replacing nothing. **Retry** does not copy: it looks again and asks again. When the copy ends, the web asks for the usual confirmation before deleting the one on the disk. The button also shows when it is the worker that stops with "A file changed" while discarding or bringing back.

## Copying by hand

From the disk to the library, with this recipe. freezarr compares dates to the nanosecond, and `scp -p` and the `cp -p` of BusyBox cut them to seconds. Run it on the disk host, with a normal account of the library host that can write in the media folder with the group of the apps (not the key of freezarr, which only starts the agent), and `rsync` 3.1 or later on both machines:

```bash
rsync -rtpOis -n --ignore-existing --exclude='.freezarr*' --chmod=D2775,F664 \
  "/mnt/archive/<unit>/" "user@library-host:/srv/media/<unit>/"
```

With `-n` it only shows what it would copy; run it again without `-n` to copy. `--ignore-existing` replaces nothing. For a season, the folder of the series has to exist. The modes are those of `--dir-mode` and `--file-mode`. If the folder already exists, belongs to another user and has another mode, `rsync` may end with code 23 because it could not change it: check that the files are there.

Without `rsync` on the library host: `scp -p`, file by file and **only those that are missing**, because it replaces without a word. Before each one, `ls -l <file>` on the library host has to say that it does not exist; if it does, do not copy over it: decide first which of the two stays. Then, there, `chmod 664 <file>` and put its date back with GNU `touch -d '<date>' <file>`, where `<date>` is what `stat -c %y <file>` prints on the disk host. If the disk and the library are on the same machine: GNU `cp -n --preserve=timestamps`, which replaces nothing and keeps the date, and `chmod 664`.

In both cases, make a missing folder first with `mkdir -m 2775 <folder>`, from the outside in, and check with `ls -ld` that it has the group of the apps; if not, `chgrp`. The modes are also those of `--dir-mode` and `--file-mode`.

## Signing in

After 5 failures in a row the web makes you wait, from 1 to 15 minutes. The wait is for everyone, it does not close the sessions that are open, and restarting the web resets it (`docker compose restart freezarr`). Changing the password closes every session.

To change it, make `password_hash` again as in [install.md](install.md) ("The password"), in the folder of the web, and run `docker compose restart freezarr`.

## The list of what is archived

The disk is the source of truth: each archived unit has a manifest next to its files. If the database of the web is lost or new, press **Read the disk again** in **Archived** and the list comes back. The web also keeps a daily copy of its database in `/data/backups`, seven days.

A manifest that cannot be read (a newer schema, broken JSON) is shown with its reason and left alone.

## Getting a file out without freezarr

The copy on the disk is a plain copy, with the same folders and names as the library, under `movies/` and `tv/`. Copy it with any tool; on the same machine, GNU `cp -p` keeps the date. To put it back in a library, see "Copying by hand". The extra files are `.freezarr-disk.json`, the mark of the disk, and `.freezarr.json`, the manifest of each unit.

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

After `clean-source`, `restore` or `delete-archive` by hand, or after removing a folder from the disk by hand, press **Read the disk again** in **Archived**.

A unit is the folder relative to the media folder, such as `"movies/Title (2001)"` or `"tv/Series (2001)/Season 02"`.

## Cases to know

**Files without a manifest.** A cut between the renaming and the manifest, followed by a change of the original, leaves files on the disk without a manifest, which cannot be resumed or discarded. They look the same as an only copy that lost its manifest, so **delete nothing without comparing it with the library first**, from the disk host. This writes nothing:

```bash
rsync -rcnis --exclude='.freezarr*' "/mnt/archive/<unit>/" "user@library-host:/srv/media/<unit>/"
```

| Result | What to do |
|---|---|
| Nothing printed, and it ends with 0 | The library has all of it, the same. The folder of that unit may be deleted from the disk by hand |
| A line with `+++++++++` | The library does not have that file and **the one of the disk may be the only one. Do not delete it.** Copy it to the library first, as in "Copying by hand", and compare again |
| Any other line of a file | The library has that name with another content. Look at both, and delete the one of the disk only if you want to keep the one of the library. In doubt, move the folder out of `movies/` and `tv/` instead of deleting it |
| An error | It says nothing: do not delete |

With the folder gone, press **Retry** if the archive job is still there as failed; if there is none, archive again.

**A copy whose original deletion had started** cannot be discarded while the library lacks any of its files. What to do depends on whether its archive job is still there, failed, and **Cancel** answers that it is too late:

- **With that job:** there is only going on. Fix the cause and press **Retry**, which reads the whole copy first. If it stops again while cleaning up: stop the service of the worker, fix what the message names, delete the videos in Sonarr or Radarr if they are still there, run `clean-source <unit>`, start the service and press **Retry**. **Do not use `restore` or `delete-archive`:** nothing is lost, but the title stays taken. If you want to keep it in the library, let the job finish and bring it back from **Archived**.
- **If `delete-archive` was already used** and **Retry** fails because there is no copy: stop the service, check that the library has everything, run `archive <unit>`, delete the videos in Sonarr or Radarr, run `clean-source <unit>`, start the service and press **Retry**. The job ends, and then it can be brought back. For a job of several seasons, do it with each one whose copy is missing. If **Retry** stops with "A file changed" because the content is no longer the one that was archived, nothing more is deleted and the title stays taken. The video is then only on the disk, and the web cannot bring it back while the title is taken: stop the service, run `restore <unit>` and start it again.
- **Without a job** (everything was done by hand, or the database of the web is new): finish `clean-source`, or bring back what is missing with `restore` and then run `delete-archive`. If a file is missing and another differs, `restore` refuses: copy the missing one by hand from the disk, as in "Copying by hand".

**"Bring back what is missing" refuses** because a cut deletion already took from the disk a file that the library lacks too: copy the rest of what is missing from the disk to the library, as in "Copying by hand", cancel that job and discard again. If the file that is in neither place is a video, freezarr does not delete the copy: copy by hand what is missing, check that the library has everything left on the disk, remove the folder of that copy by hand, cancel the job and press **Read the disk again**.

**A file of the copy differs from its manifest** in size or date: freezarr does not delete the copy. Find out what happened and sort it out by hand. It also happens after a cut exactly while a subtitle was being replaced, if that subtitle or the video changes again before the retry.

**A subtitle or other file renamed or removed from the library** stays in the copy when archiving again, and comes back when bringing back: one file is left over, none is lost.

**A copy whose video was replaced** is discarded from the web or with `delete-archive`, which show the version that will be lost. Both refuse when the names do not say which episodes each video of a season has, and when the copy had two files of the same episode and only one was removed (the one that is still there was already in the copy and does not count as another version). `delete-archive` also refuses when the new version is smaller than half the archived one, which the web accepts. When what you are using refuses, do it by hand: check that the version of the library plays well, compare as in "Files without a manifest", delete the folder of that unit on the disk, cancel the job if there is one and press **Read the disk again**. This is final.

**What is not read again before an original is deleted.** The originals are compared by size, date and inode, not by content: a video of the library rewritten in place with all three the same, while a job waits, is deleted, and the copy has the content of before. And the copy is read again only 24 hours after it was verified, or after **Retry**: if the disk damages it before that without changing its size, the original is deleted all the same. While a job is archiving, do not edit its files, in the library or on the disk. If you suspect the disk, do not confirm: cancel, stop the service and run `verify <unit>`.

**A clock that was set back** on the host of the web: a job that waits is not looked at again until the clock passes the time at which it began to wait. Nothing is lost by that. And if a copy was verified while the clock was ahead, the 24 hours above last longer, by as much as it was ahead.

**Folders.** Empty folders are not kept, nor the dates and permissions of the folders of the library: what comes back gets folders with `--dir-mode`.

**A result too big.** The proxy has to accept 16 MiB in `/api/worker/`. If the worker logs that the result is too big, or repeats a connection error when delivering a result while `poll` works, look at that limit first.

## Limits

- One copy, on one disk.
- A series that is still airing: new episodes of an archived season are not downloaded.
- Seerr lets someone ask again for what was archived: Sonarr or Radarr monitor it again and it may be downloaded once more. **Archived** says so.
- Jellyfin keeps "watched" and playback position for archived titles, but its maintenance task *Cleanup User Data* deletes what was removed more than 90 days ago. It has no schedule by default.
