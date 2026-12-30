//! The library agent: reads, writes and deletes inside one folder, for the executor
//! that starts it over SSH, and ends when its input does. Its log is the standard error.
//!
//! It has no way to delete a folder together with what it holds.

use std::fs::{File, FileTimes, Metadata, Permissions};
use std::io::{self, BufRead, Write};
use std::os::unix::fs::{FileExt, MetadataExt, PermissionsExt};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::Context;
use rustix::fs::{AtFlags, Mode, OFlags, fsync, openat, unlinkat};
use rustix::io::Errno;

use crate::fsroot::{Failure, Renamed, Root, mtime_ns, stat_at};
use crate::hash::hash_from_disk;
use crate::protocol::ProtocolVersion;
use crate::protocol::agent::{
    FrameError, MAX_BODY, RemoveOutcome, Request, Response, is_temp_name, read_frame, write_frame,
};
use crate::protocol::web::ErrorCode;

#[derive(clap::Args)]
pub struct Args {
    /// The only folder the agent reaches.
    #[arg(long)]
    pub root: PathBuf,
    /// Permissions of the files it commits, in octal.
    #[arg(long, default_value = "664", value_parser = octal_mode)]
    pub file_mode: u32,
    /// Permissions of the folders it creates, in octal.
    #[arg(long, default_value = "2775", value_parser = octal_mode)]
    pub dir_mode: u32,
}

fn octal_mode(text: &str) -> Result<u32, String> {
    match u32::from_str_radix(text, 8) {
        Ok(mode) if mode <= 0o7777 => Ok(mode),
        _ => Err("expected an octal mode such as 664".to_owned()),
    }
}

pub fn run(args: Args) -> anyhow::Result<()> {
    Agent::new(&args)?.serve(&mut io::stdin().lock(), &mut io::stdout().lock())
}

pub struct Agent {
    root: Root,
    file_mode: u32,
    dir_mode: Mode,
    /// Dates a file that was already there. Only the tests replace it: they cannot make a file
    /// of another user, which is what the system refuses to date.
    set_date: fn(&File, SystemTime) -> io::Result<()>,
}

fn set_modified(file: &File, modified: SystemTime) -> io::Result<()> {
    file.set_times(FileTimes::new().set_modified(modified))
}

impl Agent {
    pub fn new(args: &Args) -> anyhow::Result<Self> {
        let root = Root::new(&args.root)
            .with_context(|| format!("cannot open the root {}", args.root.display()))?;
        Ok(Self {
            root,
            file_mode: args.file_mode,
            dir_mode: Mode::from_raw_mode(args.dir_mode),
            set_date: set_modified,
        })
    }

    /// Answers one request after another until the input ends.
    pub fn serve(&self, input: &mut impl BufRead, output: &mut impl Write) -> anyhow::Result<()> {
        let (mut body, mut reply) = (Vec::new(), Vec::new());
        let mut greeted = false;
        loop {
            let request = match read_frame::<Request>(input, &mut body) {
                Ok(Some(request)) => request,
                Ok(None) => return Ok(()),
                Err(error) => {
                    // What follows cannot be trusted: say why, if anyone is still there, and
                    // leave.
                    let why = failed(unsupported(error.to_string()));
                    let _ = write_frame(output, &why, &[]);
                    return Err(error.into());
                }
            };
            reply.clear();
            let result = if !body.is_empty() && !matches!(request, Request::Write { .. }) {
                Err(unsupported("only write takes a body"))
            } else if !greeted && !matches!(request, Request::Hello { .. }) {
                Err(unsupported("hello comes first"))
            } else {
                self.handle(&request, &body, &mut reply)
            };
            greeted |= matches!(result, Ok(Response::Hello { .. }));
            let response = result.unwrap_or_else(|failure| {
                reply.clear();
                failed(failure)
            });
            match write_frame(output, &response, &reply) {
                Err(FrameError::LineTooLong) => {
                    let why = unsupported("the answer does not fit in one message");
                    write_frame(output, &failed(why), &[])?;
                }
                written => written?,
            }
        }
    }

    /// Does what `request` asks. What `read` reads goes into `reply`.
    fn handle(
        &self,
        request: &Request,
        body: &[u8],
        reply: &mut Vec<u8>,
    ) -> Result<Response, Failure> {
        Ok(match request {
            Request::Hello { .. } => Response::Hello {
                protocol: ProtocolVersion::CURRENT,
                version: env!("CARGO_PKG_VERSION").to_owned(),
            },
            Request::List { dir } => Response::List {
                files: self.root.list(dir.as_str())?,
            },
            Request::Space { dir } => Response::Space {
                free_bytes: self.root.free_bytes(dir.as_str())?,
            },
            Request::Read { path, offset, len } => {
                self.read(path.as_str(), *offset, *len, reply)?;
                Response::Read {}
            }
            Request::Hash { path } => Response::Hash {
                sha256: self.hash(path.as_str())?,
            },
            Request::Write { path, offset } => Response::Write {
                written: self.write(path.as_str(), *offset, body)?,
            },
            Request::Commit {
                tmp,
                path,
                size,
                sha256,
                mtime_ns,
            } => {
                self.commit(tmp.as_str(), path.as_str(), *size, sha256, mtime_ns)?;
                Response::Commit {}
            }
            Request::Mkdir { dir } => {
                self.root.mkdir_all(dir.as_str(), self.dir_mode)?;
                Response::Mkdir {}
            }
            Request::Remove {
                path,
                size,
                mtime_ns,
                ino,
            } => Response::Remove {
                outcome: self.remove(path.as_str(), *size, mtime_ns, ino)?,
            },
            Request::RmdirEmpty { dir } => Response::RmdirEmpty {
                outcome: self.root.rmdir_empty(dir.as_str())?,
            },
        })
    }

    fn read(&self, path: &str, offset: u64, len: u64, reply: &mut Vec<u8>) -> Result<(), Failure> {
        let len = usize::try_from(len)
            .ok()
            .filter(|&len| len <= MAX_BODY)
            .ok_or_else(|| unsupported("read asks for more than one body holds"))?;
        let file = self.root.open_file(path)?;
        reply.resize(len, 0);
        let mut done = 0;
        while done < len {
            match file.read_at(&mut reply[done..], offset.saturating_add(done as u64)) {
                Ok(0) => break,
                Ok(n) => done += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e.into()),
            }
        }
        reply.truncate(done);
        Ok(())
    }

    fn hash(&self, path: &str) -> Result<String, Failure> {
        // Says why, if it is not a file that can be read.
        self.root.open_file(path)?;
        Ok(hash_from_disk(&self.root, path)?)
    }

    /// Writes `body` into a temporary from `offset` on. Whatever was after `offset` goes.
    fn write(&self, path: &str, offset: u64, body: &[u8]) -> Result<u64, Failure> {
        require_temp(path)?;
        let (folder, name) = self.root.parent(path)?;
        // `NONBLOCK`: a FIFO with that name must fail, not wait for a reader.
        let flags = OFlags::WRONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let file = match openat(&folder, name, flags, Mode::empty()) {
            Err(Errno::NOENT) if offset == 0 => openat(
                &folder,
                name,
                flags | OFlags::CREATE | OFlags::EXCL,
                Mode::RUSR | Mode::WUSR,
            ),
            file => file,
        };
        let file = File::from(file?);
        let metadata = file.metadata()?;
        require_own_file(&metadata)?;
        if offset > metadata.len() {
            return Err(Failure::new(
                ErrorCode::Changed,
                "the temporary is shorter than the offset",
            ));
        }
        file.set_len(offset)?;
        file.write_all_at(body, offset)?;
        Ok(body.len() as u64)
    }

    /// Turns a temporary into its final file: only if the disk holds what was sent, and never
    /// over another file.
    fn commit(
        &self,
        tmp: &str,
        path: &str,
        size: u64,
        sha256: &str,
        mtime: &str,
    ) -> Result<(), Failure> {
        require_temp(tmp)?;
        let modified = system_time(mtime)?;
        let file = self.root.open_file(tmp)?;
        let temporary = file.metadata()?;
        require_own_file(&temporary)?;
        if temporary.len() != size || hash_from_disk(&self.root, tmp)? != sha256 {
            return Err(Failure::new(
                ErrorCode::HashMismatch,
                "the temporary is not what was sent",
            ));
        }
        file.set_permissions(Permissions::from_mode(self.file_mode))?;
        set_modified(&file, modified)?;
        file.sync_all()?;
        match self.root.rename_noreplace(tmp, path)? {
            Renamed::Done => Ok(()),
            Renamed::Taken => self.reuse(tmp, &temporary, path, sha256, modified),
        }
    }

    /// Something is already at `path`. With the same content it stays, takes the date of the
    /// commit and the temporary goes. With anything else, or if it cannot be dated, both
    /// stay.
    fn reuse(
        &self,
        tmp: &str,
        temporary: &Metadata,
        path: &str,
        sha256: &str,
        modified: SystemTime,
    ) -> Result<(), Failure> {
        let (folder, name) = self.root.parent(path)?;
        let there = stat_at(&folder, name)?;
        let same = there.is_file()
            // Not the temporary itself, under the same name or another one.
            && (there.dev(), there.ino()) != (temporary.dev(), temporary.ino())
            && there.len() == temporary.len()
            && hash_from_disk(&self.root, path)? == sha256;
        if !same {
            return Err(Failure::new(
                ErrorCode::Conflict,
                "something else is already there",
            ));
        }
        if there.modified()? != modified {
            // The date is all that changes: not its permissions, owner or content.
            let file = self.root.open_file(path)?;
            (self.set_date)(&file, modified).map_err(|e| match e.kind() {
                io::ErrorKind::PermissionDenied => Failure::new(
                    ErrorCode::Conflict,
                    "the same file is already there with another date, which only its owner \
                     can change",
                ),
                _ => e.into(),
            })?;
            file.sync_all()?;
        }
        // It may come from an attempt that died before the folder reached the disk.
        fsync(&folder)?;
        let (folder, name) = self.root.parent(tmp)?;
        unlinkat(&folder, name, AtFlags::empty())?;
        Ok(())
    }

    /// Deletes a file only if it is still the one that was listed: same size, time and inode.
    fn remove(
        &self,
        path: &str,
        size: u64,
        mtime: &str,
        ino: &str,
    ) -> Result<RemoveOutcome, Failure> {
        let found = self.root.parent(path).and_then(|(folder, name)| {
            let metadata = stat_at(&folder, name)?;
            Ok((folder, name, metadata))
        });
        let (folder, name, metadata) = match found {
            Err(Errno::NOENT) => return Ok(RemoveOutcome::Missing),
            found => found?,
        };
        if !metadata.is_file()
            || metadata.len() != size
            || mtime_ns(&metadata) != mtime
            || metadata.ino().to_string() != ino
        {
            return Err(Failure::new(
                ErrorCode::Changed,
                "the file is not the one that was listed",
            ));
        }
        match unlinkat(&folder, name, AtFlags::empty()) {
            Ok(()) => Ok(RemoveOutcome::Removed),
            Err(Errno::NOENT) => Ok(RemoveOutcome::Missing),
            Err(e) => Err(e.into()),
        }
    }
}

fn failed(failure: Failure) -> Response {
    Response::Failed {
        code: failure.code,
        message: failure.message,
    }
}

fn unsupported(message: impl Into<String>) -> Failure {
    Failure::new(ErrorCode::Unsupported, message)
}

fn require_temp(path: &str) -> Result<(), Failure> {
    if is_temp_name(path.rsplit('/').next().unwrap_or(path)) {
        Ok(())
    } else {
        Err(unsupported("not the name of a freezarr temporary"))
    }
}

/// A temporary of ours is a file with one name. With more, it is also someone else's file.
fn require_own_file(temporary: &Metadata) -> Result<(), Failure> {
    if temporary.is_file() && temporary.nlink() == 1 {
        Ok(())
    } else {
        Err(unsupported("the temporary is not a file of its own"))
    }
}

/// The opposite of [`mtime_ns`].
fn system_time(mtime_ns: &str) -> Result<SystemTime, Failure> {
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
    time.ok_or_else(|| unsupported("mtime_ns is not a time in nanoseconds"))
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::symlink;

    use sha2::{Digest, Sha256};
    use tempfile::TempDir;

    use super::*;
    use crate::protocol::RelPath;
    use crate::protocol::agent::{MAX_LINE, RmdirOutcome};
    use crate::protocol::web::FileInfo;

    const MTIME: &str = "1700000000123456789";
    const COMMITTED: Response = Response::Commit {};
    const REMOVED: Response = Response::Remove {
        outcome: RemoveOutcome::Removed,
    };
    const NOT_EMPTY: Response = Response::RmdirEmpty {
        outcome: RmdirOutcome::NotEmpty,
    };

    fn rel(path: &str) -> RelPath {
        RelPath::try_from(path.to_owned()).unwrap()
    }

    fn sha256(content: &[u8]) -> String {
        let hash = Sha256::digest(content);
        hash.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn hello() -> Request {
        Request::Hello {
            protocol: ProtocolVersion::CURRENT,
        }
    }

    fn mkdir(dir: &str) -> Request {
        Request::Mkdir { dir: rel(dir) }
    }

    fn rmdir(dir: &str) -> Request {
        Request::RmdirEmpty { dir: rel(dir) }
    }

    fn space(dir: &str) -> Request {
        Request::Space { dir: rel(dir) }
    }

    fn commit(tmp: &str, path: &str, content: &[u8]) -> Request {
        Request::Commit {
            tmp: rel(tmp),
            path: rel(path),
            size: content.len() as u64,
            sha256: sha256(content),
            mtime_ns: MTIME.to_owned(),
        }
    }

    /// `remove` of a file as `list` of `dir` returned it.
    fn remove(dir: &str, file: &FileInfo) -> Request {
        Request::Remove {
            path: rel(&format!("{dir}/{}", file.path.as_str())),
            size: file.size,
            mtime_ns: file.mtime_ns.clone(),
            ino: file.ino.clone(),
        }
    }

    fn frames(requests: &[(Request, &[u8])]) -> Vec<u8> {
        let mut wire = Vec::new();
        for (request, body) in requests {
            write_frame(&mut wire, request, body).unwrap();
        }
        wire
    }

    struct Library {
        dir: TempDir,
        agent: Agent,
    }

    impl Library {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            fs::create_dir(dir.path().join("root")).unwrap();
            let args = Args {
                root: dir.path().join("root"),
                file_mode: 0o664,
                dir_mode: 0o2775,
            };
            let agent = Agent::new(&args).unwrap();
            Self { dir, agent }
        }

        fn path(&self, rel: &str) -> PathBuf {
            self.dir.path().join("root").join(rel)
        }

        fn put(&self, rel: &str, content: &str) {
            let path = self.path(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }

        fn content(&self, rel: &str) -> String {
            fs::read_to_string(self.path(rel)).unwrap()
        }

        fn date(&self, rel: &str) -> String {
            mtime_ns(&fs::metadata(self.path(rel)).unwrap())
        }

        fn mode(&self, rel: &str) -> u32 {
            let metadata = fs::metadata(self.path(rel)).unwrap();
            metadata.permissions().mode() & 0o7777
        }

        /// Runs a whole session over `input`: how it ended, and the answers.
        fn session(&self, input: &[u8]) -> (anyhow::Result<()>, Vec<(Response, Vec<u8>)>) {
            let mut wire = Vec::new();
            let ended = self.agent.serve(&mut &input[..], &mut wire);
            let (mut wire, mut body) = (&wire[..], Vec::new());
            let mut answers = Vec::new();
            while let Some(response) = read_frame(&mut wire, &mut body).unwrap() {
                answers.push((response, body.clone()));
            }
            (ended, answers)
        }

        /// A session with `hello` and one request.
        fn send(&self, request: Request, body: &[u8]) -> (Response, Vec<u8>) {
            let (ended, mut answers) = self.session(&frames(&[(hello(), b""), (request, body)]));
            ended.unwrap();
            assert_eq!(answers.len(), 2);
            answers.pop().unwrap()
        }

        fn ask(&self, request: Request) -> Response {
            self.send(request, b"").0
        }

        fn write(&self, path: &str, offset: u64, body: &[u8]) -> Response {
            let path = rel(path);
            self.send(Request::Write { path, offset }, body).0
        }

        fn list(&self, dir: &str) -> Vec<FileInfo> {
            match self.ask(Request::List { dir: rel(dir) }) {
                Response::List { files } => files,
                other => panic!("{other:?}"),
            }
        }
    }

    #[track_caller]
    fn assert_fails(response: Response, expected: ErrorCode) {
        match response {
            Response::Failed { code, .. } if code == expected => {}
            other => panic!("expected {expected:?}, got {other:?}"),
        }
    }

    #[test]
    fn odd_names_go_through_every_operation() {
        let long = "é".repeat(125);
        assert_eq!(long.len(), 250);
        let names = [
            "with a space",
            "'single' and \"double\" quotes",
            "two\nlines",
            "Amélie, ñandú, 日本",
            "back\\slash, `ticks` and $(x)",
            "-starts-with-a-dash",
            &long,
        ];
        let library = Library::new();
        for name in names {
            let folder = format!("tv/{name}");
            let file = format!("{folder}/{name}");
            let tmp = format!("{folder}/.freezarr-7-0.tmp");
            assert_eq!(library.ask(mkdir(&folder)), Response::Mkdir {});
            assert_eq!(
                library.write(&tmp, 0, b"hello "),
                Response::Write { written: 6 }
            );
            assert_eq!(
                library.write(&tmp, 6, b"world"),
                Response::Write { written: 5 }
            );
            assert_eq!(library.ask(commit(&tmp, &file, b"hello world")), COMMITTED);
            assert_eq!(library.mode(&folder), 0o2775);
            assert_eq!(library.mode(&file), 0o664);

            let files = library.list(&folder);
            assert_eq!(files.len(), 1, "{name:?}");
            assert_eq!(files[0].path.as_str(), name);
            assert_eq!((files[0].size, files[0].mtime_ns.as_str()), (11, MTIME));

            let path = rel(&file);
            let read = Request::Read {
                path: path.clone(),
                offset: 6,
                len: 100,
            };
            assert_eq!(
                library.send(read, b""),
                (Response::Read {}, b"world".to_vec())
            );
            assert_eq!(
                library.ask(Request::Hash { path }),
                Response::Hash {
                    sha256: sha256(b"hello world")
                }
            );
            assert_eq!(library.ask(rmdir(&folder)), NOT_EMPTY);
            assert_eq!(library.ask(remove(&folder, &files[0])), REMOVED);
            assert_eq!(
                library.ask(remove(&folder, &files[0])),
                Response::Remove {
                    outcome: RemoveOutcome::Missing
                }
            );
            assert_eq!(
                library.ask(rmdir(&folder)),
                Response::RmdirEmpty {
                    outcome: RmdirOutcome::Removed
                }
            );
            assert_eq!(library.list(&folder), []);
        }
    }

    #[test]
    fn space_is_asked_for_a_folder_that_may_not_be_there_yet() {
        let library = Library::new();
        library.put("tv/Show/Season 01/e1.mkv", "video");
        for dir in [
            "tv/Show/Season 01",
            "tv/Show/Season 02",
            "movies/Gone (2001)/Extras",
        ] {
            let answer = library.ask(space(dir));
            assert!(
                matches!(answer, Response::Space { free_bytes } if free_bytes > 0),
                "{dir}: {answer:?}"
            );
        }
        assert!(!library.path("movies").exists());
    }

    #[test]
    fn what_was_not_listed_is_never_deleted() {
        let library = Library::new();
        let season = "tv/Show/Season 01";
        library.put("tv/Show/Season 01/e1.mkv", "video");
        library.put("tv/Show/Season 01/e1.es.srt", "subtitle");
        let listed = library.list(season);
        // It arrives after the listing.
        library.put("tv/Show/Season 01/e1.fr.srt", "late");
        for file in &listed {
            assert_eq!(library.ask(remove(season, file)), REMOVED);
        }
        assert_eq!(library.ask(rmdir(season)), NOT_EMPTY);
        assert_eq!(library.ask(rmdir("tv/Show")), NOT_EMPTY);
        assert_eq!(library.content("tv/Show/Season 01/e1.fr.srt"), "late");
    }

    #[test]
    fn remove_keeps_a_file_that_is_not_as_listed() {
        let library = Library::new();
        library.put("m/video.mkv", "as listed");
        let listed = library.list("m").remove(0);
        // Each of the three is enough on its own.
        let others = [
            FileInfo {
                size: listed.size + 1,
                ..listed.clone()
            },
            FileInfo {
                mtime_ns: "1".to_owned(),
                ..listed.clone()
            },
            FileInfo {
                ino: "1".to_owned(),
                ..listed.clone()
            },
        ];
        for other in &others {
            assert_fails(library.ask(remove("m", other)), ErrorCode::Changed);
        }
        library.put("m/video.mkv", "modified after the listing");
        assert_fails(library.ask(remove("m", &listed)), ErrorCode::Changed);
        assert_eq!(library.content("m/video.mkv"), "modified after the listing");
    }

    #[test]
    fn commit_never_replaces_anything() {
        let library = Library::new();
        let tmp = "m/.freezarr-1-0.tmp";
        // Same length, so only the content tells them apart.
        library.put("m/video.mkv", "theirs");
        library.put(tmp, "ours!!");
        library.put("m/folder/f", "");
        library.put("m/copy", "ours!!");
        symlink("copy", library.path("m/link")).unwrap();
        let dates = || ["m/video.mkv", "m/copy"].map(|f| library.date(f));
        let untouched = dates();
        // A file, a folder, a symlink even to the same content, and the temporary itself.
        for destination in ["m/video.mkv", "m/folder", "m/link", tmp] {
            let answer = library.ask(commit(tmp, destination, b"ours!!"));
            assert_fails(answer, ErrorCode::Conflict);
            assert_eq!(library.content(tmp), "ours!!", "{destination}");
        }
        assert_eq!(library.content("m/video.mkv"), "theirs");
        assert!(library.path("m/link").is_symlink());
        assert_eq!(dates(), untouched);

        // With the same content, what is there is used: the same file and permissions, with
        // the date of the commit.
        fs::set_permissions(library.path("m/copy"), Permissions::from_mode(0o600)).unwrap();
        let before = fs::metadata(library.path("m/copy")).unwrap();
        assert_eq!(library.ask(commit(tmp, "m/copy", b"ours!!")), COMMITTED);
        let after = fs::metadata(library.path("m/copy")).unwrap();
        assert_eq!(after.ino(), before.ino());
        assert_eq!(library.content("m/copy"), "ours!!");
        assert_eq!(library.date("m/copy"), MTIME);
        assert_eq!(library.mode("m/copy"), 0o600);
        assert!(!library.path(tmp).exists());
    }

    #[test]
    fn a_file_that_cannot_be_dated_keeps_the_temporary() {
        let mut library = Library::new();
        // What the system answers to who does not own the file.
        library.agent.set_date = |_, _| Err(Errno::PERM.into());
        let tmp = "m/.freezarr-1-0.tmp";
        library.put(tmp, "ours!!");
        library.put("m/video.mkv", "ours!!");
        let before = library.date("m/video.mkv");

        let answer = library.ask(commit(tmp, "m/video.mkv", b"ours!!"));
        let Response::Failed { code, message } = answer else {
            panic!("{answer:?}");
        };
        assert_eq!(code, ErrorCode::Conflict);
        assert!(message.contains("another date"), "{message}");
        assert_eq!(library.content(tmp), "ours!!");
        assert_eq!(library.content("m/video.mkv"), "ours!!");
        assert_eq!(library.date("m/video.mkv"), before);

        // A date that is already right needs no owner.
        let video = File::open(library.path("m/video.mkv")).unwrap();
        set_modified(&video, system_time(MTIME).unwrap()).unwrap();
        assert_eq!(
            library.ask(commit(tmp, "m/video.mkv", b"ours!!")),
            COMMITTED
        );
        assert!(!library.path(tmp).exists());
    }

    #[test]
    fn commit_refuses_a_temporary_that_is_not_what_was_sent() {
        let library = Library::new();
        let tmp = "m/.freezarr-1-0.tmp";
        let mut changed = b"sent content".to_vec();
        changed[3] ^= 1;
        library.put(tmp, "");
        fs::write(library.path(tmp), &changed).unwrap();
        let answer = library.ask(commit(tmp, "m/video.mkv", b"sent content"));
        assert_fails(answer, ErrorCode::HashMismatch);
        // The right content, said to be longer.
        let mut longer = commit(tmp, "m/video.mkv", &changed);
        if let Request::Commit { size, .. } = &mut longer {
            *size += 1;
        }
        assert_fails(library.ask(longer), ErrorCode::HashMismatch);
        assert!(!library.path("m/video.mkv").exists());
        assert_eq!(fs::read(library.path(tmp)).unwrap(), changed);
    }

    #[test]
    fn only_temporaries_are_written_or_committed() {
        let library = Library::new();
        library.put("m/video.mkv", "original");
        for path in ["m/video.mkv", "m/new.mkv"] {
            assert_fails(library.write(path, 0, b"x"), ErrorCode::Unsupported);
        }
        let answer = library.ask(commit("m/video.mkv", "m/other.mkv", b"original"));
        assert_fails(answer, ErrorCode::Unsupported);

        // A temporary that is another name of someone else's file.
        let tmp = "m/.freezarr-1-0.tmp";
        fs::hard_link(library.path("m/video.mkv"), library.path(tmp)).unwrap();
        assert_fails(library.write(tmp, 0, b"x"), ErrorCode::Unsupported);
        let answer = library.ask(commit(tmp, "m/other.mkv", b"original"));
        assert_fails(answer, ErrorCode::Unsupported);

        assert_eq!(library.content("m/video.mkv"), "original");
        assert!(!library.path("m/new.mkv").exists());
        assert!(!library.path("m/other.mkv").exists());
    }

    #[test]
    fn a_write_continues_or_starts_over_without_holes() {
        let library = Library::new();
        let tmp = ".freezarr-1-0.tmp";
        // Nothing to continue.
        assert_fails(library.write(tmp, 3, b"abc"), ErrorCode::Changed);
        assert!(!library.path(tmp).exists());
        for (offset, body, content) in [
            (0, "abcdef", "abcdef"),
            (3, "XY", "abcXY"),
            (0, "z", "z"),
            (0, "", ""),
        ] {
            library.write(tmp, offset, body.as_bytes());
            assert_eq!(library.content(tmp), content);
        }
        assert_fails(library.write(tmp, 1, b"x"), ErrorCode::Changed);
    }

    #[test]
    fn no_operation_follows_a_symlink() {
        let library = Library::new();
        let outside = library.dir.path().join("outside");
        fs::create_dir_all(outside.join("empty")).unwrap();
        fs::write(outside.join("f"), "theirs").unwrap();
        fs::write(outside.join(".freezarr-1-0.tmp"), "theirs").unwrap();
        symlink("../outside", library.path("out")).unwrap();
        symlink("../outside/f", library.path(".freezarr-2-0.tmp")).unwrap();
        library.put(".freezarr-3-0.tmp", "theirs");
        let metadata = fs::metadata(outside.join("f")).unwrap();
        let listed = FileInfo {
            path: rel("f"),
            size: metadata.len(),
            mtime_ns: mtime_ns(&metadata),
            ino: metadata.ino().to_string(),
            nlink: 1,
            sha256: None,
        };

        let write = |path: &str| Request::Write {
            path: rel(path),
            offset: 0,
        };
        let requests = [
            Request::List { dir: rel("out") },
            Request::Read {
                path: rel("out/f"),
                offset: 0,
                len: 6,
            },
            Request::Hash { path: rel("out/f") },
            write("out/.freezarr-1-0.tmp"),
            write(".freezarr-2-0.tmp"),
            commit("out/.freezarr-1-0.tmp", "got", b"theirs"),
            commit(".freezarr-3-0.tmp", "out/new", b"theirs"),
            mkdir("out/new"),
            remove("out", &listed),
            rmdir("out/empty"),
            space("out"),
            space("out/gone/deeper"),
        ];
        for request in requests {
            assert_fails(library.ask(request), ErrorCode::Unsupported);
        }
        // Nor is a link the file that was listed.
        let link = FileInfo {
            path: rel(".freezarr-2-0.tmp"),
            ..listed
        };
        let answer = library.ask(Request::Remove {
            path: link.path,
            size: link.size,
            mtime_ns: link.mtime_ns,
            ino: link.ino,
        });
        assert_fails(answer, ErrorCode::Changed);

        for file in ["f", ".freezarr-1-0.tmp"] {
            assert_eq!(fs::read_to_string(outside.join(file)).unwrap(), "theirs");
        }
        assert!(outside.join("empty").is_dir());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 3);
        assert!(library.path(".freezarr-2-0.tmp").is_symlink());
        assert!(!library.path("got").exists());
    }

    #[test]
    fn nothing_is_done_before_hello() {
        let library = Library::new();
        let (ended, answers) = library.session(&frames(&[(mkdir("new"), b"")]));
        ended.unwrap();
        assert_fails(answers[0].0.clone(), ErrorCode::Unsupported);
        assert!(!library.path("new").exists());
    }

    #[test]
    fn another_protocol_is_answered_and_ends_the_session() {
        let library = Library::new();
        let mut input = br#"{"body_len":0,"message":{"op":"hello","protocol":2}}"#.to_vec();
        input.push(b'\n');
        input.extend(frames(&[(hello(), b""), (mkdir("new"), b"")]));
        let (ended, answers) = library.session(&input);
        assert!(ended.is_err());
        assert_eq!(answers.len(), 1);
        let Response::Failed { message, .. } = &answers[0].0 else {
            panic!("{answers:?}");
        };
        assert!(message.contains("protocol 2, expected 1"), "{message}");
        assert!(!library.path("new").exists());
    }

    #[test]
    fn a_message_over_the_limits_ends_the_session_with_an_error() {
        let long_line = vec![b' '; MAX_LINE + 1];
        let big_body = format!(
            "{{\"body_len\":{},\"message\":{{\"op\":\"space\",\"dir\":\"a\"}}}}",
            MAX_BODY + 1
        );
        for bad in [long_line, big_body.into_bytes()] {
            let library = Library::new();
            let mut input = frames(&[(hello(), b"")]);
            input.extend(bad);
            input.push(b'\n');
            input.extend(frames(&[(mkdir("new"), b"")]));
            let (ended, answers) = library.session(&input);
            assert!(ended.is_err());
            assert_eq!(answers.len(), 2);
            assert_fails(answers[1].0.clone(), ErrorCode::Unsupported);
            assert!(!library.path("new").exists());
        }
    }

    #[test]
    fn bodies_stay_within_the_limit() {
        let library = Library::new();
        let tmp = ".freezarr-1-0.tmp";
        let block = vec![7; MAX_BODY];
        let written = MAX_BODY as u64;
        assert_eq!(library.write(tmp, 0, &block), Response::Write { written });
        let read = |len| Request::Read {
            path: rel(tmp),
            offset: 0,
            len,
        };
        assert_eq!(library.send(read(written), b"").1, block);
        for len in [written + 1, u64::MAX] {
            assert_fails(library.ask(read(len)), ErrorCode::Unsupported);
        }
        // Only `write` takes a body.
        let answer = library.send(mkdir("new"), b"x").0;
        assert_fails(answer, ErrorCode::Unsupported);
        assert!(!library.path("new").exists());
    }

    #[test]
    fn a_listing_that_does_not_fit_in_a_line_is_a_failure() {
        let library = Library::new();
        fs::create_dir(library.path("many")).unwrap();
        for i in 0..5000 {
            fs::write(library.path(&format!("many/{i:0>200}")), "").unwrap();
        }
        let answer = library.ask(Request::List { dir: rel("many") });
        assert_fails(answer, ErrorCode::Unsupported);
    }

    #[test]
    fn modes_are_octal() {
        assert_eq!(octal_mode("2775"), Ok(0o2775));
        for bad in ["", "8", "rwx", "10000", "-1"] {
            assert!(octal_mode(bad).is_err(), "{bad}");
        }
    }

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
}
