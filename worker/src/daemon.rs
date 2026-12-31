//! `freezarr-worker daemon`: asks the web for a task, does it and says what came of it,
//! one at a time. The web decides; this only does.
//!
//! `SIGTERM` is left to end the process on the spot. Temporaries stay where they are, and
//! everything that the engine does can be cut at any step and repeated.

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::thread;
use std::time::Duration;

use anyhow::{Context, ensure};
use serde_json::Value;

use crate::archive::{self, Disk};
use crate::commands::code_name;
use crate::config::{self, Config};
use crate::engine::{self, Engine, Settings, shown};
use crate::fsroot::Failure;
use crate::host::{self, Awake, Uptime};
use crate::library::Library;
use crate::protocol::web::{
    DiskState, ErrorCode, FileInfo, Output, Phase, PollRequest, PollResponse, Progress,
    ProgressReply, Task, TaskResult, UnitFiles, UnitRef,
};
use crate::protocol::{PROTOCOL, ProtocolVersion, RelPath, UnitPath};
use crate::watch::Watch;
use crate::web::{self, Answer, Web};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const PROGRESS_EVERY: Duration = Duration::from_secs(5);
/// The wait that grows while the web cannot be talked to.
const FIRST_WAIT: Duration = Duration::from_secs(10);
const LONGEST_WAIT: Duration = Duration::from_secs(300);
/// How long each message has to be answered. A result may carry every manifest of the disk.
const POLL_PATIENCE: Duration = Duration::from_secs(30);
const PROGRESS_PATIENCE: Duration = Duration::from_secs(10);
const RESULT_PATIENCE: Duration = Duration::from_secs(120);
/// The longest body that the web takes.
const WEB_LIMIT: usize = 16 << 20;
/// How long what a recheck found may be said, from its last look at the library.
const RECHECK_GOOD_FOR: Duration = Duration::from_secs(5 * 60);
const NOT_UNDERSTOOD: &str = "the web did not understand the result";
const TOO_BIG: &str = "the result is bigger than what the web or its proxy accepts";
const EXPIRED: &str = "the check expired before it could be delivered";

pub fn run(path: &Path, recheck_expires_after: Option<u64>) -> anyhow::Result<()> {
    let config = config::load(path)?;
    let web = config
        .web
        .as_ref()
        .context("the daemon needs the [web] section of the configuration")?;
    let token = read_token(&web.token_file)?;
    let pace = Duration::from_secs(web.poll_seconds.max(1));
    let client = Web::new(&web.url, &token)?;
    eprintln!(
        "freezarr-worker {VERSION}: asking {} every {} s",
        web.url,
        pace.as_secs()
    );
    let daemon = Daemon {
        web: client,
        config,
        pace,
        recheck_good_for: good_for(recheck_expires_after),
    };
    daemon.serve()
}

/// How long an `ok` of a recheck is good. The tests ask for less; nobody gets more, as an old
/// check is never to be let through.
fn good_for(asked: Option<u64>) -> Duration {
    asked.map_or(RECHECK_GOOD_FOR, |seconds| {
        RECHECK_GOOD_FOR.min(Duration::from_secs(seconds))
    })
}

fn read_token(path: &Path) -> anyhow::Result<String> {
    let token = fs::read_to_string(path)
        .with_context(|| format!("cannot read the token in {}", path.display()))?;
    let token = token.trim_end_matches(['\r', '\n']);
    ensure!(!token.is_empty(), "{} is empty", path.display());
    Ok(token.to_owned())
}

struct Daemon {
    config: Config,
    web: Web,
    /// Between one question and the next.
    pace: Duration,
    recheck_good_for: Duration,
}

/// What the web handed out.
enum Given {
    Nothing,
    Task(Box<Task>),
    /// One of which this version understands only the id.
    Unknown {
        id: u64,
        why: String,
    },
}

impl Daemon {
    fn serve(&self) -> ! {
        let mut trouble = Trouble::new();
        let (mut disk, mut busy) = (Noted::default(), Noted::default());
        loop {
            match self.ask(&mut disk, &mut busy) {
                Ok(given) => {
                    trouble.over();
                    let understood = match given {
                        Given::Nothing => true,
                        Given::Task(task) => self.handle(&task),
                        Given::Unknown { id, why } => self.refuse(id, &why),
                    };
                    if !understood {
                        give_up();
                    }
                    thread::sleep(self.pace);
                }
                Err(why) => trouble.wait(why),
            }
        }
    }

    /// One poll: how the disk and the machine are, for what there is to do.
    fn ask(&self, disk_said: &mut Noted, busy_said: &mut Noted) -> Result<Given, String> {
        let (disk, taken) = self.disk(disk_said);
        let busy = host::busy(&self.config.busy).or(taken);
        let said = busy.as_ref().map(|why| format!("busy: {why}"));
        busy_said.now(said, "no longer busy");
        let request = PollRequest {
            protocol: ProtocolVersion::CURRENT,
            version: VERSION.to_owned(),
            disk,
            busy,
        };
        let answer = self
            .web
            .post("/api/worker/poll", &request, POLL_PATIENCE)
            .map_err(|e| cannot_ask(&e))?;
        given(&answer)
    }

    /// What a poll says of the disk, and why no work can use it now, if something else has it.
    fn disk(&self, said: &mut Noted) -> (DiskState, Option<String>) {
        let config::Archive { root, disk_id, .. } = &self.config.archive;
        // Held only while it is looked at: the commands run by hand need it between tasks.
        let (space, taken) = match Disk::open(root, disk_id) {
            Ok(disk) => (disk.check().and_then(|()| disk.space()), None),
            Err(f) if f.code == ErrorCode::Busy => (archive::look(root, disk_id), Some(f.message)),
            Err(f) => (Err(f), None),
        };
        let (state, missing) = match space {
            Ok((free_bytes, total_bytes)) => {
                let ready = DiskState::Ready {
                    id: disk_id.clone(),
                    free_bytes,
                    total_bytes,
                };
                (ready, None)
            }
            Err(f) => (DiskState::Missing {}, Some(format!("no disk: {f}"))),
        };
        said.now(missing, "the disk is ready");
        (state, taken)
    }

    fn handle(&self, task: &Task) -> bool {
        let (id, kind) = named(task);
        eprintln!("task {id}: {kind}");
        self.reported(id, |status| {
            let watch = TaskWatch {
                status,
                // Nothing stops a deletion half way: a cancel is not heard.
                cancellable: !matches!(task, Task::CleanSource { .. } | Task::DeleteArchive { .. }),
                busy: &self.config.busy,
                pace: self.pace,
            };
            let _awake = Awake::new(
                self.config.power.inhibit_sleep,
                &format!("freezarr task {id}: {kind}"),
            );
            match self.perform(task, &watch) {
                Ok(output) => {
                    eprintln!("task {id}: done");
                    TaskResult::Ok { output }
                }
                Err(failure) => {
                    let code = code_name(failure.code);
                    eprintln!("task {id}: {code}: {}", shown(&failure.message));
                    failed(failure)
                }
            }
        })
    }

    /// A task that this version does not understand is said to have failed: nothing of it is
    /// done.
    fn refuse(&self, id: u64, why: &str) -> bool {
        eprintln!("task {id} is not understood: {}", shown(why));
        self.reported(id, |_| TaskResult::Failed {
            code: ErrorCode::Unsupported,
            retryable: false,
            message: format!("the worker does not understand the task: {why}"),
        })
    }

    /// Runs `work` and delivers its result, with signs of life all along. Whether the web
    /// took what was said of the task.
    fn reported(&self, id: u64, work: impl FnOnce(&Status) -> TaskResult) -> bool {
        let status = Status::new();
        thread::scope(|scope| {
            let (done, over) = mpsc::channel::<()>();
            let (web, status) = (&self.web, &status);
            scope.spawn(move || report(web, id, status, &over));
            let result = work(status);
            let delivered = self.deliver(id, result, status.checked.get().copied());
            drop(done);
            delivered
        })
    }

    fn perform(&self, task: &Task, watch: &TaskWatch) -> Result<Output, Failure> {
        Ok(match task {
            Task::Inspect { units, .. } => Output::Inspect {
                units: self.inspect(units)?,
            },
            Task::ListArchives { .. } => self.list_archives()?,
            Task::ArchiveCopy { job_id, units, .. } => Output::ArchiveCopy {
                units: self.with_engine(task, watch, |e| e.archive_copy(*job_id, units))?,
            },
            Task::RecheckSource {
                units,
                rehash,
                release_started,
                ..
            } => {
                let looked = self.with_engine(task, watch, |e| {
                    e.recheck_source(units, *rehash, *release_started)
                })?;
                // One task, one result: nothing was there before.
                let _ = watch.status.checked.set(looked);
                Output::RecheckSource {}
            }
            Task::CleanSource { job_id, units, .. } => Output::CleanSource {
                leftover: self.with_engine(task, watch, |e| e.clean_source(*job_id, units))?,
            },
            Task::RestoreCopy { job_id, units, .. } => Output::RestoreCopy {
                units: self.with_engine(task, watch, |e| e.restore_copy(*job_id, units))?,
            },
            Task::DeleteArchive { units, rehash, .. } => {
                self.with_engine(task, watch, |e| e.delete_archive(units, *rehash))?;
                Output::DeleteArchive {}
            }
        })
    }

    /// The configured disk, for this process alone.
    fn ready_disk(&self) -> Result<Disk, Failure> {
        let config::Archive { root, disk_id, .. } = &self.config.archive;
        let disk = Disk::open(root, disk_id)?;
        disk.check()?;
        Ok(disk)
    }

    /// It reads the library only, with or without the disk, but not while a command is working.
    fn inspect(&self, units: &[UnitRef]) -> Result<Vec<UnitFiles>, Failure> {
        let config::Archive { root, disk_id, .. } = &self.config.archive;
        let _held = match Disk::open(root, disk_id) {
            Err(f) if f.code == ErrorCode::Busy => return Err(f),
            held => held,
        };
        let mut library = Library::spawn(&self.config.library.command)?;
        engine::inspect(&mut library, units)
    }

    fn list_archives(&self) -> Result<Output, Failure> {
        listed(&self.ready_disk()?, || {})
    }

    /// Runs `work` with one connection to the library for the whole task.
    fn with_engine<T>(
        &self,
        task: &Task,
        watch: &TaskWatch,
        work: impl FnOnce(&mut Engine) -> Result<T, Failure>,
    ) -> Result<T, Failure> {
        let disk = self.ready_disk()?;
        watch.status.now().bytes_total = bytes_of(task, &disk);
        let mut library = Library::spawn(&self.config.library.command)?;
        let settings = Settings::new(&self.config);
        let mut engine = Engine::new(&disk, &mut library, settings).watched_by(watch);
        work(&mut engine)
    }

    /// Tries until the web has the result. One that it does not take is not sent again:
    /// that the task failed goes in its place, and `false` is that it did not take that either.
    ///
    /// `checked` is when a recheck last looked at the library. Its `ok` is said for a while only,
    /// as the web counts its age from when it gets it.
    fn deliver(&self, id: u64, mut result: TaskResult, checked: Option<Uptime>) -> bool {
        let path = format!("/api/worker/tasks/{id}/result");
        let mut trouble = Trouble::new();
        let mut replaced = false;
        loop {
            // Looked at before each send: any of them may be the one that arrives.
            let ok = matches!(result, TaskResult::Ok { .. });
            let age = checked.map(|looked| Uptime::now().since(looked));
            if ok && age.is_some_and(|age| expired(age, self.recheck_good_for)) {
                eprintln!("task {id}: {EXPIRED}");
                result = TaskResult::Failed {
                    code: ErrorCode::Busy,
                    retryable: true,
                    message: EXPIRED.to_owned(),
                };
            }
            let body = web::json(&result);
            let refused = if body.len() > WEB_LIMIT {
                // Not sent: the web closes without reading it whole, and what is seen here may
                // be a connection that fails rather than its 413.
                Some((TOO_BIG, format!("{} bytes", body.len())))
            } else {
                match self.web.send(&path, &body, RESULT_PATIENCE) {
                    Ok(answer) if (200..300).contains(&answer.status) => {
                        trouble.over();
                        return true;
                    }
                    Ok(Answer { status: 400, .. }) => Some((NOT_UNDERSTOOD, "400".to_owned())),
                    // From the web, or from a proxy that takes less.
                    Ok(Answer { status: 413, .. }) => Some((TOO_BIG, "413".to_owned())),
                    Ok(answer) => {
                        trouble.wait(format!(
                            "task {id}: the web answered {} to its result",
                            answer.status
                        ));
                        None
                    }
                    Err(e) => {
                        trouble.wait(format!("task {id}: cannot deliver its result: {e}"));
                        None
                    }
                }
            };
            let Some((why, detail)) = refused else {
                continue;
            };
            if replaced {
                return false;
            }
            eprintln!("task {id}: {why} ({detail}): saying that it failed");
            result = TaskResult::Failed {
                code: ErrorCode::Unsupported,
                retryable: false,
                message: why.to_owned(),
            };
            replaced = true;
        }
    }
}

/// Every manifest of the disk. `then` runs once they are read: the tests take the disk away
/// there.
fn listed(disk: &Disk, then: impl FnOnce()) -> Result<Output, Failure> {
    let (manifests, unreadable) = disk.manifests()?;
    then();
    // A disk that went away half way gives a shorter list, which the web would take for all
    // there is.
    disk.check()?;
    Ok(Output::ListArchives {
        manifests,
        unreadable,
    })
}

/// Whether what was seen that long ago is too old to be said. An age that is not known is
/// too old.
fn expired(age: Option<Duration>, good_for: Duration) -> bool {
    !matches!(age, Some(age) if age < good_for)
}

/// The web takes nothing that this says: no more tasks are asked for until the service is
/// restarted.
fn give_up() -> ! {
    eprintln!(
        "the web did not take that either: no more tasks are asked for until the service is \
         restarted. Check that the web and the worker are of the same version"
    );
    loop {
        thread::park();
    }
}

/// Why the web could not be asked.
fn cannot_ask(error: &ureq::Error) -> String {
    let error = error.to_string();
    // What rustls says of a certificate that no root vouches for, or that is not right.
    if error.contains("invalid peer certificate") {
        return format!(
            "cannot reach the web: its certificate is not trusted ({error}); a private CA goes \
             in the roots of the system, or in the file that SSL_CERT_FILE names"
        );
    }
    format!("cannot reach the web: {error}")
}

/// What the web's answer to a poll gives to do. Whatever is not understood is left alone.
fn given(answer: &Answer) -> Result<Given, String> {
    let body: Option<Value> = serde_json::from_slice(&answer.body).ok();
    let theirs = body
        .as_ref()
        .and_then(|body| body.get("protocol"))
        .and_then(Value::as_u64);
    // Looked at first: another version may well answer otherwise.
    if let Some(theirs) = theirs.filter(|&theirs| theirs != u64::from(PROTOCOL)) {
        let behind = if theirs > u64::from(PROTOCOL) {
            "worker"
        } else {
            "web"
        };
        return Err(format!(
            "the web speaks protocol {theirs} and this worker {PROTOCOL}: update the {behind}"
        ));
    }
    match answer.status {
        200 => {}
        401 => {
            return Err(
                "the web refuses the token: web.token_file has to hold its WORKER_TOKEN".to_owned(),
            );
        }
        426 => return Err("the web speaks another protocol: update one of the two".to_owned()),
        status => {
            return Err(format!(
                "the web answered {status} to a poll: check web.url"
            ));
        }
    }
    let body = body.ok_or("the web did not answer a poll with JSON: check web.url")?;
    match serde_json::from_value::<PollResponse>(body.clone()) {
        Ok(PollResponse { task: None, .. }) => Ok(Given::Nothing),
        Ok(PollResponse {
            task: Some(task), ..
        }) => Ok(Given::Task(Box::new(task))),
        Err(e) => match body.pointer("/task/id").and_then(Value::as_u64) {
            Some(id) if theirs.is_some() => Ok(Given::Unknown {
                id,
                why: e.to_string(),
            }),
            _ => Err(format!("the web's answer to a poll is not understood: {e}")),
        },
    }
}

fn named(task: &Task) -> (u64, &'static str) {
    match task {
        Task::Inspect { id, .. } => (*id, "inspect"),
        Task::ArchiveCopy { id, .. } => (*id, "archive_copy"),
        Task::RecheckSource { id, .. } => (*id, "recheck_source"),
        Task::CleanSource { id, .. } => (*id, "clean_source"),
        Task::RestoreCopy { id, .. } => (*id, "restore_copy"),
        Task::DeleteArchive { id, .. } => (*id, "delete_archive"),
        Task::ListArchives { id, .. } => (*id, "list_archives"),
    }
}

/// A failure that a later try can get past is `retryable`.
fn failed(failure: Failure) -> TaskResult {
    let retryable = matches!(
        failure.code,
        ErrorCode::DiskMissing
            | ErrorCode::LibraryUnreachable
            | ErrorCode::Busy
            | ErrorCode::NoSpace
    );
    TaskResult::Failed {
        code: failure.code,
        retryable,
        message: failure.message,
    }
}

/// The bytes that a task reads or writes, for its progress; 0 if there is nothing to count.
fn bytes_of(task: &Task, disk: &Disk) -> u64 {
    fn total(sizes: impl Iterator<Item = u64>) -> u64 {
        sizes.fold(0, u64::saturating_add)
    }
    let listed = |files: &[FileInfo]| total(files.iter().map(|f| f.size));
    // A manifest that cannot be read stops the task itself, which says why.
    let copied = |unit: &UnitPath| {
        let manifest = disk.manifest(unit).ok().flatten();
        total(manifest.iter().flat_map(|m| &m.files).map(|f| f.size))
    };
    match task {
        Task::ArchiveCopy { units, .. } => total(units.iter().map(|u| listed(&u.files))),
        Task::RecheckSource {
            units,
            rehash: true,
            ..
        } => total(units.iter().map(|u| listed(&u.files))),
        Task::RestoreCopy { units, .. } => total(units.iter().map(|u| copied(&u.unit))),
        Task::DeleteArchive {
            units,
            rehash: true,
            ..
        } => total(units.iter().map(|u| copied(&u.unit))),
        _ => 0,
    }
}

/// Signs of life, every 5 s from when a task arrives until its result is delivered, which is
/// when `over` closes. The answer says whether the web still waits for the task.
fn report(web: &Web, id: u64, status: &Status, over: &Receiver<()>) {
    let path = format!("/api/worker/tasks/{id}/progress");
    let mut said = Noted::default();
    loop {
        let trouble = match web.post(&path, &status.progress(), PROGRESS_PATIENCE) {
            Ok(answer) if answer.status == 200 => {
                match serde_json::from_slice::<ProgressReply>(&answer.body) {
                    Ok(reply) => {
                        if reply.cancel {
                            status.cancel.store(true, Ordering::Relaxed);
                        }
                        None
                    }
                    Err(e) => Some(format!("the answer to progress is not understood: {e}")),
                }
            }
            Ok(answer) => Some(format!("the web answered {} to progress", answer.status)),
            Err(e) => Some(format!("cannot report progress: {e}")),
        };
        said.now(trouble, "progress is reported again");
        if !matches!(
            over.recv_timeout(PROGRESS_EVERY),
            Err(RecvTimeoutError::Timeout)
        ) {
            return;
        }
    }
}

/// What the task in hand is doing, for the thread that reports it.
struct Status {
    now: Mutex<Progress>,
    cancel: AtomicBool,
    /// When a recheck that ended well last looked at the library.
    checked: OnceLock<Uptime>,
}

impl Status {
    fn new() -> Self {
        Self {
            now: Mutex::new(Progress {
                phase: Phase::Listing,
                bytes_done: 0,
                bytes_total: 0,
                file: None,
                busy: None,
            }),
            cancel: AtomicBool::new(false),
            checked: OnceLock::new(),
        }
    }

    fn now(&self) -> MutexGuard<'_, Progress> {
        self.now.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn progress(&self) -> Progress {
        let mut progress = self.now().clone();
        // What is copied again after it did not match counts twice.
        progress.bytes_done = progress.bytes_done.min(progress.bytes_total);
        progress
    }
}

struct TaskWatch<'a> {
    status: &'a Status,
    cancellable: bool,
    busy: &'a config::Busy,
    pace: Duration,
}

impl TaskWatch<'_> {
    fn stop_if_cancelled(&self) -> Result<(), Failure> {
        if self.cancellable && self.status.cancel.load(Ordering::Relaxed) {
            return Err(Failure::new(ErrorCode::Cancelled, "the web asked to stop"));
        }
        Ok(())
    }

    fn in_hand(&self, phase: Phase, path: &str) {
        let mut now = self.status.now();
        now.phase = phase;
        now.file = RelPath::try_from(path.to_owned()).ok();
    }
}

impl Watch for TaskWatch<'_> {
    fn next(&self, phase: Phase, path: &str) -> Result<(), Failure> {
        self.stop_if_cancelled()?;
        self.in_hand(phase, path);
        // A busy machine makes the task wait, not fail. The reports go on meanwhile.
        let mut said = Noted::default();
        while let Some(why) = host::busy(self.busy) {
            self.status.now().busy = Some(why.clone());
            said.now(Some(format!("waiting: {why}")), "");
            thread::sleep(self.pace);
            self.stop_if_cancelled()?;
        }
        self.status.now().busy = None;
        said.now(None, "going on");
        Ok(())
    }

    fn phase(&self, phase: Phase) {
        self.status.now().phase = phase;
    }

    fn deleting(&self, path: &str) {
        self.in_hand(Phase::Deleting, path);
    }

    fn moved(&self, bytes: u64) -> Result<(), Failure> {
        {
            let mut now = self.status.now();
            now.bytes_done = now.bytes_done.saturating_add(bytes);
        }
        self.stop_if_cancelled()
    }
}

/// Says a condition when it starts or changes, and when it is over: once each, however often it
/// is looked at.
#[derive(Default)]
struct Noted(Option<String>);

impl Noted {
    fn now(&mut self, condition: Option<String>, over: &str) {
        if self.0 == condition {
            return;
        }
        match &condition {
            Some(condition) => eprintln!("{}", shown(condition)),
            None => eprintln!("{over}"),
        }
        self.0 = condition;
    }
}

/// A web that cannot be talked to: the wait before trying again grows from 10 s to 5 min.
struct Trouble {
    said: Noted,
    wait: Duration,
}

impl Trouble {
    fn new() -> Self {
        Self {
            said: Noted::default(),
            wait: FIRST_WAIT,
        }
    }

    fn next_wait(&mut self) -> Duration {
        let wait = self.wait;
        self.wait = (wait * 2).min(LONGEST_WAIT);
        wait
    }

    fn wait(&mut self, why: String) {
        self.said.now(Some(why), "");
        thread::sleep(self.next_wait());
    }

    fn over(&mut self) {
        self.said.now(None, "the web answers again");
        self.wait = FIRST_WAIT;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answer(status: u16, body: &str) -> Answer {
        Answer {
            status,
            body: body.as_bytes().to_vec(),
        }
    }

    fn refused(status: u16, body: &str) -> String {
        match given(&answer(status, body)) {
            Err(why) => why,
            Ok(_) => panic!("{status} {body} gave work"),
        }
    }

    #[test]
    fn only_what_is_understood_gives_work() {
        let nothing = given(&answer(200, r#"{"protocol":1,"task":null}"#));
        assert!(matches!(nothing, Ok(Given::Nothing)));
        let task = r#"{"protocol":1,"task":{"kind":"list_archives","id":7,"job_id":null}}"#;
        assert!(matches!(given(&answer(200, task)), Ok(Given::Task(task)) if named(&task).0 == 7));
        // Of a task that is not understood, only the id is used: to say that it failed.
        for body in [
            r#"{"protocol":1,"task":{"kind":"format_disk","id":7,"job_id":null}}"#,
            r#"{"protocol":1,"task":{"kind":"list_archives","id":7,"job_id":null,"new":1}}"#,
        ] {
            let found = given(&answer(200, body));
            assert!(matches!(found, Ok(Given::Unknown { id: 7, .. })), "{body}");
        }
        for body in [
            r#"{"task":{"kind":"list_archives","id":7,"job_id":null}}"#,
            r#"{"protocol":1,"task":{"kind":"list_archives","job_id":null}}"#,
            r#"{"protocol":1,"task":null,"new":1}"#,
            "<html>",
        ] {
            refused(200, body);
        }
        assert!(refused(401, "unauthorized").contains("token"));
        for status in [302, 404, 500, 502] {
            assert!(refused(status, "").contains(&status.to_string()));
        }
    }

    #[test]
    fn another_protocol_says_which_side_to_update() {
        // A web of another version answers 426; whatever it answers, its task is not taken.
        for status in [200, 426] {
            for (theirs, side) in [(2, "update the worker"), (0, "update the web")] {
                let body = format!(
                    r#"{{"protocol":{theirs},"task":{{"kind":"list_archives","id":7,"job_id":null}}}}"#
                );
                let why = refused(status, &body);
                assert!(why.contains(side), "{why}");
                assert!(why.contains(&format!("protocol {theirs}")), "{why}");
            }
        }
        assert!(refused(426, "Upgrade Required").contains("protocol"));
    }

    #[test]
    fn the_wait_grows_from_ten_seconds_to_five_minutes() {
        let mut trouble = Trouble::new();
        let waits: Vec<u64> = (0..7).map(|_| trouble.next_wait().as_secs()).collect();
        assert_eq!(waits, [10, 20, 40, 80, 160, 300, 300]);
        trouble.over();
        assert_eq!(trouble.next_wait(), FIRST_WAIT);
    }

    #[test]
    fn only_what_a_later_try_can_get_past_is_retryable() {
        use ErrorCode::*;
        for (code, expected) in [
            (DiskMissing, true),
            (LibraryUnreachable, true),
            (Busy, true),
            (NoSpace, true),
            (Cancelled, false),
            (Changed, false),
            (Conflict, false),
            (HashMismatch, false),
            (Unsupported, false),
            (Io, false),
        ] {
            let result = failed(Failure::new(code, "made up"));
            assert!(
                matches!(result, TaskResult::Failed { retryable, .. } if retryable == expected),
                "{code:?}"
            );
        }
    }

    #[test]
    fn what_a_recheck_found_expires() {
        let old = |seconds| expired(Some(Duration::from_secs(seconds)), RECHECK_GOOD_FOR);
        assert!(!old(0));
        assert!(!old(290));
        assert!(old(300));
        // Hours of a web that was down, or of a machine asleep.
        assert!(old(3 * 3600));
        assert!(expired(None, RECHECK_GOOD_FOR));
    }

    #[test]
    fn the_time_a_recheck_is_good_for_can_only_be_shortened() {
        assert_eq!(good_for(None), RECHECK_GOOD_FOR);
        assert_eq!(good_for(Some(5)), Duration::from_secs(5));
        for asked in [300, 301, 3600, u64::MAX] {
            assert_eq!(good_for(Some(asked)), RECHECK_GOOD_FOR, "{asked}");
        }
    }

    #[test]
    fn a_disk_that_goes_away_while_it_is_listed_gives_no_list() {
        let dir = tempfile::tempdir().unwrap();
        let id = archive::init(dir.path()).unwrap();
        let disk = Disk::open(dir.path(), &id).unwrap();
        assert!(matches!(
            listed(&disk, || {}),
            Ok(Output::ListArchives { .. })
        ));
        let mark = dir.path().join(archive::MARK);
        let result = listed(&disk, || fs::remove_file(&mark).unwrap());
        assert!(matches!(result, Err(f) if f.code == ErrorCode::DiskMissing));
    }
}
