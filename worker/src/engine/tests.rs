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
const MOVIE_FILES: [(&str, &str); 4] = [
    (VIDEO_FILE, "thirty bytes of a short video."),
    (SUBTITLE, "a subtitle"),
    ("movies/Film (2001)/Extras/making 'of' \"it\".mkv", "extra"),
    ("movies/Film (2001)/notes ñ.nfo", ""),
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
        let disk = Disk::open(&self.disk(""), &self.id).unwrap();
        let mut library = library::in_process(&self.library(""));
        let settings = Settings {
            disk_reserve: 0,
            bandwidth: 0,
            block: 4,
        };
        let mut engine = Engine::new(&disk, &mut library, settings);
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
        ("another size", |w, _| {
            rewrite(&w.library(SUBTITLE), "a longer subtitle", true);
        }),
        ("another date", |w, _| date(&w.library(SUBTITLE), 1)),
        ("another inode", |w, _| replace(&w.library(SUBTITLE))),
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
        world.run(|_| {}, |engine| engine.recheck_source(units, rehash))
    };
    recheck(false).unwrap();
    recheck(true).unwrap();

    // A file of more in the original counts too.
    world.put("movies/Film (2001)/late.srt", "late");
    assert_fails(recheck(false), ErrorCode::Changed);
    fs::remove_file(world.library("movies/Film (2001)/late.srt")).unwrap();

    // A bad block on the disk: only reading it again shows it.
    rewrite(&world.disk(SUBTITLE), "a subtitlE", true);
    recheck(false).unwrap();
    assert_fails(recheck(true), ErrorCode::Changed);
    rewrite(&world.disk(SUBTITLE), "a subtitle", true);

    let before = tree(&world.library(""));
    fs::remove_file(world.library(SUBTITLE)).unwrap();
    assert_fails(recheck(false), ErrorCode::Changed);
    assert_eq!(tree(&world.library("")).len(), before.len() - 1);
    assert_eq!(world.manifest().status, ManifestStatus::Verified);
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
