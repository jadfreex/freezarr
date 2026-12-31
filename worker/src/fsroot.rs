//! Access confined to one folder.
//!
//! Every path is relative to the root. The kernel refuses to leave it or to follow a symlink
//! (`openat2` with `BENEATH` and `NO_SYMLINKS`), and whatever creates, renames or deletes
//! works on an open parent folder and a single name.

use std::ffi::{OsStr, OsString};
use std::fs::{File, FileTimes, Metadata};
use std::io;
use std::os::fd::OwnedFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rustix::fs::{
    AtFlags, Dir, FlockOperation, Mode, OFlags, RenameFlags, ResolveFlags, fchmod, flock, fstat,
    fstatvfs, fsync, mkdirat, open, openat, openat2, renameat, renameat_with, unlinkat,
};
use rustix::io::Errno;

use crate::protocol::RelPath;
use crate::protocol::agent::{RmdirOutcome, is_temp_name};
use crate::protocol::web::{ErrorCode, FileInfo};

/// How folders are opened: readable, so that they can be listed and synced.
const FOLDER: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::CLOEXEC);

/// Why something could not be done with the files.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct Failure {
    pub code: ErrorCode,
    pub message: String,
}

impl Failure {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// The same failure, saying which file it was: the messages here do not.
    pub fn at(self, path: &str) -> Self {
        Self::new(self.code, format!("{path}: {}", self.message))
    }
}

impl From<Errno> for Failure {
    fn from(errno: Errno) -> Self {
        let code = match errno {
            Errno::NOSPC | Errno::DQUOT => ErrorCode::NoSpace,
            // A symlink, or a way out of the root.
            Errno::LOOP | Errno::XDEV => ErrorCode::Unsupported,
            // What should be there is not.
            Errno::NOENT => ErrorCode::Changed,
            Errno::EXIST | Errno::NOTDIR | Errno::ISDIR => ErrorCode::Conflict,
            _ => ErrorCode::Io,
        };
        Self::new(code, io::Error::from(errno).to_string())
    }
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        match Errno::from_io_error(&error) {
            Some(errno) => errno.into(),
            None => Self::new(ErrorCode::Io, error.to_string()),
        }
    }
}

/// What [`Root::rename_noreplace`] did.
#[must_use]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Renamed {
    Done,
    /// Something is already there, and nothing changed.
    Taken,
}

/// A folder that nothing done through it can leave.
pub struct Root(OwnedFd);

impl Root {
    /// `path` comes from whoever runs the program: symlinks in it are followed.
    pub fn new(path: &Path) -> io::Result<Self> {
        Ok(Self(open(path, FOLDER, Mode::empty())?))
    }

    /// Opens `rel` without ever leaving the root or following a symlink.
    pub fn open_beneath(&self, rel: &str, flags: OFlags) -> Result<OwnedFd, Errno> {
        openat2(
            &self.0,
            rel,
            flags | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_MAGICLINKS,
        )
    }

    /// Opens a regular file to read it.
    pub fn open_file(&self, rel: &str) -> Result<File, Failure> {
        // Without `NONBLOCK`, opening a FIFO waits for someone to write to it.
        let file = File::from(self.open_beneath(rel, OFlags::RDONLY | OFlags::NONBLOCK)?);
        if !file.metadata()?.is_file() {
            return Err(Failure::new(ErrorCode::Unsupported, "not a regular file"));
        }
        Ok(file)
    }

    /// The open folder that holds `rel`, and the last name of `rel`.
    pub fn parent<'a>(&self, rel: &'a str) -> Result<(OwnedFd, &'a str), Errno> {
        let (folder, name) = match rel.rsplit_once('/') {
            Some(("", name)) => ("/", name),
            Some(split) => split,
            None => (".", rel),
        };
        // With ".." as the name, the `*at` call that gets it would leave the folder.
        if matches!(name, "" | "." | "..") {
            return Err(Errno::INVAL);
        }
        Ok((self.open_beneath(folder, FOLDER)?, name))
    }

    /// Creates whatever is missing of `rel`, and gives `mode` to what it creates.
    pub fn mkdir_all(&self, rel: &str, mode: Mode) -> Result<(), Errno> {
        for end in rel.match_indices('/').map(|(i, _)| i).chain([rel.len()]) {
            let prefix = &rel[..end];
            match self.open_beneath(prefix, FOLDER) {
                Ok(_) => continue,
                Err(Errno::NOENT) => {}
                Err(e) => return Err(e),
            }
            let (parent, name) = self.parent(prefix)?;
            let created = match mkdirat(&parent, name, mode) {
                Ok(()) => true,
                Err(Errno::EXIST) => false,
                Err(e) => return Err(e),
            };
            let folder = self.open_beneath(prefix, FOLDER)?;
            if created {
                // `mkdirat` applies the umask and ignores the set-group-ID bit.
                fchmod(&folder, mode)?;
                fsync(&parent)?;
            }
        }
        Ok(())
    }

    /// Renames a file without ever replacing what is at `to`, and syncs its folder.
    pub fn rename_noreplace(&self, from: &str, to: &str) -> Result<Renamed, Failure> {
        let (from_folder, from_name) = self.parent(from)?;
        let (to_folder, to_name) = self.parent(to)?;
        let flags = RenameFlags::NOREPLACE;
        match renameat_with(&from_folder, from_name, &to_folder, to_name, flags) {
            Ok(()) => {}
            Err(Errno::EXIST) => return Ok(Renamed::Taken),
            // What a filesystem that does not know the flag answers, NFS among them.
            Err(Errno::INVAL) => {
                return Err(Failure::new(
                    ErrorCode::Unsupported,
                    "the filesystem cannot rename without overwriting",
                ));
            }
            Err(e) => return Err(e.into()),
        }
        fsync(&to_folder)?;
        Ok(Renamed::Done)
    }

    /// Deletes a folder only if it is empty. One that is not there counts as deleted.
    pub fn rmdir_empty(&self, rel: &str) -> Result<RmdirOutcome, Errno> {
        let removed = self
            .parent(rel)
            .and_then(|(folder, name)| unlinkat(&folder, name, AtFlags::REMOVEDIR));
        match removed {
            Ok(()) | Err(Errno::NOENT) => Ok(RmdirOutcome::Removed),
            Err(Errno::NOTEMPTY | Errno::EXIST) => Ok(RmdirOutcome::NotEmpty),
            Err(e) => Err(e),
        }
    }

    /// Creates a file that was not there, and opens it to write.
    pub fn create_new(&self, rel: &str, mode: Mode) -> Result<File, Errno> {
        let (folder, name) = self.parent(rel)?;
        let flags =
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        Ok(File::from(openat(&folder, name, flags, mode)?))
    }

    /// Opens a temporary of freezarr to read and write it, creating it if it is not there. It
    /// must be a file with one name: with more, it is also someone else's.
    pub fn open_temporary(&self, rel: &str) -> Result<File, Failure> {
        let (folder, name) = self.parent(rel)?;
        if !is_temp_name(name) {
            return Err(Failure::new(
                ErrorCode::Unsupported,
                "not the name of a freezarr temporary",
            ));
        }
        // `NONBLOCK`: a FIFO with that name must fail, not wait for a reader.
        let flags =
            OFlags::RDWR | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let file = File::from(openat(&folder, name, flags, Mode::RUSR | Mode::WUSR)?);
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.nlink() != 1 {
            return Err(Failure::new(
                ErrorCode::Unsupported,
                "the temporary is not a file of its own",
            ));
        }
        Ok(file)
    }

    /// Renames over what is at `to`, and syncs its folder. Only the manifest of a unit is ever
    /// replaced; every other rename is [`Root::rename_noreplace`].
    pub fn replace(&self, from: &str, to: &str) -> Result<(), Errno> {
        let (from_folder, from_name) = self.parent(from)?;
        let (to_folder, to_name) = self.parent(to)?;
        renameat(&from_folder, from_name, &to_folder, to_name)?;
        fsync(&to_folder)
    }

    /// Syncs the folder that holds `rel`.
    pub fn sync_parent(&self, rel: &str) -> Result<(), Errno> {
        fsync(&self.parent(rel)?.0)
    }

    /// What one folder holds: each name and what it is, a symlink being itself and not what it
    /// points at.
    pub fn entries(&self, rel: &str) -> Result<Vec<(OsString, Metadata)>, Failure> {
        let folder = self.open_beneath(rel, FOLDER)?;
        let mut entries = Vec::new();
        for entry in Dir::read_from(&folder)? {
            let entry = entry?;
            let name = entry.file_name().to_bytes();
            if matches!(name, b"." | b"..") {
                continue;
            }
            let name = OsStr::from_bytes(name).to_owned();
            let metadata = stat_at(&folder, &name)?;
            entries.push((name, metadata));
        }
        Ok(entries)
    }

    /// Deletes one file and syncs its folder. One that is not there counts as deleted.
    pub fn remove_file(&self, rel: &str) -> Result<(), Errno> {
        let removed = self.parent(rel).and_then(|(folder, name)| {
            unlinkat(&folder, name, AtFlags::empty())?;
            fsync(&folder)
        });
        match removed {
            Ok(()) | Err(Errno::NOENT) => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// Takes the lock that keeps two executions apart. `false` if another process has it.
    /// Release it with [`Root::unlock`]: closing the folder is not enough while a process that
    /// is being started still has a copy of the descriptor.
    pub fn try_lock(&self) -> Result<bool, Errno> {
        match flock(&self.0, FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => Ok(true),
            Err(Errno::WOULDBLOCK) => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub fn unlock(&self) -> Result<(), Errno> {
        flock(&self.0, FlockOperation::Unlock)
    }

    /// Whether `other` is the same folder, on the same filesystem.
    pub fn is_same(&self, other: &Root) -> Result<bool, Errno> {
        let (this, that) = (fstat(&self.0)?, fstat(&other.0)?);
        Ok((this.st_dev, this.st_ino) == (that.st_dev, that.st_ino))
    }

    /// Bytes that the user running this can still write on the filesystem where `dir` is, or
    /// would be once created.
    pub fn free_bytes(&self, dir: &str) -> Result<u64, Errno> {
        Ok(self.space(dir)?.0)
    }

    /// [`Root::free_bytes`] and the size of that filesystem.
    pub fn space(&self, dir: &str) -> Result<(u64, u64), Errno> {
        let filesystem = fstatvfs(self.closest_folder(dir)?)?;
        let bytes = |blocks: u64| blocks.saturating_mul(filesystem.f_frsize);
        Ok((bytes(filesystem.f_bavail), bytes(filesystem.f_blocks)))
    }

    /// `dir`, or the closest folder above it that is there, down to the root.
    fn closest_folder(&self, dir: &str) -> Result<OwnedFd, Errno> {
        let mut folder = dir;
        loop {
            match self.open_beneath(folder, FOLDER) {
                Err(Errno::NOENT) if folder != "." => {
                    folder = folder.rsplit_once('/').map_or(".", |(above, _)| above);
                }
                opened => return opened,
            }
        }
    }

    /// Every file under `dir`, ordered, with paths relative to it. None if `dir` is not there.
    /// Fails on anything that is neither a file nor a folder.
    pub fn list(&self, dir: &str) -> Result<Vec<FileInfo>, Failure> {
        let folder = match self.open_beneath(dir, FOLDER) {
            Err(Errno::NOENT) => return Ok(Vec::new()),
            folder => folder?,
        };
        let mut files = Vec::new();
        walk(&folder, "", &mut files)?;
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }
}

/// The metadata of `name` in `folder`; of the link itself if it is a symlink.
pub fn stat_at(folder: &OwnedFd, name: impl rustix::path::Arg) -> Result<Metadata, Errno> {
    let flags = OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let file = File::from(openat(folder, name, flags, Mode::empty())?);
    file.metadata()
        .map_err(|e| Errno::from_io_error(&e).unwrap_or(Errno::IO))
}

/// The modification time as the protocols write it: nanoseconds, in text.
pub fn mtime_ns(metadata: &Metadata) -> String {
    (i128::from(metadata.mtime()) * 1_000_000_000 + i128::from(metadata.mtime_nsec())).to_string()
}

/// The opposite of [`mtime_ns`].
pub fn system_time(mtime_ns: &str) -> Result<SystemTime, Failure> {
    const SECOND: u128 = 1_000_000_000;
    let time = mtime_ns.parse::<i128>().ok().and_then(|ns| {
        let seconds = u64::try_from(ns.unsigned_abs() / SECOND).ok()?;
        let distance = Duration::new(seconds, (ns.unsigned_abs() % SECOND) as u32);
        if ns < 0 {
            UNIX_EPOCH.checked_sub(distance)
        } else {
            UNIX_EPOCH.checked_add(distance)
        }
    });
    time.ok_or_else(|| {
        Failure::new(
            ErrorCode::Unsupported,
            "mtime_ns is not a time in nanoseconds",
        )
    })
}

/// Sets the modification date of an open file, and nothing else.
pub fn set_modified(file: &File, modified: SystemTime) -> io::Result<()> {
    file.set_times(FileTimes::new().set_modified(modified))
}

fn walk(folder: &OwnedFd, prefix: &str, files: &mut Vec<FileInfo>) -> Result<(), Failure> {
    let unsupported = |message| Failure::new(ErrorCode::Unsupported, message);
    for entry in Dir::read_from(folder)? {
        let entry = entry?;
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        let name = name.to_str().map_err(|_| {
            let shown = name.to_string_lossy();
            unsupported(format!("{prefix}{shown}: the name is not UTF-8"))
        })?;
        let path = format!("{prefix}{name}");
        let metadata = stat_at(folder, name)?;
        if metadata.is_dir() {
            let child = openat(folder, name, FOLDER | OFlags::NOFOLLOW, Mode::empty())?;
            walk(&child, &format!("{path}/"), files)?;
        } else if metadata.is_file() {
            files.push(FileInfo {
                path: RelPath::try_from(path).map_err(|e| unsupported(e.to_string()))?,
                size: metadata.len(),
                mtime_ns: mtime_ns(&metadata),
                ino: metadata.ino().to_string(),
                nlink: u32::try_from(metadata.nlink()).unwrap_or(u32::MAX),
                sha256: None,
            });
        } else {
            return Err(unsupported(format!(
                "{path}: neither a regular file nor a folder"
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::os::unix::net::UnixListener;

    use tempfile::TempDir;

    use super::*;

    #[test]
    fn times_keep_their_nanoseconds_on_both_sides_of_1970() {
        let second = Duration::from_secs(1);
        assert_eq!(
            system_time("-1000000001").unwrap(),
            UNIX_EPOCH - second - Duration::from_nanos(1)
        );
        assert_eq!(system_time("1000000000").unwrap(), UNIX_EPOCH + second);
        assert!(system_time("now").is_err());
    }

    /// A root, with something to escape to next to it.
    fn sandbox() -> (TempDir, Root) {
        let dir = tempfile::tempdir().unwrap();
        let at = |rel: &str| dir.path().join(rel);
        fs::create_dir_all(at("root/a")).unwrap();
        fs::create_dir(at("outside")).unwrap();
        fs::write(at("outside/x"), "outside").unwrap();
        fs::write(at("x"), "outside").unwrap();
        fs::write(at("root/inside"), "inside").unwrap();
        symlink("../outside/x", at("root/final")).unwrap();
        symlink("../outside", at("root/middle")).unwrap();
        let root = Root::new(&at("root")).unwrap();
        (dir, root)
    }

    /// Five ways out of the root, and how the kernel refuses each one.
    fn escapes(dir: &TempDir) -> [(String, Errno); 5] {
        let absolute = dir.path().join("outside/x");
        [
            ("../x".into(), Errno::XDEV),
            (absolute.to_str().unwrap().into(), Errno::XDEV),
            ("a/../../x".into(), Errno::XDEV),
            ("final".into(), Errno::LOOP),
            ("middle/x".into(), Errno::LOOP),
        ]
    }

    fn assert_outside_is_untouched(dir: &TempDir) {
        for file in ["outside/x", "x"] {
            assert_eq!(
                fs::read_to_string(dir.path().join(file)).unwrap(),
                "outside"
            );
        }
        assert_eq!(fs::read_dir(dir.path().join("outside")).unwrap().count(), 1);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    }

    #[test]
    fn nothing_is_opened_outside_the_root() {
        let (dir, root) = sandbox();
        for (path, errno) in escapes(&dir) {
            let refused = root.open_beneath(&path, OFlags::RDONLY).unwrap_err();
            // Of a `..`, openat2 cannot be sure while something on the system is being renamed,
            // and then it says so instead. The path is refused all the same.
            let unsure = refused == Errno::AGAIN && path.split('/').any(|part| part == "..");
            assert!(refused == errno || unsure, "{path}: {refused}");
            assert!(root.open_file(&path).is_err(), "{path}");
        }
    }

    #[test]
    fn nothing_is_changed_outside_the_root() {
        let (dir, root) = sandbox();
        for (path, _) in escapes(&dir) {
            assert!(root.mkdir_all(&path, Mode::RWXU).is_err(), "{path}");
            assert!(root.list(&path).is_err(), "{path}");
            assert!(root.free_bytes(&path).is_err(), "{path}");
            assert!(root.rmdir_empty(&path).is_err(), "{path}");
            let onto = root.rename_noreplace("inside", &path);
            assert_ne!(onto, Ok(Renamed::Done), "{path}");
            // As a source, a final symlink is renamed itself, which stays inside.
            if path != "final" {
                assert!(root.rename_noreplace(&path, "moved").is_err(), "{path}");
            }
        }
        assert_outside_is_untouched(&dir);
        assert!(dir.path().join("root/inside").exists());
    }

    #[test]
    fn a_link_that_stays_inside_is_not_followed_either() {
        let (dir, root) = sandbox();
        symlink("inside", dir.path().join("root/to-file")).unwrap();
        symlink("a", dir.path().join("root/to-folder")).unwrap();
        for path in ["to-file", "to-folder"] {
            let opened = root.open_beneath(path, OFlags::RDONLY);
            assert_eq!(opened.unwrap_err(), Errno::LOOP, "{path}");
        }
        assert_eq!(root.mkdir_all("to-folder/b", Mode::RWXU), Err(Errno::LOOP));
        assert!(!dir.path().join("root/a/b").exists());
    }

    #[test]
    fn a_name_that_moves_is_not_a_name() {
        let (_dir, root) = sandbox();
        for path in ["a/..", "a/.", "a/", "..", ".", ""] {
            assert_eq!(root.parent(path).unwrap_err(), Errno::INVAL, "{path:?}");
        }
    }

    #[test]
    fn missing_folders_are_created_with_the_mode() {
        let (dir, root) = sandbox();
        let mode = |rel: &str| {
            let metadata = fs::metadata(dir.path().join("root").join(rel)).unwrap();
            metadata.permissions().mode() & 0o7777
        };
        let existing = mode("a");
        let wanted = Mode::from_raw_mode(0o2775);
        root.mkdir_all("a/b/c", wanted).unwrap();
        root.mkdir_all("a/b/c", wanted).unwrap();
        assert_eq!([mode("a/b"), mode("a/b/c")], [0o2775, 0o2775]);
        assert_eq!(mode("a"), existing);
        assert_eq!(root.mkdir_all("inside/b", wanted), Err(Errno::NOTDIR));
    }

    #[test]
    fn only_empty_folders_are_deleted() {
        let (dir, root) = sandbox();
        fs::write(dir.path().join("root/a/file"), "").unwrap();
        assert_eq!(root.rmdir_empty("a"), Ok(RmdirOutcome::NotEmpty));
        assert!(dir.path().join("root/a/file").exists());
        fs::remove_file(dir.path().join("root/a/file")).unwrap();
        for _ in 0..2 {
            assert_eq!(root.rmdir_empty("a"), Ok(RmdirOutcome::Removed));
        }
        assert_eq!(root.rmdir_empty("gone/a"), Ok(RmdirOutcome::Removed));
        assert!(root.rmdir_empty("inside").is_err());
        assert!(dir.path().join("root/inside").exists());
    }

    #[test]
    fn a_rename_does_not_replace() {
        let (dir, root) = sandbox();
        let at = |rel: &str| dir.path().join("root").join(rel);
        fs::write(at("a/new"), "new").unwrap();
        assert_eq!(root.rename_noreplace("a/new", "inside"), Ok(Renamed::Taken));
        assert_eq!(fs::read_to_string(at("inside")).unwrap(), "inside");
        assert_eq!(root.rename_noreplace("a/new", "a/newer"), Ok(Renamed::Done));
        assert_eq!(fs::read_to_string(at("a/newer")).unwrap(), "new");
    }

    #[test]
    fn a_rename_the_kernel_calls_invalid_is_unsupported() {
        // A test cannot mount a filesystem without `RENAME_NOREPLACE`. The kernel gives the
        // same answer to a folder moved under itself.
        let (dir, root) = sandbox();
        let failure = root.rename_noreplace("a", "a/under").unwrap_err();
        assert_eq!(failure.code, ErrorCode::Unsupported);
        assert!(failure.message.contains("without overwriting"), "{failure}");
        assert!(dir.path().join("root/a").is_dir());
    }

    #[test]
    fn space_is_measured_at_the_closest_folder_that_is_there() {
        let (dir, root) = sandbox();
        let at = |rel: &str| dir.path().join("root").join(rel);
        fs::create_dir(at("a/b")).unwrap();
        for (asked, measured) in [
            ("a/b", "a/b"),
            ("a/b/gone", "a/b"),
            ("a/gone/deeper/still", "a"),
            ("gone/deeper", "."),
        ] {
            let folder = File::from(root.closest_folder(asked).unwrap());
            let inode = |m: Metadata| m.ino();
            assert_eq!(
                inode(folder.metadata().unwrap()),
                inode(fs::metadata(at(measured)).unwrap()),
                "{asked}"
            );
            assert!(root.free_bytes(asked).unwrap() > 0, "{asked}");
        }
        // A link is refused, also when what is asked for under it is not there.
        for path in ["middle", "middle/gone/deeper", "final", "final/gone"] {
            assert_eq!(root.free_bytes(path), Err(Errno::LOOP), "{path}");
        }
        // A file is in the way: nothing can be created under it.
        assert_eq!(root.free_bytes("inside/gone"), Err(Errno::NOTDIR));
    }

    #[test]
    fn a_listing_is_recursive_and_ordered() {
        let (dir, root) = sandbox();
        let at = |rel: &str| dir.path().join("root").join(rel);
        fs::create_dir_all(at("u/sub")).unwrap();
        fs::write(at("u/z"), "1234").unwrap();
        fs::write(at("u/sub/y"), "").unwrap();
        fs::write(at("u/.hidden"), "").unwrap();
        fs::hard_link(at("u/z"), at("z-link")).unwrap();

        let files = root.list("u").unwrap();
        let paths: Vec<_> = files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, [".hidden", "sub/y", "z"]);
        let z = &files[2];
        let metadata = fs::metadata(at("u/z")).unwrap();
        assert_eq!((z.size, z.nlink, &z.sha256), (4, 2, &None));
        assert_eq!(z.ino, metadata.ino().to_string());
        assert_eq!(z.mtime_ns, mtime_ns(&metadata));

        assert_eq!(root.list("u/gone"), Ok(Vec::new()));
        assert_eq!(root.list("gone/u"), Ok(Vec::new()));
        assert_eq!(root.list("u/z").unwrap_err().code, ErrorCode::Conflict);
    }

    #[test]
    fn a_listing_refuses_what_is_not_a_file_or_a_folder() {
        let (dir, root) = sandbox();
        let at = |rel: &str| dir.path().join("root").join(rel);
        let refused = |dir: &str| {
            let failure = root.list(dir).unwrap_err();
            assert_eq!(failure.code, ErrorCode::Unsupported, "{dir}: {failure}");
        };

        fs::create_dir(at("link")).unwrap();
        symlink("../inside", at("link/l")).unwrap();
        refused("link");

        fs::create_dir(at("socket")).unwrap();
        let _socket = UnixListener::bind(at("socket/s")).unwrap();
        refused("socket");

        fs::create_dir(at("latin1")).unwrap();
        fs::write(at("latin1").join(OsStr::from_bytes(b"\xf1")), "").unwrap();
        refused("latin1");
    }
}
