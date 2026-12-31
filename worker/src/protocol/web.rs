//! Web ↔ executor. The web's TypeScript types are generated from these.
//!
//! Enum variants always have braces, even without fields: serde ignores unknown fields
//! in a unit variant of a tagged enum.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::manifest::{Ids, Manifest, Monitoring, UnitKind};
use super::{ProtocolVersion, RelPath, UnitPath};

/// `POST /api/worker/poll`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct PollRequest {
    pub protocol: ProtocolVersion,
    /// Version of the executor.
    pub version: String,
    pub disk: DiskState,
    /// Why the executor is not taking work, if it is not.
    pub busy: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "state", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum DiskState {
    Ready {
        id: String,
        free_bytes: u64,
        total_bytes: u64,
    },
    Missing {},
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct PollResponse {
    pub protocol: ProtocolVersion,
    pub task: Option<Task>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum Task {
    Inspect {
        id: u64,
        job_id: u64,
        units: Vec<UnitRef>,
    },
    ArchiveCopy {
        id: u64,
        job_id: u64,
        units: Vec<CopyUnit>,
    },
    RecheckSource {
        id: u64,
        job_id: u64,
        units: Vec<SourceUnit>,
        rehash: bool,
        /// To go on with a deletion of the originals that started: some may be gone already.
        release_started: bool,
    },
    CleanSource {
        id: u64,
        job_id: u64,
        units: Vec<CleanUnit>,
    },
    RestoreCopy {
        id: u64,
        job_id: u64,
        units: Vec<UnitRef>,
    },
    DeleteArchive {
        id: u64,
        job_id: u64,
        units: Vec<DeleteUnit>,
        rehash: bool,
    },
    /// The only task that may belong to no job.
    ListArchives { id: u64, job_id: Option<u64> },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct UnitRef {
    pub unit: UnitPath,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct CopyUnit {
    pub unit: UnitPath,
    pub meta: UnitMeta,
    /// The files the app knows as videos, relative to the unit.
    pub tracked: Vec<RelPath>,
    /// What `inspect` returned.
    pub files: Vec<FileInfo>,
}

/// What the manifest says about a unit, as the app knows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct UnitMeta {
    pub kind: UnitKind,
    pub title: String,
    pub year: Option<u32>,
    pub season: Option<u32>,
    pub ids: Ids,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct SourceUnit {
    pub unit: UnitPath,
    /// With `sha256`.
    pub files: Vec<FileInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct CleanUnit {
    pub unit: UnitPath,
    /// With `sha256`.
    pub files: Vec<FileInfo>,
    pub monitoring: Monitoring,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct DeleteUnit {
    pub unit: UnitPath,
    pub tracked: Vec<RelPath>,
    /// What the last `inspect` returned, also after a restore.
    pub files: Vec<FileInfo>,
    /// Videos of the copy the user accepts to lose, because the library has another version.
    pub replaced: Vec<RelPath>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct FileInfo {
    /// Relative to the unit.
    pub path: RelPath,
    pub size: u64,
    /// Text, like `ino`: it does not fit in a JavaScript number.
    pub mtime_ns: String,
    pub ino: String,
    pub nlink: u32,
    pub sha256: Option<String>,
}

/// `POST /api/worker/tasks/:id/progress`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct Progress {
    pub phase: Phase,
    pub bytes_done: u64,
    pub bytes_total: u64,
    /// The file in hand, relative to the media folder.
    pub file: Option<RelPath>,
    /// Why the task is held between two files, if it is.
    pub busy: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Phase {
    Listing,
    Copying,
    Verifying,
    Deleting,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct ProgressReply {
    pub cancel: bool,
}

/// `POST /api/worker/tasks/:id/result`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum TaskResult {
    Ok {
        output: Output,
    },
    Failed {
        code: ErrorCode,
        retryable: bool,
        message: String,
    },
}

/// One variant for each kind of task.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[ts(export)]
pub enum Output {
    Inspect {
        units: Vec<UnitFiles>,
    },
    ArchiveCopy {
        units: Vec<UnitFiles>,
    },
    RecheckSource {},
    CleanSource {
        /// Not deleted because it was not on the list. Relative to the media folder.
        leftover: Vec<RelPath>,
    },
    RestoreCopy {
        units: Vec<UnitFiles>,
    },
    DeleteArchive {},
    ListArchives {
        manifests: Vec<Manifest>,
        /// The ones that could not be read: a bad one does not hide the rest.
        unreadable: Vec<UnreadableManifest>,
    },
}

/// A manifest with another schema, an unknown field or broken JSON.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct UnreadableManifest {
    pub unit: UnitPath,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct UnitFiles {
    pub unit: UnitPath,
    pub files: Vec<FileInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ErrorCode {
    DiskMissing,
    LibraryUnreachable,
    Busy,
    NoSpace,
    Cancelled,
    Changed,
    Conflict,
    HashMismatch,
    Unsupported,
    Io,
}
