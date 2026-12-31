//! The engine: what copies, verifies and deletes. It is given the disk and the agent;
//! the commands and, later, the daemon say what to do with them.
//!
//! Whatever deletes checks everything first, every unit of the task, and deletes nothing if any
//! check fails.

use std::cmp::Reverse;
use std::collections::BTreeSet;
use std::fs::{File, Metadata, Permissions};
use std::os::unix::fs::{FileExt, PermissionsExt};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use sha2::{Digest, Sha256};

use crate::archive::{Disk, FILE_MODE, MANIFEST, utc_now};
use crate::config::Config;
use crate::fsroot::{Failure, Renamed, mtime_ns, set_modified, system_time};
use crate::hash::hex;
use crate::host::Uptime;
use crate::library::Library;
use crate::protocol::agent::{MAX_BODY, is_temp_name};
use crate::protocol::manifest::{
    Ids, Manifest, ManifestFile, ManifestStatus, Monitoring, SchemaVersion, UnitKind,
};
use crate::protocol::web::{
    CleanUnit, CopyUnit, DeleteUnit, ErrorCode, FileInfo, Phase, SourceUnit, UnitFiles, UnitMeta,
    UnitRef,
};
use crate::protocol::{RelPath, UnitPath};
use crate::watch::{Unwatched, Watch};

/// What [`Engine::clean`] is going to do, once everything has been checked.
pub struct CleanPlan {
    unit: UnitPath,
    /// To delete from the library, as they were seen there.
    pub delete: Vec<FileInfo>,
    /// In the unit and not on the list: they stay. Relative to the unit.
    pub stay: Vec<RelPath>,
    manifest: Manifest,
}

/// What [`Engine::delete`] is going to do, once everything has been checked.
pub struct DeletePlan {
    unit: UnitPath,
    /// The files to delete from the disk. None if the copy is already gone.
    pub delete: Vec<ManifestFile>,
    /// Files of the copy that the library does not have under their name: only the disk has them.
    pub missing: Vec<RelPath>,
    /// Files of the copy that the library has, but not as they were copied. Neither these nor
    /// the missing ones stop the deletion of a released copy: they go with it.
    pub differ: Vec<RelPath>,
    /// Videos of the copy that the user accepts to lose: only the disk has this version.
    pub replaced: Vec<ManifestFile>,
    /// The videos the library has now, if any of the copy is to be lost.
    pub videos: Vec<FileInfo>,
    manifest: Option<Manifest>,
    /// The files of the library that the checks looked at, as they were then.
    seen: Vec<FileInfo>,
}

impl DeletePlan {
    /// There is no manifest: at most some empty folders are left.
    pub fn is_done(&self) -> bool {
        self.manifest.is_none()
    }
}

/// What an earlier copy of a unit leaves for the next one.
#[derive(Default)]
struct Earlier {
    /// Records of files the library no longer has: they stay in the copy.
    gone: Vec<ManifestFile>,
    /// Records of files that are not videos: another content under their name replaces them.
    replaceable: Vec<ManifestFile>,
}

/// What a copy does with one file of the library.
enum Action {
    /// The disk has it under its name already, with this SHA-256.
    Keep(String),
    /// It is copied, with a record in place of the file under its name, which that describes.
    Copy(Option<ManifestFile>),
}

/// What `archive` by hand takes for a video, in lower or upper case.
const VIDEO: &[&str] = &[
    "3gp", "asf", "avi", "divx", "dvr-ms", "f4v", "flv", "img", "iso", "m2ts", "m2v", "m4v",
    "mk3d", "mkv", "mov", "mp4", "mpeg", "mpg", "mts", "nrg", "nsv", "ogm", "ogv", "qt", "rm",
    "rmvb", "strm", "ts", "vob", "webm", "wmv", "wtv", "xvid",
];

pub struct Settings {
    /// Bytes to leave free on the disk.
    pub disk_reserve: u64,
    /// Bytes to leave free in the library.
    pub library_reserve: u64,
    /// Bytes a second, 0 for no limit.
    pub bandwidth: u64,
    /// How much is moved at a time.
    pub block: usize,
}

impl Settings {
    pub fn new(config: &Config) -> Self {
        Self {
            disk_reserve: config.archive.min_free_gib.saturating_mul(1 << 30),
            library_reserve: config.library_limits.min_free_gib.saturating_mul(1 << 30),
            bandwidth: config.library.bandwidth_mib_s.saturating_mul(1 << 20),
            block: MAX_BODY,
        }
    }
}

pub struct Engine<'a> {
    disk: &'a Disk,
    library: &'a mut Library,
    settings: Settings,
    watch: &'a dyn Watch,
    /// Where the tests stop the engine, or change things under its feet.
    #[cfg(test)]
    hook: Box<dyn FnMut(&'static str)>,
}

impl<'a> Engine<'a> {
    pub fn new(disk: &'a Disk, library: &'a mut Library, settings: Settings) -> Self {
        Self {
            disk,
            library,
            settings,
            watch: &Unwatched,
            #[cfg(test)]
            hook: Box::new(|_| {}),
        }
    }

    /// Who is told of the work and can stop it: the daemon.
    pub fn watched_by(mut self, watch: &'a dyn Watch) -> Self {
        self.watch = watch;
        self
    }

    #[cfg(not(test))]
    fn step(&mut self, _: &'static str) {}

    #[cfg(test)]
    fn step(&mut self, name: &'static str) {
        (self.hook)(name);
    }

    /// The web's `archive_copy`. The files of each unit come back with their SHA-256.
    pub fn archive_copy(
        &mut self,
        job: u64,
        units: &[CopyUnit],
    ) -> Result<Vec<UnitFiles>, Failure> {
        let mut done = Vec::new();
        for unit in units {
            let tracked = |path: &RelPath| unit.tracked.contains(path);
            let files = self.archive(job, &unit.unit, &unit.meta, &tracked, &unit.files)?;
            done.push(UnitFiles {
                unit: unit.unit.clone(),
                files,
            });
        }
        Ok(done)
    }

    /// Without the web: the videos are told apart by their extension, and nothing is
    /// known of the title.
    pub fn archive_by_hand(&mut self, unit: &UnitPath) -> Result<Vec<FileInfo>, Failure> {
        let tracked = |path: &RelPath| is_video(path.as_str());
        self.archive(0, unit, &meta_by_hand(unit), &tracked, &[])
    }

    /// Copies one unit and writes its `verified` manifest. It deletes nothing of the user's.
    ///
    /// `known` is the listing the task was made with: a temporary is continued only for a file
    /// that is still as it was then. By hand there is none, and what the temporary holds is
    /// checked like the rest.
    fn archive(
        &mut self,
        job: u64,
        unit: &UnitPath,
        meta: &UnitMeta,
        tracked: &dyn Fn(&RelPath) -> bool,
        known: &[FileInfo],
    ) -> Result<Vec<FileInfo>, Failure> {
        require_unit(unit)?;
        let result = self.copy_unit(job, unit, meta, tracked, known);
        if was_cancelled(&result) {
            self.discard_copy(unit);
        }
        self.blame_disk(result)
    }

    /// Takes from the disk the temporaries of a copy that was cancelled. No file of it had
    /// its name yet. A disk that is gone keeps them until the unit is copied or discarded.
    fn discard_copy(&self, unit: &UnitPath) {
        let discarded = self
            .disk
            .check()
            .and_then(|()| self.disk.remove_temporaries(unit.as_str(), &[]))
            .and_then(|()| self.disk.prune(unit));
        if let Err(e) = discarded {
            eprintln!(
                "cannot remove the temporaries of {}: {e}",
                shown(unit.as_str())
            );
        }
    }

    fn copy_unit(
        &mut self,
        job: u64,
        unit: &UnitPath,
        meta: &UnitMeta,
        tracked: &dyn Fn(&RelPath) -> bool,
        known: &[FileInfo],
    ) -> Result<Vec<FileInfo>, Failure> {
        self.disk.check()?;
        let previous = self.disk.manifest(unit)?;
        match &previous {
            Some(m) if m.status == ManifestStatus::Released => {
                return Err(conflict(format!(
                    "{} is already archived: bring it back first",
                    unit.as_str()
                )));
            }
            // The copy may hold the only one of a file that the cleaning deleted.
            Some(m) if m.release_started => {
                return Err(conflict(format!(
                    "the deletion of the original of {} already started: finish it with \
                     clean-source, or bring what is missing back with restore and discard the copy",
                    unit.as_str()
                )));
            }
            _ => {}
        }
        self.step("checked");

        self.watch.next(Phase::Listing, unit.as_str())?;
        let files = library_files(self.library, unit)?;
        if files.is_empty() {
            let message = format!("there is nothing to archive in {}", unit.as_str());
            return Err(changed(message));
        }
        if files.iter().any(|f| name_of(f.path.as_str()) == MANIFEST) {
            return Err(unsupported(format!(
                "the unit holds a file named {MANIFEST}, which is taken by the manifest"
            )));
        }
        // Before anything is copied.
        let earlier = match &previous {
            Some(previous) => self.earlier(previous, &files, tracked)?,
            None => Earlier::default(),
        };

        // Each file with its path, the same on both sides, its temporary, and whether what the
        // temporary holds may be kept.
        let planned: Vec<(&FileInfo, String, String, bool)> = files
            .iter()
            .map(|file| {
                let path = format!("{}/{}", unit.as_str(), file.path.as_str());
                let temp = temporary(job, &path);
                let resume = known.is_empty() || known.iter().any(|k| same_file(k, file));
                (file, path, temp, resume)
            })
            .collect();
        self.disk.mkdir(unit.as_str())?;
        let keep: Vec<String> = planned.iter().map(|p| p.2.clone()).collect();
        self.disk.remove_temporaries(unit.as_str(), &keep)?;
        self.step("prepared");

        let mut actions = Vec::new();
        let mut missing = 0_u64;
        for (file, path, temp, resume) in &planned {
            let replaceable = earlier.replaceable.iter().find(|r| r.path == file.path);
            // Something under its name is read on both sides.
            if self.disk.metadata(path)?.is_some() {
                self.watch.next(Phase::Verifying, path)?;
            }
            let action = self
                .action(path, file, replaceable)
                .map_err(|e| e.at(path))?;
            if let Action::Copy(_) = action {
                // Whole, also in place of another: that one stays until all are copied.
                let rest = self.not_in_temporary(temp, file.size, *resume)?;
                missing = missing.saturating_add(rest);
            }
            actions.push(action);
        }
        let free = self.disk.free_bytes()?;
        require_space("the disk", free, missing, self.settings.disk_reserve)?;

        // Every file is copied and verified under a temporary name first.
        let mut copied = Vec::new();
        let mut records = earlier.gone;
        for ((file, path, temp, resume), action) in planned.iter().zip(&actions) {
            self.disk.check()?;
            let sha256 = match action {
                Action::Keep(sha256) => {
                    self.disk.remove_file(temp)?;
                    self.watch.moved(file.size)?;
                    sha256.clone()
                }
                Action::Copy(_) => {
                    self.watch.next(Phase::Copying, path)?;
                    eprintln!("copying {} ({})", shown(path), gb(file.size));
                    self.stage(unit, path, temp, file, *resume)
                        .map_err(|e| e.at(path))?
                }
            };
            records.push(ManifestFile {
                path: file.path.clone(),
                size: file.size,
                mtime_ns: file.mtime_ns.clone(),
                sha256: sha256.clone(),
                tracked: tracked(&file.path),
            });
            copied.push(FileInfo {
                sha256: Some(sha256),
                ..(*file).clone()
            });
        }
        self.step("copied");

        self.watch.phase(Phase::Listing);
        if !same_files(&library_files(self.library, unit)?, &files) {
            return Err(changed("the unit changed while it was being copied"));
        }
        // Verifying the last file may have taken long: a cancel heard meanwhile stops here.
        self.watch.moved(0)?;
        // Only now, with all of them verified, does any file take its name: a copy that is cut
        // or given up before this leaves temporaries alone, which the next one makes again.
        for ((file, path, temp, _), action) in planned.iter().zip(&actions) {
            self.disk.check()?;
            self.name(path, temp, file, action)
                .map_err(|e| e.at(path))?;
        }
        records.sort_by(|a, b| a.path.as_str().cmp(b.path.as_str()));
        let manifest = Manifest {
            schema: SchemaVersion::CURRENT,
            status: ManifestStatus::Verified,
            release_started: false,
            unit: unit.clone(),
            kind: meta.kind,
            title: meta.title.clone(),
            year: meta.year,
            season: meta.season,
            ids: meta.ids.clone(),
            archived_at: utc_now(),
            files: records,
            monitoring: None,
        };
        self.disk.check()?;
        let temp = temporary(job, &format!("{}/{MANIFEST}", unit.as_str()));
        self.disk
            .write_manifest(&manifest, &temp, previous.is_some())?;
        self.step("recorded");
        Ok(copied)
    }

    /// What an earlier copy asks of the next one. Its videos are still in the library
    /// as they were. A file that is no longer there is never deleted from the copy.
    fn earlier(
        &mut self,
        previous: &Manifest,
        files: &[FileInfo],
        tracked: &dyn Fn(&RelPath) -> bool,
    ) -> Result<Earlier, Failure> {
        let is_video = |record: &ManifestFile| record.tracked || tracked(&record.path);
        // With no known video, every file counts as one.
        let any_video = previous.files.iter().any(is_video);
        let mut earlier = Earlier::default();
        for record in &previous.files {
            let path = format!("{}/{}", previous.unit.as_str(), record.path.as_str());
            let video = !any_video || is_video(record);
            match files.iter().find(|f| f.path == record.path) {
                Some(now) if video => {
                    // Another size is enough; with another date only, the content tells.
                    if now.size != record.size
                        || (now.mtime_ns != record.mtime_ns
                            && self.library.hash(&rel(&path)?)? != record.sha256)
                    {
                        let other = "the copy has another video under this name than the library: to \
                                 archive what the library has now, discard the copy first";
                        return Err(conflict(other).at(&path));
                    }
                }
                Some(_) => earlier.replaceable.push(record.clone()),
                None if video => {
                    return Err(conflict(format!(
                        "the copy has the video {} and the library no longer does: to archive \
                         what the library has now, discard the copy first",
                        record.path.as_str()
                    )));
                }
                // It goes on in the new manifest as it was.
                None => {
                    let there = self.disk.metadata(&path)?;
                    if !there.is_some_and(|m| matches_record(&m, record)) {
                        let why = "the library no longer has it, and the disk does not have it \
                                   as it was copied";
                        return Err(conflict(why).at(&path));
                    }
                    earlier.gone.push(record.clone());
                }
            }
        }
        Ok(earlier)
    }

    /// What to do with a file of the library whose name may be taken on the disk: the same content
    /// is used as it is. `replaceable` is its record, if an earlier copy has it and it is
    /// not a video: with another content, it is copied over what is still as recorded.
    fn action(
        &mut self,
        path: &str,
        file: &FileInfo,
        replaceable: Option<&ManifestFile>,
    ) -> Result<Action, Failure> {
        if self.disk.metadata(path)?.is_none() {
            return Ok(Action::Copy(None));
        }
        let taken = match self.same_content(&rel(path)?, path, file.size) {
            Ok(sha256) => return Ok(Action::Keep(sha256)),
            Err(e) if e.code == ErrorCode::Conflict => e,
            Err(e) => return Err(e),
        };
        let there = self.disk.metadata(path)?;
        match replaceable {
            Some(old) if there.is_some_and(|m| matches_record(&m, old)) => {
                Ok(Action::Copy(Some(old.clone())))
            }
            _ => Err(taken),
        }
    }

    /// Bytes of a file to be copied that its temporary does not hold.
    fn not_in_temporary(&self, temp: &str, size: u64, resume: bool) -> Result<u64, Failure> {
        let kept = match self.disk.metadata(temp)? {
            Some(m) if resume && m.is_file() && m.len() <= size => m.len(),
            _ => 0,
        };
        Ok(size - kept)
    }

    /// Copies one file from the library to a temporary next to its place on
    /// the disk, verified and with the permissions and the date it will have.
    fn stage(
        &mut self,
        unit: &UnitPath,
        path: &str,
        temp: &str,
        file: &FileInfo,
        resume: bool,
    ) -> Result<String, Failure> {
        let source = rel(path)?;
        let modified = system_time(&file.mtime_ns)?;
        if let Some((folder, _)) = path.rsplit_once('/') {
            self.disk.mkdir(folder)?;
        }

        let mut resume = resume;
        let mut retried = false;
        let sha256 = loop {
            self.watch.phase(Phase::Copying);
            let received = self.download(&source, temp, file.size, resume)?;
            self.step("received");
            self.watch.phase(Phase::Verifying);
            let there = self.library.hash(&source)?;
            let here = self.disk.hash(temp)?;
            if received == there && received == here {
                break received;
            }
            self.disk.remove_file(temp)?;
            // A copy that does not match may be of a file that is no longer the listed one.
            let now = library_files(self.library, unit)?;
            if !now.iter().any(|f| same_file(f, file)) {
                return Err(changed("it changed while it was being copied"));
            }
            if retried {
                return Err(Failure::new(
                    ErrorCode::HashMismatch,
                    "the copy does not match the original, twice",
                ));
            }
            (resume, retried) = (false, true);
        };
        self.step("verified");

        self.disk.check()?;
        let temporary = self.disk.temporary(temp)?;
        temporary.set_permissions(Permissions::from_mode(FILE_MODE))?;
        set_modified(&temporary, modified)?;
        temporary.sync_all()?;
        self.step("dated");
        Ok(sha256)
    }

    /// Gives a verified file its name. One that was already there takes the
    /// date of the original.
    fn name(
        &mut self,
        path: &str,
        temp: &str,
        file: &FileInfo,
        action: &Action,
    ) -> Result<(), Failure> {
        let modified = system_time(&file.mtime_ns)?;
        if let Action::Copy(old) = action {
            // The one it replaces goes only now, and only if it is still the recorded one.
            if let Some(old) = old
                && self
                    .disk
                    .metadata(path)?
                    .is_some_and(|m| matches_record(&m, old))
            {
                self.disk.remove_file(path)?;
                self.step("removed old");
            }
            if self.disk.rename_noreplace(temp, path)? == Renamed::Done {
                self.step("renamed");
                return Ok(());
            }
            // Something is there: it showed up while the files were being copied.
            self.same_content(&rel(path)?, path, file.size)?;
            self.disk.remove_file(temp)?;
        }
        self.date(path, modified)?;
        self.step("renamed");
        Ok(())
    }

    /// Reads a file of the library into a temporary of the disk and returns the SHA-256 of what
    /// it received. With `resume`, what the temporary already holds is kept.
    fn download(
        &mut self,
        source: &RelPath,
        temp: &str,
        size: u64,
        resume: bool,
    ) -> Result<String, Failure> {
        let file = self.disk.temporary(temp)?;
        let mut hash = Sha256::new();
        let mut done = 0;
        let kept = file.metadata()?.len();
        if resume && kept <= size {
            let mut block = vec![0; self.settings.block];
            while done < kept {
                let len = file.read_at(&mut block, done)?;
                if len == 0 {
                    break;
                }
                hash.update(&block[..len]);
                done += len as u64;
            }
        }
        file.set_len(done)?;
        self.watch.moved(done)?;

        let (from, started) = (done, Instant::now());
        while done < size {
            self.disk.check()?;
            let rest = usize::try_from(size - done).unwrap_or(usize::MAX);
            let block = self
                .library
                .read(source, done, rest.min(self.settings.block))?;
            if block.is_empty() {
                return Err(changed("it got shorter while it was being read"));
            }
            file.write_all_at(block, done)?;
            hash.update(block);
            let len = block.len() as u64;
            done += len;
            self.step("block");
            self.watch.moved(len)?;
            thread::sleep(pause(
                done - from,
                started.elapsed(),
                self.settings.bandwidth,
            ));
        }
        Ok(hex(&hash.finalize()))
    }

    /// Something already has the name of the copy. With the same content it is used; with
    /// anything else it stays as it is.
    fn same_content(&mut self, source: &RelPath, path: &str, size: u64) -> Result<String, Failure> {
        let taken = || conflict("something else is already on the disk under this name");
        let there = self.disk.metadata(path)?.ok_or_else(taken)?;
        if !there.is_file() || there.len() != size {
            return Err(taken());
        }
        let sha256 = self.disk.hash(path)?;
        if sha256 != self.library.hash(source)? {
            return Err(taken());
        }
        Ok(sha256)
    }

    /// Gives a file of the disk the date of the original, and its folder the time to hold it.
    fn date(&mut self, path: &str, modified: SystemTime) -> Result<(), Failure> {
        let there = self.disk.metadata(path)?;
        let there = there.ok_or_else(|| changed("it is gone from the disk"))?;
        if there.modified()? != modified {
            let file = self.disk.open_file(path)?;
            set_modified(&file, modified)?;
            file.sync_all()?;
        }
        // It may come from an attempt that died before the folder reached the disk.
        self.disk.sync_parent(path)?;
        Ok(())
    }

    /// Whether originals and copies are still as they were copied, before the originals are
    /// deleted. With `rehash`, the copies are read again. With `release_started`,
    /// some of the originals may be gone already. Deletes nothing.
    ///
    /// Returns when the last look at the originals began: what it says of them is no newer
    /// than that.
    pub fn recheck_source(
        &mut self,
        units: &[SourceUnit],
        rehash: bool,
        release_started: bool,
    ) -> Result<Uptime, Failure> {
        for unit in units {
            let result = self.recheck_unit(unit, rehash, release_started);
            self.blame_disk(result)?;
        }
        // What was checked before a wait is not good after it: a file or the machine may
        // have kept this waiting. All is looked at once more, waiting for nothing.
        let looked = Uptime::now();
        self.watch.phase(Phase::Listing);
        for unit in units {
            let result = self.compare_source(unit, release_started);
            self.blame_disk(result)?;
        }
        Ok(looked)
    }

    fn recheck_unit(
        &mut self,
        source: &SourceUnit,
        rehash: bool,
        release_started: bool,
    ) -> Result<(), Failure> {
        let unit = &source.unit;
        require_unit(unit)?;
        self.disk.check()?;
        self.watch.next(Phase::Listing, unit.as_str())?;
        let records = self.compare_source(source, release_started)?;
        if rehash {
            for record in records {
                self.disk.check()?;
                let path = format!("{}/{}", unit.as_str(), record.path.as_str());
                self.watch.next(Phase::Verifying, &path)?;
                if self.disk.hash(&path)? != record.sha256 {
                    return Err(changed("the copy has another content now").at(&path));
                }
                self.watch.moved(record.size)?;
            }
        }
        self.disk.check()
    }

    /// Compares without reading any content: the originals are those of the list, and the disk holds
    /// each of them with its size. Returns their records.
    fn compare_source(
        &mut self,
        source: &SourceUnit,
        release_started: bool,
    ) -> Result<Vec<ManifestFile>, Failure> {
        let unit = &source.unit;
        self.disk.check()?;
        let manifest = recorded(self.disk, unit)?;
        let listing = library_files(self.library, unit)?;
        for now in &listing {
            let listed = source.files.iter().find(|f| f.path == now.path);
            // A file that arrived since counts too: it has to be copied before anything is
            // deleted. Once the deletion started, one that is not on the list stays.
            if listed.is_none() && release_started {
                continue;
            }
            if !listed.is_some_and(|f| same_file(f, now)) {
                return Err(changed("it is not as it was copied").at(now.path.as_str()));
            }
        }
        if !release_started && listing.len() != source.files.len() {
            return Err(changed(format!(
                "files are gone from {} since it was copied",
                unit.as_str()
            )));
        }
        let records = source
            .files
            .iter()
            .map(|file| self.require_copy(&manifest, file).cloned())
            .collect::<Result<_, _>>()?;
        self.disk.check()?;
        Ok(records)
    }

    /// The record of a file of the list, whose copy is on the disk with its size.
    fn require_copy<'m>(
        &self,
        manifest: &'m Manifest,
        file: &FileInfo,
    ) -> Result<&'m ManifestFile, Failure> {
        let path = format!("{}/{}", manifest.unit.as_str(), file.path.as_str());
        let record = manifest
            .files
            .iter()
            .find(|r| r.path == file.path)
            .filter(|r| r.size == file.size && file.sha256.as_ref() == Some(&r.sha256))
            .ok_or_else(|| changed("it is not what the copy holds").at(&path))?;
        self.require_on_disk(&path, record)?;
        Ok(record)
    }

    fn require_on_disk(&self, path: &str, record: &ManifestFile) -> Result<(), Failure> {
        let there = self.disk.metadata(path)?;
        if there.is_some_and(|m| m.is_file() && m.len() == record.size) {
            Ok(())
        } else {
            Err(changed("the copy is missing or has another size").at(path))
        }
    }

    /// Whether the library has a file under the name of each one the disk holds. One that a
    /// cut deletion of the copy already took is not there to be lost.
    fn require_back(&self, manifest: &Manifest, listing: &[FileInfo]) -> Result<(), Failure> {
        for record in &manifest.files {
            let path = format!("{}/{}", manifest.unit.as_str(), record.path.as_str());
            if !listing.iter().any(|f| f.path == record.path)
                && self.disk.metadata(&path)?.is_some()
            {
                let why = "the library does not have it and this may be the only copy: bring it \
                           back with restore";
                return Err(changed(why).at(&path));
            }
        }
        Ok(())
    }

    /// The web's `clean_source`. What is left in the library because it was not on the
    /// list comes back, relative to the media folder.
    pub fn clean_source(&mut self, job: u64, units: &[CleanUnit]) -> Result<Vec<RelPath>, Failure> {
        let mut plans = Vec::new();
        for unit in units {
            let plan = self.check_clean(&unit.unit, &unit.files);
            plans.push((self.blame_disk(plan)?, unit.monitoring.clone()));
        }
        let mut leftover = Vec::new();
        for (plan, monitoring) in plans {
            leftover.extend(self.clean(job, plan, Some(monitoring))?);
        }
        Ok(leftover)
    }

    /// Everything that has to hold before an original is deleted. `files` is the list of what
    /// may be: each file with the inode it had and the SHA-256 of its copy.
    fn check_clean(&mut self, unit: &UnitPath, files: &[FileInfo]) -> Result<CleanPlan, Failure> {
        require_unit(unit)?;
        self.disk.check()?;
        let manifest = recorded(self.disk, unit)?;
        self.watch.phase(Phase::Listing);
        let listing = library_files(self.library, unit)?;
        // A video is deleted by Sonarr or Radarr, never here.
        require_no_video(&manifest, &listing)?;
        for file in files {
            self.require_copy(&manifest, file)?;
        }
        // Also of what the app has already deleted: its copy is the only one.
        for record in &manifest.files {
            let path = format!("{}/{}", unit.as_str(), record.path.as_str());
            self.require_on_disk(&path, record)?;
        }
        let mut plan = CleanPlan {
            unit: unit.clone(),
            delete: Vec::new(),
            stay: Vec::new(),
            manifest,
        };
        for now in listing {
            match files.iter().find(|f| f.path == now.path) {
                Some(listed) if same_file(listed, &now) => plan.delete.push(listed.clone()),
                Some(_) => {
                    return Err(changed("it is not as it was copied").at(now.path.as_str()));
                }
                None => plan.stay.push(now.path),
            }
        }
        Ok(plan)
    }

    /// By hand: sizes and dates are compared with the manifest, the inodes are the ones
    /// there now, and the copy is always read again.
    pub fn plan_clean_by_hand(&mut self, unit: &UnitPath) -> Result<CleanPlan, Failure> {
        require_unit(unit)?;
        let plan = self.plan_from_manifest(unit);
        self.blame_disk(plan)
    }

    fn plan_from_manifest(&mut self, unit: &UnitPath) -> Result<CleanPlan, Failure> {
        self.disk.check()?;
        let manifest = recorded(self.disk, unit)?;
        let listing = library_files(self.library, unit)?;
        // Said before the copy is read, which takes long.
        require_no_video(&manifest, &listing)?;
        let mut files = Vec::new();
        for now in listing {
            let Some(record) = manifest.files.iter().find(|r| r.path == now.path) else {
                continue;
            };
            if (record.size, &record.mtime_ns) != (now.size, &now.mtime_ns) {
                return Err(changed("it is not what was copied").at(now.path.as_str()));
            }
            files.push(FileInfo {
                sha256: Some(record.sha256.clone()),
                ..now
            });
        }
        let plan = self.check_clean(unit, &files)?;
        let copy = verify(self.disk, unit)?;
        if !copy.problems.is_empty() {
            return Err(changed(format!(
                "the copy is not as recorded: {}",
                copy.problems.join("; ")
            )));
        }
        Ok(plan)
    }

    /// Deletes from the library what [`Engine::check_clean`] found to delete. Returns what stays in the
    /// unit, relative to the media folder.
    pub fn clean(
        &mut self,
        job: u64,
        plan: CleanPlan,
        monitoring: Option<Monitoring>,
    ) -> Result<Vec<RelPath>, Failure> {
        let result = self.delete_originals(job, plan, monitoring);
        self.blame_disk(result)
    }

    fn delete_originals(
        &mut self,
        job: u64,
        plan: CleanPlan,
        monitoring: Option<Monitoring>,
    ) -> Result<Vec<RelPath>, Failure> {
        let CleanPlan {
            unit,
            delete,
            mut manifest,
            ..
        } = plan;
        let temp = temporary(job, &format!("{}/{MANIFEST}", unit.as_str()));
        // On the disk before anything is deleted, also by hand, where there is no monitoring.
        manifest.release_started = true;
        if monitoring.is_some() {
            manifest.monitoring = monitoring;
        }
        self.disk.check()?;
        self.disk.write_manifest(&manifest, &temp, true)?;
        self.step("noted");

        for file in &delete {
            // Without the disk, no more originals are deleted.
            self.disk.check()?;
            let path = format!("{}/{}", unit.as_str(), file.path.as_str());
            self.watch.deleting(&path);
            self.library
                .remove(&rel(&path)?, file)
                .map_err(|e| e.at(&path))?;
            self.step("removed");
        }
        for folder in folders_to_remove(&unit, &manifest) {
            // One that is not empty stays.
            self.library.rmdir_empty(&rel(&folder)?)?;
            self.step("removed folder");
        }

        manifest.status = ManifestStatus::Released;
        self.disk.check()?;
        self.disk.write_manifest(&manifest, &temp, true)?;
        self.step("released");
        let left = self.library.list(&rel(unit.as_str())?)?;
        left.iter()
            .map(|f| rel(&format!("{}/{}", unit.as_str(), f.path.as_str())))
            .collect()
    }

    /// The web's `restore_copy`. Each file comes back with the SHA-256 it was verified with.
    pub fn restore_copy(&mut self, job: u64, units: &[UnitRef]) -> Result<Vec<UnitFiles>, Failure> {
        let mut done = Vec::new();
        for UnitRef { unit } in units {
            done.push(UnitFiles {
                unit: unit.clone(),
                files: self.restore(job, unit)?,
            });
        }
        Ok(done)
    }

    /// Brings one unit back to the library. The copy stays on the disk.
    pub fn restore(&mut self, job: u64, unit: &UnitPath) -> Result<Vec<FileInfo>, Failure> {
        require_unit(unit)?;
        let result = self.restore_unit(job, unit);
        if was_cancelled(&result) {
            self.discard_restore(unit);
        }
        self.blame_disk(result)
    }

    /// Takes from the library the temporaries of a restore that was cancelled. The files
    /// that already have their names stay, on both sides.
    fn discard_restore(&mut self, unit: &UnitPath) {
        let mut discard = || -> Result<(), Failure> {
            for file in self.library.list(&rel(unit.as_str())?)? {
                let path = format!("{}/{}", unit.as_str(), file.path.as_str());
                if is_temp_name(name_of(&path)) {
                    self.library.remove(&rel(&path)?, &file)?;
                }
            }
            Ok(())
        };
        if let Err(e) = discard() {
            eprintln!(
                "cannot remove the temporaries of {}: {e}",
                shown(unit.as_str())
            );
        }
    }

    fn restore_unit(&mut self, job: u64, unit: &UnitPath) -> Result<Vec<FileInfo>, Failure> {
        self.disk.check()?;
        let manifest = recorded(self.disk, unit)?;
        // Or a cleaning that did not finish: the library may lack what it deleted, and what it
        // has is kept.
        if manifest.status != ManifestStatus::Released && !manifest.release_started {
            return Err(conflict(format!(
                "{} was never released: the original may still be in the library. \
                 clean-source releases it, delete-archive removes the copy",
                unit.as_str()
            )));
        }
        // With its temporaries: they say how far an earlier attempt got.
        self.watch.next(Phase::Listing, unit.as_str())?;
        let listing = self.library.list(&rel(unit.as_str())?)?;
        let full = |path: &RelPath| format!("{}/{}", unit.as_str(), path.as_str());
        self.step("listed");

        // Nothing is written until every destination has been looked at. Each pending file
        // with its path, the same on both sides, its temporary and what that one holds already.
        let mut pending = Vec::new();
        for record in &manifest.files {
            let path = full(&record.path);
            if let Some(there) = listing.iter().find(|f| f.path == record.path) {
                self.watch.next(Phase::Verifying, &path)?;
                if there.size != record.size || self.library.hash(&rel(&path)?)? != record.sha256 {
                    return Err(conflict("the library has another file under this name").at(&path));
                }
                if there.mtime_ns == record.mtime_ns {
                    self.watch.moved(record.size)?;
                    continue;
                }
            }
            self.require_on_disk(&path, record)?;
            let temp = temporary(job, &path);
            let kept = listing
                .iter()
                .find(|f| full(&f.path) == temp)
                .map_or(0, |f| f.size);
            let kept = if kept <= record.size { kept } else { 0 };
            pending.push((record, path, temp, kept));
        }
        for file in &listing {
            let path = full(&file.path);
            if is_temp_name(name_of(&path)) && !pending.iter().any(|p| p.2 == path) {
                self.library.remove(&rel(&path)?, file)?;
            }
        }

        if !pending.is_empty() {
            let missing = pending
                .iter()
                .fold(0_u64, |sum, p| sum.saturating_add(p.0.size - p.3));
            let free = self.library.space(&rel(unit.as_str())?)?;
            require_space("the library", free, missing, self.settings.library_reserve)?;
        }
        for (record, path, temp, kept) in &pending {
            self.disk.check()?;
            self.watch.next(Phase::Copying, path)?;
            eprintln!("restoring {} ({})", shown(path), gb(record.size));
            if let Some((folder, _)) = path.rsplit_once('/') {
                self.library.mkdir(&rel(folder)?)?;
            }
            self.watch.moved(*kept)?;
            self.upload(path, temp, record, *kept)
                .map_err(|e| e.at(path))?;
        }

        let now = library_files(self.library, unit)?;
        manifest
            .files
            .iter()
            .map(|record| {
                now.iter()
                    .find(|f| {
                        (&f.path, f.size, &f.mtime_ns)
                            == (&record.path, record.size, &record.mtime_ns)
                    })
                    .map(|f| FileInfo {
                        sha256: Some(record.sha256.clone()),
                        ..f.clone()
                    })
                    .ok_or_else(|| changed("it is not as it was restored").at(&full(&record.path)))
            })
            .collect()
    }

    /// One file from the disk to the library, where `commit` reads it again and compares it
    /// with the manifest: damage on the disk shows there.
    fn upload(
        &mut self,
        path: &str,
        temp: &str,
        record: &ManifestFile,
        kept: u64,
    ) -> Result<(), Failure> {
        let (destination, temp) = (rel(path)?, rel(temp)?);
        let source = self.disk.open_file(path)?;
        let mut offset = kept;
        let mut retried = false;
        loop {
            self.watch.phase(Phase::Copying);
            self.send(&source, &temp, offset, record.size)?;
            self.step("sent");
            self.disk.check()?;
            self.watch.phase(Phase::Verifying);
            let committed = self.library.commit(
                &temp,
                &destination,
                record.size,
                &record.sha256,
                &record.mtime_ns,
            );
            match committed {
                Ok(()) => break,
                Err(e) if e.code == ErrorCode::HashMismatch && !retried => {
                    (offset, retried) = (0, true);
                }
                Err(e) => {
                    // What did not match twice is not the file: there is nothing to keep.
                    if e.code == ErrorCode::HashMismatch {
                        self.discard(&temp)?;
                    }
                    return Err(e);
                }
            }
        }
        self.step("committed");
        Ok(())
    }

    fn send(
        &mut self,
        source: &File,
        temp: &RelPath,
        offset: u64,
        size: u64,
    ) -> Result<(), Failure> {
        // An empty file has no block that would create it.
        if size == 0 {
            return self.library.write(temp, 0, &[]);
        }
        let mut block = vec![0; self.settings.block];
        let (mut done, started) = (offset, Instant::now());
        while done < size {
            self.disk.check()?;
            let rest = usize::try_from(size - done).unwrap_or(usize::MAX);
            let len = rest.min(block.len());
            source.read_exact_at(&mut block[..len], done)?;
            self.library.write(temp, done, &block[..len])?;
            done += len as u64;
            self.step("block");
            self.watch.moved(len as u64)?;
            thread::sleep(pause(
                done - offset,
                started.elapsed(),
                self.settings.bandwidth,
            ));
        }
        Ok(())
    }

    /// Deletes a temporary of the library, as it is listed now.
    fn discard(&mut self, temp: &RelPath) -> Result<(), Failure> {
        let Some((folder, name)) = temp.as_str().rsplit_once('/') else {
            return Ok(());
        };
        let listing = self.library.list(&rel(folder)?)?;
        if let Some(file) = listing.iter().find(|f| f.path.as_str() == name) {
            self.library.remove(temp, file)?;
        }
        Ok(())
    }

    /// The web's `delete_archive`: checks every unit, and then deletes the copies.
    pub fn delete_archive(&mut self, units: &[DeleteUnit], rehash: bool) -> Result<(), Failure> {
        let mut plans = Vec::new();
        for DeleteUnit {
            unit,
            tracked,
            files,
            replaced,
        } in units
        {
            let plan = self.check_delete(unit, tracked, files, replaced, rehash);
            plans.push(self.blame_disk(plan)?);
        }
        for plan in plans {
            self.delete(plan)?;
        }
        Ok(())
    }

    /// Without the web there is no saying what Sonarr or Radarr know: the library is compared
    /// with the manifest, and read again.
    pub fn plan_delete_by_hand(&mut self, unit: &UnitPath) -> Result<DeletePlan, Failure> {
        require_unit(unit)?;
        let plan = self.plan_from_library(unit);
        self.blame_disk(plan)
    }

    fn plan_from_library(&mut self, unit: &UnitPath) -> Result<DeletePlan, Failure> {
        self.disk.check()?;
        let manifest = self.disk.manifest(unit)?;
        let listing = library_files(self.library, unit)?;
        let records = manifest.as_ref().map_or(&[][..], |m| &m.files);
        // The videos of the library, by extension, but for what the copy knows as another thing.
        let videos: Vec<RelPath> = listing
            .iter()
            .map(|f| &f.path)
            .filter(|p| {
                is_video(p.as_str()) && !records.iter().any(|r| r.path == **p && !r.tracked)
            })
            .cloned()
            .collect();
        // Every video of the copy that the library does not have as it was. The user is shown
        // them, and `check_delete` says whether they may be lost.
        let replaced: Vec<RelPath> = match &manifest {
            Some(m) if m.status == ManifestStatus::Verified && !m.release_started => records
                .iter()
                .filter(|r| r.tracked && !listing.iter().any(|f| as_copied(f, r)))
                .map(|r| r.path.clone())
                .collect(),
            _ => Vec::new(),
        };
        let plan = self.check_delete(unit, &videos, &listing, &replaced, true)?;
        require_comparable_size(&plan)?;
        Ok(plan)
    }

    /// Everything that has to hold before a copy is deleted. `confirmed` is what the library
    /// held when the user was asked, `tracked` what the app takes for videos, and `replaced`
    /// the videos of the copy that the user accepts to lose.
    fn check_delete(
        &mut self,
        unit: &UnitPath,
        tracked: &[RelPath],
        confirmed: &[FileInfo],
        replaced: &[RelPath],
        rehash: bool,
    ) -> Result<DeletePlan, Failure> {
        require_unit(unit)?;
        self.disk.check()?;
        let mut plan = DeletePlan {
            unit: unit.clone(),
            delete: Vec::new(),
            missing: Vec::new(),
            differ: Vec::new(),
            replaced: Vec::new(),
            videos: Vec::new(),
            manifest: None,
            seen: Vec::new(),
        };
        let full = |path: &RelPath| format!("{}/{}", unit.as_str(), path.as_str());
        let Some(manifest) = self.disk.manifest(unit)? else {
            // All that a deletion that was cut can leave behind is empty folders.
            let left = self.disk.list(unit.as_str())?;
            if left.iter().any(|f| !is_temp_name(name_of(f.path.as_str()))) {
                return Err(changed("it has files on the disk and no manifest").at(unit.as_str()));
            }
            return Ok(plan);
        };
        self.watch.phase(Phase::Listing);
        let listing = library_files(self.library, unit)?;
        // A cleaning that did not finish leaves a `verified` copy that may hold the only one of
        // what it deleted: nothing of it goes until all of that is back.
        if manifest.status == ManifestStatus::Verified && manifest.release_started {
            self.require_back(&manifest, &listing)?;
        }
        let now = |path: &RelPath| listing.iter().find(|f| f.path == *path);
        let as_recorded =
            |record: &ManifestFile| now(&record.path).filter(|f| as_copied(f, record));

        // Every video of the copy is in the library as it was. A copy without a known
        // video asks it of every file. The exception is a video the user accepts to lose.
        let is_video = |r: &ManifestFile| r.tracked || tracked.contains(&r.path);
        let any_video = manifest.files.iter().any(is_video);
        if !replaced.is_empty() {
            plan.videos = require_other_version(&manifest, &listing, tracked, confirmed, replaced)?;
        }
        for record in manifest
            .files
            .iter()
            .filter(|r| (!any_video || is_video(r)) && !replaced.contains(&r.path))
        {
            let there = as_recorded(record).ok_or_else(|| {
                changed("the library does not have it as it was archived").at(&full(&record.path))
            })?;
            if !confirmed.iter().any(|f| same_file(f, there)) {
                return Err(changed("it was not confirmed").at(&full(&record.path)));
            }
        }
        // The rest may differ, but not from what the user was shown.
        for file in confirmed {
            if manifest.files.iter().all(|r| r.path != file.path) {
                continue;
            }
            if !now(&file.path).is_some_and(|f| same_file(f, file)) {
                return Err(changed("it changed after the confirmation").at(&full(&file.path)));
            }
        }
        for record in &manifest.files {
            let path = full(&record.path);
            if rehash {
                self.watch.next(Phase::Verifying, &path)?;
            }
            match as_recorded(record) {
                Some(_) if rehash && self.library.hash(&rel(&path)?)? != record.sha256 => {
                    return Err(changed("the library has another content now").at(&path));
                }
                Some(_) => {}
                None if replaced.contains(&record.path) => plan.replaced.push(record.clone()),
                None => plan.differ.push(record.path.clone()),
            }
            if rehash {
                self.watch.moved(record.size)?;
            }
            // Only what was copied is deleted.
            let Some(copy) = self.disk.metadata(&path)? else {
                continue;
            };
            if !matches_record(&copy, record) {
                return Err(changed("the copy on the disk is not as recorded").at(&path));
            }
            plan.delete.push(record.clone());
        }
        (plan.missing, plan.differ) = plan
            .differ
            .into_iter()
            .partition(|path| now(path).is_none());
        // What a cut deletion already took from the disk is in neither place.
        plan.missing
            .retain(|path| plan.delete.iter().any(|r| r.path == *path));
        plan.seen = listing
            .iter()
            .filter(|f| manifest.files.iter().any(|r| r.path == f.path))
            .chain(plan.videos.iter())
            .cloned()
            .collect();
        plan.manifest = Some(manifest);
        Ok(plan)
    }

    /// Deletes a copy that was checked: the files, then the manifest and then the
    /// folders that are empty. Repeated after a cut, it ends the work.
    pub fn delete(&mut self, plan: DeletePlan) -> Result<(), Failure> {
        let result = self.delete_copy(plan);
        self.blame_disk(result)
    }

    fn delete_copy(&mut self, plan: DeletePlan) -> Result<(), Failure> {
        let unit = plan.unit.as_str();
        self.disk.check()?;
        if !plan.is_done() {
            // By hand, the user has been asked since the checks.
            let listing = library_files(self.library, &plan.unit)?;
            for seen in &plan.seen {
                if !listing.iter().any(|f| same_file(f, seen)) {
                    return Err(changed("it changed after it was checked").at(seen.path.as_str()));
                }
            }
            for record in &plan.delete {
                self.disk.check()?;
                let path = format!("{unit}/{}", record.path.as_str());
                self.watch.deleting(&path);
                self.disk.remove_file(&path)?;
                self.step("deleted");
            }
            self.disk.check()?;
            self.disk.remove_file(&format!("{unit}/{MANIFEST}"))?;
            self.step("forgotten");
        }
        self.disk.remove_temporaries(unit, &[])?;
        self.disk.prune(&plan.unit)?;
        self.step("pruned");
        Ok(())
    }

    /// An error while the disk is gone is the disk being gone.
    fn blame_disk<T>(&self, result: Result<T, Failure>) -> Result<T, Failure> {
        result.map_err(|e| self.disk.check().err().unwrap_or(e))
    }
}

fn was_cancelled<T>(result: &Result<T, Failure>) -> bool {
    matches!(result, Err(failure) if failure.code == ErrorCode::Cancelled)
}

/// Whether a file of the library has the size and the date of its record.
fn as_copied(there: &FileInfo, record: &ManifestFile) -> bool {
    (&there.path, there.size, &there.mtime_ns) == (&record.path, record.size, &record.mtime_ns)
}

/// Whether a file of the library is one of the copy, as it was copied.
fn of_the_copy(there: &FileInfo, manifest: &Manifest) -> bool {
    manifest.files.iter().any(|record| as_copied(there, record))
}

/// The episodes that a video of a copy may hold.
fn held_episodes(path: &str) -> Result<BTreeSet<(u32, u32)>, Failure> {
    episodes(name_of(path), true).ok_or_else(|| {
        changed("its name does not say which episodes it holds: resolve it by hand").at(path)
    })
}

/// An exception to every video having to be back: one of the copy may be lost with it if the library no longer has it
/// as it was copied but has another version, of the movie or of each of its episodes. Returns
/// the videos the library has.
fn require_other_version(
    manifest: &Manifest,
    listing: &[FileInfo],
    tracked: &[RelPath],
    confirmed: &[FileInfo],
    replaced: &[RelPath],
) -> Result<Vec<FileInfo>, Failure> {
    let unit = manifest.unit.as_str();
    let full = |path: &RelPath| format!("{unit}/{}", path.as_str());
    if manifest.status != ManifestStatus::Verified || manifest.release_started {
        let why = "the deletion of the original already started: this copy may hold the only one \
                   of a video";
        return Err(changed(why).at(unit));
    }
    let is_video = |r: &ManifestFile| r.tracked || tracked.contains(&r.path);
    let mut lost = Vec::new();
    for path in replaced {
        let record = manifest
            .files
            .iter()
            .find(|r| r.path == *path && is_video(r))
            .ok_or_else(|| changed("it is not a video of the copy").at(&full(path)))?;
        if listing.iter().any(|f| as_copied(f, record)) {
            return Err(changed("the library still has it as it was copied").at(&full(path)));
        }
        lost.push(record);
    }

    // What the library has instead is why they may be lost: the user has to have seen it.
    let library: Vec<FileInfo> = listing
        .iter()
        .filter(|f| tracked.contains(&f.path))
        .cloned()
        .collect();
    for now in &library {
        if !confirmed.iter().any(|f| same_file(f, now)) {
            return Err(changed("it was not confirmed").at(&full(&now.path)));
        }
    }

    match manifest.kind {
        UnitKind::Movie => {
            // One that stayed as it was copied is no other version of one that did not.
            let other = library.iter().filter(|f| !of_the_copy(f, manifest)).count();
            if other < lost.len() {
                let why = format!(
                    "the library does not have it as it was archived, and has no other version: \
                     videos that are not of the copy: {other}, videos of the copy to lose: {}",
                    lost.len()
                );
                let first = lost
                    .first()
                    .map_or_else(|| unit.to_owned(), |r| full(&r.path));
                return Err(changed(why).at(&first));
            }
        }
        UnitKind::Season => {
            // As with a movie, one that was already there is not what replaced another.
            let there: BTreeSet<(u32, u32)> = library
                .iter()
                .filter(|f| !of_the_copy(f, manifest))
                .filter_map(|f| episodes(name_of(f.path.as_str()), false))
                .flatten()
                .collect();
            for record in lost {
                let path = full(&record.path);
                if let Some((season, episode)) = held_episodes(&path)?.difference(&there).next() {
                    let why =
                        format!("the library has no other version of S{season:02}E{episode:02}");
                    return Err(changed(why).at(&path));
                }
            }
        }
    }
    Ok(library)
}

/// By hand nothing says which video of the library is the movie or an episode, and a sample
/// would pass for another version: one has to measure at least half as much as what is lost.
/// Of an episode, half of its share of the video that is lost. The app does say, and a smaller
/// version may well be the right one.
fn require_comparable_size(plan: &DeletePlan) -> Result<(), Failure> {
    let Some(manifest) = &plan.manifest else {
        return Ok(());
    };
    let full = |path: &RelPath| format!("{}/{}", plan.unit.as_str(), path.as_str());
    let size = |bytes: u64| format!("{} ({bytes} bytes)", gb(bytes));
    let too_small = |lost: &ManifestFile, of: String, other: u64| {
        let why = format!(
            "it measures {}{of} the library has one of {}: less than half. If that is its other \
             version, resolve it from the web or by hand",
            size(lost.size),
            size(other)
        );
        changed(why).at(&full(&lost.path))
    };
    match manifest.kind {
        UnitKind::Movie => {
            // The largest of each side, one for one.
            let mut lost: Vec<&ManifestFile> = plan.replaced.iter().collect();
            let mut other: Vec<u64> = plan
                .videos
                .iter()
                .filter(|f| !of_the_copy(f, manifest))
                .map(|f| f.size)
                .collect();
            lost.sort_by_key(|record| Reverse(record.size));
            other.sort_by_key(|bytes| Reverse(*bytes));
            for (lost, other) in lost.into_iter().zip(other) {
                if other.saturating_mul(2) < lost.size {
                    return Err(too_small(lost, " and".to_owned(), other));
                }
            }
        }
        UnitKind::Season => {
            for lost in &plan.replaced {
                let held = held_episodes(&full(&lost.path))?;
                let shares = 2 * held.len() as u64;
                for &(season, episode) in &held {
                    let holds = |f: &&FileInfo| {
                        !of_the_copy(f, manifest)
                            && episodes(name_of(f.path.as_str()), false)
                                .is_some_and(|there| there.contains(&(season, episode)))
                    };
                    let largest = plan.videos.iter().filter(holds).map(|f| f.size).max();
                    let largest = largest.unwrap_or(0);
                    if largest.saturating_mul(shares) < lost.size {
                        let of = format!(
                            " for {} episodes, and of S{season:02}E{episode:02}",
                            held.len()
                        );
                        return Err(too_small(lost, of, largest));
                    }
                }
            }
        }
    }
    Ok(())
}

/// The episodes, as season and number, that the name of a video tells of: `S02E01`,
/// `S02E01E02` or `S02E01-E02`, in lower or upper case. `None` if it tells of none, or in a way
/// that is not understood, like `S02E01-02`.
///
/// Of a video of the copy, which is about to be lost, all it may hold counts (`held`):
/// `E01-E03` is 1, 2 and 3, and an episode written apart spoils the name. Of one of the library
/// only what is written counts.
fn episodes(name: &str, held: bool) -> Option<BTreeSet<(u32, u32)>> {
    let name = name.to_ascii_lowercase();
    let bytes = name.as_bytes();
    let mut found = BTreeSet::new();
    let mut at = 0;
    while at < bytes.len() {
        let first = number(bytes, at, b's')
            .and_then(|(season, after)| Some((season, number(bytes, after, b'e')?)));
        let Some((season, (mut last, mut end))) = first else {
            // As in `S01E01.E02`: there may be more in it than the forms above say.
            let apart = at == 0 || !bytes[at - 1].is_ascii_alphanumeric();
            if held && apart && number(bytes, at, b'e').is_some() {
                return None;
            }
            at += 1;
            continue;
        };
        found.insert((season, last));
        loop {
            let dash = bytes.get(end) == Some(&b'-');
            let mut from = end + usize::from(dash);
            // The season said again, as in `S01E01-S01E03`: a range too.
            if dash
                && let Some((again, after)) = number(bytes, from, b's')
                && again == season
            {
                from = after;
            }
            let Some((next, after)) = number(bytes, from, b'e') else {
                break;
            };
            if dash && held {
                if next.abs_diff(last) > 100 {
                    return None;
                }
                found.extend((last.min(next)..=last.max(next)).map(|n| (season, n)));
            }
            found.insert((season, next));
            (last, end) = (next, after);
        }
        if bytes.get(end) == Some(&b'-') && bytes.get(end + 1).is_some_and(u8::is_ascii_digit) {
            return None;
        }
        at = end;
    }
    (!found.is_empty()).then_some(found)
}

/// The number that follows `letter` at `at`, and where it ends.
fn number(bytes: &[u8], at: usize, letter: u8) -> Option<(u32, usize)> {
    if bytes.get(at) != Some(&letter) {
        return None;
    }
    let digits = bytes[at + 1..]
        .iter()
        .take_while(|b| b.is_ascii_digit())
        .count();
    let end = at + 1 + digits;
    let value = std::str::from_utf8(&bytes[at + 1..end])
        .ok()?
        .parse()
        .ok()?;
    Some((value, end))
}

/// Whether a file of the disk has the size and the date of its record.
fn matches_record(there: &Metadata, record: &ManifestFile) -> bool {
    there.is_file() && (there.len(), mtime_ns(there)) == (record.size, record.mtime_ns.clone())
}

/// The videos of the unit have to be gone, deleted by whoever manages them.
fn require_no_video(manifest: &Manifest, listing: &[FileInfo]) -> Result<(), Failure> {
    let video = listing
        .iter()
        .find(|f| manifest.files.iter().any(|r| r.tracked && r.path == f.path));
    match video {
        None => Ok(()),
        Some(video) => Err(changed(
            "the video is still in the library: delete it in Sonarr or Radarr first",
        )
        .at(video.path.as_str())),
    }
}

/// The folders that may be left empty, the deepest first: those inside the unit, the unit and,
/// for a season, the series.
fn folders_to_remove(unit: &UnitPath, manifest: &Manifest) -> Vec<String> {
    let mut inside = BTreeSet::new();
    for file in &manifest.files {
        let path = file.path.as_str();
        for (end, _) in path.match_indices('/') {
            inside.insert(format!("{}/{}", unit.as_str(), &path[..end]));
        }
    }
    let mut folders: Vec<String> = inside.into_iter().collect();
    folders.sort_by_key(|folder| Reverse(folder.matches('/').count()));
    folders.push(unit.as_str().to_owned());
    if manifest.kind == UnitKind::Season
        && let Some((series, _)) = unit.as_str().rsplit_once('/')
        && series.contains('/')
    {
        folders.push(series.to_owned());
    }
    folders
}

/// What each unit holds in the library.
pub fn inspect(library: &mut Library, units: &[UnitRef]) -> Result<Vec<UnitFiles>, Failure> {
    let mut found = Vec::new();
    for UnitRef { unit } in units {
        require_unit(unit)?;
        found.push(UnitFiles {
            unit: unit.clone(),
            files: library_files(library, unit)?,
        });
    }
    Ok(found)
}

/// The files of a unit in the library, without the temporaries of freezarr.
fn library_files(library: &mut Library, unit: &UnitPath) -> Result<Vec<FileInfo>, Failure> {
    let mut files = library.list(&rel(unit.as_str())?)?;
    files.retain(|f| !is_temp_name(name_of(f.path.as_str())));
    Ok(files)
}

/// What [`verify`] found.
pub struct Verification {
    pub files: usize,
    pub bytes: u64,
    /// The files that are not as recorded, and why.
    pub problems: Vec<String>,
}

/// Reads the copy of a unit again from the disk and compares it with its manifest.
pub fn verify(disk: &Disk, unit: &UnitPath) -> Result<Verification, Failure> {
    require_unit(unit)?;
    disk.check()?;
    let manifest = recorded(disk, unit)?;
    let mut found = Verification {
        files: manifest.files.len(),
        bytes: 0,
        problems: Vec::new(),
    };
    for file in &manifest.files {
        disk.check()?;
        found.bytes = found.bytes.saturating_add(file.size);
        let path = format!("{}/{}", unit.as_str(), file.path.as_str());
        let problem =
            difference(disk, &path, file).unwrap_or_else(|e| Some(format!("cannot be read: {e}")));
        if let Some(problem) = problem {
            found
                .problems
                .push(format!("{}: {problem}", shown(file.path.as_str())));
        }
    }
    disk.check()?;
    Ok(found)
}

/// How the copy of a file differs from what the manifest records, if it does.
fn difference(disk: &Disk, path: &str, file: &ManifestFile) -> Result<Option<String>, Failure> {
    let Some(there) = disk.metadata(path)? else {
        return Ok(Some("is missing".to_owned()));
    };
    let problem = if !there.is_file() {
        "is not a file"
    } else if there.len() != file.size {
        "has another size"
    } else if disk.hash(path)? != file.sha256 {
        "has another content"
    } else if mtime_ns(&there) != file.mtime_ns {
        "has another date"
    } else {
        return Ok(None);
    };
    Ok(Some(problem.to_owned()))
}

/// The manifest of a unit that has to be on the disk.
fn recorded(disk: &Disk, unit: &UnitPath) -> Result<Manifest, Failure> {
    disk.manifest(unit)?.ok_or_else(|| {
        let message = format!("nothing is archived as {}", unit.as_str());
        changed(message)
    })
}

/// A unit is a folder inside `movies`, `tv` or one like them, never that folder itself, and
/// never a whole series.
fn require_unit(unit: &UnitPath) -> Result<(), Failure> {
    let mut parts = unit.as_str().split('/');
    let least = if parts.next() == Some("tv") { 3 } else { 2 };
    if unit.as_str().split('/').count() >= least {
        Ok(())
    } else {
        Err(unsupported(format!(
            "{} is not the folder of a movie or of a season",
            unit.as_str()
        )))
    }
}

/// What `archive` by hand knows of a unit, from its path alone.
fn meta_by_hand(unit: &UnitPath) -> UnitMeta {
    let tv = unit.as_str().starts_with("tv/");
    let folder = name_of(unit.as_str());
    let season = if !tv {
        None
    } else if folder == "Specials" {
        Some(0)
    } else {
        folder.strip_prefix("Season ").and_then(|n| n.parse().ok())
    };
    UnitMeta {
        kind: if tv {
            UnitKind::Season
        } else {
            UnitKind::Movie
        },
        title: String::new(),
        year: None,
        season,
        ids: Ids {
            tvdb: None,
            tmdb: None,
            imdb: None,
        },
    }
}

fn is_video(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| VIDEO.iter().any(|v| ext.eq_ignore_ascii_case(v)))
}

/// The temporary of `path` for a job, next to it. Its number comes from the whole path, so a
/// later attempt finds it whatever else arrived or left.
fn temporary(job: u64, path: &str) -> String {
    let hash = Sha256::digest(path.as_bytes());
    let mut number = [0; 8];
    number.copy_from_slice(&hash[..8]);
    let name = format!(".freezarr-{job}-{}.tmp", u64::from_le_bytes(number));
    match path.rsplit_once('/') {
        Some((folder, _)) => format!("{folder}/{name}"),
        None => name,
    }
}

fn rel(path: &str) -> Result<RelPath, Failure> {
    RelPath::try_from(path.to_owned()).map_err(|e| unsupported(e.to_string()))
}

fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Whether two listings are of the same file, untouched.
fn same_file(a: &FileInfo, b: &FileInfo) -> bool {
    (&a.path, a.size, &a.mtime_ns, &a.ino) == (&b.path, b.size, &b.mtime_ns, &b.ino)
}

/// Both as the agent lists them, ordered.
fn same_files(a: &[FileInfo], b: &[FileInfo]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_file(a, b))
}

fn require_space(place: &str, free: u64, needed: u64, reserve: u64) -> Result<(), Failure> {
    if free >= needed.saturating_add(reserve) {
        return Ok(());
    }
    Err(Failure::new(
        ErrorCode::NoSpace,
        format!(
            "{place} has {} free: it needs {} and {} must stay free",
            gb(free),
            gb(needed),
            gb(reserve)
        ),
    ))
}

/// How long to wait after moving `bytes` in `elapsed` so as not to go over `limit` bytes a
/// second.
fn pause(bytes: u64, elapsed: Duration, limit: u64) -> Duration {
    if limit == 0 {
        return Duration::ZERO;
    }
    Duration::from_secs_f64(bytes as f64 / limit as f64).saturating_sub(elapsed)
}

pub fn gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9)
}

/// A name as it can be printed: a control character in it could pass for something else on a
/// terminal.
pub fn shown(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_control() {
                c.escape_default().to_string()
            } else {
                c.to_string()
            }
        })
        .collect()
}

fn changed(message: impl Into<String>) -> Failure {
    Failure::new(ErrorCode::Changed, message)
}

fn conflict(message: impl Into<String>) -> Failure {
    Failure::new(ErrorCode::Conflict, message)
}

fn unsupported(message: impl Into<String>) -> Failure {
    Failure::new(ErrorCode::Unsupported, message)
}

#[cfg(test)]
mod tests;
