//! The engine against the real agent, both on temporary folders.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::os::unix::fs::{MetadataExt, symlink};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::UNIX_EPOCH;

use tempfile::TempDir;

use super::*;
use crate::archive::{self, MARK};
use crate::library;

const MOVIE: &str = "movies/Film (2001)";
const VIDEO_FILE: &str = "movies/Film (2001)/Film (2001).mkv";
const SUBTITLE: &str = "movies/Film (2001)/Film (2001).es.srt";
/// Listed after the subtitle: it is deleted after it.
const NOTES: &str = "movies/Film (2001)/notes ñ.nfo";
const MOVIE_FILES: [(&str, &str); 4] = [
    (VIDEO_FILE, "thirty bytes of a short video."),
    (SUBTITLE, "a subtitle"),
    ("movies/Film (2001)/Extras/making 'of' \"it\".mkv", "extra"),
    (NOTES, ""),
];

/// A library and a marked disk, each in its own temporary folder.
struct World {
    dir: TempDir,
    id: String,
}

impl World {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("library")).unwrap();
        fs::create_dir(dir.path().join("disk")).unwrap();
        let id = archive::init(&dir.path().join("disk")).unwrap();
        Self { dir, id }
    }

    /// With the files of the movie in the library.
    fn with_movie() -> Self {
        let world = Self::new();
        for (path, content) in MOVIE_FILES {
            world.put(path, content);
        }
        world
    }

    fn library(&self, rel: &str) -> PathBuf {
        self.dir.path().join("library").join(rel)
    }

    fn disk(&self, rel: &str) -> PathBuf {
        self.dir.path().join("disk").join(rel)
    }

    /// Writes a file of the library with a date of its own, to the nanosecond.
    fn put(&self, rel: &str, content: &str) {
        let path = self.library(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        let nanos = 1_500_000_000_123_456_789 + 1_000_000_007 * rel.len() as u64;
        date(&path, nanos);
    }

    /// Runs `work` with an engine that moves 4 bytes at a time and calls `hook` on each step.
    fn run<T>(
        &self,
        hook: impl FnMut(&'static str) + 'static,
        work: impl FnOnce(&mut Engine) -> T,
    ) -> T {
        self.run_watched(&Unwatched, hook, work)
    }

    /// As `run`, with `watch` following the work.
    fn run_watched<T>(
        &self,
        watch: &dyn Watch,
        hook: impl FnMut(&'static str) + 'static,
        work: impl FnOnce(&mut Engine) -> T,
    ) -> T {
        let disk = Disk::open(&self.disk(""), &self.id).unwrap();
        let mut library = library::in_process(&self.library(""));
        let settings = Settings {
            disk_reserve: 0,
            library_reserve: 0,
            bandwidth: 0,
            block: 4,
        };
        let mut engine = Engine::new(&disk, &mut library, settings).watched_by(watch);
        engine.hook = Box::new(hook);
        work(&mut engine)
    }

    fn archive(&self) -> Result<Vec<FileInfo>, Failure> {
        self.run(|_| {}, |engine| engine.archive_by_hand(&unit(MOVIE)))
    }

    fn manifest(&self) -> Manifest {
        let disk = Disk::open(&self.disk(""), &self.id).unwrap();
        disk.manifest(&unit(MOVIE)).unwrap().unwrap()
    }
}

fn date(path: &Path, nanos: u64) {
    let file = File::open(path).unwrap();
    set_modified(&file, UNIX_EPOCH + Duration::from_nanos(nanos)).unwrap();
}

fn unit(path: &str) -> UnitPath {
    UnitPath::try_from(path.to_owned()).unwrap()
}

/// Every file under `dir` with its content and its date, and every folder with neither.
fn tree(dir: &Path) -> BTreeMap<String, Option<(String, String)>> {
    fn walk(root: &Path, dir: &Path, found: &mut BTreeMap<String, Option<(String, String)>>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path
                .strip_prefix(root)
                .unwrap()
                .to_str()
                .unwrap()
                .to_owned();
            let metadata = fs::symlink_metadata(&path).unwrap();
            if metadata.is_dir() {
                found.insert(name, None);
                walk(root, &path, found);
            } else {
                let content = fs::read_to_string(&path).unwrap();
                found.insert(name, Some((content, mtime_ns(&metadata))));
            }
        }
    }
    let mut found = BTreeMap::new();
    walk(dir, dir, &mut found);
    found
}

/// The files of `tree`, without the mark and the manifests.
fn files(dir: &Path) -> BTreeMap<String, (String, String)> {
    let all = tree(dir).into_iter();
    all.filter_map(|(name, file)| Some((name, file?)))
        .filter(|(name, _)| !name.ends_with(MARK) && !name.ends_with(MANIFEST))
        .collect()
}

fn count(world: &World, step: &'static str) -> usize {
    let seen = Rc::new(Cell::new(0));
    let counter = seen.clone();
    let hook = move |name| counter.set(counter.get() + usize::from(name == step));
    world
        .run(hook, |engine| engine.archive_by_hand(&unit(MOVIE)))
        .unwrap();
    seen.get()
}

/// Runs `work` and kills it at its `cut`th step: a panic leaves what a killed process would.
fn killed_at<T>(world: &World, cut: usize, work: impl FnOnce(&mut Engine) -> T) -> bool {
    let mut seen = 0;
    let hook = move |_| {
        assert!(seen != cut, "killed here");
        seen += 1;
    };
    catch_unwind(AssertUnwindSafe(|| world.run(hook, work))).is_err()
}

/// Runs `work` and kills it the first time it goes through `step`.
fn killed_on<T>(world: &World, step: &'static str, work: impl FnOnce(&mut Engine) -> T) -> bool {
    let hook = move |name| assert!(name != step, "killed here");
    catch_unwind(AssertUnwindSafe(|| world.run(hook, work))).is_err()
}

/// Kills `work` at every step it goes through, one world at a time, runs it again and lets
/// `check` look at what is left. `prepare` also returns the task, if `work` takes one.
fn cut_everywhere<T>(
    prepare: impl Fn() -> (World, T),
    work: impl Fn(&mut Engine, &T) -> Result<(), Failure>,
    check: impl Fn(&World),
) {
    let steps = Rc::new(RefCell::new(Vec::new()));
    let (world, task) = prepare();
    let record = steps.clone();
    world
        .run(
            move |name| record.borrow_mut().push(name),
            |engine| work(engine, &task),
        )
        .unwrap();
    check(&world);
    let steps = steps.take();
    assert!(!steps.is_empty());
    for (cut, step) in steps.iter().enumerate() {
        let (world, task) = prepare();
        let killed = killed_at(&world, cut, |engine| work(engine, &task));
        assert!(killed, "step {cut}, {step}");
        world
            .run(|_| {}, |engine| work(engine, &task))
            .unwrap_or_else(|e| panic!("after step {cut}, {step}: {e}"));
        check(&world);
    }
}

#[track_caller]
fn assert_fails<T>(result: Result<T, Failure>, expected: ErrorCode) -> String {
    match result {
        Err(failure) if failure.code == expected => failure.message,
        Err(failure) => panic!("expected {expected:?}, got {:?}: {failure}", failure.code),
        Ok(_) => panic!("expected {expected:?}, but it worked"),
    }
}

/// The disk holds the movie as the library has it, a `verified` manifest and nothing else.
fn assert_archived(world: &World) {
    let library = files(&world.library(""));
    assert_eq!(files(&world.disk("")), library);
    assert_eq!(library.len(), MOVIE_FILES.len());
    let manifest = world.manifest();
    assert_eq!(manifest.status, ManifestStatus::Verified);
    let recorded: BTreeMap<_, _> = manifest
        .files
        .iter()
        .map(|f| {
            let path = format!("{MOVIE}/{}", f.path.as_str());
            assert_eq!(f.sha256, hex(&Sha256::digest(&library[&path].0)), "{path}");
            (path, (f.size, f.mtime_ns.clone()))
        })
        .collect();
    let expected: BTreeMap<_, _> = library
        .into_iter()
        .map(|(path, (content, date))| (path, (content.len() as u64, date)))
        .collect();
    assert_eq!(recorded, expected);
}

#[test]
fn a_unit_is_copied_with_its_dates_and_the_permissions_of_the_disk() {
    let world = World::with_movie();
    let before = tree(&world.library(""));
    let copied = world.archive().unwrap();
    assert_archived(&world);
    assert_eq!(tree(&world.library("")), before);

    for (name, file) in tree(&world.disk("")) {
        let mode = fs::metadata(world.disk(&name)).unwrap().mode() & 0o7777;
        let expected = if file.is_some() { 0o644 } else { 0o755 };
        assert_eq!(mode, expected, "{name}");
    }
    let manifest = world.manifest();
    assert_eq!(
        (manifest.kind, manifest.title.as_str(), manifest.year),
        (UnitKind::Movie, "", None)
    );
    assert_eq!(manifest.monitoring, None);
    let videos: Vec<_> = manifest
        .files
        .iter()
        .filter(|f| f.tracked)
        .map(|f| f.path.as_str())
        .collect();
    assert_eq!(videos, ["Extras/making 'of' \"it\".mkv", "Film (2001).mkv"]);
    assert!(copied.iter().all(|f| f.sha256.is_some()));
    assert!(
        files(&world.disk(""))
            .values()
            .all(|f| f.1.ends_with("789") || f.1.len() == 19)
    );
}

#[test]
fn a_task_says_what_is_a_video_and_what_the_unit_is() {
    let world = World::with_movie();
    let listed = world.run(
        |_| {},
        |engine| inspect(engine.library, &[UnitRef { unit: unit(MOVIE) }]).unwrap(),
    );
    let meta = UnitMeta {
        kind: UnitKind::Movie,
        title: "Film".to_owned(),
        year: Some(2001),
        season: None,
        ids: Ids {
            tvdb: None,
            tmdb: Some(7),
            imdb: None,
        },
    };
    let task = CopyUnit {
        unit: unit(MOVIE),
        meta: meta.clone(),
        tracked: vec![rel("Film (2001).mkv").unwrap()],
        files: listed[0].files.clone(),
    };
    let done = world
        .run(
            |_| {},
            |engine| engine.archive_copy(9, std::slice::from_ref(&task)),
        )
        .unwrap();
    assert_eq!(done[0].files.len(), MOVIE_FILES.len());
    let manifest = world.manifest();
    assert_eq!(
        (manifest.title, manifest.year, manifest.ids),
        (meta.title, meta.year, meta.ids)
    );
    assert_eq!(manifest.files.iter().filter(|f| f.tracked).count(), 1);
}

#[test]
fn archiving_killed_at_any_step_ends_well_when_repeated() {
    cut_everywhere(
        || (World::with_movie(), ()),
        |engine, ()| engine.archive_by_hand(&unit(MOVIE)).map(drop),
        |world| {
            assert_archived(world);
            // Nothing but the files, their folders, the manifest and the mark.
            let found = tree(&world.disk(""));
            assert!(!found.keys().any(|name| name.contains(".tmp")), "{found:?}");
        },
    );
}

/// The steps of archiving the movie by hand, and where the first and the last file of the
/// copy take their names.
fn archiving_steps() -> (Vec<&'static str>, usize, usize) {
    let steps = Rc::new(RefCell::new(Vec::new()));
    let record = steps.clone();
    World::with_movie()
        .run(
            move |name| record.borrow_mut().push(name),
            |engine| engine.archive_by_hand(&unit(MOVIE)),
        )
        .unwrap();
    let steps = steps.take();
    let first = steps.iter().position(|s| *s == "renamed").unwrap();
    let last = steps.iter().rposition(|s| *s == "renamed").unwrap();
    (steps, first, last)
}

/// Kills the archiving of the movie at its `cut`th step.
fn cut_copy(cut: usize) -> World {
    let world = World::with_movie();
    assert!(killed_at(&world, cut, |engine| engine.archive_by_hand(&unit(MOVIE))));
    world
}

#[test]
fn an_original_that_changes_after_a_cut_copy_does_not_stop_the_next_one() {
    let (_, first, _) = archiving_steps();
    // Every step before a file has its name: there is nothing but temporaries to clash with.
    for cut in 0..first {
        let world = cut_copy(cut);
        let left = files(&world.disk(""));
        assert!(
            left.keys().all(|name| name.contains(".tmp")),
            "{cut}: {left:?}"
        );

        // Of the same size and of another.
        rewrite(&world.library(SUBTITLE), "a SUBTITLE", false);
        rewrite(
            &world.library(VIDEO_FILE),
            "a longer video than the one before",
            false,
        );
        world.archive().unwrap();
        assert_archived(&world);
    }
}

#[test]
fn a_change_after_a_cut_between_the_names_and_the_manifest_is_left_to_the_user() {
    let (_, _, last) = archiving_steps();
    let world = cut_copy(last);
    assert!(!world.disk(MOVIE).join(MANIFEST).exists());
    rewrite(&world.library(SUBTITLE), "a SUBTITLE", false);
    let before = tree(&world.disk(""));
    // It may be something of somebody else, or an only copy that lost its manifest.
    assert_fails(world.archive(), ErrorCode::Conflict);
    assert_fails(delete_by_hand(&world), ErrorCode::Changed);
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn a_complete_temporary_is_verified_again_and_not_sent_again() {
    let (steps, _, _) = archiving_steps();
    let all_copied = steps.iter().position(|s| *s == "copied").unwrap();
    let world = cut_copy(all_copied);
    assert_eq!(count(&world, "block"), 0);
    assert_archived(&world);

    // It is read again: one that no longer holds the file is sent again.
    let world = cut_copy(all_copied);
    let spoiled = world.disk(&temporary(0, VIDEO_FILE));
    rewrite(&spoiled, "thirty bytes of a short videO.", true);
    let blocks = MOVIE_FILES[0].1.len().div_ceil(4);
    assert_eq!(count(&world, "block"), blocks);
    assert_archived(&world);
}

#[test]
fn what_shows_up_under_a_name_during_the_copy_is_not_written_over() {
    for (content, expected) in [
        ("a SUBTITLE", Err(ErrorCode::Conflict)),
        ("a subtitle", Ok(())),
    ] {
        let world = World::with_movie();
        let path = world.disk(SUBTITLE);
        let show_up = move |name| {
            if name == "copied" {
                fs::write(&path, content).unwrap();
            }
        };
        let result = world.run(show_up, |engine| engine.archive_by_hand(&unit(MOVIE)));
        assert_eq!(result.map(drop).map_err(|e| e.code), expected, "{content}");
        assert_eq!(fs::read_to_string(world.disk(SUBTITLE)).unwrap(), content);
        assert_eq!(world.disk(MOVIE).join(MANIFEST).exists(), expected.is_ok());
        if expected.is_ok() {
            assert_archived(&world);
        }
    }
}

#[test]
fn a_copy_cut_in_half_goes_on_from_where_it_was() {
    let prepare = || {
        let world = World::new();
        world.put(VIDEO_FILE, MOVIE_FILES[0].1);
        world
    };
    let blocks = MOVIE_FILES[0].1.len().div_ceil(4);
    assert_eq!(count(&prepare(), "block"), blocks);

    let world = prepare();
    // "checked", "prepared" and five blocks.
    assert!(killed_at(&world, 6, |engine| engine.archive_by_hand(&unit(MOVIE))));
    assert_eq!(count(&world, "block"), blocks - 5);
    assert_eq!(
        fs::read_to_string(world.disk(VIDEO_FILE)).unwrap(),
        MOVIE_FILES[0].1
    );
}

#[test]
fn a_temporary_that_holds_something_else_is_copied_again() {
    let world = World::new();
    world.put(VIDEO_FILE, MOVIE_FILES[0].1);
    fs::create_dir_all(world.disk(MOVIE)).unwrap();
    fs::write(world.disk(&temporary(0, VIDEO_FILE)), "not the video!").unwrap();
    let blocks = MOVIE_FILES[0].1.len().div_ceil(4);
    // The rest of the file after what was there, and then all of it.
    let rest = (MOVIE_FILES[0].1.len() - 14).div_ceil(4);
    assert_eq!(count(&world, "block"), rest + blocks);
    assert_eq!(
        fs::read_to_string(world.disk(VIDEO_FILE)).unwrap(),
        MOVIE_FILES[0].1
    );
}

#[test]
fn a_copy_that_does_not_match_twice_is_given_up() {
    let world = World::new();
    world.put(VIDEO_FILE, MOVIE_FILES[0].1);
    let temp = world.disk(&temporary(0, VIDEO_FILE));
    let copies = Rc::new(Cell::new(0));
    let seen = copies.clone();
    let spoil = move |name| {
        if name == "received" {
            seen.set(seen.get() + 1);
            let file = File::options().write(true).open(&temp).unwrap();
            file.write_all_at(b"X", 3).unwrap();
        }
    };
    let result = world.run(spoil, |engine| engine.archive_by_hand(&unit(MOVIE)));
    assert_fails(result, ErrorCode::HashMismatch);
    assert_eq!(copies.get(), 2);
    assert_eq!(files(&world.disk("")), BTreeMap::new());
    assert!(!world.disk(MOVIE).join(MANIFEST).exists());
}

#[test]
fn what_changes_in_the_library_during_the_copy_is_noticed() {
    // The file in hand, one that was already copied, and one that arrives.
    for touched in [VIDEO_FILE, SUBTITLE, "movies/Film (2001)/late.srt"] {
        let world = World::with_movie();
        let path = world.library(touched);
        let blocks = Rc::new(Cell::new(0));
        let change = move |name| {
            if name == "block" {
                blocks.set(blocks.get() + 1);
                // The video is read after the extra (2 blocks) and the subtitle (3).
                if blocks.get() == 7 {
                    fs::write(&path, "changed under the copy, and longer than before").unwrap();
                }
            }
        };
        let result = world.run(change, |engine| engine.archive_by_hand(&unit(MOVIE)));
        assert_fails(result, ErrorCode::Changed);
        assert!(!world.disk(MOVIE).join(MANIFEST).exists(), "{touched}");
        // No file has its name: the next copy finds nothing in its way.
        let left = files(&world.disk(""));
        assert!(
            left.keys().all(|name| name.contains(".tmp")),
            "{touched}: {left:?}"
        );
        world.archive().unwrap();
        assert!(!tree(&world.disk("")).keys().any(|n| n.contains(".tmp")));
    }
}

#[test]
fn nothing_on_the_disk_is_written_over() {
    let world = World::with_movie();
    fs::create_dir_all(world.disk(MOVIE)).unwrap();
    // Of the same length, so only the content tells them apart.
    fs::write(world.disk(SUBTITLE), "a SUBTITLE").unwrap();
    let before = files(&world.disk(""));
    assert_fails(world.archive(), ErrorCode::Conflict);
    assert_eq!(
        fs::read_to_string(world.disk(SUBTITLE)).unwrap(),
        "a SUBTITLE"
    );
    assert_eq!(files(&world.disk(""))[SUBTITLE], before[SUBTITLE]);
    assert!(!world.disk(MOVIE).join(MANIFEST).exists());

    // The same content is used as it is, with the date of the original.
    fs::write(world.disk(SUBTITLE), "a subtitle").unwrap();
    let inode = fs::metadata(world.disk(SUBTITLE)).unwrap().ino();
    world.archive().unwrap();
    assert_archived(&world);
    assert_eq!(fs::metadata(world.disk(SUBTITLE)).unwrap().ino(), inode);
}

#[test]
fn a_copy_can_be_taken_again_but_a_released_one_cannot() {
    let world = World::with_movie();
    world.archive().unwrap();
    world.put("movies/Film (2001)/late.srt", "arrived later");
    world.archive().unwrap();
    assert_eq!(world.manifest().files.len(), MOVIE_FILES.len() + 1);

    let mut manifest = world.manifest();
    manifest.status = ManifestStatus::Released;
    let disk = Disk::open(&world.disk(""), &world.id).unwrap();
    let temp = temporary(0, &format!("{MOVIE}/{MANIFEST}"));
    disk.write_manifest(&manifest, &temp, true).unwrap();
    drop(disk);
    let before = tree(&world.disk(""));
    let message = assert_fails(world.archive(), ErrorCode::Conflict);
    assert!(message.contains("already archived"), "{message}");
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn a_copy_is_not_retaken_over_a_video_that_left_the_library() {
    let world = World::with_movie();
    world.archive().unwrap();
    let before = tree(&world.disk(""));
    fs::remove_file(world.library(VIDEO_FILE)).unwrap();
    let message = assert_fails(world.archive(), ErrorCode::Conflict);
    assert!(message.contains("Film (2001).mkv"), "{message}");
    assert_eq!(tree(&world.disk("")), before);
    // A subtitle that was replaced under another name is not a reason to stop.
    world.put(VIDEO_FILE, MOVIE_FILES[0].1);
    fs::remove_file(world.library(SUBTITLE)).unwrap();
    world.archive().unwrap();
}

/// The movie copied, and since then its subtitle replaced and its notes removed.
fn copied_before_its_subtitle_changed() -> World {
    let world = World::with_movie();
    world.archive().unwrap();
    rewrite(&world.library(SUBTITLE), "Bazarr's new one", false);
    fs::remove_file(world.library(NOTES)).unwrap();
    world
}

#[track_caller]
fn assert_verified_copy(world: &World) {
    let disk = Disk::open(&world.disk(""), &world.id).unwrap();
    let found = verify(&disk, &unit(MOVIE)).unwrap();
    assert_eq!(found.problems, Vec::<String>::new());
}

#[test]
fn a_copy_taken_again_follows_the_subtitles_and_keeps_what_is_gone() {
    let poster = "movies/Film (2001)/Art/poster.jpg";
    let renamed = "movies/Film (2001)/info.nfo";
    let world = World::with_movie();
    world.put(poster, "a poster");
    world.archive().unwrap();
    rewrite(&world.library(SUBTITLE), "Bazarr's new one", false);
    fs::rename(world.library(NOTES), world.library(renamed)).unwrap();
    fs::remove_file(world.library(poster)).unwrap();
    let copied = world.archive().unwrap();

    // The disk has what the library has, and what it had before under other names.
    let (library, disk) = (files(&world.library("")), files(&world.disk("")));
    for (name, file) in &library {
        assert_eq!(&disk[name], file, "{name}");
    }
    let only: Vec<_> = disk.keys().filter(|n| !library.contains_key(*n)).collect();
    assert_eq!(only, [poster, NOTES]);
    assert_eq!(world.manifest().files.len(), disk.len());
    assert_verified_copy(&world);
    // What has no original to delete is not on the list of the task.
    assert_eq!(copied.len(), library.len());

    // They go with the copy, and are listed as what only the disk has.
    let (only_disk, differ) = listed_by_hand(&world).unwrap();
    assert_eq!(only_disk, ["Art/poster.jpg", "notes ñ.nfo"]);
    assert_eq!(differ, Vec::<String>::new());
    assert_disk_is_empty(&world);
}

#[test]
fn a_subtitle_the_app_took_with_the_video_is_not_lost_by_copying_again() {
    let world = World::with_movie();
    world.archive().unwrap();
    // By hand the video is deleted in the app before clean-source, which may take these too:
    // nothing on the disk says yet that the cleaning started.
    for path in [VIDEO_FILE, SUBTITLE, EXTRA] {
        fs::remove_file(world.library(path)).unwrap();
    }
    world.put(VIDEO_FILE, MOVIE_FILES[0].1);
    world.put(EXTRA, "extra");
    world.archive().unwrap();
    assert_eq!(
        fs::read_to_string(world.disk(SUBTITLE)).unwrap(),
        "a subtitle"
    );
    let recorded = world.manifest().files;
    assert!(
        recorded
            .iter()
            .any(|f| f.path.as_str() == "Film (2001).es.srt")
    );

    // And it comes back with the rest.
    fs::remove_file(world.library(VIDEO_FILE)).unwrap();
    fs::remove_file(world.library(EXTRA)).unwrap();
    clean_by_hand(&world, MOVIE).unwrap();
    restore(&world).unwrap();
    assert_back(&world);
}

#[test]
fn copying_again_killed_at_any_step_ends_well_when_repeated() {
    cut_everywhere(
        || (copied_before_its_subtitle_changed(), ()),
        |engine, ()| engine.archive_by_hand(&unit(MOVIE)).map(drop),
        |world| {
            assert_eq!(
                fs::read_to_string(world.disk(SUBTITLE)).unwrap(),
                "Bazarr's new one"
            );
            assert!(world.disk(NOTES).exists());
            assert_eq!(world.manifest().files.len(), MOVIE_FILES.len());
            assert_verified_copy(world);
            assert!(!tree(&world.disk("")).keys().any(|n| n.contains(".tmp")));
        },
    );
}

#[test]
fn the_replaced_subtitle_goes_only_once_everything_is_copied_and_checked() {
    let world = copied_before_its_subtitle_changed();
    world.put("movies/Film (2001)/zz.srt", "new");
    let late = world.library("movies/Film (2001)/late.srt");
    // Something arrives in the library while the last file is copied.
    let change = move |name| {
        if name == "dated" {
            fs::write(&late, "late").unwrap();
        }
    };
    let result = world.run(change, |engine| engine.archive_by_hand(&unit(MOVIE)));
    assert_fails(result, ErrorCode::Changed);
    assert_eq!(
        fs::read_to_string(world.disk(SUBTITLE)).unwrap(),
        "a subtitle"
    );
    assert_verified_copy(&world);
}

#[test]
fn a_copy_is_not_taken_again_over_a_video_with_another_content() {
    // Longer, of the same size, and of the same size and date.
    for (content, keep_date) in [
        ("a longer video than the one before", false),
        ("thirty bytes of a short videO.", false),
        ("thirty bytes of a short videO.", true),
    ] {
        let world = World::with_movie();
        world.archive().unwrap();
        let before = tree(&world.disk(""));
        rewrite(&world.library(VIDEO_FILE), content, keep_date);
        assert_fails(world.archive(), ErrorCode::Conflict);
        assert_eq!(tree(&world.disk("")), before, "{content} {keep_date}");
    }

    // Another date alone is not another video.
    let world = World::with_movie();
    world.archive().unwrap();
    date(&world.library(VIDEO_FILE), 5);
    world.archive().unwrap();
    assert_archived(&world);

    // What the app takes for a video is one, whatever its name.
    let world = World::with_movie();
    world.archive().unwrap();
    rewrite(&world.library(SUBTITLE), "Bazarr's new one", false);
    let task = CopyUnit {
        unit: unit(MOVIE),
        meta: meta_by_hand(&unit(MOVIE)),
        tracked: vec![rel("Film (2001).es.srt").unwrap()],
        files: Vec::new(),
    };
    let before = tree(&world.disk(""));
    let result = world.run(|_| {}, |engine| engine.archive_copy(9, &[task]));
    assert_fails(result, ErrorCode::Conflict);
    assert_eq!(tree(&world.disk("")), before);

    // With no video known, every file is one.
    let world = World::new();
    world.put("movies/Film (2001)/film.unknown", "a video by another name");
    world.put(SUBTITLE, "a subtitle");
    world.archive().unwrap();
    let before = tree(&world.disk(""));
    rewrite(&world.library(SUBTITLE), "Bazarr's new one", false);
    assert_fails(world.archive(), ErrorCode::Conflict);
    fs::remove_file(world.library(SUBTITLE)).unwrap();
    assert_fails(world.archive(), ErrorCode::Conflict);
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn only_a_copy_that_is_still_as_recorded_is_replaced_or_carried_over() {
    let spoils: [fn(&Path); 3] = [
        |file| rewrite(file, "somebody wrote here", true),
        |file| date(file, 1),
        |file| fs::remove_file(file).unwrap(),
    ];
    // Another subtitle in the library, or none.
    for gone in [false, true] {
        for (number, spoil) in spoils.iter().enumerate() {
            // With no copy left and a file in the library there is nothing in the way.
            if number == 2 && !gone {
                continue;
            }
            let world = World::with_movie();
            world.archive().unwrap();
            if gone {
                fs::remove_file(world.library(SUBTITLE)).unwrap();
            } else {
                rewrite(&world.library(SUBTITLE), "Bazarr's new one", false);
            }
            spoil(&world.disk(SUBTITLE));
            let before = tree(&world.disk(""));
            assert_fails(world.archive(), ErrorCode::Conflict);
            assert_eq!(tree(&world.disk("")), before, "{gone} {number}");
        }
    }
}

#[test]
fn what_is_written_on_the_disk_during_the_copy_is_not_removed() {
    let world = copied_before_its_subtitle_changed();
    let there = world.disk(SUBTITLE);
    let path = there.clone();
    // As recorded when the copy looked at it, and not any more when its turn to go comes.
    let hook = move |name| {
        if name == "copied" {
            rewrite(&path, "written by somebody else", false);
        }
    };
    let result = world.run(hook, |engine| engine.archive_by_hand(&unit(MOVIE)));
    assert_fails(result, ErrorCode::Conflict);
    assert_eq!(
        fs::read_to_string(&there).unwrap(),
        "written by somebody else"
    );
}

#[test]
fn a_file_that_replaces_another_is_counted_whole_in_the_space_needed() {
    // Three of these at once: they have to fit in a small tmpfs.
    const SIZE: usize = 8 << 20;
    let world = World::with_movie();
    let big = "movies/Film (2001)/big.srt";
    fs::write(world.library(big), vec![b'a'; SIZE]).unwrap();
    let archive = |reserve: &dyn Fn(u64) -> u64| {
        let disk = Disk::open(&world.disk(""), &world.id).unwrap();
        let mut library = library::in_process(&world.library(""));
        let settings = Settings {
            disk_reserve: reserve(disk.free_bytes().unwrap()),
            library_reserve: 0,
            bandwidth: 0,
            block: 1 << 20,
        };
        Engine::new(&disk, &mut library, settings).archive_by_hand(&unit(MOVIE))
    };
    archive(&|_| 0).unwrap();
    fs::write(world.library(big), vec![b'b'; SIZE]).unwrap();
    // Room for half of it: the old one does not make room for the new one.
    let half = |free| free - SIZE as u64 / 2;
    assert_fails(archive(&half), ErrorCode::NoSpace);
    archive(&|_| 0).unwrap();
    assert_verified_copy(&world);
}

#[test]
fn a_manifest_that_is_not_understood_is_left_alone() {
    for manifest in ["{", r#"{"schema":2}"#, r#"{"schema":1,"new":true}"#] {
        let world = World::with_movie();
        fs::create_dir_all(world.disk(MOVIE)).unwrap();
        fs::write(world.disk(MOVIE).join(MANIFEST), manifest).unwrap();
        let before = tree(&world.disk(""));
        assert_fails(world.archive(), ErrorCode::Unsupported);
        assert_eq!(tree(&world.disk("")), before, "{manifest}");
    }
}

#[test]
fn only_a_movie_or_a_season_with_files_is_archived() {
    let world = World::with_movie();
    world.put("tv/Show/Season 01/e1.mkv", "one");
    world.put("movies/Odd/.freezarr.json", "{}");
    fs::create_dir_all(world.library("movies/Empty")).unwrap();
    for (path, code) in [
        ("movies", ErrorCode::Unsupported),
        ("tv", ErrorCode::Unsupported),
        ("tv/Show", ErrorCode::Unsupported),
        ("movies/Odd", ErrorCode::Unsupported),
        ("movies/Empty", ErrorCode::Changed),
        ("movies/Gone", ErrorCode::Changed),
    ] {
        let result = world.run(|_| {}, |engine| engine.archive_by_hand(&unit(path)));
        assert_fails(result, code);
    }
    assert_eq!(files(&world.disk("")), BTreeMap::new());
}

#[test]
fn nothing_is_copied_without_room_for_it() {
    let world = World::with_movie();
    let result = world.run(
        |_| {},
        |engine| {
            engine.settings.disk_reserve = u64::MAX;
            engine.archive_by_hand(&unit(MOVIE))
        },
    );
    assert_fails(result, ErrorCode::NoSpace);
    assert_eq!(files(&world.disk("")), BTreeMap::new());
}

#[test]
fn a_disk_that_goes_away_stops_the_copy() {
    let world = World::with_movie();
    let mark = world.disk(MARK);
    let pull = move |name| {
        if name == "block" {
            let _ = fs::remove_file(&mark);
        }
    };
    let result = world.run(pull, |engine| engine.archive_by_hand(&unit(MOVIE)));
    assert_fails(result, ErrorCode::DiskMissing);
    // One block of the first file, and nothing under a final name.
    let left = files(&world.disk(""));
    assert_eq!(left.len(), 1, "{left:?}");
    let (name, (content, _)) = left.iter().next().unwrap();
    assert!(name.ends_with(".tmp") && content.len() == 4, "{name}");
    // And nothing at all from the start.
    assert_fails(world.archive(), ErrorCode::DiskMissing);
    assert_eq!(files(&world.disk("")), left);
}

#[test]
fn verify_reads_the_disk_again() {
    let world = World::with_movie();
    world.archive().unwrap();
    let check = || {
        let disk = Disk::open(&world.disk(""), &world.id).unwrap();
        verify(&disk, &unit(MOVIE))
    };
    let found = check().unwrap();
    assert_eq!((found.files, found.problems), (4, Vec::new()));

    let video = world.disk(VIDEO_FILE);
    let modified = fs::metadata(&video).unwrap().modified().unwrap();
    let mut content = fs::read(&video).unwrap();
    content[7] ^= 1;
    fs::write(&video, &content).unwrap();
    set_modified(&File::open(&video).unwrap(), modified).unwrap();
    assert_eq!(
        check().unwrap().problems,
        ["Film (2001).mkv: has another content"]
    );
    fs::write(&video, "shorter").unwrap();
    fs::remove_file(world.disk(SUBTITLE)).unwrap();
    assert_eq!(
        check().unwrap().problems,
        [
            "Film (2001).es.srt: is missing",
            "Film (2001).mkv: has another size"
        ]
    );
    fs::remove_file(world.disk(MARK)).unwrap();
    assert_fails(check(), ErrorCode::DiskMissing);
}

#[test]
fn every_manifest_is_listed_and_a_bad_one_hides_no_other() {
    let world = World::with_movie();
    world.put("tv/Show/Season 02/e1.mkv", "one");
    world.archive().unwrap();
    world
        .run(
            |_| {},
            |engine| engine.archive_by_hand(&unit("tv/Show/Season 02")),
        )
        .unwrap();
    let good = fs::read_to_string(world.disk(MOVIE).join(MANIFEST)).unwrap();
    for (folder, manifest) in [
        ("movies/Broken", "{"),
        ("movies/Moved", good.as_str()),
        // Not folders of units.
        (".Trash/movies/Old", good.as_str()),
        ("lost+found/x", good.as_str()),
    ] {
        fs::create_dir_all(world.disk(folder)).unwrap();
        fs::write(world.disk(folder).join(MANIFEST), manifest).unwrap();
    }
    symlink(world.disk(MOVIE), world.disk("movies/Link")).unwrap();

    let disk = Disk::open(&world.disk(""), &world.id).unwrap();
    let (good, bad) = disk.manifests().unwrap();
    let units: Vec<_> = good.iter().map(|m| m.unit.as_str()).collect();
    assert_eq!(units, [MOVIE, "tv/Show/Season 02"]);
    assert_eq!(good[1].season, Some(2));
    let units: Vec<_> = bad.iter().map(|m| m.unit.as_str()).collect();
    assert_eq!(units, ["movies/Broken", "movies/Moved"]);
    assert!(
        bad[1].reason.contains("another folder"),
        "{}",
        bad[1].reason
    );
}

#[test]
fn the_speed_limit_is_a_wait_between_blocks() {
    let second = Duration::from_secs(1);
    assert_eq!(pause(4 << 20, Duration::ZERO, 0), Duration::ZERO);
    assert_eq!(pause(4 << 20, second, 1 << 20), 3 * second);
    assert_eq!(pause(1 << 20, 2 * second, 1 << 20), Duration::ZERO);
}

#[test]
fn videos_and_seasons_are_told_by_their_names() {
    for video in ["a.mkv", "b/c.MP4", "d.m2ts", "e.iso"] {
        assert!(is_video(video), "{video}");
    }
    for other in ["a.srt", "mkv", "a.mkv.nfo", "folder.mkv/poster.jpg"] {
        assert!(!is_video(other), "{other}");
    }
    for (path, season) in [
        ("tv/Show/Season 12", Some(12)),
        ("tv/Show/Specials", Some(0)),
        ("tv/Show/Other", None),
        ("movies/Season 1", None),
    ] {
        assert_eq!(meta_by_hand(&unit(path)).season, season, "{path}");
    }
    assert_eq!(shown("a\nb\u{1b}[2J ñ"), "a\\nb\\u{1b}[2J ñ");
}

const EXTRA: &str = "movies/Film (2001)/Extras/making 'of' \"it\".mkv";

fn watched() -> Monitoring {
    Monitoring {
        unit: true,
        episodes: Vec::new(),
    }
}

/// The movie archived, and its videos gone from the library as if Radarr had deleted them,
/// with the task that cleans the rest.
fn released_by_the_app() -> (World, CleanUnit) {
    let world = World::with_movie();
    let task = clean_task(&world, MOVIE);
    fs::remove_file(world.library(VIDEO_FILE)).unwrap();
    fs::remove_file(world.library(EXTRA)).unwrap();
    (world, task)
}

/// Archives a unit and says what `clean_source` gets for it.
fn clean_task(world: &World, path: &str) -> CleanUnit {
    let files = world.run(|_| {}, |engine| engine.archive_by_hand(&unit(path)));
    CleanUnit {
        unit: unit(path),
        files: files.unwrap(),
        monitoring: watched(),
    }
}

fn clean(world: &World, tasks: &[CleanUnit]) -> Result<Vec<String>, Failure> {
    let left = world.run(|_| {}, |engine| engine.clean_source(3, tasks))?;
    Ok(left.iter().map(|p| p.as_str().to_owned()).collect())
}

fn clean_by_hand(world: &World, path: &str) -> Result<Vec<RelPath>, Failure> {
    world.run(
        |_| {},
        |engine| {
            let plan = engine.plan_clean_by_hand(&unit(path))?;
            engine.clean(0, plan, None)
        },
    )
}

/// The movie is gone from the library and the disk has the only copy.
fn assert_released(world: &World, copy: &BTreeMap<String, (String, String)>) {
    assert_eq!(
        tree(&world.library("")).keys().collect::<Vec<_>>(),
        ["movies"]
    );
    assert_eq!(&files(&world.disk("")), copy);
    let manifest = world.manifest();
    assert_eq!(manifest.status, ManifestStatus::Released);
    assert_eq!(manifest.files.len(), MOVIE_FILES.len());
}

#[test]
fn the_originals_are_deleted_and_the_copy_is_released() {
    let (world, task) = released_by_the_app();
    let copy = files(&world.disk(""));
    assert_eq!(clean(&world, std::slice::from_ref(&task)), Ok(Vec::new()));
    assert_released(&world, &copy);
    assert_eq!(world.manifest().monitoring, Some(watched()));
    // Delivered twice: nothing is left to do.
    assert_eq!(clean(&world, &[task]), Ok(Vec::new()));
    assert_released(&world, &copy);
}

#[test]
fn a_series_folder_goes_with_its_last_season() {
    let season = "tv/Show (2001)/Season 01";
    for other in [None, Some("tvshow.nfo"), Some("Season 02/e1.mkv")] {
        let world = World::new();
        world.put(&format!("{season}/e1.mkv"), "one");
        world.put(&format!("{season}/Subs/e1.srt"), "subtitle");
        if let Some(other) = other {
            world.put(&format!("tv/Show (2001)/{other}"), "stays");
        }
        let task = clean_task(&world, season);
        fs::remove_file(world.library(&format!("{season}/e1.mkv"))).unwrap();
        assert_eq!(clean(&world, &[task]), Ok(Vec::new()), "{other:?}");
        assert!(!world.library(season).exists());
        assert_eq!(world.library("tv/Show (2001)").exists(), other.is_some());
        assert!(world.library("tv").exists());
    }
}

#[test]
fn nothing_is_cleaned_while_a_video_is_there() {
    let world = World::with_movie();
    let task = clean_task(&world, MOVIE);
    // One of the two videos is still there.
    fs::remove_file(world.library(VIDEO_FILE)).unwrap();
    let before = tree(&world.library(""));
    let message = assert_fails(clean(&world, &[task]), ErrorCode::Changed);
    assert!(message.contains("Sonarr or Radarr"), "{message}");
    assert_fails(clean_by_hand(&world, MOVIE), ErrorCode::Changed);
    assert_eq!(tree(&world.library("")), before);
    let manifest = world.manifest();
    assert_eq!(manifest.status, ManifestStatus::Verified);
    assert_eq!(manifest.monitoring, None);
}

#[test]
fn a_file_that_was_not_copied_stays_and_is_reported() {
    for by_hand in [false, true] {
        let (world, task) = released_by_the_app();
        world.put("movies/Film (2001)/late.srt", "arrived after the copy");
        let left = if by_hand {
            let left = clean_by_hand(&world, MOVIE).unwrap();
            left.iter().map(|p| p.as_str().to_owned()).collect()
        } else {
            clean(&world, &[task]).unwrap()
        };
        assert_eq!(left, ["movies/Film (2001)/late.srt"]);
        let library: Vec<_> = tree(&world.library("")).into_keys().collect();
        assert_eq!(
            library,
            [
                "movies",
                "movies/Film (2001)",
                "movies/Film (2001)/late.srt"
            ]
        );
    }
}

/// Changes something after the copy was made.
type Spoil = fn(&World, &mut CleanUnit);

fn rewrite(path: &Path, content: &str, keep_date: bool) {
    let modified = fs::metadata(path).unwrap().modified().unwrap();
    fs::write(path, content).unwrap();
    if keep_date {
        set_modified(&File::open(path).unwrap(), modified).unwrap();
    }
}

/// The same name, size and date on another inode.
fn replace(path: &Path) {
    let modified = fs::metadata(path).unwrap().modified().unwrap();
    let new = path.with_extension("new");
    fs::copy(path, &new).unwrap();
    set_modified(&File::open(&new).unwrap(), modified).unwrap();
    fs::rename(&new, path).unwrap();
}

#[test]
fn nothing_is_deleted_unless_every_file_is_as_it_was_copied() {
    let spoils: [(&str, Spoil); 7] = [
        // Of the file that is deleted last: the ones before it must not go either.
        ("another size", |w, _| {
            rewrite(&w.library(NOTES), "some notes", true);
        }),
        ("another date", |w, _| date(&w.library(NOTES), 1)),
        ("another inode", |w, _| replace(&w.library(NOTES))),
        ("no copy", |w, _| fs::remove_file(w.disk(SUBTITLE)).unwrap()),
        ("a copy of another size", |w, _| {
            rewrite(&w.disk(SUBTITLE), "short", true);
        }),
        // The one the app deleted: what is on the disk is all there is.
        ("no copy of the video", |w, _| {
            fs::remove_file(w.disk(VIDEO_FILE)).unwrap();
        }),
        ("another hash on the list", |_, task| {
            for file in &mut task.files {
                file.sha256 = Some("0".repeat(64));
            }
        }),
    ];
    for (name, spoil) in spoils {
        let (world, mut task) = released_by_the_app();
        spoil(&world, &mut task);
        let before = tree(&world.library(""));
        assert_fails(clean(&world, &[task]), ErrorCode::Changed);
        assert_eq!(tree(&world.library("")), before, "{name}");
        assert_eq!(world.manifest().status, ManifestStatus::Verified, "{name}");
    }
}

#[test]
fn by_hand_sizes_and_dates_are_compared_with_the_manifest() {
    let (world, _) = released_by_the_app();
    // By hand there is no inode to compare: the file is the same to all that was recorded.
    replace(&world.library(SUBTITLE));
    let copy = files(&world.disk(""));
    assert_eq!(clean_by_hand(&world, MOVIE), Ok(Vec::new()));
    assert_released(&world, &copy);
    assert_eq!(world.manifest().monitoring, None);

    for change in [
        |w: &World| rewrite(&w.library(SUBTITLE), "a longer subtitle", true),
        |w: &World| date(&w.library(SUBTITLE), 1),
    ] {
        let (world, _) = released_by_the_app();
        change(&world);
        let before = tree(&world.library(""));
        assert_fails(clean_by_hand(&world, MOVIE), ErrorCode::Changed);
        assert_eq!(tree(&world.library("")), before);
    }
}

#[test]
fn by_hand_the_copy_is_read_again_before_anything_is_deleted() {
    let (world, _) = released_by_the_app();
    rewrite(
        &world.disk(VIDEO_FILE),
        "thirty bytes of a short videO.",
        true,
    );
    let before = tree(&world.library(""));
    let message = assert_fails(clean_by_hand(&world, MOVIE), ErrorCode::Changed);
    assert!(message.contains("another content"), "{message}");
    assert_eq!(tree(&world.library("")), before);
}

#[test]
fn rechecking_compares_the_originals_and_the_copies() {
    let world = World::with_movie();
    let task = clean_task(&world, MOVIE);
    let source = SourceUnit {
        unit: task.unit,
        files: task.files,
    };
    let recheck = |rehash| {
        let units = std::slice::from_ref(&source);
        world.run(|_| {}, |engine| engine.recheck_source(units, rehash, false))
    };
    recheck(false).unwrap();
    recheck(true).unwrap();

    // A file of more in the original counts too.
    world.put("movies/Film (2001)/late.srt", "late");
    assert_fails(recheck(false), ErrorCode::Changed);
    fs::remove_file(world.library("movies/Film (2001)/late.srt")).unwrap();

    // Neither is one under another name, although there are as many as were copied.
    let renamed = world.library("movies/Film (2001)/renamed.srt");
    fs::rename(world.library(SUBTITLE), &renamed).unwrap();
    assert_fails(recheck(false), ErrorCode::Changed);
    fs::rename(&renamed, world.library(SUBTITLE)).unwrap();

    // A bad block on the disk: only reading it again shows it.
    rewrite(&world.disk(SUBTITLE), "a subtitlE", true);
    recheck(false).unwrap();
    assert_fails(recheck(true), ErrorCode::Changed);
    rewrite(&world.disk(SUBTITLE), "a subtitle", true);

    // Neither is a file that only looks like the one that was copied.
    replace(&world.library(SUBTITLE));
    assert_fails(recheck(false), ErrorCode::Changed);

    let before = tree(&world.library(""));
    fs::remove_file(world.library(SUBTITLE)).unwrap();
    assert_fails(recheck(false), ErrorCode::Changed);
    assert_eq!(tree(&world.library("")).len(), before.len() - 1);
    assert_eq!(world.manifest().status, ManifestStatus::Verified);
}

#[test]
fn a_started_deletion_is_rechecked_with_what_is_left() {
    let world = World::with_movie();
    let task = clean_task(&world, MOVIE);
    let source = SourceUnit {
        unit: task.unit,
        files: task.files,
    };
    let recheck = |rehash| {
        let units = std::slice::from_ref(&source);
        world.run(|_| {}, |engine| engine.recheck_source(units, rehash, true))
    };

    // The video is gone, as after the app deleted it, and then something else arrives: neither
    // one stops it, and nothing is deleted.
    fs::remove_file(world.library(VIDEO_FILE)).unwrap();
    recheck(false).unwrap();
    world.put("movies/Film (2001)/late.srt", "late");
    let before = tree(&world.library(""));
    recheck(false).unwrap();
    recheck(true).unwrap();
    assert_eq!(tree(&world.library("")), before);

    // The copy of what is gone is the only one there is.
    let content = "thirty bytes of a short video.";
    rewrite(
        &world.disk(VIDEO_FILE),
        "thirty bytes of a short videO.",
        true,
    );
    recheck(false).unwrap();
    assert_fails(recheck(true), ErrorCode::Changed);
    rewrite(&world.disk(VIDEO_FILE), "shorter", true);
    assert_fails(recheck(false), ErrorCode::Changed);
    fs::remove_file(world.disk(VIDEO_FILE)).unwrap();
    assert_fails(recheck(false), ErrorCode::Changed);
    fs::write(world.disk(VIDEO_FILE), content).unwrap();
    recheck(true).unwrap();

    // What is still there has to be as it was copied: its date and its inode too.
    let modified = fs::metadata(world.library(SUBTITLE))
        .unwrap()
        .modified()
        .unwrap();
    date(&world.library(SUBTITLE), 1);
    assert_fails(recheck(false), ErrorCode::Changed);
    set_modified(&File::open(world.library(SUBTITLE)).unwrap(), modified).unwrap();
    recheck(false).unwrap();
    replace(&world.library(SUBTITLE));
    assert_fails(recheck(false), ErrorCode::Changed);
}

#[test]
fn every_unit_is_checked_before_any_is_cleaned() {
    let season = "tv/Show (2001)/Season 01";
    let (world, movie) = released_by_the_app();
    world.put(&format!("{season}/e1.srt"), "subtitle");
    let second = clean_task(&world, season);
    fs::remove_file(world.disk(&format!("{season}/e1.srt"))).unwrap();
    let before = tree(&world.library(""));
    assert_fails(clean(&world, &[movie, second]), ErrorCode::Changed);
    assert_eq!(tree(&world.library("")), before);
}

#[test]
fn cleaning_killed_at_any_step_ends_well_when_repeated() {
    cut_everywhere(
        released_by_the_app,
        |engine, task| {
            let left = engine.clean_source(3, std::slice::from_ref(task))?;
            assert_eq!(left, []);
            Ok(())
        },
        |world| {
            let copy = files(&world.disk(""));
            assert_eq!(copy.len(), MOVIE_FILES.len());
            assert_released(world, &copy);
            assert!(!tree(&world.disk("")).keys().any(|n| n.contains(".tmp")));
        },
    );
}

/// Cleans the original, as the web asks for it or as it is done by hand.
fn clean_either(engine: &mut Engine, task: &CleanUnit, by_hand: bool) -> Result<(), Failure> {
    if by_hand {
        let plan = engine.plan_clean_by_hand(&task.unit)?;
        engine.clean(0, plan, None).map(drop)
    } else {
        engine.clean_source(3, std::slice::from_ref(task)).map(drop)
    }
}

#[test]
fn a_copy_is_not_taken_again_once_the_cleaning_started() {
    for by_hand in [false, true] {
        // Right after saying so, and after the first file is gone.
        for step in ["noted", "removed"] {
            let (world, task) = released_by_the_app();
            assert!(!world.manifest().release_started);
            assert!(killed_on(&world, step, |engine| clean_either(
                engine, &task, by_hand
            )));
            assert!(world.manifest().release_started, "{by_hand} {step}");
            assert_eq!(world.manifest().status, ManifestStatus::Verified);

            // The videos come back as they were: nothing else tells that anything happened.
            world.put(VIDEO_FILE, MOVIE_FILES[0].1);
            world.put(EXTRA, "extra");
            world.put(SUBTITLE, MOVIE_FILES[1].1);
            let before = tree(&world.disk(""));
            let message = assert_fails(world.archive(), ErrorCode::Conflict);
            assert!(message.contains("already started"), "{message}");
            assert_eq!(tree(&world.disk("")), before);
            assert!(world.disk(SUBTITLE).exists());

            // Nor may a video be lost, even if the one that came back is not as it was.
            date(&world.library(VIDEO_FILE), 1);
            let videos = ["Film (2001).mkv", "Extras/making 'of' \"it\".mkv"];
            let task = discard(&world, MOVIE, &videos, &["Film (2001).mkv"]);
            let message = assert_fails(delete(&world, &task, false), ErrorCode::Changed);
            assert!(message.contains("already started"), "{message}");
            assert_fails(delete_by_hand(&world), ErrorCode::Changed);
            assert_eq!(tree(&world.disk("")), before);
        }

        // It is said even when the app left nothing to delete.
        let world = World::new();
        world.put(VIDEO_FILE, MOVIE_FILES[0].1);
        let task = clean_task(&world, MOVIE);
        fs::remove_file(world.library(VIDEO_FILE)).unwrap();
        assert!(killed_on(&world, "noted", |engine| clean_either(
            engine, &task, by_hand
        )));
        assert!(world.manifest().release_started, "{by_hand}");
    }
}

#[test]
fn without_the_disk_no_more_originals_are_deleted() {
    let (world, task) = released_by_the_app();
    let mark = world.disk(MARK);
    let pull = move |name| {
        if name == "removed" {
            let _ = fs::remove_file(&mark);
        }
    };
    let result = world.run(pull, |engine| engine.clean_source(3, &[task]));
    assert_fails(result, ErrorCode::DiskMissing);
    // Two files were to be deleted: the second one is still there.
    assert_eq!(files(&world.library("")).len(), 1);
}

const SEASON: &str = "tv/Show (2001)/Season 01";

/// The movie archived and cleaned: the disk has the only copy.
fn released() -> World {
    let (world, task) = released_by_the_app();
    clean(&world, &[task]).unwrap();
    world
}

fn restore(world: &World) -> Result<Vec<FileInfo>, Failure> {
    world.run(|_| {}, |engine| engine.restore(5, &unit(MOVIE)))
}

/// Released and back in the library, with the task that deletes the copy.
fn restored() -> (World, DeleteUnit) {
    let world = released();
    let task = DeleteUnit {
        unit: unit(MOVIE),
        tracked: ["Film (2001).mkv", "Extras/making 'of' \"it\".mkv"]
            .map(|p| rel(p).unwrap())
            .to_vec(),
        files: restore(&world).unwrap(),
        replaced: Vec::new(),
    };
    (world, task)
}

fn delete(world: &World, task: &DeleteUnit, rehash: bool) -> Result<(), Failure> {
    let units = std::slice::from_ref(task);
    world.run(|_| {}, |engine| engine.delete_archive(units, rehash))
}

fn delete_by_hand(world: &World) -> Result<Vec<String>, Failure> {
    world.run(
        |_| {},
        |engine| {
            let plan = engine.plan_delete_by_hand(&unit(MOVIE))?;
            let differ = plan.differ.iter().map(|p| p.as_str().to_owned()).collect();
            engine.delete(plan)?;
            Ok(differ)
        },
    )
}

/// Deletes by hand and says what the user was shown: what only the disk has, and what the
/// library has with another content.
fn listed_by_hand(world: &World) -> Result<(Vec<String>, Vec<String>), Failure> {
    world.run(
        |_| {},
        |engine| {
            let plan = engine.plan_delete_by_hand(&unit(MOVIE))?;
            let names = |paths: &[RelPath]| paths.iter().map(|p| p.as_str().to_owned()).collect();
            let listed = (names(&plan.missing), names(&plan.differ));
            engine.delete(plan)?;
            Ok(listed)
        },
    )
}

/// The movie is in the library as it was at the start, to the nanosecond.
fn assert_back(world: &World) {
    let original = files(&World::with_movie().library(""));
    assert_eq!(files(&world.library("")), original);
}

fn assert_disk_is_empty(world: &World) {
    let left: Vec<_> = tree(&world.disk("")).into_keys().collect();
    assert_eq!(left, [MARK, "movies"]);
}

#[test]
fn there_and_back_leaves_the_same_tree() {
    let world = World::with_movie();
    world.put(&format!("{SEASON}/Show - S01E01.mkv"), "first episode");
    world.put(&format!("{SEASON}/Show - S01E01.es.srt"), "its subtitle");
    let before = tree(&world.library(""));

    let tasks = [clean_task(&world, MOVIE), clean_task(&world, SEASON)];
    for path in before.keys().filter(|p| p.ends_with(".mkv")) {
        fs::remove_file(world.library(path)).unwrap();
    }
    clean(&world, &tasks).unwrap();
    assert_eq!(
        tree(&world.library("")).into_keys().collect::<Vec<_>>(),
        ["movies", "tv"]
    );

    let units = [
        UnitRef { unit: unit(MOVIE) },
        UnitRef { unit: unit(SEASON) },
    ];
    let back = world
        .run(|_| {}, |engine| engine.restore_copy(5, &units))
        .unwrap();
    assert!(
        back.iter()
            .flat_map(|u| &u.files)
            .all(|f| f.sha256.is_some())
    );
    // Contents, names and dates of every file, and nothing else.
    assert_eq!(tree(&world.library("")), before);
    for (name, file) in &before {
        let mode = fs::metadata(world.library(name)).unwrap().mode() & 0o7777;
        // Those of the agent, for what it created: the folders at the top were there.
        if file.is_some() {
            assert_eq!(mode, 0o664, "{name}");
        } else if name.contains('/') {
            assert_eq!(mode, 0o2775, "{name}");
        }
    }

    let tasks: Vec<_> = back
        .into_iter()
        .map(|u| DeleteUnit {
            unit: u.unit,
            tracked: u
                .files
                .iter()
                .map(|f| f.path.clone())
                .filter(|p| p.as_str().ends_with(".mkv"))
                .collect(),
            files: u.files,
            replaced: Vec::new(),
        })
        .collect();
    world
        .run(|_| {}, |engine| engine.delete_archive(&tasks, true))
        .unwrap();
    let left: Vec<_> = tree(&world.disk("")).into_keys().collect();
    assert_eq!(left, [MARK, "movies", "tv"]);
    assert_eq!(tree(&world.library("")), before);
}

#[test]
fn only_a_released_copy_comes_back() {
    let world = World::with_movie();
    world.archive().unwrap();
    fs::remove_file(world.library(SUBTITLE)).unwrap();
    let before = tree(&world.library(""));
    assert_fails(restore(&world), ErrorCode::Conflict);
    assert_eq!(tree(&world.library("")), before);
    let nothing = world.run(|_| {}, |engine| engine.restore(5, &unit("movies/Never")));
    assert_fails(nothing, ErrorCode::Changed);
}

#[test]
fn restoring_writes_over_nothing() {
    let world = released();
    // Another file under one of the names: nothing at all is written.
    world.put(VIDEO_FILE, "downloaded again, another cut");
    let before = tree(&world.library(""));
    assert_fails(restore(&world), ErrorCode::Conflict);
    assert_eq!(tree(&world.library("")), before);
    // Of the same size, so that only the content tells them apart.
    world.put(VIDEO_FILE, "thirty bytes of a short VIDEO.");
    assert_fails(restore(&world), ErrorCode::Conflict);
    assert_eq!(files(&world.library("")).len(), 1);
}

#[test]
fn a_file_that_is_already_there_is_not_sent_again() {
    let world = released();
    world.put(VIDEO_FILE, MOVIE_FILES[0].1);
    // Same content, another date: it is sent, because only `commit` dates a file.
    world.put(SUBTITLE, MOVIE_FILES[1].1);
    date(&world.library(SUBTITLE), 1);
    let inodes = [VIDEO_FILE, SUBTITLE].map(|f| fs::metadata(world.library(f)).unwrap().ino());
    restore(&world).unwrap();
    assert_back(&world);
    let after = [VIDEO_FILE, SUBTITLE].map(|f| fs::metadata(world.library(f)).unwrap().ino());
    assert_eq!(after, inodes);
}

#[test]
fn a_byte_changed_on_the_disk_is_noticed_when_restoring() {
    let world = released();
    rewrite(
        &world.disk(VIDEO_FILE),
        "thirty bytes of a short videO.",
        true,
    );
    let message = assert_fails(restore(&world), ErrorCode::HashMismatch);
    assert!(message.contains("Film (2001).mkv"), "{message}");
    // Nothing under that name, and no temporary either.
    assert!(!world.library(VIDEO_FILE).exists());
    assert!(!tree(&world.library("")).keys().any(|n| n.contains(".tmp")));
    let disk = Disk::open(&world.disk(""), &world.id).unwrap();
    let found = verify(&disk, &unit(MOVIE)).unwrap();
    assert_eq!(found.problems, ["Film (2001).mkv: has another content"]);

    // A file that is shorter or gone is noticed before anything is written.
    drop(disk);
    let world = released();
    fs::remove_file(world.disk(SUBTITLE)).unwrap();
    assert_fails(restore(&world), ErrorCode::Changed);
    assert_eq!(files(&world.library("")), BTreeMap::new());
}

#[test]
fn a_temporary_in_the_library_is_continued_or_written_again() {
    let video = MOVIE_FILES[0].1;
    for (left, blocks_saved) in [(&video[..12], 3), ("not the video at all", 0)] {
        let world = released();
        let temp = temporary(5, VIDEO_FILE);
        fs::create_dir_all(world.library(MOVIE)).unwrap();
        fs::write(world.library(&temp), left).unwrap();
        // One of another job goes.
        fs::write(world.library(&temporary(9, VIDEO_FILE)), "stale").unwrap();
        let count = |world: &World| {
            let seen = Rc::new(Cell::new(0));
            let counter = seen.clone();
            let hook = move |name| counter.set(counter.get() + usize::from(name == "block"));
            world
                .run(hook, |engine| engine.restore(5, &unit(MOVIE)))
                .unwrap();
            seen.get()
        };
        let all = count(&released());
        let sent = count(&world);
        if blocks_saved > 0 {
            assert_eq!(sent, all - blocks_saved);
        } else {
            // Continued from there, found wrong, and written again from the start.
            assert!(sent > all, "{sent} {all}");
        }
        assert_back(&world);
    }
}

#[test]
fn nothing_is_restored_without_room_for_it() {
    let world = released();
    let result = world.run(
        |_| {},
        |engine| {
            engine.settings.library_reserve = u64::MAX;
            engine.restore(5, &unit(MOVIE))
        },
    );
    assert_fails(result, ErrorCode::NoSpace);
    assert_eq!(files(&world.library("")), BTreeMap::new());
}

#[test]
fn restoring_killed_at_any_step_ends_well_when_repeated() {
    cut_everywhere(
        || (released(), ()),
        |engine, ()| engine.restore(5, &unit(MOVIE)).map(drop),
        |world| {
            assert_back(world);
            assert!(!tree(&world.library("")).keys().any(|n| n.contains(".tmp")));
            assert_eq!(world.manifest().status, ManifestStatus::Released);
        },
    );
}

#[test]
fn deleting_the_copy_killed_at_any_step_ends_well_when_repeated() {
    cut_everywhere(
        restored,
        |engine, task| engine.delete_archive(std::slice::from_ref(task), true),
        |world| {
            assert_disk_is_empty(world);
            assert_back(world);
        },
    );
}

type SpoilDelete = fn(&World, &mut DeleteUnit);

#[test]
fn a_copy_is_kept_unless_the_library_has_every_video() {
    let spoils: [(&str, SpoilDelete); 6] = [
        ("video gone", |w, _| {
            fs::remove_file(w.library(VIDEO_FILE)).unwrap()
        }),
        ("video of another size", |w, _| {
            rewrite(&w.library(VIDEO_FILE), "other", true);
        }),
        ("video of another date", |w, _| {
            date(&w.library(VIDEO_FILE), 1)
        }),
        // The confirmation has to be of what is there.
        ("nothing confirmed", |_, task| task.files.clear()),
        ("video replaced after the confirmation", |w, _| {
            replace(&w.library(VIDEO_FILE));
        }),
        ("subtitle changed after the confirmation", |w, _| {
            rewrite(&w.library(SUBTITLE), "Bazarr's new one", false);
        }),
    ];
    for (name, spoil) in spoils {
        let (world, mut task) = restored();
        spoil(&world, &mut task);
        let before = tree(&world.disk(""));
        assert_fails(delete(&world, &task, false), ErrorCode::Changed);
        assert_eq!(tree(&world.disk("")), before, "{name}");
    }
}

#[test]
fn a_subtitle_that_changed_before_the_confirmation_does_not_stop_it() {
    for gone in [false, true] {
        let (world, mut task) = restored();
        if gone {
            fs::remove_file(world.library(SUBTITLE)).unwrap();
        } else {
            rewrite(&world.library(SUBTITLE), "Bazarr's new one", false);
        }
        task.files = world
            .run(
                |_| {},
                |engine| inspect(engine.library, &[UnitRef { unit: unit(MOVIE) }]),
            )
            .unwrap()
            .remove(0)
            .files;
        delete(&world, &task, true).unwrap();
        assert_disk_is_empty(&world);
    }
    // By hand it is listed, to be shown before the confirmation: what only the disk has apart
    // from what the library has with another content.
    let (world, _) = restored();
    fs::remove_file(world.library(SUBTITLE)).unwrap();
    rewrite(&world.library(NOTES), "now with words", false);
    let (only_disk, differ) = listed_by_hand(&world).unwrap();
    assert_eq!(only_disk, ["Film (2001).es.srt"]);
    assert_eq!(differ, ["notes ñ.nfo"]);
    assert_disk_is_empty(&world);
}

#[test]
fn a_video_is_one_for_the_manifest_or_for_the_app() {
    // Neither calls it a video: then every file has to be there.
    let world = World::new();
    world.put("movies/Film (2001)/film.unknown", "a video by another name");
    world.archive().unwrap();
    assert_eq!(delete_by_hand(&world), Ok(Vec::new()));
    world.archive().unwrap();
    fs::remove_file(world.library("movies/Film (2001)/film.unknown")).unwrap();
    assert_fails(delete_by_hand(&world), ErrorCode::Changed);
    assert!(world.disk("movies/Film (2001)/film.unknown").exists());

    // The app knows the subtitle as one, the manifest does not.
    let (world, mut task) = restored();
    task.tracked.push(rel("Film (2001).es.srt").unwrap());
    fs::remove_file(world.library(SUBTITLE)).unwrap();
    task.files
        .retain(|f| f.path.as_str() != "Film (2001).es.srt");
    assert_fails(delete(&world, &task, false), ErrorCode::Changed);
}

/// The task that deletes the copy of the movie, as the web asks for it with the library as it
/// is now.
fn delete_task(world: &World) -> DeleteUnit {
    let mut task = restored().1;
    let inspected = world.run(
        |_| {},
        |engine| inspect(engine.library, &[UnitRef { unit: unit(MOVIE) }]),
    );
    task.files = inspected.unwrap().remove(0).files;
    task
}

/// A `clean-source` that was cut after it deleted the subtitle, and then the videos back in the
/// library as they were: only the disk has the subtitle.
fn cut_after_the_subtitle(by_hand: bool) -> World {
    let (world, task) = released_by_the_app();
    assert!(killed_on(&world, "removed", |engine| clean_either(
        engine, &task, by_hand
    )));
    assert!(!world.library(SUBTITLE).exists());
    assert!(world.library(NOTES).exists());
    world.put(VIDEO_FILE, MOVIE_FILES[0].1);
    world.put(EXTRA, "extra");
    world
}

#[test]
fn a_copy_is_kept_until_what_a_cut_cleaning_deleted_is_back() {
    for by_hand in [false, true] {
        let world = cut_after_the_subtitle(by_hand);
        let before = tree(&world.disk(""));
        let refused = [
            assert_fails(delete_by_hand(&world), ErrorCode::Changed),
            assert_fails(
                delete(&world, &delete_task(&world), true),
                ErrorCode::Changed,
            ),
        ];
        for message in refused {
            assert!(message.starts_with(&format!("{SUBTITLE}: ")), "{message}");
            assert!(message.contains("restore"), "{message}");
        }
        let message = assert_fails(world.archive(), ErrorCode::Conflict);
        assert!(message.contains("with restore"), "{message}");
        assert_eq!(tree(&world.disk("")), before);

        // Only the subtitle is sent, and the manifest stays as it was.
        let kept = [VIDEO_FILE, EXTRA, NOTES];
        let inodes = |world: &World| kept.map(|f| fs::metadata(world.library(f)).unwrap().ino());
        let were = inodes(&world);
        let sent = Rc::new(Cell::new(0));
        let counter = sent.clone();
        let hook = move |name| counter.set(counter.get() + usize::from(name == "committed"));
        let back = world.run(hook, |engine| {
            if by_hand {
                engine.restore(5, &unit(MOVIE))
            } else {
                let units = [UnitRef { unit: unit(MOVIE) }];
                engine
                    .restore_copy(5, &units)
                    .map(|mut units| units.remove(0).files)
            }
        });
        assert_eq!(sent.get(), 1);
        assert_eq!(inodes(&world), were);
        assert_back(&world);
        assert_eq!(tree(&world.disk("")), before);

        if by_hand {
            assert_eq!(listed_by_hand(&world), Ok((Vec::new(), Vec::new())));
        } else {
            let mut task = delete_task(&world);
            task.files = back.unwrap();
            delete(&world, &task, true).unwrap();
        }
        assert_disk_is_empty(&world);
        assert_back(&world);
    }
}

#[test]
fn a_file_with_another_content_is_listed_and_does_not_hold_a_cut_cleaning() {
    // Bazarr got another subtitle since: the user sees that the copy has a different one.
    let world = cut_after_the_subtitle(true);
    world.put(SUBTITLE, "Bazarr's new one");
    let before = tree(&world.library(""));
    assert_fails(restore(&world), ErrorCode::Conflict);
    assert_eq!(tree(&world.library("")), before);
    let (only_disk, differ) = listed_by_hand(&world).unwrap();
    assert_eq!(only_disk, Vec::<String>::new());
    assert_eq!(differ, ["Film (2001).es.srt"]);
    assert_disk_is_empty(&world);
}

#[test]
fn what_a_cut_deletion_already_took_does_not_hold_the_rest() {
    let world = cut_after_the_subtitle(true);
    // The library lacks it, and there is no copy left to bring back: nothing is there to lose,
    // and the disk does not have it to show.
    fs::remove_file(world.disk(SUBTITLE)).unwrap();
    assert_eq!(listed_by_hand(&world), Ok((Vec::new(), Vec::new())));
    assert_disk_is_empty(&world);
}

#[test]
fn a_library_that_changed_since_the_checks_keeps_the_copy() {
    // By hand, the user takes a while to answer.
    let (world, _) = restored();
    let before = tree(&world.disk(""));
    let result = world.run(
        |_| {},
        |engine| {
            let plan = engine.plan_delete_by_hand(&unit(MOVIE))?;
            fs::remove_file(world.library(VIDEO_FILE)).unwrap();
            engine.delete(plan)
        },
    );
    assert_fails(result, ErrorCode::Changed);
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn reading_the_library_again_finds_what_size_and_date_do_not() {
    for (path, content) in [
        (VIDEO_FILE, "thirty bytes of a short videO."),
        // Not a video, but it looks untouched and is not.
        (SUBTITLE, "a subtitlE"),
    ] {
        let (world, task) = restored();
        rewrite(&world.library(path), content, true);
        let before = tree(&world.disk(""));
        assert_fails(delete(&world, &task, true), ErrorCode::Changed);
        assert_fails(delete_by_hand(&world), ErrorCode::Changed);
        assert_eq!(tree(&world.disk("")), before, "{path}");
        // Without reading it, the same size and date pass.
        delete(&world, &task, false).unwrap();
    }
}

#[test]
fn a_file_on_the_disk_that_is_not_of_the_copy_stays() {
    let (world, task) = restored();
    let stranger = "movies/Film (2001)/Extras/added on the disk.txt";
    fs::write(world.disk(stranger), "theirs").unwrap();
    delete(&world, &task, false).unwrap();
    let left: Vec<_> = tree(&world.disk("")).into_keys().collect();
    assert_eq!(
        left,
        [
            MARK,
            "movies",
            "movies/Film (2001)",
            "movies/Film (2001)/Extras",
            stranger
        ]
    );
    // There is no manifest any more, and there are files: nothing else is touched.
    assert_fails(delete(&world, &task, false), ErrorCode::Changed);
    assert!(world.disk(stranger).exists());
}

#[test]
fn a_copy_that_is_not_as_recorded_is_not_deleted() {
    for change in [
        |w: &World| rewrite(&w.disk(SUBTITLE), "somebody wrote here", true),
        |w: &World| date(&w.disk(SUBTITLE), 1),
    ] {
        let (world, task) = restored();
        change(&world);
        let before = tree(&world.disk(""));
        assert_fails(delete(&world, &task, false), ErrorCode::Changed);
        assert_fails(delete_by_hand(&world), ErrorCode::Changed);
        assert_eq!(tree(&world.disk("")), before);
    }
}

#[test]
fn a_temporary_next_to_a_file_that_is_already_there_goes() {
    let world = World::with_movie();
    world.archive().unwrap();
    fs::write(world.disk(&temporary(0, VIDEO_FILE)), "left behind").unwrap();
    world.archive().unwrap();
    assert_archived(&world);
    assert!(!tree(&world.disk("")).keys().any(|n| n.contains(".tmp")));
}

#[test]
fn only_what_was_checked_and_shown_is_deleted() {
    let (world, _) = restored();
    let subtitle = world.disk(SUBTITLE);
    fs::remove_file(&subtitle).unwrap();
    let appeared = subtitle.clone();
    world
        .run(
            |_| {},
            move |engine| {
                let plan = engine.plan_delete_by_hand(&unit(MOVIE))?;
                assert_eq!(plan.delete.len(), MOVIE_FILES.len() - 1);
                // Something shows up under one of the names while the user reads the list.
                fs::write(&appeared, "not on the list").unwrap();
                engine.delete(plan)
            },
        )
        .unwrap();
    assert_eq!(fs::read_to_string(&subtitle).unwrap(), "not on the list");
}

#[test]
fn a_copy_that_is_gone_is_already_deleted() {
    let (world, task) = restored();
    delete(&world, &task, false).unwrap();
    delete(&world, &task, false).unwrap();
    assert_eq!(delete_by_hand(&world), Ok(Vec::new()));
    assert_disk_is_empty(&world);
}

#[test]
fn a_verified_copy_can_be_discarded() {
    let world = World::with_movie();
    world.archive().unwrap();
    let before = tree(&world.library(""));
    delete_by_hand(&world).unwrap();
    assert_disk_is_empty(&world);
    assert_eq!(tree(&world.library("")), before);
}

#[test]
fn every_unit_is_checked_before_any_copy_is_deleted() {
    let (world, movie) = restored();
    world.put(&format!("{SEASON}/e1.mkv"), "episode");
    let files = clean_task(&world, SEASON).files;
    let season = DeleteUnit {
        unit: unit(SEASON),
        tracked: Vec::new(),
        files,
        replaced: Vec::new(),
    };
    fs::remove_file(world.library(&format!("{SEASON}/e1.mkv"))).unwrap();
    let before = tree(&world.disk(""));
    let result = world.run(
        |_| {},
        |engine| engine.delete_archive(&[movie, season], false),
    );
    assert_fails(result, ErrorCode::Changed);
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn without_the_disk_nothing_comes_back_or_goes() {
    let world = released();
    let mark = world.disk(MARK);
    let pull = move |name| {
        if name == "block" {
            let _ = fs::remove_file(&mark);
        }
    };
    let result = world.run(pull, |engine| engine.restore(5, &unit(MOVIE)));
    assert_fails(result, ErrorCode::DiskMissing);
    assert!(
        files(&world.library(""))
            .keys()
            .all(|n| n.ends_with(".tmp"))
    );

    let (world, task) = restored();
    let mark = world.disk(MARK);
    let pull = move |name| {
        if name == "deleted" {
            let _ = fs::remove_file(&mark);
        }
    };
    let result = world.run(pull, |engine| engine.delete_archive(&[task], false));
    assert_fails(result, ErrorCode::DiskMissing);
    // One file went before the mark did.
    assert_eq!(files(&world.disk("")).len(), MOVIE_FILES.len() - 1);
    assert_fails(restore(&world), ErrorCode::DiskMissing);
}

// A copy may go although a video of it was replaced in the library.

const UPGRADE: &str = "Film (2001) 1080p.mkv";

fn rels(paths: &[&str]) -> Vec<RelPath> {
    paths.iter().map(|p| rel(p).unwrap()).collect()
}

/// The task to delete a copy: what the library holds now, the videos the app knows there and
/// those of the copy that the user accepts to lose.
fn discard(world: &World, path: &str, tracked: &[&str], replaced: &[&str]) -> DeleteUnit {
    let unit = unit(path);
    let listed = rel(unit.as_str()).unwrap();
    let files = world.run(|_| {}, move |engine| engine.library.list(&listed));
    DeleteUnit {
        unit,
        tracked: rels(tracked),
        files: files.unwrap(),
        replaced: rels(replaced),
    }
}

/// The movie as the app copies it: one video, and an extra it does not know as one.
fn copied_by_the_app() -> World {
    let world = World::with_movie();
    let task = CopyUnit {
        unit: unit(MOVIE),
        meta: meta_by_hand(&unit(MOVIE)),
        tracked: rels(&["Film (2001).mkv"]),
        files: Vec::new(),
    };
    world
        .run(|_| {}, |engine| engine.archive_copy(9, &[task]))
        .unwrap();
    world
}

/// The movie with two videos, as `archive` by hand takes them.
fn copied_by_hand() -> World {
    let world = World::with_movie();
    world.archive().unwrap();
    world
}

/// Radarr takes another video, under the same name or another.
fn upgraded(world: &World, name: &str) {
    fs::remove_file(world.library(VIDEO_FILE)).unwrap();
    let path = format!("{MOVIE}/{name}");
    world.put(&path, "a much better video than the one that was there");
}

#[test]
fn a_replaced_video_goes_with_the_copy_once_the_user_says_so() {
    for name in ["Film (2001).mkv", UPGRADE] {
        let world = copied_by_the_app();
        upgraded(&world, name);
        let before = tree(&world.disk(""));
        // Not without saying so, and copying again says what to do.
        let task = discard(&world, MOVIE, &[name], &[]);
        assert_fails(delete(&world, &task, true), ErrorCode::Changed);
        let message = assert_fails(world.archive(), ErrorCode::Conflict);
        assert!(message.contains("discard the copy first"), "{message}");
        assert_eq!(tree(&world.disk("")), before);

        let task = discard(&world, MOVIE, &[name], &["Film (2001).mkv"]);
        let library = tree(&world.library(""));
        delete(&world, &task, true).unwrap();
        assert_disk_is_empty(&world);
        assert_eq!(tree(&world.library("")), library);
        world.archive().unwrap();
        assert_eq!(files(&world.disk("")), files(&world.library("")));
    }
}

#[test]
fn by_hand_the_user_is_told_what_only_the_disk_has_and_what_the_library_has() {
    for make in [copied_by_the_app, copied_by_hand] {
        for name in ["Film (2001).mkv", UPGRADE] {
            let world = make();
            upgraded(&world, name);
            let (lost, videos, differ) = world
                .run(
                    |_| {},
                    |engine| {
                        let plan = engine.plan_delete_by_hand(&unit(MOVIE))?;
                        let names = |found: Vec<&RelPath>| -> Vec<String> {
                            found.iter().map(|p| p.as_str().to_owned()).collect()
                        };
                        let shown = (
                            names(plan.replaced.iter().map(|r| &r.path).collect()),
                            names(plan.videos.iter().map(|f| &f.path).collect()),
                            names(plan.differ.iter().collect()),
                        );
                        engine.delete(plan)?;
                        Ok::<_, Failure>(shown)
                    },
                )
                .unwrap();
            assert_eq!(lost, ["Film (2001).mkv"]);
            assert!(videos.iter().any(|v| v == name), "{videos:?}");
            assert_eq!(differ, Vec::<String>::new());
            assert_disk_is_empty(&world);
        }
    }
}

#[test]
fn a_video_with_no_other_version_stays_on_the_disk() {
    // The movie is gone. The extra that stays is not another version of it.
    let gone = copied_by_the_app();
    fs::remove_file(gone.library(VIDEO_FILE)).unwrap();
    // The movie was upgraded, but the extra of a copy by hand is gone: two videos, one now.
    let fewer = copied_by_hand();
    upgraded(&fewer, UPGRADE);
    fs::remove_file(fewer.library(EXTRA)).unwrap();

    for world in [gone, fewer] {
        let before = tree(&world.disk(""));
        let message = assert_fails(delete_by_hand(&world), ErrorCode::Changed);
        assert!(message.contains("no other version"), "{message}");
        assert_eq!(tree(&world.disk("")), before);
    }
}

#[test]
fn by_hand_an_extra_the_app_does_not_track_blocks_nothing_when_it_changes() {
    let world = copied_by_the_app();
    upgraded(&world, UPGRADE);
    rewrite(&world.library(EXTRA), "another extra", false);
    // Listed with what differs, as before the exception: it is not one of the videos.
    let differ = delete_by_hand(&world).unwrap();
    assert_eq!(differ, ["Extras/making 'of' \"it\".mkv"]);
    assert_disk_is_empty(&world);
}

#[test]
fn a_replaced_video_is_not_lost_while_anything_is_off() {
    type Spoil = fn(&World) -> DeleteUnit;
    const LOST: &str = "Film (2001).mkv";
    let cases: [(&str, Spoil); 8] = [
        ("still has it as it was copied", |world| {
            discard(world, MOVIE, &[LOST], &[LOST])
        }),
        ("not a video of the copy", |world| {
            upgraded(world, UPGRADE);
            discard(world, MOVIE, &[UPGRADE], &[LOST, "Film (2001).es.srt"])
        }),
        ("not a video of the copy", |world| {
            upgraded(world, UPGRADE);
            discard(world, MOVIE, &[UPGRADE], &["another.mkv"])
        }),
        // The app knows no video there.
        ("no other version", |world| {
            upgraded(world, UPGRADE);
            discard(world, MOVIE, &[], &[LOST])
        }),
        ("not confirmed", |world| {
            upgraded(world, UPGRADE);
            let mut task = discard(world, MOVIE, &[UPGRADE], &[LOST]);
            task.files.retain(|f| f.path.as_str() != UPGRADE);
            task
        }),
        // The new video changes after the user saw it.
        ("not confirmed", |world| {
            upgraded(world, UPGRADE);
            let task = discard(world, MOVIE, &[UPGRADE], &[LOST]);
            rewrite(
                &world.library(&format!("{MOVIE}/{UPGRADE}")),
                "other",
                false,
            );
            task
        }),
        // A released copy is the only one, whatever else its manifest says.
        ("already started", |world| {
            upgraded(world, UPGRADE);
            let manifest = world.disk(&format!("{MOVIE}/{MANIFEST}"));
            let text = fs::read_to_string(&manifest).unwrap();
            let released = text.replace("\"verified\"", "\"released\"");
            assert_ne!(text, released);
            fs::write(&manifest, released).unwrap();
            discard(world, MOVIE, &[UPGRADE], &[LOST])
        }),
        // One video is replaced and said so, another is just gone.
        ("as it was archived", |world| {
            upgraded(world, UPGRADE);
            fs::remove_file(world.library(SUBTITLE)).unwrap();
            let mut task = discard(world, MOVIE, &[UPGRADE], &[LOST]);
            task.tracked.extend(rels(&["Film (2001).es.srt"]));
            task
        }),
    ];
    for (expected, spoil) in cases {
        let world = copied_by_the_app();
        let task = spoil(&world);
        let before = tree(&world.disk(""));
        let message = assert_fails(delete(&world, &task, false), ErrorCode::Changed);
        assert!(message.contains(expected), "{expected}: {message}");
        assert_eq!(tree(&world.disk("")), before, "{expected}");
    }
}

#[test]
fn a_new_video_that_changes_after_the_checks_stops_the_deletion() {
    let world = copied_by_the_app();
    upgraded(&world, UPGRADE);
    let new = world.library(&format!("{MOVIE}/{UPGRADE}"));
    let before = tree(&world.disk(""));
    // By hand, the user reads the list between the checks and the deletion.
    let result = world.run(
        |_| {},
        move |engine| {
            let plan = engine.plan_delete_by_hand(&unit(MOVIE))?;
            rewrite(&new, "something else", false);
            engine.delete(plan)
        },
    );
    assert_fails(result, ErrorCode::Changed);
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn deleting_a_copy_with_a_replaced_video_killed_at_any_step_ends_well_when_repeated() {
    cut_everywhere(
        || {
            let world = copied_by_the_app();
            upgraded(&world, UPGRADE);
            let task = discard(&world, MOVIE, &[UPGRADE], &["Film (2001).mkv"]);
            (world, task)
        },
        |engine, task| engine.delete_archive(std::slice::from_ref(task), true),
        assert_disk_is_empty,
    );
}

#[test]
fn a_season_video_goes_only_if_each_of_its_episodes_has_another() {
    // The video of the copy, what the library has instead, and whether it may go.
    let cases: [(&str, &[&str], bool); 18] = [
        ("S01E02.mkv", &["S01E03.mkv"], false),
        ("S01E02.mkv", &["S01E02 1080p.mkv"], true),
        ("S01E02.mkv", &["s01e02.720p-GROUP.mkv"], true),
        ("S01E02.mkv", &["S02E02.mkv"], false),
        ("S01E01E02.mkv", &["S01E01.mkv", "S01E02.mkv"], true),
        ("S01E01-E02.mkv", &["S01E01.mkv", "S01E02.mkv"], true),
        ("S01E01E02.mkv", &["S01E01 1080p.mkv"], false),
        ("S01E01-E03.mkv", &["S01E01.mkv", "S01E03.mkv"], false),
        ("S01E01-S01E03.mkv", &["S01E01.mkv", "S01E03.mkv"], false),
        ("S01E02.mkv", &["S01E01-E03.mkv"], false),
        ("S01E03.mkv", &["S01E01-E03.mkv"], true),
        ("S01E01-02.mkv", &["S01E01.mkv", "S01E02.mkv"], false),
        ("S01E01.mkv", &["S01E01-02.mkv"], false),
        ("S01E01.E02.mkv", &["S01E01 1080p.mkv"], false),
        ("S01E01 S01E02.mkv", &["S01E01 1080p.mkv"], false),
        ("Pilot.mkv", &["S01E01.mkv"], false),
        ("S01E01.mkv", &["Pilot.mkv"], false),
        ("S01E01 - 24 Hours.mkv", &["S01E01.mkv"], true),
    ];
    // By hand, and as the web asks for it, where no size says anything about an episode.
    for ((copied, instead, may_go), by_hand) in cases
        .into_iter()
        .flat_map(|case| [(case, true), (case, false)])
    {
        let world = World::new();
        let old = format!("{SEASON}/Show - {copied}");
        world.put(&old, "the video of the copy");
        world
            .run(|_| {}, |engine| engine.archive_by_hand(&unit(SEASON)))
            .unwrap();
        fs::remove_file(world.library(&old)).unwrap();
        let mut tracked = Vec::new();
        for name in instead {
            let name = format!("Show - {name}");
            world.put(
                &format!("{SEASON}/{name}"),
                "the video that the library has now",
            );
            tracked.push(name);
        }
        let tracked: Vec<&str> = tracked.iter().map(String::as_str).collect();
        let before = tree(&world.disk(""));
        let result = if by_hand {
            world.run(
                |_| {},
                |engine| {
                    let plan = engine.plan_delete_by_hand(&unit(SEASON))?;
                    engine.delete(plan)
                },
            )
        } else {
            let lost = format!("Show - {copied}");
            delete(&world, &discard(&world, SEASON, &tracked, &[&lost]), true)
        };
        let case = format!("{copied} for {instead:?}, by hand: {by_hand}");
        if may_go {
            result.unwrap_or_else(|e| panic!("{case}: {e}"));
            assert!(!world.disk(SEASON).exists(), "{case}");
        } else {
            assert_fails(result, ErrorCode::Changed);
            assert_eq!(tree(&world.disk("")), before, "{case}");
        }
    }
}

#[test]
fn a_new_episode_is_no_other_version_of_the_one_that_went() {
    // e1 and e2 in the copy, e1 and e3 in the library: as many videos, and no other e2.
    let world = World::new();
    let episode = |number: u32| format!("{SEASON}/Show - S01E0{number}.mkv");
    world.put(&episode(1), "the first episode");
    world.put(&episode(2), "the second episode");
    world
        .run(|_| {}, |engine| engine.archive_by_hand(&unit(SEASON)))
        .unwrap();
    fs::remove_file(world.library(&episode(2))).unwrap();
    world.put(&episode(3), "the third episode");
    let before = tree(&world.disk(""));
    let result = world.run(
        |_| {},
        |engine| engine.plan_delete_by_hand(&unit(SEASON)).map(drop),
    );
    let message = assert_fails(result, ErrorCode::Changed);
    assert!(message.contains("S01E02"), "{message}");
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn the_episodes_a_name_tells_of() {
    let held = |name| episodes(name, true).map(|e| e.into_iter().collect::<Vec<_>>());
    let written = |name| episodes(name, false).map(|e| e.into_iter().collect::<Vec<_>>());
    assert_eq!(held("Se7en S00E05.mkv"), Some(vec![(0, 5)]));
    assert_eq!(held("9-1-1 - s2019e101.mkv"), Some(vec![(2019, 101)]));
    assert_eq!(
        held("Show.S01E01-E03.mkv"),
        Some(vec![(1, 1), (1, 2), (1, 3)])
    );
    assert_eq!(written("Show.S01E01-E03.mkv"), Some(vec![(1, 1), (1, 3)]));
    assert_eq!(
        held("Show.S01E01-S01E03.mkv"),
        Some(vec![(1, 1), (1, 2), (1, 3)])
    );
    assert_eq!(held("Show.S01E09-S02E01.mkv"), Some(vec![(1, 9), (2, 1)]));
    for name in [
        "Show.mkv",
        "Show 1x02.mkv",
        "Show - S01E01-02.mkv",
        "S01.mkv",
    ] {
        assert_eq!((held(name), written(name)), (None, None), "{name}");
    }
    // Something that may be one more episode: only what is written counts in the library.
    for name in ["S01E01 - E02.mkv", "S01E01+E02.mkv", "S01E01-E900.mkv"] {
        assert_eq!(held(name), None, "{name}");
        assert!(written(name).is_some(), "{name}");
    }
}

// By hand, a sample or a trailer is no other version.

#[test]
fn by_hand_a_small_new_video_is_no_other_version_of_the_movie() {
    type Make = fn() -> World;
    let copies: [(Make, &str); 2] = [
        (copied_by_the_app, "trailer.mkv"),
        (copied_by_hand, "sample.mkv"),
    ];
    for (make, name) in copies {
        let world = make();
        fs::remove_file(world.library(VIDEO_FILE)).unwrap();
        world.put(&format!("{MOVIE}/{name}"), "a short one");
        let before = tree(&world.disk(""));
        let message = assert_fails(delete_by_hand(&world), ErrorCode::Changed);
        assert!(message.starts_with(&format!("{VIDEO_FILE}: ")), "{message}");
        for size in ["(30 bytes)", "(11 bytes)"] {
            assert!(message.contains(size), "{size}: {message}");
        }
        assert_eq!(tree(&world.disk("")), before, "{name}");
    }
}

#[test]
fn by_hand_a_video_that_stayed_does_not_lend_its_size_to_a_sample() {
    let world = World::with_movie();
    let making = format!("{MOVIE}/making of.mkv");
    world.put(&making, "longer than half of the movie");
    world.archive().unwrap();
    fs::remove_file(world.library(VIDEO_FILE)).unwrap();
    world.put(&format!("{MOVIE}/sample.mkv"), "a short one");
    let before = tree(&world.disk(""));
    let message = assert_fails(delete_by_hand(&world), ErrorCode::Changed);
    assert!(message.contains("(11 bytes)"), "{message}");
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn a_video_that_stayed_is_no_other_version_and_does_not_stop_one() {
    let extra = "Extras/making 'of' \"it\".mkv";
    // The movie was upgraded. The extra, which the copy knows as a video, stayed, and the app
    // says only which one the movie is.
    let world = copied_by_hand();
    upgraded(&world, UPGRADE);
    let task = discard(&world, MOVIE, &[UPGRADE], &["Film (2001).mkv"]);
    delete(&world, &task, true).unwrap();
    assert_disk_is_empty(&world);

    // The movie is gone: the extra that stayed is not another version of it.
    let world = copied_by_hand();
    fs::remove_file(world.library(VIDEO_FILE)).unwrap();
    let before = tree(&world.disk(""));
    let task = discard(&world, MOVIE, &[extra], &["Film (2001).mkv"]);
    let message = assert_fails(delete(&world, &task, true), ErrorCode::Changed);
    assert!(message.contains("no other version"), "{message}");
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn by_hand_a_version_has_to_measure_at_least_half_and_the_app_may_say_less() {
    // The video of the copy is 30 bytes.
    for (content, may_go) in [("fifteen bytes!!", true), ("fourteen bytes", false)] {
        for name in ["Film (2001).mkv", UPGRADE] {
            let world = copied_by_the_app();
            fs::remove_file(world.library(VIDEO_FILE)).unwrap();
            world.put(&format!("{MOVIE}/{name}"), content);
            let before = tree(&world.disk(""));
            if may_go {
                delete_by_hand(&world).unwrap();
            } else {
                assert_fails(delete_by_hand(&world), ErrorCode::Changed);
                assert_eq!(tree(&world.disk("")), before, "{name}");
                let task = discard(&world, MOVIE, &[name], &["Film (2001).mkv"]);
                delete(&world, &task, true).unwrap();
            }
            assert_disk_is_empty(&world);
        }
    }
}

#[test]
fn by_hand_each_video_that_is_lost_is_measured_against_one_of_its_size() {
    // What the library has instead, as names and sizes, and whether the copy may go. By name,
    // the small one comes first on both sides.
    let cases = [
        ([("c.mkv", 6), ("d.mkv", 60)], true),
        ([("c.mkv", 4), ("d.mkv", 100)], false),
        ([("c.mkv", 49), ("d.mkv", 49)], false),
    ];
    for (instead, may_go) in cases {
        let world = World::new();
        let old = [("a.mkv", 10), ("b.mkv", 100)].map(|(name, size)| {
            let path = format!("{MOVIE}/{name}");
            world.put(&path, &"x".repeat(size));
            path
        });
        world.archive().unwrap();
        for path in old {
            fs::remove_file(world.library(&path)).unwrap();
        }
        for (name, size) in instead {
            world.put(&format!("{MOVIE}/{name}"), &"y".repeat(size));
        }
        let before = tree(&world.disk(""));
        if may_go {
            delete_by_hand(&world).unwrap();
            assert_disk_is_empty(&world);
        } else {
            assert_fails(delete_by_hand(&world), ErrorCode::Changed);
            assert_eq!(tree(&world.disk("")), before, "{instead:?}");
        }
    }
}

/// The video of the copy, what the library has instead with their sizes, and whether it may go.
type Sized = (&'static str, &'static [(&'static str, usize)], bool);

#[test]
fn by_hand_a_sample_covers_no_episode() {
    let cases: [Sized; 7] = [
        ("S02E01.mkv", &[("S02E01.sample.mkv", 10)], false),
        (
            "S02E01.mkv",
            &[("S02E01.sample.mkv", 10), ("S02E01 1080p.mkv", 150)],
            true,
        ),
        ("S02E01.mkv", &[("S02E01 720p.mkv", 50)], true),
        ("S02E01.mkv", &[("S02E01 720p.mkv", 49)], false),
        // A double one is half for each: two files of that size, or of half of it.
        (
            "S02E01E02.mkv",
            &[("S02E01.mkv", 50), ("S02E02.mkv", 50)],
            true,
        ),
        (
            "S02E01E02.mkv",
            &[("S02E01.mkv", 25), ("S02E02.mkv", 25)],
            true,
        ),
        (
            "S02E01E02.mkv",
            &[("S02E01.mkv", 25), ("S02E02.mkv", 24)],
            false,
        ),
    ];
    for (copied, instead, may_go) in cases {
        let world = World::new();
        let old = format!("{SEASON}/Show - {copied}");
        world.put(&old, &"x".repeat(100));
        world
            .run(|_| {}, |engine| engine.archive_by_hand(&unit(SEASON)))
            .unwrap();
        fs::remove_file(world.library(&old)).unwrap();
        for (name, size) in instead {
            world.put(&format!("{SEASON}/Show - {name}"), &"y".repeat(*size));
        }
        let before = tree(&world.disk(""));
        let result = world.run(
            |_| {},
            |engine| {
                let plan = engine.plan_delete_by_hand(&unit(SEASON))?;
                engine.delete(plan)
            },
        );
        if may_go {
            result.unwrap_or_else(|e| panic!("{copied} for {instead:?}: {e}"));
            assert!(!world.disk(SEASON).exists(), "{copied} for {instead:?}");
        } else {
            let message = assert_fails(result, ErrorCode::Changed);
            assert!(message.contains("(100 bytes)"), "{message}");
            assert_eq!(tree(&world.disk("")), before, "{copied} for {instead:?}");
        }
    }
}

#[test]
fn a_video_of_an_episode_that_was_already_there_is_no_other_version_of_it() {
    const LOST: &str = "Show - S02E01.mkv";
    const EXTRA_OF_IT: &str = "Show - S02E01.extra.mkv";
    const UPGRADED: &str = "Show - S02E01 1080p.mkv";
    const SAMPLE: &str = "Show - S02E01.sample.mkv";
    // What arrives after the first of two videos of the episode goes, how it is deleted, and
    // whether the copy may go. From the web `tracked` says which videos the app knows.
    type Case = (
        Option<(&'static str, usize)>,
        Option<&'static [&'static str]>,
        Option<&'static str>,
    );
    let refused = Some("no other version of S02E01");
    let cases: [Case; 5] = [
        (None, None, refused),
        (None, Some(&[EXTRA_OF_IT]), refused),
        (Some((UPGRADED, 80)), None, None),
        (Some((UPGRADED, 80)), Some(&[UPGRADED, EXTRA_OF_IT]), None),
        // Nor does it lend its size to a small one that arrives.
        (Some((SAMPLE, 10)), None, Some("(100 bytes)")),
    ];
    for (arrives, tracked, refusal) in cases {
        let world = World::new();
        world.put(&format!("{SEASON}/{LOST}"), &"x".repeat(100));
        world.put(&format!("{SEASON}/{EXTRA_OF_IT}"), &"e".repeat(60));
        world
            .run(|_| {}, |engine| engine.archive_by_hand(&unit(SEASON)))
            .unwrap();
        fs::remove_file(world.library(&format!("{SEASON}/{LOST}"))).unwrap();
        if let Some((name, size)) = arrives {
            world.put(&format!("{SEASON}/{name}"), &"y".repeat(size));
        }
        let before = tree(&world.disk(""));
        let result = match tracked {
            None => world.run(
                |_| {},
                |engine| {
                    let plan = engine.plan_delete_by_hand(&unit(SEASON))?;
                    engine.delete(plan)
                },
            ),
            Some(tracked) => delete(&world, &discard(&world, SEASON, tracked, &[LOST]), true),
        };
        let case = format!("{arrives:?}, tracked: {tracked:?}");
        match refusal {
            None => {
                result.unwrap_or_else(|e| panic!("{case}: {e}"));
                assert!(!world.disk(SEASON).exists(), "{case}");
            }
            Some(why) => {
                let message = assert_fails(result, ErrorCode::Changed);
                assert!(message.contains(why), "{case}: {message}");
                assert_eq!(tree(&world.disk("")), before, "{case}");
            }
        }
    }
}

// What the daemon is told of the work, and how it stops it.

/// Keeps what it is told of the work, and cancels it once `until` bytes are done.
struct Watched {
    until: u64,
    done: Cell<u64>,
    phases: RefCell<Vec<Phase>>,
    deleted: RefCell<Vec<String>>,
}

impl Watched {
    fn cancelled_after(until: u64) -> Self {
        Self {
            until,
            done: Cell::new(0),
            phases: RefCell::default(),
            deleted: RefCell::default(),
        }
    }

    fn never() -> Self {
        Self::cancelled_after(u64::MAX)
    }

    fn stop(&self) -> Result<(), Failure> {
        if self.done.get() < self.until {
            return Ok(());
        }
        Err(Failure::new(ErrorCode::Cancelled, "made up"))
    }

    /// The bytes since the last time, which start over.
    fn counted(&self) -> u64 {
        self.done.replace(0)
    }
}

impl Watch for Watched {
    fn next(&self, phase: Phase, _: &str) -> Result<(), Failure> {
        self.stop()?;
        self.phase(phase);
        Ok(())
    }

    fn phase(&self, phase: Phase) {
        self.phases.borrow_mut().push(phase);
    }

    fn deleting(&self, path: &str) {
        self.deleted.borrow_mut().push(path.to_owned());
    }

    fn moved(&self, bytes: u64) -> Result<(), Failure> {
        self.done.set(self.done.get() + bytes);
        self.stop()
    }
}

/// The bytes of the movie.
const MOVIE_BYTES: u64 = 45;

/// What the web asks to copy of the movie.
fn copy_task(world: &World) -> CopyUnit {
    let listed = world.run(
        |_| {},
        |engine| inspect(engine.library, &[UnitRef { unit: unit(MOVIE) }]).unwrap(),
    );
    CopyUnit {
        unit: unit(MOVIE),
        meta: meta_by_hand(&unit(MOVIE)),
        tracked: vec![rel("Film (2001).mkv").unwrap()],
        files: listed[0].files.clone(),
    }
}

fn copy_watched(world: &World, task: &CopyUnit, watch: &Watched) -> Result<(), Failure> {
    let units = std::slice::from_ref(task);
    world
        .run_watched(watch, |_| {}, |engine| engine.archive_copy(9, units))
        .map(drop)
}

fn assert_no_temporary(dir: &Path) {
    let found = tree(dir);
    assert!(!found.keys().any(|name| name.contains(".tmp")), "{found:?}");
}

#[test]
fn a_cancelled_copy_leaves_nothing_on_the_disk() {
    // In the middle of each of the files, and at the very last byte.
    for until in [1, 6, 20, MOVIE_BYTES] {
        let world = World::with_movie();
        let before = tree(&world.library(""));
        let task = copy_task(&world);
        let result = copy_watched(&world, &task, &Watched::cancelled_after(until));
        assert_fails(result, ErrorCode::Cancelled);
        assert_disk_is_empty(&world);
        assert_eq!(tree(&world.library("")), before);
        copy_watched(&world, &task, &Watched::never()).unwrap();
        assert_archived(&world);
    }
}

#[test]
fn a_cancelled_second_copy_leaves_the_first_as_it_was() {
    let world = World::with_movie();
    world.archive().unwrap();
    let before = tree(&world.disk(""));
    world.put(&format!("{MOVIE}/new.srt"), "one more subtitle");
    let task = copy_task(&world);
    // Past what is kept from the first copy, inside the new file.
    let watch = Watched::cancelled_after(MOVIE_BYTES + 6);
    assert_fails(copy_watched(&world, &task, &watch), ErrorCode::Cancelled);
    assert_eq!(tree(&world.disk("")), before);
}

#[test]
fn a_cancelled_restore_leaves_no_temporary_in_the_library() {
    for until in [1, 6, 20] {
        let world = released();
        let watch = Watched::cancelled_after(until);
        let result = world.run_watched(&watch, |_| {}, |engine| engine.restore(5, &unit(MOVIE)));
        assert_fails(result, ErrorCode::Cancelled);
        assert_no_temporary(&world.library(""));
        // What has its name already is as it was.
        let original = files(&World::with_movie().library(""));
        for (name, file) in files(&world.library("")) {
            assert_eq!(original.get(&name), Some(&file), "{name}");
        }
        restore(&world).unwrap();
        assert_back(&world);
    }
}

#[test]
fn nothing_stops_a_deletion() {
    // It would stop anything that asked.
    let watch = Watched::cancelled_after(0);
    let (world, task) = released_by_the_app();
    let units = std::slice::from_ref(&task);
    let left = world.run_watched(&watch, |_| {}, |engine| engine.clean_source(3, units));
    assert!(left.unwrap().is_empty());
    assert_eq!(watch.deleted.take(), [SUBTITLE, NOTES]);

    let (world, task) = restored();
    let units = std::slice::from_ref(&task);
    world
        .run_watched(&watch, |_| {}, |engine| engine.delete_archive(units, false))
        .unwrap();
    assert_disk_is_empty(&world);
    assert_eq!(watch.deleted.take().len(), MOVIE_FILES.len());
}

#[test]
fn every_byte_of_a_task_is_counted_once() {
    let watch = Watched::never();
    let world = World::with_movie();
    let task = copy_task(&world);
    // Cut after the first block and continued: what was there already counts too.
    let units = std::slice::from_ref(&task);
    assert!(killed_on(&world, "block", |engine| engine.archive_copy(9, units)));
    copy_watched(&world, &task, &watch).unwrap();
    assert_eq!(watch.counted(), MOVIE_BYTES);
    let phases = watch.phases.take();
    for phase in [Phase::Listing, Phase::Copying, Phase::Verifying] {
        assert!(phases.contains(&phase), "{phase:?} in {phases:?}");
    }
    // Nothing to send again.
    copy_watched(&world, &task, &watch).unwrap();
    assert_eq!(watch.counted(), MOVIE_BYTES);

    let source = SourceUnit {
        unit: unit(MOVIE),
        files: clean_task(&world, MOVIE).files,
    };
    let units = std::slice::from_ref(&source);
    world
        .run_watched(
            &watch,
            |_| {},
            |engine| engine.recheck_source(units, true, false),
        )
        .unwrap();
    assert_eq!(watch.counted(), MOVIE_BYTES);

    let world = released();
    world
        .run_watched(&watch, |_| {}, |engine| engine.restore(5, &unit(MOVIE)))
        .unwrap();
    assert_eq!(watch.counted(), MOVIE_BYTES);

    let (world, task) = restored();
    let units = std::slice::from_ref(&task);
    world
        .run_watched(&watch, |_| {}, |engine| engine.delete_archive(units, true))
        .unwrap();
    assert_eq!(watch.counted(), MOVIE_BYTES);
}

#[test]
fn a_cancelled_restore_deletes_only_temporaries() {
    let world = released();
    // Not of the copy, and already in the folder.
    let other = format!("{MOVIE}/poster.jpg");
    world.put(&other, "not of the copy");
    // In the middle of the second file: the first has its name already.
    let watch = Watched::cancelled_after(6);
    let result = world.run_watched(&watch, |_| {}, |engine| engine.restore(5, &unit(MOVIE)));
    assert_fails(result, ErrorCode::Cancelled);
    assert_no_temporary(&world.library(""));
    assert!(world.library(&other).exists());
    assert!(world.library(EXTRA).exists());
}

/// Cancels once the `nth` copied file starts being verified, and not before.
struct CancelledVerifying {
    nth: usize,
    verified: Cell<usize>,
}

impl CancelledVerifying {
    fn stop(&self) -> Result<(), Failure> {
        if self.verified.get() < self.nth {
            return Ok(());
        }
        Err(Failure::new(ErrorCode::Cancelled, "made up"))
    }
}

impl Watch for CancelledVerifying {
    fn next(&self, _: Phase, _: &str) -> Result<(), Failure> {
        self.stop()
    }

    fn phase(&self, phase: Phase) {
        let verifying = usize::from(phase == Phase::Verifying);
        self.verified.set(self.verified.get() + verifying);
    }

    fn moved(&self, _: u64) -> Result<(), Failure> {
        self.stop()
    }
}

#[test]
fn a_copy_cancelled_while_its_last_file_is_verified_leaves_nothing() {
    let world = World::with_movie();
    let task = copy_task(&world);
    let watch = CancelledVerifying {
        nth: MOVIE_FILES.len(),
        verified: Cell::new(0),
    };
    let units = std::slice::from_ref(&task);
    let result = world.run_watched(&watch, |_| {}, |engine| engine.archive_copy(9, units));
    assert_fails(result, ErrorCode::Cancelled);
    assert_disk_is_empty(&world);
}

// What was checked before a wait is not good after it.

/// Does something each time a file or a unit is next, as whoever changes things during a wait.
struct Meddled<F: Fn(Phase, &str)>(F);

impl<F: Fn(Phase, &str)> Watch for Meddled<F> {
    fn next(&self, phase: Phase, path: &str) -> Result<(), Failure> {
        (self.0)(phase, path);
        Ok(())
    }
}

/// The movie and a season, copied and with their originals still there, as a recheck gets them.
fn rechecked_units(world: &World, paths: &[&str]) -> Vec<SourceUnit> {
    world.put(&format!("{SEASON}/Show - S01E01.mkv"), "first episode");
    paths
        .iter()
        .map(|path| {
            let task = clean_task(world, path);
            SourceUnit {
                unit: task.unit,
                files: task.files,
            }
        })
        .collect()
}

fn recheck_watched(
    world: &World,
    watch: &dyn Watch,
    units: &[SourceUnit],
    rehash: bool,
) -> Result<(), Failure> {
    world
        .run_watched(
            watch,
            |_| {},
            |engine| engine.recheck_source(units, rehash, false),
        )
        .map(drop)
}

/// The same size as the video had, under the same name.
const OTHER_VIDEO: &str = "another video, of thirty bytes";

#[test]
fn a_video_replaced_while_a_recheck_reads_the_copy_is_noticed() {
    let world = World::with_movie();
    let units = rechecked_units(&world, &[MOVIE]);
    recheck_watched(&world, &Unwatched, &units, true).unwrap();
    let video = world.library(VIDEO_FILE);
    let watch = Meddled(|phase, _: &str| {
        if phase == Phase::Verifying {
            rewrite(&video, OTHER_VIDEO, false);
        }
    });
    let message = assert_fails(
        recheck_watched(&world, &watch, &units, true),
        ErrorCode::Changed,
    );
    assert!(message.contains("Film (2001).mkv"), "{message}");
}

#[test]
fn a_video_replaced_while_a_recheck_waits_for_the_next_unit_is_noticed() {
    let world = World::with_movie();
    let units = rechecked_units(&world, &[MOVIE, SEASON]);
    recheck_watched(&world, &Unwatched, &units, false).unwrap();
    let video = world.library(VIDEO_FILE);
    let watch = Meddled(|_, path: &str| {
        if path == SEASON {
            rewrite(&video, OTHER_VIDEO, false);
        }
    });
    assert_fails(
        recheck_watched(&world, &watch, &units, false),
        ErrorCode::Changed,
    );
}

// The last pass has the rules of `release_started` of the first one. Before any deletion, a
// file that arrived is a change.
#[test]
fn an_upgrade_that_arrives_while_a_recheck_reads_the_copy_is_noticed() {
    let world = World::with_movie();
    let units = rechecked_units(&world, &[MOVIE]);
    let video = world.library(VIDEO_FILE);
    let upgrade = world.library(&format!("{MOVIE}/Film (2001) 2160p.mkv"));
    let watch = Meddled(|phase, _: &str| {
        if phase == Phase::Verifying && video.exists() {
            fs::remove_file(&video).unwrap();
            fs::write(&upgrade, "a better video").unwrap();
        }
    });
    let message = assert_fails(
        recheck_watched(&world, &watch, &units, true),
        ErrorCode::Changed,
    );
    assert!(message.contains("2160p"), "{message}");
}

#[test]
fn a_copy_that_goes_while_a_recheck_waits_is_noticed() {
    let world = World::with_movie();
    let units = rechecked_units(&world, &[MOVIE, SEASON]);
    let copy = world.disk(VIDEO_FILE);
    let watch = Meddled(|_, path: &str| {
        if path == SEASON {
            fs::remove_file(&copy).unwrap();
        }
    });
    let message = assert_fails(
        recheck_watched(&world, &watch, &units, false),
        ErrorCode::Changed,
    );
    assert!(message.contains("the copy is missing"), "{message}");
}
