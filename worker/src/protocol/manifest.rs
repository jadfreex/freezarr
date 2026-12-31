//! The record kept next to the files of each unit on the disk.

use serde::{Deserialize, Deserializer, Serialize, de::Error};
use ts_rs::TS;

use super::{RelPath, UnitPath};

pub const SCHEMA: u32 = 1;

/// The version of the manifest format. Only ours deserializes: a manifest with another one
/// is neither changed nor deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct SchemaVersion(u32);

impl SchemaVersion {
    pub const CURRENT: Self = Self(SCHEMA);
}

impl<'de> Deserialize<'de> for SchemaVersion {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        match u32::deserialize(deserializer)? {
            SCHEMA => Ok(Self::CURRENT),
            other => Err(D::Error::custom(format!(
                "schema {other}, expected {SCHEMA}"
            ))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct Manifest {
    pub schema: SchemaVersion,
    pub status: ManifestStatus,
    /// Set before the first original is deleted, by the web or by hand, and never unset: from
    /// then on the copy may be the only one of some file, whatever `status` says.
    pub release_started: bool,
    pub unit: UnitPath,
    pub kind: UnitKind,
    /// Empty, like `year` and `ids`, after archiving by hand.
    pub title: String,
    pub year: Option<u32>,
    pub season: Option<u32>,
    pub ids: Ids,
    pub archived_at: String,
    pub files: Vec<ManifestFile>,
    /// Unknown until the original is cleaned.
    pub monitoring: Option<Monitoring>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ManifestStatus {
    /// The copy is good; the original may still be in the library.
    Verified,
    /// The original was deleted: this is the only copy.
    Released,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum UnitKind {
    Movie,
    Season,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct Ids {
    pub tvdb: Option<u64>,
    pub tmdb: Option<u64>,
    pub imdb: Option<String>,
}

/// A file of an archived unit. It has no inode: that changes when the file comes back.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct ManifestFile {
    /// Relative to the unit.
    pub path: RelPath,
    pub size: u64,
    pub mtime_ns: String,
    pub sha256: String,
    /// The app knows this file as a video.
    pub tracked: bool,
}

/// What Sonarr or Radarr monitored before the original was deleted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct Monitoring {
    pub unit: bool,
    /// Empty for a movie.
    pub episodes: Vec<EpisodeMonitoring>,
}

/// By number, not by internal id: the id changes if the series is added again.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export)]
pub struct EpisodeMonitoring {
    pub season: u32,
    pub episode: u32,
    pub monitored: bool,
}
