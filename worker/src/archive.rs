//! The archive disk: its mark, its manifests, its files and its space.

use std::fs::{File, FileTimes, Metadata, Permissions};
use std::io::{self, Read, Write};
use std::ops::Deref;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rustix::fs::Mode;
use rustix::io::Errno;
use serde::{Deserialize, Serialize};

use crate::fsroot::{Failure, Renamed, Root, stat_at};
use crate::hash::{hash_from_disk, hex};
use crate::protocol::UnitPath;
use crate::protocol::agent::{RmdirOutcome, is_temp_name};
use crate::protocol::manifest::Manifest;
use crate::protocol::web::{ErrorCode, FileInfo, UnreadableManifest};

pub const MARK: &str = ".freezarr-disk.json";
/// The record next to the files of each unit.
pub const MANIFEST: &str = ".freezarr.json";
/// Of the files and folders on the disk, whatever the library has.
pub const FILE_MODE: u32 = 0o644;
pub const FOLDER_MODE: u32 = 0o755;

/// A manifest of this size would list a hundred thousand files.
const MANIFEST_LIMIT: u64 = 16 << 20;
const FILESYSTEMS: &str = "freezarr needs a local Linux filesystem: ext4, XFS or Btrfs";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Mark {
    id: String,
}

/// A folder held for this process alone, until it is dropped.
struct Locked(Root);

impl Deref for Locked {
    type Target = Root;

    fn deref(&self) -> &Root {
        &self.0
    }
}

impl Drop for Locked {
    fn drop(&mut self) {
        // If it fails there is nothing left to do: the lock goes with the process.
        let _ = self.0.unlock();
    }
}

pub struct Disk {
    path: PathBuf,
    root: Locked,
    /// The one in the configuration.
    id: String,
}

impl Disk {
    /// The disk at `path`, for this process alone. Whether it is the configured one is for
    /// [`Disk::check`] to say.
    pub fn open(path: &Path, id: &str) -> Result<Self, Failure> {
        Ok(Self {
            root: locked(path)?,
            path: path.to_owned(),
            id: id.to_owned(),
        })
    }

    /// Nothing is read from or written to the disk unless this passes.
    pub fn check(&self) -> Result<(), Failure> {
        let missing = |why: String| {
            let message = format!("{}: {why}", self.path.display());
            Failure::new(ErrorCode::DiskMissing, message)
        };
        // What is at the path now: an unmounted disk can still be reached through the folder
        // that is held open.
        let now = Root::new(&self.path).map_err(|e| missing(e.to_string()))?;
        if !self.root.is_same(&now)? {
            return Err(missing("what is there is not what was there".to_owned()));
        }
        require_mark(&self.root, &self.id).map_err(missing)
    }

    pub fn free_bytes(&self) -> Result<u64, Failure> {
        Ok(self.root.free_bytes(".")?)
    }

    /// Free and total bytes.
    pub fn space(&self) -> Result<(u64, u64), Failure> {
        Ok(self.root.space(".")?)
    }

    pub fn mkdir(&self, dir: &str) -> Result<(), Failure> {
        Ok(self.root.mkdir_all(dir, Mode::from_raw_mode(FOLDER_MODE))?)
    }

    /// Every file of a folder, temporaries and manifest included.
    pub fn list(&self, dir: &str) -> Result<Vec<FileInfo>, Failure> {
        self.root.list(dir)
    }

    /// What is at `rel`, of the link itself if it is a symlink. `None` if nothing is.
    pub fn metadata(&self, rel: &str) -> Result<Option<Metadata>, Failure> {
        let found = self
            .root
            .parent(rel)
            .and_then(|(folder, name)| stat_at(&folder, name));
        match found {
            Ok(metadata) => Ok(Some(metadata)),
            Err(Errno::NOENT) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn open_file(&self, rel: &str) -> Result<File, Failure> {
        self.root.open_file(rel)
    }

    /// SHA-256 of a file, read from the disk and not from the cache.
    pub fn hash(&self, rel: &str) -> Result<String, Failure> {
        // Says why, if it is not a file that can be read.
        self.root.open_file(rel)?;
        Ok(hash_from_disk(&self.root, rel)?)
    }

    pub fn temporary(&self, rel: &str) -> Result<File, Failure> {
        self.root.open_temporary(rel)
    }

    pub fn rename_noreplace(&self, from: &str, to: &str) -> Result<Renamed, Failure> {
        self.root.rename_noreplace(from, to)
    }

    pub fn sync_parent(&self, rel: &str) -> Result<(), Failure> {
        Ok(self.root.sync_parent(rel)?)
    }

    /// Deletes one file. One that is not there counts as deleted.
    pub fn remove_file(&self, rel: &str) -> Result<(), Failure> {
        Ok(self.root.remove_file(rel)?)
    }

    /// Deletes the temporaries of freezarr under `dir`, except the ones in `keep`.
    pub fn remove_temporaries(&self, dir: &str, keep: &[String]) -> Result<(), Failure> {
        for file in self.list(dir)? {
            let path = format!("{dir}/{}", file.path.as_str());
            let name = path.rsplit('/').next().unwrap_or(&path);
            if is_temp_name(name) && !keep.contains(&path) {
                self.remove_file(&path)?;
            }
        }
        Ok(())
    }

    /// Deletes the empty folders of a unit, the unit and, above it, what is left empty short of
    /// the folders at the top of the disk.
    pub fn prune(&self, unit: &UnitPath) -> Result<(), Failure> {
        if self.metadata(unit.as_str())?.is_some_and(|m| m.is_dir()) {
            self.prune_inside(unit.as_str())?;
        }
        let mut folder = unit.as_str();
        while let Some((above, _)) = folder.rsplit_once('/') {
            if self.root.rmdir_empty(folder)? == RmdirOutcome::NotEmpty {
                break;
            }
            folder = above;
        }
        Ok(())
    }

    fn prune_inside(&self, dir: &str) -> Result<(), Failure> {
        for (name, metadata) in self.root.entries(dir)? {
            if let Some(name) = name.to_str()
                && metadata.is_dir()
            {
                let child = format!("{dir}/{name}");
                self.prune_inside(&child)?;
                self.root.rmdir_empty(&child)?;
            }
        }
        Ok(())
    }

    /// The manifest of `unit`, if it has one. One that cannot be read stops whoever asks: it is
    /// neither changed nor deleted.
    pub fn manifest(&self, unit: &UnitPath) -> Result<Option<Manifest>, Failure> {
        let path = format!("{}/{MANIFEST}", unit.as_str());
        if self.metadata(&path)?.is_none() {
            return Ok(None);
        }
        self.read_manifest(unit).map(Some).map_err(|why| {
            let message = format!("{path}: {why}");
            Failure::new(ErrorCode::Unsupported, message)
        })
    }

    fn read_manifest(&self, unit: &UnitPath) -> Result<Manifest, String> {
        let path = format!("{}/{MANIFEST}", unit.as_str());
        let file = self.root.open_file(&path).map_err(|e| e.to_string())?;
        let mut text = Vec::new();
        file.take(MANIFEST_LIMIT)
            .read_to_end(&mut text)
            .map_err(|e| e.to_string())?;
        let manifest: Manifest = serde_json::from_slice(&text).map_err(|e| e.to_string())?;
        if manifest.unit != *unit {
            let other = manifest.unit.as_str();
            return Err(format!("it is the manifest of another folder, {other:?}"));
        }
        Ok(manifest)
    }

    /// Writes a manifest to `temporary`, syncs it and renames it into place. With
    /// `replace`, over the one that was read before.
    pub fn write_manifest(
        &self,
        manifest: &Manifest,
        temporary: &str,
        replace: bool,
    ) -> Result<(), Failure> {
        let path = format!("{}/{MANIFEST}", manifest.unit.as_str());
        let mut text = serde_json::to_vec_pretty(manifest).map_err(io::Error::from)?;
        text.push(b'\n');
        let mut file = self.temporary(temporary)?;
        file.set_len(0)?;
        file.write_all(&text)?;
        file.set_permissions(Permissions::from_mode(FILE_MODE))?;
        file.sync_all()?;
        if replace {
            return Ok(self.root.replace(temporary, &path)?);
        }
        match self.root.rename_noreplace(temporary, &path)? {
            Renamed::Done => Ok(()),
            Renamed::Taken => Err(Failure::new(
                ErrorCode::Conflict,
                format!("{path}: another manifest appeared"),
            )),
        }
    }

    /// Every manifest on the disk, ordered by unit. The ones that cannot be read are listed
    /// apart, and hide no other.
    pub fn manifests(&self) -> Result<(Vec<Manifest>, Vec<UnreadableManifest>), Failure> {
        let mut found = (Vec::new(), Vec::new());
        for (name, metadata) in self.root.entries(".")? {
            // Not what the filesystem and the desktop keep for themselves at the top.
            let Some(name) = name.to_str() else { continue };
            if metadata.is_dir() && !name.starts_with('.') && name != "lost+found" {
                self.walk(name, &mut found);
            }
        }
        found.0.sort_by(|a, b| a.unit.cmp(&b.unit));
        found.1.sort_by(|a, b| a.unit.cmp(&b.unit));
        Ok(found)
    }

    fn walk(&self, dir: &str, found: &mut (Vec<Manifest>, Vec<UnreadableManifest>)) {
        let Ok(unit) = UnitPath::try_from(dir.to_owned()) else {
            return;
        };
        let entries = match self.root.entries(dir) {
            Ok(entries) => entries,
            Err(e) => {
                let reason = e.to_string();
                found.1.push(UnreadableManifest { unit, reason });
                return;
            }
        };
        for (name, metadata) in entries {
            let Some(name) = name.to_str() else { continue };
            if name == MANIFEST {
                match self.read_manifest(&unit) {
                    Ok(manifest) => found.0.push(manifest),
                    Err(reason) => found.1.push(UnreadableManifest {
                        unit: unit.clone(),
                        reason,
                    }),
                }
            } else if metadata.is_dir() {
                self.walk(&format!("{dir}/{name}"), found);
            }
        }
    }
}

/// Now, as the manifest writes it: `2026-12-30T00:00:00Z`.
pub fn utc_now() -> String {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    utc(since.map_or(0, |since| since.as_secs()))
}

/// The date `seconds` after 1970, in UTC.
fn utc(seconds: u64) -> String {
    // Howard Hinnant's `civil_from_days`, for days after 1970. Its year starts in March.
    let days = (seconds / 86_400) as i64 + 719_468;
    let era = days / 146_097;
    let day_of_era = days % 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let march_based = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * march_based + 2) / 5 + 1;
    let month = if march_based < 10 {
        march_based + 3
    } else {
        march_based - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let rest = seconds % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rest / 3600,
        rest / 60 % 60,
        rest % 60
    )
}

fn read_mark(root: &Root) -> Result<String, String> {
    let file = root.open_file(MARK).map_err(|e| {
        format!("no mark ({e}): the disk is not mounted, or init-disk was never run")
    })?;
    let mut text = Vec::new();
    file.take(4096)
        .read_to_end(&mut text)
        .map_err(|e| format!("cannot read the mark: {e}"))?;
    let mark: Mark =
        serde_json::from_slice(&text).map_err(|e| format!("the mark is not understood: {e}"))?;
    Ok(mark.id)
}

/// Whether the folder has the mark of the configured disk.
fn require_mark(root: &Root, id: &str) -> Result<(), String> {
    if id.is_empty() {
        return Err("archive.disk_id is not set: init-disk prints it".to_owned());
    }
    let found = read_mark(root)?;
    if found != id {
        return Err(format!("the disk there is {found}, not {id}"));
    }
    Ok(())
}

/// [`Disk::space`] of the configured disk without taking it, for who only looks while another
/// process has it.
pub fn look(path: &Path, id: &str) -> Result<(u64, u64), Failure> {
    let missing = |why: String| {
        let message = format!("{}: {why}", path.display());
        Failure::new(ErrorCode::DiskMissing, message)
    };
    let root = Root::new(path).map_err(|e| missing(e.to_string()))?;
    require_mark(&root, id).map_err(missing)?;
    Ok(root.space(".")?)
}

/// The folder at `path`, with the lock that keeps two executions apart.
fn locked(path: &Path) -> Result<Locked, Failure> {
    let root = Root::new(path).map_err(|e| {
        let message = format!("{}: {e}", path.display());
        Failure::new(ErrorCode::DiskMissing, message)
    })?;
    if !root.try_lock()? {
        return Err(Failure::new(
            ErrorCode::Busy,
            "another freezarr command or service is using the disk",
        ));
    }
    Ok(Locked(root))
}

/// Makes the folder at `path` an archive disk, if it can be one, and returns its id.
pub fn init(path: &Path) -> Result<String, Failure> {
    init_reading(path, modified)
}

fn modified(file: &File) -> io::Result<SystemTime> {
    file.metadata()?.modified()
}

/// `read_date` reads back the date of the probe. Only the tests give another one.
fn init_reading(
    path: &Path,
    read_date: fn(&File) -> io::Result<SystemTime>,
) -> Result<String, Failure> {
    let root = locked(path)?;
    if exists(&root, MARK)? {
        return Err(Failure::new(
            ErrorCode::Conflict,
            format!("{} already has a mark", path.display()),
        ));
    }
    probe(&root, read_date).map_err(|e| {
        let message = format!("{}: {e}. {FILESYSTEMS}", path.display());
        Failure::new(e.code, message)
    })?;

    let id = hex(&random::<16>()?);
    let mut text = serde_json::to_vec(&Mark { id: id.clone() }).map_err(io::Error::from)?;
    text.push(b'\n');
    let temporary = probe_name()?;
    let mut file = root.create_new(&temporary, Mode::RUSR | Mode::WUSR)?;
    let written = (|| {
        file.write_all(&text)?;
        file.set_permissions(Permissions::from_mode(FILE_MODE))?;
        file.sync_all()?;
        match root.rename_noreplace(&temporary, MARK)? {
            Renamed::Done => Ok(()),
            Renamed::Taken => Err(Failure::new(ErrorCode::Conflict, "another mark appeared")),
        }
    })();
    if written.is_err() {
        root.remove_file(&temporary)?;
    }
    written.map(|()| id)
}

/// Tries on the disk what the engine needs from it, and leaves nothing behind. It
/// goes by what the filesystem does, not by its name.
fn probe(root: &Root, read_date: fn(&File) -> io::Result<SystemTime>) -> Result<(), Failure> {
    // Nanoseconds that a coarser filesystem does not keep: NTFS counts in 100 ns, exFAT in
    // 10 ms.
    let date = UNIX_EPOCH + Duration::new(1_000_000_000, 123_456_789);
    let (first, second) = (probe_name()?, probe_name()?);
    let file = root.create_new(&first, Mode::RUSR | Mode::WUSR)?;
    let tried = (|| {
        file.set_times(FileTimes::new().set_modified(date))?;
        file.sync_all()?;
        if read_date(&root.open_file(&first)?)? != date {
            return Err(Failure::new(
                ErrorCode::Unsupported,
                "it does not keep file dates to the nanosecond",
            ));
        }
        match root.rename_noreplace(&first, &second)? {
            Renamed::Done => Ok(()),
            Renamed::Taken => Err(Failure::new(ErrorCode::Conflict, "the probe is taken")),
        }
    })();
    // Under one name or the other, if the rename happened and what followed did not.
    let left = if exists(root, &first)? {
        &first
    } else {
        &second
    };
    let removed = root.remove_file(left);
    tried?;
    Ok(removed?)
}

fn exists(root: &Root, rel: &str) -> Result<bool, Failure> {
    let found = root
        .parent(rel)
        .and_then(|(folder, name)| stat_at(&folder, name));
    match found {
        Ok(_) => Ok(true),
        Err(Errno::NOENT) => Ok(false),
        Err(e) => Err(e.into()),
    }
}

/// A temporary of the commands, job 0, in the root of the disk.
fn probe_name() -> io::Result<String> {
    Ok(format!(".freezarr-0-{}.tmp", u64::from_le_bytes(random()?)))
}

fn random<const N: usize>() -> io::Result<[u8; N]> {
    let mut bytes = [0; N];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::TempDir;

    use super::*;
    use crate::protocol::agent::is_temp_name;

    fn names(dir: &TempDir) -> Vec<String> {
        let entries = fs::read_dir(dir.path()).unwrap();
        entries
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect()
    }

    fn code(result: Result<impl Sized, Failure>) -> ErrorCode {
        result.err().unwrap().code
    }

    #[test]
    fn a_disk_is_marked_once() {
        let dir = tempfile::tempdir().unwrap();
        let id = init(dir.path()).unwrap();
        assert_eq!(id.len(), 32);
        assert_eq!(names(&dir), [MARK]);
        let mark = fs::metadata(dir.path().join(MARK)).unwrap();
        assert_eq!(mark.permissions().mode() & 0o7777, FILE_MODE);
        Disk::open(dir.path(), &id).unwrap().check().unwrap();

        assert_eq!(code(init(dir.path())), ErrorCode::Conflict);
        assert_eq!(read_mark(&Root::new(dir.path()).unwrap()), Ok(id));
        assert_ne!(init(tempfile::tempdir().unwrap().path()), init(dir.path()));
    }

    #[test]
    fn a_disk_that_rounds_dates_is_refused_and_left_as_it_was() {
        // What a filesystem that counts in 10 ms gives back.
        fn rounded(file: &File) -> io::Result<SystemTime> {
            let since = modified(file)?.duration_since(UNIX_EPOCH).unwrap();
            let step = Duration::from_millis(10).as_nanos();
            let nanos = since.as_nanos() / step * step;
            Ok(UNIX_EPOCH + Duration::from_nanos(nanos as u64))
        }
        let dir = tempfile::tempdir().unwrap();
        let failure = init_reading(dir.path(), rounded).unwrap_err();
        assert_eq!(failure.code, ErrorCode::Unsupported);
        for said in ["nanosecond", "ext4", "XFS", "Btrfs"] {
            assert!(failure.message.contains(said), "{failure}");
        }
        assert_eq!(names(&dir), [""; 0]);
    }

    #[test]
    fn the_probe_keeps_no_temporary_when_the_date_cannot_be_read() {
        let dir = tempfile::tempdir().unwrap();
        let failure = init_reading(dir.path(), |_| Err(Errno::IO.into())).unwrap_err();
        assert_eq!(failure.code, ErrorCode::Io);
        assert_eq!(names(&dir), [""; 0]);
        assert!(is_temp_name(&probe_name().unwrap()));
    }

    #[test]
    fn looking_at_a_disk_that_is_taken_still_asks_for_its_mark() {
        let dir = tempfile::tempdir().unwrap();
        let id = init(dir.path()).unwrap();
        let _held = Disk::open(dir.path(), &id).unwrap();
        look(dir.path(), &id).unwrap();
        assert_eq!(code(look(dir.path(), "another")), ErrorCode::DiskMissing);
        fs::remove_file(dir.path().join(MARK)).unwrap();
        assert_eq!(code(look(dir.path(), &id)), ErrorCode::DiskMissing);
    }

    #[test]
    fn only_the_configured_disk_passes() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path().join("disk");
        fs::create_dir(&at).unwrap();
        let other = |id: &str| code(Disk::open(&at, id).unwrap().check());
        // Not mounted, or never prepared.
        assert_eq!(other("anything"), ErrorCode::DiskMissing);
        let id = init(&at).unwrap();
        assert_eq!(other("another"), ErrorCode::DiskMissing);
        assert_eq!(other(""), ErrorCode::DiskMissing);
        let disk = Disk::open(&at, &id).unwrap();
        disk.check().unwrap();
        for broken in ["{}", "{\"id\":\"x\",\"new\":1}", "not json"] {
            fs::write(at.join(MARK), broken).unwrap();
            assert_eq!(code(disk.check()), ErrorCode::DiskMissing, "{broken}");
        }
        fs::remove_file(at.join(MARK)).unwrap();
        assert_eq!(code(disk.check()), ErrorCode::DiskMissing);

        // Another folder takes its place, with the same mark: it is not the one held open.
        fs::write(at.join(MARK), format!("{{\"id\":\"{id}\"}}")).unwrap();
        disk.check().unwrap();
        fs::rename(&at, dir.path().join("moved")).unwrap();
        assert_eq!(code(disk.check()), ErrorCode::DiskMissing);
        fs::create_dir(&at).unwrap();
        fs::write(at.join(MARK), format!("{{\"id\":\"{id}\"}}")).unwrap();
        assert_eq!(code(disk.check()), ErrorCode::DiskMissing);
    }

    #[test]
    fn one_execution_at_a_time() {
        let dir = tempfile::tempdir().unwrap();
        let held = Disk::open(dir.path(), "id").unwrap();
        assert_eq!(code(Disk::open(dir.path(), "id")), ErrorCode::Busy);
        assert_eq!(code(init(dir.path())), ErrorCode::Busy);
        drop(held);
        Disk::open(dir.path(), "id").unwrap();
    }

    #[test]
    fn dates_are_written_in_utc() {
        for (seconds, written) in [
            (0, "1970-01-01T00:00:00Z"),
            (951_827_696, "2000-02-29T12:34:56Z"),
            (951_868_800, "2000-03-01T00:00:00Z"),
            (4_102_444_799, "2099-12-31T23:59:59Z"),
        ] {
            assert_eq!(utc(seconds), written);
        }
    }

    #[test]
    fn a_disk_that_is_not_there_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path().join("gone");
        assert_eq!(code(Disk::open(&at, "id")), ErrorCode::DiskMissing);
        assert_eq!(code(init(&at)), ErrorCode::DiskMissing);
        assert!(!at.exists());
    }
}
