//! The worker as a person runs it: the built binary, a configuration and a terminal.

#![allow(dead_code, reason = "each test program uses a part of this")]

use std::ffi::OsStr;
use std::fs::{self, File, FileTimes};
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};

use rustix::pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt};

pub const WORKER: &str = env!("CARGO_BIN_EXE_freezarr-worker");

/// A library, a marked disk and the configuration that joins them.
pub struct Install {
    dir: tempfile::TempDir,
    library: PathBuf,
    command: Vec<String>,
    pub disk_id: String,
}

impl Install {
    /// With the agent on this machine, without SSH.
    pub fn local() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("library");
        fs::create_dir(&library).unwrap();
        let command = [WORKER, "agent", "--root", library.to_str().unwrap()];
        Self::in_folder(dir, library.clone(), command.map(str::to_owned).to_vec())
    }

    /// With the library reached by `command`.
    pub fn reaching(library: PathBuf, command: Vec<String>) -> Self {
        Self::in_folder(tempfile::tempdir().unwrap(), library, command)
    }

    fn in_folder(dir: tempfile::TempDir, library: PathBuf, command: Vec<String>) -> Self {
        fs::create_dir(dir.path().join("disk")).unwrap();
        let mut install = Self {
            dir,
            library,
            command,
            disk_id: String::new(),
        };
        install.configure("", 0);
        let output = install.ok(&["init-disk"]);
        let id = output.lines().find_map(|l| l.strip_prefix("disk_id = "));
        install.disk_id = id.unwrap().trim_matches('"').to_owned();
        install.configure(&install.disk_id.clone(), 0);
        install
    }

    pub fn configure(&mut self, disk_id: &str, bandwidth_mib_s: u64) {
        let text = format!(
            "[library]\ncommand = {:?}\nbandwidth_mib_s = {bandwidth_mib_s}\n\
             [archive]\nroot = {:?}\ndisk_id = {disk_id:?}\nmin_free_gib = 0\n\
             [library_limits]\nmin_free_gib = 0\n",
            self.command,
            self.disk(""),
        );
        fs::write(self.config(), text).unwrap();
    }

    pub fn config(&self) -> PathBuf {
        self.dir.path().join("worker.toml")
    }

    /// The folder of the configuration, for what else a test needs.
    pub fn folder(&self) -> &Path {
        self.dir.path()
    }

    /// Adds sections to the configuration.
    pub fn append(&self, text: &str) {
        let mut file = File::options().append(true).open(self.config()).unwrap();
        file.write_all(text.as_bytes()).unwrap();
    }

    pub fn library(&self, rel: &str) -> PathBuf {
        self.library.join(rel)
    }

    pub fn disk(&self, rel: &str) -> PathBuf {
        self.dir.path().join("disk").join(rel)
    }

    /// Writes a file of the library with a date that has nanoseconds.
    pub fn put(&self, rel: &str, content: &[u8]) {
        let path = self.library(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        let date = UNIX_EPOCH + Duration::new(1_500_000_000 + rel.len() as u64, 123_456_789);
        let file = File::open(&path).unwrap();
        file.set_times(FileTimes::new().set_modified(date)).unwrap();
    }

    pub fn command(&self, args: &[&str]) -> Command {
        let mut command = Command::new(WORKER);
        command.arg("--config").arg(self.config()).args(args);
        command
    }

    /// Without a terminal.
    pub fn run(&self, args: &[&str]) -> Output {
        self.command(args).stdin(Stdio::null()).output().unwrap()
    }

    /// Runs a command that has to work and returns what it printed.
    #[track_caller]
    pub fn ok(&self, args: &[&str]) -> String {
        succeeded(self.run(args))
    }

    /// At a terminal of its own, where `typed` is typed.
    pub fn at_a_terminal(&self, args: &[&str], typed: &str) -> Output {
        at_a_terminal(self.command(args), typed)
    }
}

#[track_caller]
pub fn succeeded(output: Output) -> String {
    let printed = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        output.status.success(),
        "{printed}{}",
        String::from_utf8_lossy(&output.stderr)
    );
    printed
}

/// What a command that has to fail said went wrong.
#[track_caller]
pub fn failed(output: Output) -> String {
    let said = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(
        !output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    said
}

/// Runs `command` with its input and output on a new terminal; what shows on it is the output.
fn at_a_terminal(mut command: Command, typed: &str) -> Output {
    let terminal = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY).unwrap();
    grantpt(&terminal).unwrap();
    unlockpt(&terminal).unwrap();
    let name = ptsname(&terminal, Vec::new()).unwrap();
    let inside = File::options()
        .read(true)
        .write(true)
        .open(Path::new(OsStr::from_bytes(name.as_bytes())))
        .unwrap();
    command
        .stdin(inside.try_clone().unwrap())
        .stdout(inside)
        .stderr(Stdio::piped());
    let child = command.spawn().unwrap();
    // It holds our copies of the other side of the terminal.
    drop(command);

    let mut terminal = File::from(terminal);
    terminal.write_all(typed.as_bytes()).unwrap();
    // The terminal has to be read, or the program waits to write on it.
    let mut reader = terminal.try_clone().unwrap();
    let screen = thread::spawn(move || {
        let mut screen = Vec::new();
        // It ends with an error once nothing holds the other side.
        let _ = reader.read_to_end(&mut screen);
        screen
    });
    let mut output = child.wait_with_output().unwrap();
    output.stdout = screen.join().unwrap();
    output
}

/// Every file under `dir` with its content and date.
pub fn files(dir: &Path) -> Vec<(String, Vec<u8>, std::time::SystemTime)> {
    fn walk(root: &Path, dir: &Path, found: &mut Vec<(String, Vec<u8>, std::time::SystemTime)>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let metadata = fs::symlink_metadata(&path).unwrap();
            if metadata.is_dir() {
                walk(root, &path, found);
            } else {
                let name = path.strip_prefix(root).unwrap().to_str().unwrap();
                let content = fs::read(&path).unwrap();
                found.push((name.to_owned(), content, metadata.modified().unwrap()));
            }
        }
    }
    let mut found = Vec::new();
    walk(dir, dir, &mut found);
    found.sort();
    found
}
