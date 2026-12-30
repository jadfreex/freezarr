//! Executor ↔ agent, over the standard input and output of one `ssh`.
//!
//! Each message is a JSON line, a [`Frame`], followed by exactly `body_len` bytes.
//! Paths are relative to the root of the agent.

use serde::{Deserialize, Serialize};

use super::web::{ErrorCode, FileInfo};
use super::{ProtocolVersion, RelPath};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frame<T> {
    pub body_len: u64,
    pub message: T,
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
    Space {},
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
