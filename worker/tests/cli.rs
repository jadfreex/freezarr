//! The commands used by hand, with the agent on this machine.

mod common;

use std::fs;
use std::process::Stdio;
use std::thread;
use std::time::{Duration, Instant};

use common::{Install, failed, files, succeeded};

const MOVIE: &str = "movies/Amélie's \"film\" (2001)";

fn video() -> String {
    format!("{MOVIE}/film.mkv")
}

fn subtitle() -> String {
    format!("{MOVIE}/film.es.srt")
}

fn with_movie() -> Install {
    let install = Install::local();
    install.put(&video(), b"the video");
    install.put(&subtitle(), b"the subtitle");
    install
}

fn manifest(install: &Install) -> String {
    fs::read_to_string(install.disk(MOVIE).join(".freezarr.json")).unwrap()
}

#[test]
fn init_disk_marks_a_disk_once() {
    let install = Install::local();
    assert_eq!(install.disk_id.len(), 32);
    let said = failed(install.run(&["init-disk"]));
    assert!(said.contains("conflict") && said.contains("mark"), "{said}");
}

#[test]
fn check_and_inspect_say_what_there_is() {
    let install = with_movie();
    let before = files(&install.library(""));
    let report = install.ok(&["check"]);
    for line in [
        "config  ok",
        "disk    ok",
        "agent   ok",
        "movies  ok",
        "tv      ok",
    ] {
        assert!(report.contains(line), "{line} in {report}");
    }
    // It writes nothing, not even the folders it asks about.
    assert!(!install.library("tv").exists());
    assert_eq!(files(&install.library("")), before);
    assert_eq!(fs::read_dir(install.disk("")).unwrap().count(), 1);

    let listed = install.ok(&["inspect", MOVIE]);
    for shown in ["film.mkv", "film.es.srt", "1 link", "2 files"] {
        assert!(listed.contains(shown), "{shown} in {listed}");
    }
}

#[test]
fn check_reports_each_thing_that_is_wrong() {
    let mut install = Install::local();
    install.configure("another", 0);
    let output = install.run(&["check"]);
    let report = String::from_utf8_lossy(&output.stdout).into_owned();
    failed(output);
    assert!(report.contains("disk    FAIL  disk_missing"), "{report}");
    assert!(report.contains("agent   ok"), "{report}");
}

#[test]
fn clean_source_is_confirmed_by_typing_the_name_at_a_terminal() {
    let install = with_movie();
    let copied = install.ok(&["archive", MOVIE]);
    assert!(copied.contains("2 files") && copied.contains("Nothing was deleted"));
    assert!(install.ok(&["verify", MOVIE]).contains("As recorded"));
    let listed = install.ok(&["list"]);
    assert!(
        listed.contains("verified") && listed.contains(MOVIE),
        "{listed}"
    );
    // Radarr deletes the video.
    fs::remove_file(install.library(&video())).unwrap();
    let before = files(&install.library(""));

    let said = failed(install.run(&["clean-source", MOVIE]));
    assert!(said.contains("terminal"), "{said}");
    // There is no option to skip the question.
    for option in ["--yes", "-y", "--force"] {
        failed(install.at_a_terminal(&["clean-source", option, MOVIE], ""));
    }
    let almost = format!("{MOVIE} \n");
    for typed in ["\n", "y\n", "yes\n", "movies\n", almost.as_str()] {
        let said = failed(install.at_a_terminal(&["clean-source", MOVIE], typed));
        assert!(said.contains("nothing was deleted"), "{typed:?}: {said}");
    }
    assert_eq!(files(&install.library("")), before);
    assert!(manifest(&install).contains("\"status\": \"verified\""));

    let typed = format!("{MOVIE}\n");
    let screen = succeeded(install.at_a_terminal(&["clean-source", MOVIE], &typed));
    assert!(screen.contains(&subtitle()), "{screen}");
    assert!(screen.contains("not a backup"), "{screen}");
    assert_eq!(files(&install.library("")), []);
    assert!(manifest(&install).contains("\"status\": \"released\""));
    assert!(install.ok(&["list"]).contains("released"));
}

#[test]
fn delete_archive_lists_apart_what_only_the_disk_has() {
    let install = with_movie();
    let notes = format!("{MOVIE}/notes.nfo");
    install.put(&notes, b"some notes");
    install.ok(&["archive", MOVIE]);
    fs::remove_file(install.library(&subtitle())).unwrap();
    install.put(&notes, b"other notes, longer");

    let typed = format!("{MOVIE}\n");
    let screen = succeeded(install.at_a_terminal(&["delete-archive", MOVIE], &typed));
    let (_, only_disk) = screen
        .split_once("Only the disk has these files")
        .expect(&screen);
    let (only_disk, differ) = only_disk
        .split_once("not as they were copied")
        .expect(&screen);
    assert!(only_disk.contains("film.es.srt"), "{screen}");
    assert!(!only_disk.contains("notes.nfo"), "{screen}");
    assert!(differ.contains("notes.nfo"), "{screen}");
    assert!(!differ.contains("film.es.srt"), "{screen}");
}

#[test]
fn the_whole_way_and_back_leaves_the_library_as_it_was() {
    let install = with_movie();
    let original = files(&install.library(""));
    install.ok(&["archive", MOVIE]);
    fs::remove_file(install.library(&video())).unwrap();
    let typed = format!("{MOVIE}\n");
    succeeded(install.at_a_terminal(&["clean-source", MOVIE], &typed));
    assert_eq!(files(&install.library("")), []);

    let restored = install.ok(&["restore", MOVIE]);
    assert!(restored.contains("2 files") && restored.contains("still on the disk"));
    // Contents, names and dates.
    assert_eq!(files(&install.library("")), original);

    let copy = files(&install.disk(""));
    let said = failed(install.run(&["delete-archive", MOVIE]));
    assert!(said.contains("terminal"), "{said}");
    failed(install.at_a_terminal(&["delete-archive", "--yes", MOVIE], ""));
    let said = failed(install.at_a_terminal(&["delete-archive", MOVIE], "yes\n"));
    assert!(said.contains("nothing was deleted"), "{said}");
    assert_eq!(files(&install.disk("")), copy);

    let screen = succeeded(install.at_a_terminal(&["delete-archive", MOVIE], &typed));
    for shown in [&video(), &subtitle(), "Sonarr or Radarr"] {
        assert!(screen.contains(shown), "{shown} in {screen}");
    }
    assert_eq!(fs::read_dir(install.disk("movies")).unwrap().count(), 0);
    assert_eq!(files(&install.library("")), original);
    assert!(install.ok(&["list"]).contains("Nothing is archived"));
}

#[test]
fn a_replaced_video_is_discarded_and_the_unit_archived_again() {
    // Radarr takes a better video, under the same name or another one.
    for name in ["film.mkv", "film 1080p.mkv"] {
        let install = with_movie();
        install.ok(&["archive", MOVIE]);
        fs::remove_file(install.library(&video())).unwrap();
        let new = format!("{MOVIE}/{name}");
        install.put(&new, b"a much better video");
        let library = files(&install.library(""));

        let said = failed(install.run(&["archive", MOVIE]));
        assert!(said.contains("conflict"), "{said}");
        assert!(said.contains("discard the copy first"), "{said}");

        let copy = files(&install.disk(""));
        let said = failed(install.at_a_terminal(&["delete-archive", MOVIE], "yes\n"));
        assert!(said.contains("nothing was deleted"), "{said}");
        assert_eq!(files(&install.disk("")), copy);

        let typed = format!("{MOVIE}\n");
        let screen = succeeded(install.at_a_terminal(&["delete-archive", MOVIE], &typed));
        let (_, lost) = screen
            .split_once("Only the disk has this version")
            .expect(&screen);
        let (lost, there) = lost.split_once("the library has now").expect(&screen);
        assert!(lost.contains(&video()), "{screen}");
        assert!(there.contains(&new), "{screen}");

        install.ok(&["archive", MOVIE]);
        assert!(install.ok(&["verify", MOVIE]).contains("As recorded"));
        assert_eq!(files(&install.library("")), library);
    }
}

#[test]
fn a_cut_discard_does_not_show_as_lost_a_video_the_disk_no_longer_has() {
    let install = Install::local();
    let parts = [format!("{MOVIE}/cd1.mkv"), format!("{MOVIE}/cd2.mkv")];
    for part in &parts {
        install.put(part, b"a part");
    }
    install.put(&subtitle(), b"the subtitle");
    install.ok(&["archive", MOVIE]);
    for (part, name) in parts.iter().zip(["cd1 1080p.mkv", "cd2 1080p.mkv"]) {
        fs::remove_file(install.library(part)).unwrap();
        install.put(&format!("{MOVIE}/{name}"), b"a much better part");
    }
    let typed = format!("{MOVIE}\n");

    // A discard cut after deleting the first video: only the second one is still to lose.
    fs::remove_file(install.disk(&parts[0])).unwrap();
    let screen = at_a_terminal_saying_no(&install);
    let (_, lost) = screen
        .split_once("Only the disk has this version")
        .expect(&screen);
    let (lost, _) = lost.split_once("the library has now").expect(&screen);
    assert!(!lost.contains(&parts[0]), "{screen}");
    assert!(lost.contains(&parts[1]), "{screen}");

    // Cut after the second one too: nothing of either version is left to say.
    fs::remove_file(install.disk(&parts[1])).unwrap();
    let screen = succeeded(install.at_a_terminal(&["delete-archive", MOVIE], &typed));
    assert!(screen.contains(&subtitle()), "{screen}");
    assert!(!screen.contains("this version"), "{screen}");
    assert!(!screen.contains("the library has now"), "{screen}");
    assert_eq!(fs::read_dir(install.disk("movies")).unwrap().count(), 0);
}

/// What `delete-archive` shows before it is told not to go on.
#[track_caller]
fn at_a_terminal_saying_no(install: &Install) -> String {
    let output = install.at_a_terminal(&["delete-archive", MOVIE], "no\n");
    let screen = String::from_utf8_lossy(&output.stdout).into_owned();
    let said = failed(output);
    assert!(said.contains("nothing was deleted"), "{said}");
    screen
}

#[test]
fn a_byte_changed_on_the_disk_is_found_by_verify_and_by_restore() {
    let install = with_movie();
    install.ok(&["archive", MOVIE]);
    fs::remove_file(install.library(&video())).unwrap();
    let typed = format!("{MOVIE}\n");
    succeeded(install.at_a_terminal(&["clean-source", MOVIE], &typed));
    fs::write(install.disk(&video()), b"the videO").unwrap();

    let output = install.run(&["verify", MOVIE]);
    let report = String::from_utf8_lossy(&output.stdout).into_owned();
    failed(output);
    assert!(report.contains("film.mkv: has another content"), "{report}");
    let said = failed(install.run(&["restore", MOVIE]));
    assert!(said.contains("hash_mismatch"), "{said}");
    assert!(!install.library(&video()).exists());
}

#[test]
fn no_command_touches_a_disk_without_its_mark() {
    let mut install = with_movie();
    install.ok(&["archive", MOVIE]);
    fs::remove_file(install.library(&video())).unwrap();
    let mark = fs::read(install.disk(".freezarr-disk.json")).unwrap();
    let id = install.disk_id.clone();

    for marked_with_another_id in [false, true] {
        if marked_with_another_id {
            fs::write(install.disk(".freezarr-disk.json"), &mark).unwrap();
            install.configure(&"0".repeat(32), 0);
        } else {
            fs::remove_file(install.disk(".freezarr-disk.json")).unwrap();
            install.configure(&id, 0);
        }
        let before = (files(&install.library("")), files(&install.disk("")));
        let typed = format!("{MOVIE}\n");
        for command in ["archive", "verify", "restore"] {
            let said = failed(install.run(&[command, MOVIE]));
            assert!(said.contains("disk_missing"), "{command}: {said}");
        }
        for command in ["clean-source", "delete-archive"] {
            let said = failed(install.at_a_terminal(&[command, MOVIE], &typed));
            assert!(said.contains("disk_missing"), "{command}: {said}");
        }
        assert!(failed(install.run(&["list"])).contains("disk_missing"));
        failed(install.run(&["check"]));
        assert_eq!(
            (files(&install.library("")), files(&install.disk(""))),
            before
        );
    }
}

#[test]
fn a_killed_copy_is_continued_and_one_command_runs_at_a_time() {
    let mut install = Install::local();
    let big = "movies/Big (2001)/big.mkv";
    let content: Vec<u8> = (0..20 << 20).map(|i| (i % 251) as u8).collect();
    install.put(big, &content);
    // The first block is 8 MiB, and then it waits 8 seconds.
    install.configure(&install.disk_id.clone(), 1);
    let mut copying = install
        .command(&["archive", "movies/Big (2001)"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let folder = install.disk("movies/Big (2001)");
    let temporary = || {
        let folder = fs::read_dir(&folder).ok()?;
        folder
            .map(|entry| entry.unwrap())
            .find(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .map(|entry| entry.metadata().unwrap().len())
    };
    let started = Instant::now();
    while temporary().is_none_or(|len| len < 8 << 20) {
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "nothing copied"
        );
        thread::sleep(Duration::from_millis(20));
    }
    let said = failed(install.run(&["list"]));
    assert!(said.contains("busy"), "{said}");
    // SIGKILL.
    copying.kill().unwrap();
    copying.wait().unwrap();
    let left = temporary().unwrap();
    assert!(left >= 8 << 20 && left < content.len() as u64, "{left}");

    install.configure(&install.disk_id.clone(), 0);
    install.ok(&["archive", "movies/Big (2001)"]);
    assert_eq!(temporary(), None);
    assert_eq!(fs::read(install.disk(big)).unwrap(), content);
    install.ok(&["verify", "movies/Big (2001)"]);
}

#[test]
fn a_killed_copy_goes_through_after_a_file_it_had_copied_changed() {
    let mut install = Install::local();
    let movie = "movies/Big (2001)";
    // Copied before the video: its name comes first.
    let subtitle = format!("{movie}/a.srt");
    install.put(&subtitle, b"the first subtitle");
    // Just over one block: another test copies 20 MiB beside it, and the tmpfs may be small.
    install.put(&format!("{movie}/big.mkv"), &vec![7; 9 << 20]);
    install.configure(&install.disk_id.clone(), 1);
    let mut copying = install
        .command(&["archive", movie])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let folder = install.disk(movie);
    let under_way = || {
        fs::read_dir(&folder).is_ok_and(|entries| {
            entries
                .map(|entry| entry.unwrap().metadata().unwrap().len())
                .any(|len| len >= 8 << 20)
        })
    };
    let started = Instant::now();
    while !under_way() {
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "nothing copied"
        );
        thread::sleep(Duration::from_millis(20));
    }
    copying.kill().unwrap();
    copying.wait().unwrap();
    assert!(!install.disk(&subtitle).exists());

    // Bazarr replaces it before the copy is tried again.
    install.put(&subtitle, b"a better subtitle, and longer");
    install.configure(&install.disk_id.clone(), 0);
    install.ok(&["archive", movie]);
    assert_eq!(
        fs::read(install.disk(&subtitle)).unwrap(),
        b"a better subtitle, and longer"
    );
    install.ok(&["verify", movie]);
}
