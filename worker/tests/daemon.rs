//! `freezarr-worker daemon` against a web of the test's own, on this machine. `systemctl` and
//! `systemd-inhibit` are scripts of the test: nothing is asked of the real ones.

mod common;

use std::collections::VecDeque;
use std::fs::{self, File, Permissions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use rustix::fs::{FlockOperation, flock};
use serde_json::{Value, json};

use common::{Install, files};

const TOKEN: &str = "a-token-of-the-test";
const MOVIE: &str = "movies/Film (2001)";
const VIDEO: &str = "Film (2001).mkv";
const MIB: usize = 1 << 20;
const NOT_UNDERSTOOD: &str = "the web did not understand the result";
const TOO_BIG: &str = "the result is bigger than what the web or its proxy accepts";
/// How long anything has to happen before the test gives up.
const PATIENCE: Duration = Duration::from_secs(60);

#[derive(Clone)]
struct Request {
    /// `poll`, `progress` or `result`: how its path ends.
    kind: String,
    token: String,
    body: Value,
    at: Instant,
}

type Answer = Box<dyn FnMut(&Request) -> Option<(u16, String)> + Send>;

#[derive(Default)]
struct Shared {
    seen: Vec<Request>,
    /// Each is handed out once.
    tasks: VecDeque<Value>,
    /// What a request is answered, when it is not the usual.
    answer: Option<Answer>,
}

/// The daemon, the web it asks and the library and disk it works with.
struct Setup {
    install: Install,
    bandwidth: u64,
    /// Of the web of the test.
    url: String,
    shared: Arc<Mutex<Shared>>,
}

struct Daemon(Child);

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Setup {
    /// With the library copied at `bandwidth` MiB/s; 0 is as fast as it goes.
    fn new(bandwidth: u64) -> Self {
        let install = Install::local();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let shared = Arc::new(Mutex::new(Shared::default()));
        let served = shared.clone();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let served = served.clone();
                thread::spawn(move || serve(stream, &served));
            }
        });

        let token = install.folder().join("token");
        fs::write(&token, format!("{TOKEN}\n")).unwrap();
        fs::set_permissions(&token, Permissions::from_mode(0o600)).unwrap();

        let bin = install.folder().join("bin");
        fs::create_dir(&bin).unwrap();
        for (name, script) in [
            (
                "systemctl",
                "for unit; do :; done\ncat \"$(dirname \"$0\")/$unit\" 2>/dev/null || echo inactive",
            ),
            (
                "systemd-inhibit",
                "echo \"$@\" >>\"$0.log\"\nfor last; do :; done\n\"$last\"\necho ended >>\"$0.log\"",
            ),
        ] {
            fs::write(bin.join(name), format!("#!/bin/sh\n{script}\n")).unwrap();
            fs::set_permissions(bin.join(name), Permissions::from_mode(0o755)).unwrap();
        }
        let mut setup = Self {
            install,
            bandwidth,
            url: url.clone(),
            shared,
        };
        setup.configure_web(&url);
        setup
    }

    /// Writes the configuration again, with the web at `url`.
    fn configure_web(&mut self, url: &str) {
        let id = self.install.disk_id.clone();
        self.install.configure(&id, self.bandwidth);
        let token = self.install.folder().join("token");
        self.install.append(&format!(
            "[web]\nurl = {url:?}\ntoken_file = {token:?}\npoll_seconds = 1\n\
             [busy]\nuser_units = [\"backup.service\"]\n"
        ));
    }

    fn command(&self) -> Command {
        let log = File::options()
            .create(true)
            .append(true)
            .open(self.install.folder().join("log"))
            .unwrap();
        let path = std::env::var("PATH").unwrap();
        let path = format!("{}:{path}", self.install.folder().join("bin").display());
        let mut command = self.install.command(&["daemon"]);
        command.env("PATH", path).stdin(Stdio::null()).stderr(log);
        for proxy in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"] {
            command.env_remove(proxy);
            command.env_remove(proxy.to_lowercase());
        }
        command
    }

    fn start(&self) -> Daemon {
        Daemon(self.command().spawn().unwrap())
    }

    fn shared(&self) -> MutexGuard<'_, Shared> {
        lock(&self.shared)
    }

    fn give(&self, task: &Value) {
        self.shared().tasks.push_back(task.clone());
    }

    fn answer(&self, answer: impl FnMut(&Request) -> Option<(u16, String)> + Send + 'static) {
        self.shared().answer = Some(Box::new(answer));
    }

    fn log(&self) -> String {
        fs::read_to_string(self.install.folder().join("log")).unwrap_or_default()
    }

    fn seen(&self, kind: &str) -> Vec<Request> {
        let shared = self.shared();
        shared
            .seen
            .iter()
            .filter(|r| r.kind == kind)
            .cloned()
            .collect()
    }

    #[track_caller]
    fn wait(&self, what: &str, mut done: impl FnMut() -> bool) {
        let started = Instant::now();
        while !done() {
            assert!(
                started.elapsed() < PATIENCE,
                "no {what}; the log says:\n{}",
                self.log()
            );
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// The `n`th result to arrive, counting from 0.
    #[track_caller]
    fn result(&self, n: usize) -> Request {
        self.wait("result", || self.seen("result").len() > n);
        self.seen("result").swap_remove(n)
    }

    /// Waits for a poll made from now on whose body passes `is`.
    #[track_caller]
    fn polled(&self, what: &str, is: impl Fn(&Value) -> bool) {
        let before = self.seen("poll").len();
        self.wait(what, || {
            self.seen("poll").iter().skip(before).any(|r| is(&r.body))
        });
    }

    /// The files of the movie, as `inspect` says them.
    fn inspected(&self) -> Value {
        let results = self.seen("result").len();
        self.give(&json!({
            "kind": "inspect", "id": 1, "job_id": 1, "units": [{ "unit": MOVIE }]
        }));
        self.result(results).body["output"]["units"][0]["files"].clone()
    }

    /// The task that copies the movie as it is now.
    fn copy_task(&self) -> Value {
        let files = self.inspected();
        json!({
            "kind": "archive_copy", "id": 2, "job_id": 1,
            "units": [{
                "unit": MOVIE,
                "meta": {
                    "kind": "movie", "title": "Film", "year": 2001, "season": null,
                    "ids": { "tvdb": null, "tmdb": 7, "imdb": null }
                },
                "tracked": [VIDEO],
                "files": files,
            }]
        })
    }

    /// Puts on the disk the manifests of `units` units of `records` files each, and returns the
    /// bytes they take written compact, which is about what a list of them weighs.
    fn manifests(&self, units: usize, records: usize) -> usize {
        let long = "x".repeat(200);
        let mut bytes = 0;
        for n in 0..units {
            let unit = format!("movies/Big {n}");
            let files: Vec<Value> = (0..records)
                .map(|i| {
                    json!({
                        "path": format!("{i:06}-{long}.mkv"), "size": 1, "mtime_ns": "1",
                        "sha256": "0".repeat(64), "tracked": false
                    })
                })
                .collect();
            let manifest = json!({
                "schema": 1, "status": "verified", "release_started": false, "unit": unit,
                "kind": "movie", "title": "Big", "year": null, "season": null,
                "ids": { "tvdb": null, "tmdb": null, "imdb": null },
                "archived_at": "2026-12-30T00:00:00Z", "files": files, "monitoring": null
            });
            let text = serde_json::to_vec(&manifest).unwrap();
            bytes += text.len();
            fs::create_dir_all(self.install.disk(&unit)).unwrap();
            fs::write(self.install.disk(&format!("{unit}/.freezarr.json")), text).unwrap();
        }
        bytes
    }

    /// The temporaries on the disk and their sizes.
    fn temporaries(&self) -> Vec<(PathBuf, u64)> {
        let Ok(folder) = fs::read_dir(self.install.disk(MOVIE)) else {
            return Vec::new();
        };
        folder
            .filter_map(|entry| {
                let entry = entry.ok()?;
                let temp = entry.file_name().to_str()?.ends_with(".tmp");
                temp.then(|| (entry.path(), entry.metadata().map_or(0, |m| m.len())))
            })
            .collect()
    }

    /// The names of the files of the movie on the disk.
    fn on_disk(&self) -> Vec<String> {
        let found = files(&self.install.disk(""));
        found
            .into_iter()
            .filter_map(|(name, ..)| name.strip_prefix(&format!("{MOVIE}/")).map(str::to_owned))
            .collect()
    }

    fn unit_is(&self, state: &str) {
        let path = self.install.folder().join("bin/backup.service");
        fs::write(path, format!("{state}\n")).unwrap();
    }
}

fn lock(shared: &Mutex<Shared>) -> MutexGuard<'_, Shared> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A list of the disk, which is the shortest of tasks.
fn list_archives() -> Value {
    json!({ "kind": "list_archives", "id": 7, "job_id": null })
}

/// That a task failed, as said in place of a result that was not taken.
fn instead(why: &str) -> Value {
    json!({ "status": "failed", "code": "unsupported", "retryable": false, "message": why })
}

/// A listener that only tells whether anybody came.
fn untouched(address: &str) -> (TcpListener, String) {
    let listener = TcpListener::bind(address).unwrap();
    listener.set_nonblocking(true).unwrap();
    let at = listener.local_addr().unwrap().to_string();
    (listener, at)
}

/// One request of one connection, which is closed after it.
fn serve(mut stream: TcpStream, shared: &Mutex<Shared>) -> io::Result<()> {
    stream.set_read_timeout(Some(PATIENCE))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    let path = line.split_whitespace().nth(1).unwrap_or_default();
    let kind = path.rsplit('/').next().unwrap_or_default().to_owned();
    let (mut length, mut token) = (0, String::new());
    loop {
        line.clear();
        reader.read_line(&mut line)?;
        let Some((name, value)) = line.trim_end().split_once(": ") else {
            break;
        };
        if name.eq_ignore_ascii_case("content-length") {
            length = value.parse().map_err(io::Error::other)?;
        } else if name.eq_ignore_ascii_case("authorization") {
            token = value.to_owned();
        }
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let request = Request {
        kind,
        token,
        body: serde_json::from_slice(&body)?,
        at: Instant::now(),
    };

    let (status, body) = {
        let mut shared = lock(shared);
        let special = shared.answer.as_mut().and_then(|answer| answer(&request));
        let reply = special.unwrap_or_else(|| match request.kind.as_str() {
            "poll" => {
                let task = shared.tasks.pop_front();
                (200, json!({ "protocol": 1, "task": task }).to_string())
            }
            "progress" => (200, r#"{"cancel":false}"#.to_owned()),
            _ => (204, String::new()),
        });
        shared.seen.push(request);
        reply
    };
    write!(
        stream,
        "HTTP/1.1 {status} -\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\
         connection: close\r\n\r\n{body}",
        body.len()
    )
}

#[test]
fn a_task_is_done_and_its_result_delivered() {
    let setup = Setup::new(0);
    setup.install.put(&format!("{MOVIE}/{VIDEO}"), b"a video");
    let _daemon = setup.start();

    setup.polled("poll", |_| true);
    let poll = &setup.seen("poll")[0];
    assert_eq!(poll.token, format!("Bearer {TOKEN}"));
    assert_eq!(poll.body["protocol"], 1);
    assert_eq!(poll.body["busy"], Value::Null);
    assert_eq!(poll.body["disk"]["state"], "ready");
    assert_eq!(poll.body["disk"]["id"], setup.install.disk_id.as_str());

    let task = setup.copy_task();
    setup.give(&task);
    let result = setup.result(1);
    assert_eq!(result.body["status"], "ok", "{}", result.body);
    let copied = &result.body["output"]["units"][0]["files"][0];
    assert_eq!(copied["path"], VIDEO);
    assert!(copied["sha256"].is_string(), "{copied}");
    assert_eq!(
        fs::read(setup.install.disk(&format!("{MOVIE}/{VIDEO}"))).unwrap(),
        b"a video"
    );
    let progress = setup.seen("progress");
    assert!(progress.iter().any(|p| p.body["phase"].is_string()));

    // The machine was kept awake for each task, and let go after it.
    let inhibit = setup.install.folder().join("bin/systemd-inhibit.log");
    let expected =
        "--what=sleep --mode=block --who=freezarr --why=freezarr task 2: archive_copy cat";
    setup.wait("lock let go", || {
        let said = fs::read_to_string(&inhibit).unwrap_or_default();
        said.lines().filter(|&l| l == "ended").count() == 2 && said.lines().any(|l| l == expected)
    });
}

#[test]
fn another_protocol_gets_no_work_and_is_said_so() {
    // As the web says it, and whatever else one of another version may answer.
    for status in [426, 200] {
        let setup = Setup::new(0);
        setup.answer(move |_| {
            let task = list_archives();
            Some((status, json!({ "protocol": 2, "task": task }).to_string()))
        });
        let _daemon = setup.start();
        setup.wait("message", || setup.log().contains("update the worker"));
        let log = setup.log();
        assert!(log.contains("protocol 2 and this worker 1"), "{log}");
        thread::sleep(Duration::from_secs(1));
        assert!(setup.seen("progress").is_empty() && setup.seen("result").is_empty());
    }
}

#[test]
fn a_result_is_sent_again_until_the_web_has_it() {
    let setup = Setup::new(0);
    let mut refused = false;
    setup.answer(move |request| {
        let first = request.kind == "result" && !std::mem::replace(&mut refused, true);
        first.then(|| (500, "later".to_owned()))
    });
    setup.give(&list_archives());
    let _daemon = setup.start();

    let (first, second) = (setup.result(0), setup.result(1));
    assert_eq!(first.body, second.body);
    assert_eq!(second.body["output"]["kind"], "list_archives");
    let between = |r: &Request| r.at > first.at && r.at < second.at;
    assert!(second.at - first.at >= Duration::from_secs(9));
    // Signs of life meanwhile, and no other task asked for.
    assert!(setup.seen("progress").iter().any(between));
    assert!(!setup.seen("poll").iter().any(between));
    setup.polled("poll after it", |_| true);
}

#[test]
fn a_result_the_web_does_not_take_is_replaced_once() {
    for (status, why) in [(400, NOT_UNDERSTOOD), (413, TOO_BIG)] {
        let setup = Setup::new(0);
        let mut refused = false;
        setup.answer(move |request| {
            let first = request.kind == "result" && !std::mem::replace(&mut refused, true);
            first.then(|| (status, "no".to_owned()))
        });
        setup.give(&list_archives());
        let _daemon = setup.start();

        assert_eq!(setup.result(0).body["status"], "ok");
        assert_eq!(setup.result(1).body, instead(why), "{status}");
        setup.polled("poll after it", |_| true);
        assert_eq!(setup.seen("result").len(), 2);
    }
}

#[test]
fn a_result_over_16_mib_is_not_sent_and_the_failure_goes_in_its_place() {
    let setup = Setup::new(0);
    assert!(setup.manifests(3, 20_000) > 16 * MIB);
    setup.give(&list_archives());
    let _daemon = setup.start();

    // The first thing that arrives: the list never left.
    assert_eq!(setup.result(0).body, instead(TOO_BIG));
    setup.polled("poll after it", |_| true);
    assert_eq!(setup.seen("result").len(), 1);
}

#[test]
fn after_two_results_not_taken_no_more_work_is_asked_for() {
    for status in [400, 413] {
        let setup = Setup::new(0);
        setup.answer(move |request| (request.kind == "result").then(|| (status, "no".to_owned())));
        setup.give(&list_archives());
        let mut daemon = setup.start();

        setup.wait("message", || {
            setup.log().contains("no more tasks are asked for")
        });
        let polls = setup.seen("poll").len();
        thread::sleep(Duration::from_secs(3));
        assert_eq!(setup.seen("poll").len(), polls);
        assert_eq!(setup.seen("result").len(), 2);
        // It stays: a service that ended would be started again and ask again.
        assert!(daemon.0.try_wait().unwrap().is_none());
    }
}

#[test]
fn a_recheck_is_said_to_be_ok_only_while_it_is_fresh() {
    for late in [false, true] {
        let setup = Setup::new(0);
        setup.install.put(&format!("{MOVIE}/{VIDEO}"), b"a video");
        let mut command = setup.command();
        // 5 s instead of the 5 minutes: less than the wait before trying again.
        command.args(["--recheck-expires-after", "5"]);
        let _daemon = Daemon(command.spawn().unwrap());
        let task = setup.copy_task();
        setup.give(&task);
        let copied = setup.result(1).body["output"]["units"][0]["files"].clone();

        let mut refused = !late;
        setup.answer(move |request| {
            let first = request.kind == "result" && !std::mem::replace(&mut refused, true);
            first.then(|| (500, "down".to_owned()))
        });
        setup.give(&json!({
            "kind": "recheck_source", "id": 4, "job_id": 1,
            "units": [{ "unit": MOVIE, "files": copied }],
            "rehash": false, "release_started": false
        }));
        let ok = json!({ "status": "ok", "output": { "kind": "recheck_source" } });
        assert_eq!(setup.result(2).body, ok);
        if late {
            let expired = json!({
                "status": "failed", "code": "busy", "retryable": true,
                "message": "the check expired before it could be delivered"
            });
            assert_eq!(setup.result(3).body, expired);
        }
        setup.polled("poll after it", |_| true);
        assert_eq!(setup.seen("result").len(), if late { 4 } else { 3 });
    }
}

#[test]
fn http_to_another_machine_does_not_start_and_sends_nothing() {
    let mut setup = Setup::new(0);
    // Loopback too, but not one of the three that are taken: what is sent there is seen.
    let (other, at) = untouched("127.0.0.2:0");
    for url in [
        "http://freezarr.example.com".to_owned(),
        "http://localhost:80@freezarr.example.com".to_owned(),
        format!("http://{at}"),
        format!("http://localhost:80@{at}"),
    ] {
        setup.configure_web(&url);
        let before = setup.log().len();
        let mut daemon = setup.start();
        setup.wait("end", || daemon.0.try_wait().unwrap().is_some());
        assert!(!daemon.0.wait().unwrap().success(), "{url}");
        let said = setup.log().split_off(before);
        assert!(said.contains("has to start with https://"), "{url}: {said}");
        assert!(other.accept().is_err(), "{url}: something was sent");
    }
    assert!(setup.seen("poll").is_empty());
}

#[test]
fn a_proxy_of_the_environment_is_given_nothing_meant_for_this_machine() {
    let setup = Setup::new(0);
    let (proxy, at) = untouched("127.0.0.1:0");
    let mut command = setup.command();
    for name in ["HTTP_PROXY", "ALL_PROXY"] {
        command.env(name, format!("http://{at}"));
    }
    let _daemon = Daemon(command.spawn().unwrap());

    setup.polled("poll", |_| true);
    assert!(setup.url.starts_with("http://127.0.0.1:"));
    assert!(proxy.accept().is_err(), "the proxy was given something");
}

#[test]
fn a_task_that_is_not_understood_is_said_to_have_failed() {
    let setup = Setup::new(0);
    setup.give(&json!({ "kind": "format_disk", "id": 7, "job_id": null }));
    let _daemon = setup.start();

    let result = setup.result(0).body;
    assert_eq!(result["status"], "failed", "{result}");
    assert_eq!(result["code"], "unsupported");
    assert_eq!(result["retryable"], false);
}

#[test]
fn a_cancelled_copy_stops_and_leaves_nothing() {
    let setup = Setup::new(1);
    setup
        .install
        .put(&format!("{MOVIE}/{VIDEO}"), &vec![7; 20 * MIB]);
    let _daemon = setup.start();
    let task = setup.copy_task();
    // The web stops waiting for it once something of it is copied.
    setup.answer(|request| {
        let started = request.body["bytes_done"].as_u64() > Some(0);
        (request.kind == "progress" && started).then(|| (200, r#"{"cancel":true}"#.to_owned()))
    });
    let started = Instant::now();
    setup.give(&task);

    let result = setup.result(1).body;
    assert_eq!(result["code"], "cancelled", "{result}");
    assert_eq!(result["retryable"], false);
    assert!(started.elapsed() < Duration::from_secs(15));
    assert_eq!(setup.on_disk(), Vec::<String>::new());
    let original = setup.install.library(&format!("{MOVIE}/{VIDEO}"));
    assert_eq!(fs::metadata(original).unwrap().len(), 20 * MIB as u64);
}

#[test]
fn a_busy_machine_makes_the_work_wait() {
    let setup = Setup::new(1);
    setup
        .install
        .put(&format!("{MOVIE}/a.mkv"), &vec![1; 3 * MIB]);
    setup.install.put(&format!("{MOVIE}/b.mkv"), &vec![2; MIB]);
    setup.unit_is("activating");
    let _daemon = setup.start();
    // Said in the poll, so that the web hands out no work.
    setup.polled("busy poll", |body| {
        body["busy"] == "backup.service is activating"
    });
    setup.unit_is("inactive");
    setup.polled("idle poll", |body| body["busy"].is_null());

    let task = setup.copy_task();
    setup.give(&task);
    setup.wait("copy", || {
        setup.temporaries().iter().any(|(_, len)| *len > 0)
    });
    setup.unit_is("active");
    // The file in hand is finished; the next one waits, and the signs of life go on.
    let waiting = |r: &Request| r.body["bytes_done"] == 3 * MIB as u64;
    setup.wait("reports while waiting", || {
        setup.seen("progress").iter().filter(|r| waiting(r)).count() >= 2
    });
    assert_eq!(setup.temporaries().len(), 1);
    assert_eq!(setup.seen("result").len(), 1);

    setup.unit_is("inactive");
    let result = setup.result(1).body;
    assert_eq!(result["status"], "ok", "{result}");
    assert_eq!(setup.on_disk(), [".freezarr.json", "a.mkv", "b.mkv"]);
}

#[test]
fn a_busy_machine_holds_a_deletion_that_no_cancel_stops() {
    let setup = Setup::new(0);
    setup.install.put(&format!("{MOVIE}/{VIDEO}"), b"a video");
    let _daemon = setup.start();
    let task = setup.copy_task();
    setup.give(&task);
    assert_eq!(setup.result(1).body["status"], "ok");

    // The web says stop to whatever it hears of from now on.
    setup.answer(|request| {
        (request.kind == "progress").then(|| (200, r#"{"cancel":true}"#.to_owned()))
    });
    let files = setup.inspected();
    let reports = setup.seen("progress").len();
    setup.unit_is("reloading");
    setup.give(&json!({
        "kind": "delete_archive", "id": 3, "job_id": 1, "rehash": true,
        "units": [{ "unit": MOVIE, "tracked": [VIDEO], "files": files, "replaced": [] }]
    }));
    setup.wait("reports of the deletion", || {
        setup.seen("progress").len() >= reports + 2
    });
    assert!(setup.on_disk().contains(&VIDEO.to_owned()));
    assert_eq!(setup.seen("result").len(), 3);

    setup.unit_is("inactive");
    let result = setup.result(3).body;
    assert_eq!(result["output"]["kind"], "delete_archive", "{result}");
    assert_eq!(setup.on_disk(), Vec::<String>::new());
}

#[test]
fn while_a_command_has_the_disk_the_library_is_not_looked_at() {
    let setup = Setup::new(0);
    setup.install.put(&format!("{MOVIE}/{VIDEO}"), b"a video");
    // As a command run by hand holds it.
    let held = File::open(setup.install.disk("")).unwrap();
    flock(&held, FlockOperation::LockExclusive).unwrap();
    setup.give(&json!({
        "kind": "inspect", "id": 1, "job_id": 1, "units": [{ "unit": MOVIE }]
    }));
    let _daemon = setup.start();

    let result = setup.result(0).body;
    assert_eq!(result["code"], "busy", "{result}");
    assert_eq!(result["retryable"], true);
    let poll = setup.seen("poll").swap_remove(0).body;
    assert_eq!(poll["disk"]["state"], "ready", "{poll}");
    let busy = poll["busy"].as_str().unwrap_or_default();
    assert!(busy.contains("using the disk"), "{poll}");
}

#[test]
fn a_machine_that_cannot_be_asked_counts_as_busy() {
    let setup = Setup::new(0);
    let mut command = setup.command();
    // Neither the script of the test nor any `systemctl`.
    command.env("PATH", "/nonexistent");
    let _daemon = Daemon(command.spawn().unwrap());

    setup.polled("busy poll", |body| {
        let why = body["busy"].as_str().unwrap_or_default();
        why.starts_with("cannot ask systemd about backup.service")
    });
}

#[test]
fn without_the_mark_the_copy_fails_and_can_be_retried() {
    let setup = Setup::new(1);
    setup
        .install
        .put(&format!("{MOVIE}/{VIDEO}"), &vec![3; 4 * MIB]);
    let _daemon = setup.start();
    let task = setup.copy_task();
    setup.give(&task);
    setup.wait("copy", || {
        setup.temporaries().iter().any(|(_, len)| *len > 0)
    });
    let mark = setup.install.disk(".freezarr-disk.json");
    let kept = setup.install.folder().join("mark");
    fs::rename(&mark, &kept).unwrap();

    let result = setup.result(1).body;
    assert_eq!(result["code"], "disk_missing", "{result}");
    assert_eq!(result["retryable"], true);
    setup.polled("poll without disk", |body| {
        body["disk"]["state"] == "missing"
    });

    fs::rename(&kept, &mark).unwrap();
    setup.polled("poll with disk", |body| body["disk"]["state"] == "ready");
    setup.give(&task);
    let result = setup.result(2).body;
    assert_eq!(result["status"], "ok", "{result}");
}

#[test]
fn sigterm_ends_it_at_once_and_the_copy_is_continued() {
    let setup = Setup::new(1);
    setup
        .install
        .put(&format!("{MOVIE}/{VIDEO}"), &vec![4; 6 * MIB]);
    let mut daemon = setup.start();
    let task = setup.copy_task();
    setup.give(&task);
    setup.wait("copy", || {
        setup
            .temporaries()
            .iter()
            .any(|(_, len)| *len >= 2 * MIB as u64)
    });

    let pid = daemon.0.id().to_string();
    assert!(
        Command::new("kill")
            .args(["-TERM", &pid])
            .status()
            .unwrap()
            .success()
    );
    let asked = Instant::now();
    setup.wait("end", || daemon.0.try_wait().unwrap().is_some());
    assert!(asked.elapsed() < Duration::from_secs(10));
    let left = setup.temporaries();
    assert!(left.len() == 1 && left[0].1 >= 2 * MIB as u64, "{left:?}");

    let _daemon = setup.start();
    setup.give(&task);
    let result = setup.result(1).body;
    assert_eq!(result["status"], "ok", "{result}");
    assert_eq!(setup.on_disk(), [".freezarr.json", VIDEO]);
}
