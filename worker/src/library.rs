//! The client of the library agent: starts `library.command` and asks it one thing at
//! a time, `hello` first.

use std::io::{self, BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use crate::fsroot::Failure;
use crate::protocol::agent::{
    FrameError, RemoveOutcome, Request, Response, RmdirOutcome, read_frame, write_frame,
};
use crate::protocol::web::{ErrorCode, FileInfo};
use crate::protocol::{ProtocolVersion, RelPath};

/// How long the agent has to answer the greeting. Nothing else has a limit: a hash can take
/// many minutes, and SSH ends a connection that goes silent.
const GREETING: Duration = Duration::from_secs(30);

pub struct Library {
    requests: Box<dyn Write + Send>,
    answers: Box<dyn BufRead + Send>,
    /// The process that carries the two, when this started it.
    child: Option<Child>,
    /// The bytes of the last answer.
    body: Vec<u8>,
    /// Why nothing else can be asked, once the two sides are out of step.
    broken: Option<Failure>,
    /// Of the agent.
    pub version: String,
}

impl Library {
    pub fn spawn(command: &[String]) -> Result<Self, Failure> {
        Self::spawn_within(command, GREETING)
    }

    fn spawn_within(command: &[String], greeting: Duration) -> Result<Self, Failure> {
        let (program, args) = command
            .split_first()
            .ok_or_else(|| unsupported("library.command is empty"))?;
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|e| unreachable(format!("cannot start {program}: {e}")))?;
        let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
            return Err(unreachable(format!("{program} has no pipes")));
        };
        Self::connect(input, BufReader::new(output), Some(child), greeting)
    }

    /// Greets the agent on the other side of the two pipes.
    fn connect(
        requests: impl Write + Send + 'static,
        answers: impl BufRead + Send + 'static,
        child: Option<Child>,
        greeting: Duration,
    ) -> Result<Self, Failure> {
        let mut requests: Box<dyn Write + Send> = Box::new(requests);
        let mut answers: Box<dyn BufRead + Send> = Box::new(answers);
        let hello = Request::Hello {
            protocol: ProtocolVersion::CURRENT,
        };
        // From this thread: a line this short fits in the pipe, whether or not anyone reads it.
        let sent = send(&mut requests, &hello, &[])?;
        // The answer is read in another, so that the wait can end: a key without its forced
        // command gives a shell, which reads the greeting and never answers it.
        let (done, wait) = mpsc::channel();
        thread::spawn(move || {
            let answer = read_frame::<Response>(&mut answers, &mut Vec::new());
            let _ = done.send((answers, answer));
        });
        let Ok((answers, answer)) = wait.recv_timeout(greeting) else {
            // Nothing waits for that thread: it may go on reading for good, as something the
            // process started can hold the pipe. Closing the input ends most of those.
            drop(requests);
            if let Some(mut child) = child {
                let _ = child.kill();
                let _ = child.wait();
            }
            return Err(unreachable(format!(
                "no answer to the greeting in {greeting:?}: check that the key of \
                 library.command has its forced command in authorized_keys"
            )));
        };
        let mut library = Self {
            requests,
            answers,
            child,
            body: Vec::new(),
            broken: None,
            version: String::new(),
        };
        match library.answered(sent, answer)? {
            Response::Hello { version, .. } => library.version = version,
            other => return Err(library.unexpected(&other)),
        }
        Ok(library)
    }

    pub fn list(&mut self, dir: &RelPath) -> Result<Vec<FileInfo>, Failure> {
        let request = Request::List { dir: dir.clone() };
        match self.ask(&request, &[])? {
            Response::List { files } => Ok(files),
            other => Err(self.unexpected(&other)),
        }
    }

    /// Up to `len` bytes of a file from `offset` on: fewer if it ends before.
    pub fn read(&mut self, path: &RelPath, offset: u64, len: usize) -> Result<&[u8], Failure> {
        let request = Request::Read {
            path: path.clone(),
            offset,
            len: len as u64,
        };
        match self.ask(&request, &[])? {
            Response::Read {} if self.body.len() <= len => Ok(&self.body),
            other => Err(self.unexpected(&other)),
        }
    }

    /// SHA-256 of a file, read from the disk of the library.
    pub fn hash(&mut self, path: &RelPath) -> Result<String, Failure> {
        let request = Request::Hash { path: path.clone() };
        match self.ask(&request, &[])? {
            Response::Hash { sha256 } => Ok(sha256),
            other => Err(self.unexpected(&other)),
        }
    }

    /// Writes into a temporary of the library from `offset` on.
    pub fn write(&mut self, tmp: &RelPath, offset: u64, bytes: &[u8]) -> Result<(), Failure> {
        let request = Request::Write {
            path: tmp.clone(),
            offset,
        };
        match self.ask(&request, bytes)? {
            Response::Write { written } if written == bytes.len() as u64 => Ok(()),
            other => Err(self.unexpected(&other)),
        }
    }

    /// Turns a temporary into `path`, if the disk of the library holds what was sent.
    pub fn commit(
        &mut self,
        tmp: &RelPath,
        path: &RelPath,
        size: u64,
        sha256: &str,
        mtime_ns: &str,
    ) -> Result<(), Failure> {
        let request = Request::Commit {
            tmp: tmp.clone(),
            path: path.clone(),
            size,
            sha256: sha256.to_owned(),
            mtime_ns: mtime_ns.to_owned(),
        };
        match self.ask(&request, &[])? {
            Response::Commit {} => Ok(()),
            other => Err(self.unexpected(&other)),
        }
    }

    pub fn mkdir(&mut self, dir: &RelPath) -> Result<(), Failure> {
        let request = Request::Mkdir { dir: dir.clone() };
        match self.ask(&request, &[])? {
            Response::Mkdir {} => Ok(()),
            other => Err(self.unexpected(&other)),
        }
    }

    /// Deletes a file only if it is still as listed.
    pub fn remove(&mut self, path: &RelPath, listed: &FileInfo) -> Result<RemoveOutcome, Failure> {
        let request = Request::Remove {
            path: path.clone(),
            size: listed.size,
            mtime_ns: listed.mtime_ns.clone(),
            ino: listed.ino.clone(),
        };
        match self.ask(&request, &[])? {
            Response::Remove { outcome } => Ok(outcome),
            other => Err(self.unexpected(&other)),
        }
    }

    pub fn rmdir_empty(&mut self, dir: &RelPath) -> Result<RmdirOutcome, Failure> {
        let request = Request::RmdirEmpty { dir: dir.clone() };
        match self.ask(&request, &[])? {
            Response::RmdirEmpty { outcome } => Ok(outcome),
            other => Err(self.unexpected(&other)),
        }
    }

    pub fn space(&mut self, dir: &RelPath) -> Result<u64, Failure> {
        let request = Request::Space { dir: dir.clone() };
        match self.ask(&request, &[])? {
            Response::Space { free_bytes } => Ok(free_bytes),
            other => Err(self.unexpected(&other)),
        }
    }

    /// One request, one answer. A `failed` answer is the failure it says, and the session goes
    /// on; `library_unreachable` is for a connection that ends without an answer.
    fn ask(&mut self, request: &Request, body: &[u8]) -> Result<Response, Failure> {
        if let Some(why) = &self.broken {
            return Err(why.clone());
        }
        let sent = send(&mut self.requests, request, body)?;
        let answer = read_frame::<Response>(&mut self.answers, &mut self.body);
        self.answered(sent, answer)
    }

    /// What a request came to: how it was sent and what was read back.
    fn answered(
        &mut self,
        sent: io::Result<()>,
        answer: Result<Option<Response>, FrameError>,
    ) -> Result<Response, Failure> {
        let why = match answer {
            Ok(Some(Response::Failed { code, message })) => {
                return Err(Failure::new(code, format!("the agent says: {message}")));
            }
            Ok(Some(response)) => match sent {
                Ok(()) => return Ok(response),
                Err(e) => unreachable(format!("the connection broke: {e}")),
            },
            Ok(None) => unreachable("the connection ended without an answer"),
            Err(e @ (FrameError::Io(_) | FrameError::Truncated)) => {
                unreachable(format!("the connection broke: {e}"))
            }
            // An answer this version does not know stops everything.
            Err(e) => unsupported(format!("the answer of the agent is not understood: {e}")),
        };
        self.broken = Some(why.clone());
        Err(why)
    }

    fn unexpected(&mut self, response: &Response) -> Failure {
        let why = unsupported(format!("the agent answered something else: {response:?}"));
        self.broken = Some(why.clone());
        why
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        // The agent ends when its input does.
        self.requests = Box::new(io::sink());
        if let Some(mut child) = self.child.take() {
            if self.broken.is_some() {
                let _ = child.kill();
            }
            let _ = child.wait();
        }
    }
}

/// Writes a request. A broken pipe comes back in the inner result: an agent that gave up may
/// have said why before it broke.
fn send(
    requests: &mut impl Write,
    request: &Request,
    body: &[u8],
) -> Result<io::Result<()>, Failure> {
    match write_frame(requests, request, body) {
        Ok(()) => Ok(Ok(())),
        Err(FrameError::Io(e)) => Ok(Err(e)),
        // Nothing was written.
        Err(e) => Err(unsupported(e.to_string())),
    }
}

fn unreachable(message: impl Into<String>) -> Failure {
    Failure::new(ErrorCode::LibraryUnreachable, message)
}

fn unsupported(message: impl Into<String>) -> Failure {
    Failure::new(ErrorCode::Unsupported, message)
}

/// An agent in a thread of this process, for the tests.
#[cfg(test)]
pub fn in_process(root: &std::path::Path) -> Library {
    let (requests_out, requests_in) = io::pipe().unwrap();
    let (answers_out, mut answers_in) = io::pipe().unwrap();
    let args = crate::agent::Args {
        root: root.to_owned(),
        file_mode: 0o664,
        dir_mode: 0o2775,
    };
    let agent = crate::agent::Agent::new(&args).unwrap();
    std::thread::spawn(move || {
        let _ = agent.serve(&mut BufReader::new(requests_out), &mut answers_in);
    });
    Library::connect(requests_in, BufReader::new(answers_out), None, GREETING).unwrap()
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    fn rel(path: &str) -> RelPath {
        RelPath::try_from(path.to_owned()).unwrap()
    }

    fn shell(script: &str) -> Result<Library, Failure> {
        Library::spawn(&["sh".to_owned(), "-c".to_owned(), script.to_owned()])
    }

    fn code(connected: Result<Library, Failure>) -> ErrorCode {
        connected.err().unwrap().code
    }

    #[test]
    fn a_failure_keeps_its_code_and_the_session_goes_on() {
        let dir = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink("/", dir.path().join("out")).unwrap();
        let mut library = in_process(dir.path());
        assert_eq!(library.version, env!("CARGO_PKG_VERSION"));
        let failure = library.space(&rel("out")).unwrap_err();
        assert_eq!(failure.code, ErrorCode::Unsupported, "{failure}");
        assert!(library.space(&rel("movies")).unwrap() > 0);
    }

    #[test]
    fn a_connection_that_ends_without_an_answer_is_unreachable() {
        assert_eq!(
            code(Library::spawn(&["/nowhere/agent".to_owned()])),
            ErrorCode::LibraryUnreachable
        );
        for script in ["exit 0", "exit 255", "printf '{\"body_len\":0'"] {
            assert_eq!(
                code(shell(script)),
                ErrorCode::LibraryUnreachable,
                "{script}"
            );
        }
    }

    #[test]
    fn a_greeting_that_is_never_answered_is_unreachable() {
        // The last one leaves a process that holds the pipe once its parent is killed.
        // The first is a shell that reads what it is sent.
        for script in ["cat > /dev/null; true", "exec sleep 60", "sleep 8; true"] {
            let command = ["sh", "-c", script].map(str::to_owned);
            let started = Instant::now();
            let connected = Library::spawn_within(&command, Duration::from_millis(200));
            let failure = connected.err().unwrap();
            assert_eq!(failure.code, ErrorCode::LibraryUnreachable, "{script}");
            assert!(failure.message.contains("forced command"), "{failure}");
            assert!(started.elapsed() < Duration::from_secs(5), "{script}");
        }
    }

    /// The daemon lives for days and tries again: what holds the pipe after the process
    /// is killed has its input closed, which ends what only waits to be asked.
    #[test]
    fn a_greeting_that_is_given_up_closes_the_input() {
        let dir = tempfile::tempdir().unwrap();
        let ended = dir.path().join("ended");
        // The part in brackets is a process of its own: killing its parent does not end it.
        let script = "(cat > /dev/null; : > \"$0\"); true";
        let command = ["sh", "-c", script, ended.to_str().unwrap()].map(str::to_owned);
        let connected = Library::spawn_within(&command, Duration::from_millis(200));
        assert_eq!(code(connected), ErrorCode::LibraryUnreachable);
        let started = Instant::now();
        while !ended.exists() {
            assert!(started.elapsed() < Duration::from_secs(5), "still open");
            thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn what_the_agent_says_before_leaving_is_reported() {
        let failed = r#"{"body_len":0,"message":{"op":"failed","code":"unsupported","message":"protocol 1, expected 2"}}"#;
        // Without reading what it was sent, so that the pipe may break under the request.
        let failure = shell(&format!("echo '{failed}'")).err().unwrap();
        assert_eq!(failure.code, ErrorCode::Unsupported);
        assert!(failure.message.contains("expected 2"), "{failure}");
    }

    #[test]
    fn an_answer_that_is_not_understood_stops_the_session() {
        for answer in [
            "Welcome to library-host",
            r#"{"body_len":0,"message":{"op":"hello","protocol":2,"version":"9"}}"#,
            r#"{"body_len":0,"message":{"op":"hello","protocol":1,"version":"9","new":1}}"#,
            r#"{"body_len":0,"message":{"op":"mkdir"}}"#,
        ] {
            let connected = shell(&format!("echo '{answer}'; cat > /dev/null"));
            assert_eq!(code(connected), ErrorCode::Unsupported, "{answer}");
        }
    }
}
