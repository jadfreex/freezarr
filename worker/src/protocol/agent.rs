//! Executor ↔ agent, over the standard input and output of one `ssh`.
//!
//! Each message is a JSON line, a [`Frame`], followed by exactly `body_len` bytes.
//! Paths are relative to the root of the agent.

use std::io::{self, BufRead, Read as _, Write};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use super::web::{ErrorCode, FileInfo};
use super::{ProtocolVersion, RelPath};

/// The longest JSON line, without its newline.
pub const MAX_LINE: usize = 1 << 20;
/// The longest body.
pub const MAX_BODY: usize = 8 << 20;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frame<T> {
    pub body_len: u64,
    pub message: T,
}

/// Why a message could not be read or written. Whoever reads one cannot go on.
#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("the message line is over {MAX_LINE} bytes")]
    LineTooLong,
    #[error("a body of {0} bytes is over the limit of {MAX_BODY}")]
    BodyTooLong(u64),
    #[error("the input ended in the middle of a message")]
    Truncated,
    #[error(transparent)]
    Message(#[from] serde_json::Error),
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// Reads the next message, and its body into `body`. `None` if the input ended between messages.
pub fn read_frame<T: DeserializeOwned>(
    input: &mut impl BufRead,
    body: &mut Vec<u8>,
) -> Result<Option<T>, FrameError> {
    let mut line = Vec::new();
    (&mut *input)
        .take(MAX_LINE as u64 + 1)
        .read_until(b'\n', &mut line)?;
    match line.pop() {
        None => return Ok(None),
        Some(b'\n') => {}
        Some(_) if line.len() >= MAX_LINE => return Err(FrameError::LineTooLong),
        Some(_) => return Err(FrameError::Truncated),
    }
    let frame: Frame<T> = serde_json::from_slice(&line)?;
    // Checked before there is any memory for it.
    if frame.body_len > MAX_BODY as u64 {
        return Err(FrameError::BodyTooLong(frame.body_len));
    }
    body.resize(frame.body_len as usize, 0);
    input.read_exact(body).map_err(|e| match e.kind() {
        io::ErrorKind::UnexpectedEof => FrameError::Truncated,
        _ => FrameError::Io(e),
    })?;
    Ok(Some(frame.message))
}

/// Writes a message and its body, and flushes. Writes nothing if either is over its limit.
pub fn write_frame<T: Serialize>(
    output: &mut impl Write,
    message: &T,
    body: &[u8],
) -> Result<(), FrameError> {
    let body_len = body.len() as u64;
    if body.len() > MAX_BODY {
        return Err(FrameError::BodyTooLong(body_len));
    }
    let mut line = serde_json::to_vec(&Frame { body_len, message })?;
    if line.len() > MAX_LINE {
        return Err(FrameError::LineTooLong);
    }
    line.push(b'\n');
    output.write_all(&line)?;
    output.write_all(body)?;
    output.flush()?;
    Ok(())
}

/// Whether `name` is a temporary of freezarr, `.freezarr-<job>-<n>.tmp`: the only kind of
/// file the agent writes into.
pub fn is_temp_name(name: &str) -> bool {
    let number = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    name.strip_prefix(".freezarr-")
        .and_then(|rest| rest.strip_suffix(".tmp"))
        .and_then(|rest| rest.split_once('-'))
        .is_some_and(|(job, n)| number(job) && number(n))
}

/// One request gets one [`Response`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Hello {
        protocol: ProtocolVersion,
    },
    List {
        dir: RelPath,
    },
    /// Of the filesystem where `dir` is, or would be once created.
    Space {
        dir: RelPath,
    },
    Read {
        path: RelPath,
        offset: u64,
        len: u64,
    },
    Hash {
        path: RelPath,
    },
    /// The bytes go in the body.
    Write {
        path: RelPath,
        offset: u64,
    },
    Commit {
        tmp: RelPath,
        path: RelPath,
        size: u64,
        sha256: String,
        mtime_ns: String,
    },
    Mkdir {
        dir: RelPath,
    },
    Remove {
        path: RelPath,
        size: u64,
        mtime_ns: String,
        ino: String,
    },
    RmdirEmpty {
        dir: RelPath,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Response {
    Hello {
        protocol: ProtocolVersion,
        version: String,
    },
    List {
        files: Vec<FileInfo>,
    },
    Space {
        free_bytes: u64,
    },
    /// The bytes come in the body.
    Read {},
    Hash {
        sha256: String,
    },
    Write {
        written: u64,
    },
    Commit {},
    Mkdir {},
    Remove {
        outcome: RemoveOutcome,
    },
    RmdirEmpty {
        outcome: RmdirOutcome,
    },
    /// The answer to any request that could not be done.
    Failed {
        code: ErrorCode,
        message: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemoveOutcome {
    Removed,
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RmdirOutcome {
    Removed,
    NotEmpty,
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPACE: &str = r#"{"body_len":0,"message":{"op":"space","dir":"a"}}"#;

    /// The message in [`SPACE`].
    fn space() -> Request {
        let dir = RelPath::try_from("a".to_owned()).unwrap();
        Request::Space { dir }
    }

    fn read(input: &[u8]) -> Result<Option<Request>, FrameError> {
        read_frame(&mut &input[..], &mut Vec::new())
    }

    fn header(body_len: u64) -> Vec<u8> {
        let header = SPACE.replace("\"body_len\":0", &format!("\"body_len\":{body_len}"));
        format!("{header}\n").into_bytes()
    }

    #[test]
    fn messages_and_bodies_follow_one_another() {
        let path = RelPath::try_from("a\nb".to_owned()).unwrap();
        let write = Request::Write { path, offset: 3 };
        let body = b"\n{\0 binary";
        let mut wire = Vec::new();
        write_frame(&mut wire, &write, body).unwrap();
        write_frame(&mut wire, &space(), &[]).unwrap();

        let mut input = &wire[..];
        let mut read = Vec::new();
        assert_eq!(read_frame(&mut input, &mut read).unwrap(), Some(write));
        assert_eq!(read, body);
        assert_eq!(read_frame(&mut input, &mut read).unwrap(), Some(space()));
        assert_eq!(read, b"");
        assert_eq!(read_frame::<Request>(&mut input, &mut read).unwrap(), None);
    }

    #[test]
    fn a_line_over_the_limit_is_refused() {
        // Padded with spaces, which JSON allows, up to `len` bytes before the newline.
        let line = |len: usize| {
            let mut line = SPACE.as_bytes().to_vec();
            line.resize(len, b' ');
            line.push(b'\n');
            line
        };
        assert_eq!(read(&line(MAX_LINE)).unwrap(), Some(space()));
        assert!(matches!(
            read(&line(MAX_LINE + 1)),
            Err(FrameError::LineTooLong)
        ));
        // Without ever reaching the newline.
        assert!(matches!(
            read(&vec![b' '; 3 * MAX_LINE]),
            Err(FrameError::LineTooLong)
        ));
    }

    #[test]
    fn a_body_over_the_limit_is_refused_before_it_is_read() {
        let mut wire = header(MAX_BODY as u64);
        wire.resize(wire.len() + MAX_BODY, 7);
        assert_eq!(read(&wire).unwrap(), Some(space()));
        // There is no body here: asking for it would be `Truncated`.
        for len in [MAX_BODY as u64 + 1, u64::MAX] {
            assert!(matches!(
                read(&header(len)),
                Err(FrameError::BodyTooLong(l)) if l == len
            ));
        }
    }

    #[test]
    fn an_input_that_ends_inside_a_message_is_an_error() {
        assert!(matches!(read(SPACE.as_bytes()), Err(FrameError::Truncated)));
        let mut wire = header(5);
        wire.extend_from_slice(b"1234");
        assert!(matches!(read(&wire), Err(FrameError::Truncated)));
    }

    #[test]
    fn nothing_over_the_limits_is_written() {
        let mut wire = Vec::new();
        let body = vec![0; MAX_BODY + 1];
        assert!(matches!(
            write_frame(&mut wire, &space(), &body),
            Err(FrameError::BodyTooLong(_))
        ));
        let long = Response::Hash {
            sha256: "a".repeat(MAX_LINE),
        };
        assert!(matches!(
            write_frame(&mut wire, &long, &[]),
            Err(FrameError::LineTooLong)
        ));
        assert_eq!(wire, b"");
    }

    #[test]
    fn only_freezarr_temporaries_are_temporaries() {
        assert!(is_temp_name(".freezarr-12-0.tmp"));
        for name in [
            "video.mkv",
            ".freezarr.json",
            ".freezarr-disk.json",
            "freezarr-1-0.tmp",
            ".freezarr-1.tmp",
            ".freezarr--0.tmp",
            ".freezarr-1-.tmp",
            ".freezarr-a-0.tmp",
            ".freezarr-1-0-2.tmp",
            ".freezarr-1-0.tmp.mkv",
            "x.freezarr-1-0.tmp",
        ] {
            assert!(!is_temp_name(name), "{name}");
        }
    }
}
