//! The engine: what copies and verifies. It is given the disk and the agent; the
//! commands and, later, the daemon say what to do with them.

use std::fs::Permissions;
use std::os::unix::fs::{FileExt, PermissionsExt};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use sha2::{Digest, Sha256};

use crate::archive::{Disk, FILE_MODE, MANIFEST, utc_now};
use crate::config::Config;
use crate::fsroot::{Failure, Renamed, mtime_ns, set_modified, system_time};
use crate::hash::hex;
use crate::library::Library;
use crate::protocol::agent::{MAX_BODY, is_temp_name};
use crate::protocol::manifest::{
    Ids, Manifest, ManifestFile, ManifestStatus, SchemaVersion, UnitKind,
};
use crate::protocol::web::{CopyUnit, ErrorCode, FileInfo, UnitFiles, UnitMeta, UnitRef};
use crate::protocol::{RelPath, UnitPath};

/// What `archive` by hand takes for a video, in lower or upper case.
const VIDEO: &[&str] = &[
    "3gp", "asf", "avi", "divx", "dvr-ms", "f4v", "flv", "img", "iso", "m2ts", "m2v", "m4v",
    "mk3d", "mkv", "mov", "mp4", "mpeg", "mpg", "mts", "nrg", "nsv", "ogm", "ogv", "qt", "rm",
    "rmvb", "strm", "ts", "vob", "webm", "wmv", "wtv", "xvid",
];

pub struct Settings {
    /// Bytes to leave free on the disk.
    pub disk_reserve: u64,
    /// Bytes a second, 0 for no limit.
    pub bandwidth: u64,
    /// How much is moved at a time.
    pub block: usize,
}

impl Settings {
    pub fn new(config: &Config) -> Self {
        Self {
            disk_reserve: config.archive.min_free_gib.saturating_mul(1 << 30),
            bandwidth: config.library.bandwidth_mib_s.saturating_mul(1 << 20),
            block: MAX_BODY,
        }
    }
}

pub struct Engine<'a> {
    disk: &'a Disk,
    library: &'a mut Library,
    settings: Settings,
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
            #[cfg(test)]
            hook: Box::new(|_| {}),
        }
    }

    #[cfg(not(test))]
    fn step(&mut self, _: &'static str) {}

    #[cfg(test)]
    fn step(&mut self, name: &'static str) {
        (self.hook)(name);
    }

    /// The web's `archive_copy`. The files of each unit come back with their SHA-256.
    #[cfg_attr(not(test), expect(dead_code, reason = "for the daemon"))]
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
        self.blame_disk(result)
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
        if matches!(&previous, Some(m) if m.status == ManifestStatus::Released) {
            return Err(conflict(format!(
                "{} is already archived: bring it back first",
                unit.as_str()
            )));
        }
        self.step("checked");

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
        // A video that the copy has and the library no longer does would be left out of the new
        // manifest, and with it the way to bring it back: the original may be half cleaned.
        if let Some(previous) = &previous {
            let lost = previous
                .files
                .iter()
                .find(|old| old.tracked && !files.iter().any(|f| f.path == old.path));
            if let Some(lost) = lost {
                return Err(conflict(format!(
                    "the copy has the video {} and the library no longer does",
                    lost.path.as_str()
                )));
            }
        }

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

        let mut missing = 0_u64;
        for (file, path, temp, resume) in &planned {
            let rest = self.still_to_copy(path, temp, file.size, *resume)?;
            missing = missing.saturating_add(rest);
        }
        let free = self.disk.free_bytes()?;
        require_space("the disk", free, missing, self.settings.disk_reserve)?;

        let mut copied = Vec::new();
        let mut records = Vec::new();
        for (file, path, temp, resume) in &planned {
            self.disk.check()?;
            eprintln!("copying {} ({})", shown(path), gb(file.size));
            let sha256 = self
                .copy_file(path, temp, file, *resume)
                .map_err(|e| e.at(path))?;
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

        if !same_files(&library_files(self.library, unit)?, &files) {
            return Err(changed("the unit changed while it was being copied"));
        }
        let manifest = Manifest {
            schema: SchemaVersion::CURRENT,
            status: ManifestStatus::Verified,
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

    /// Bytes of one file that are not on the disk yet.
    fn still_to_copy(
        &self,
        path: &str,
        temp: &str,
        size: u64,
        resume: bool,
    ) -> Result<u64, Failure> {
        let there = self.disk.metadata(path)?;
        if there.is_some_and(|m| m.is_file() && m.len() == size) {
            return Ok(0);
        }
        let kept = match self.disk.metadata(temp)? {
            Some(m) if resume && m.is_file() && m.len() <= size => m.len(),
            _ => 0,
        };
        Ok(size - kept)
    }

    /// Copies one file from the library to its final name on the disk.
    fn copy_file(
        &mut self,
        path: &str,
        temp: &str,
        file: &FileInfo,
        resume: bool,
    ) -> Result<String, Failure> {
        let source = rel(path)?;
        let modified = system_time(&file.mtime_ns)?;
        // From an earlier attempt or an earlier copy.
        if self.disk.metadata(path)?.is_some() {
            return self.reuse(&source, path, file.size, modified);
        }
        if let Some((folder, _)) = path.rsplit_once('/') {
            self.disk.mkdir(folder)?;
        }

        let mut resume = resume;
        let mut retried = false;
        let sha256 = loop {
            let received = self.download(&source, temp, file.size, resume)?;
            self.step("received");
            let there = self.library.hash(&source)?;
            let here = self.disk.hash(temp)?;
            if received == there && received == here {
                break received;
            }
            self.disk.remove_file(temp)?;
            self.require_unchanged(&source, file)?;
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
        if self.disk.rename_noreplace(temp, path)? == Renamed::Taken {
            self.reuse(&source, path, file.size, modified)?;
            self.disk.remove_file(temp)?;
        }
        self.step("renamed");
        Ok(sha256)
    }

    /// A copy that does not match may be of a file that is no longer the one that was listed.
    fn require_unchanged(&mut self, source: &RelPath, file: &FileInfo) -> Result<(), Failure> {
        let folder = source.as_str().strip_suffix(file.path.as_str());
        let folder = rel(folder.and_then(|f| f.strip_suffix('/')).unwrap_or_default())?;
        let now = self.library.list(&folder)?;
        if now.iter().any(|f| same_file(f, file)) {
            Ok(())
        } else {
            Err(changed("it changed while it was being copied"))
        }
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
            done += block.len() as u64;
            self.step("block");
            thread::sleep(pause(
                done - from,
                started.elapsed(),
                self.settings.bandwidth,
            ));
        }
        Ok(hex(&hash.finalize()))
    }

    /// Something already has the name of the copy. With the same content it is used and takes
    /// the date of the original; with anything else it stays as it is.
    fn reuse(
        &mut self,
        source: &RelPath,
        path: &str,
        size: u64,
        modified: SystemTime,
    ) -> Result<String, Failure> {
        let taken = || conflict("something else is already on the disk under this name");
        let there = self.disk.metadata(path)?.ok_or_else(taken)?;
        if !there.is_file() || there.len() != size {
            return Err(taken());
        }
        let sha256 = self.disk.hash(path)?;
        if sha256 != self.library.hash(source)? {
            return Err(taken());
        }
        if there.modified()? != modified {
            let file = self.disk.open_file(path)?;
            set_modified(&file, modified)?;
            file.sync_all()?;
        }
        // It may come from an attempt that died before the folder reached the disk.
        self.disk.sync_parent(path)?;
        Ok(sha256)
    }

    /// An error while the disk is gone is the disk being gone.
    fn blame_disk<T>(&self, result: Result<T, Failure>) -> Result<T, Failure> {
        result.map_err(|e| self.disk.check().err().unwrap_or(e))
    }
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
