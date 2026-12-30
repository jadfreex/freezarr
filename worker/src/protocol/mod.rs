//! The messages between the web, the executor and the library agent.
//!
//! Whatever a type does not know (a field, a variant, a version) does not deserialize, so it
//! never reaches the code that deletes.

pub mod agent;
pub mod manifest;
pub mod web;

use serde::{Deserialize, Deserializer, Serialize, de::Error};
use ts_rs::TS;

/// Version of both protocols: web ↔ executor and executor ↔ agent.
pub const PROTOCOL: u32 = 1;

/// A protocol version. Only ours deserializes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct ProtocolVersion(u32);

impl ProtocolVersion {
    pub const CURRENT: Self = Self(PROTOCOL);
}

impl<'de> Deserialize<'de> for ProtocolVersion {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        match u32::deserialize(deserializer)? {
            PROTOCOL => Ok(Self::CURRENT),
            other => Err(D::Error::custom(format!(
                "protocol {other}, expected {PROTOCOL}"
            ))),
        }
    }
}

#[derive(Debug, thiserror::Error)]
#[error("invalid path {0:?}")]
pub struct InvalidPath(String);

/// A string that only exists if it is relative, without empty, `.` or `..` parts.
macro_rules! relative_path {
    ($(#[$doc:meta])* $name:ident) => {
        $(#[$doc])*
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, TS)]
        #[ts(export)]
        pub struct $name(String);

        impl $name {
            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl TryFrom<String> for $name {
            type Error = InvalidPath;

            fn try_from(path: String) -> Result<Self, InvalidPath> {
                // An empty or absolute path also has an empty part.
                if path.contains('\0') || path.split('/').any(|p| matches!(p, "" | "." | "..")) {
                    return Err(InvalidPath(path));
                }
                Ok(Self(path))
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                Self::try_from(String::deserialize(deserializer)?).map_err(D::Error::custom)
            }
        }
    };
}

relative_path!(
    /// A movie or a season, relative to the media folder. The same in the library and on the disk.
    UnitPath
);

relative_path!(
    /// Any other path. What it is relative to depends on the field that holds it.
    RelPath
);

#[cfg(test)]
mod tests;
