//! What the engine tells of its work, and asks before it goes on. The commands used by
//! hand run unwatched.

use crate::fsroot::Failure;
use crate::protocol::web::Phase;

pub trait Watch {
    /// A file is next to be read or written, or a unit to be listed. Waits while the machine is
    /// busy, and fails if the task was cancelled.
    fn next(&self, _phase: Phase, _path: &str) -> Result<(), Failure> {
        Ok(())
    }

    /// What is in hand goes on in another phase.
    fn phase(&self, _phase: Phase) {}

    /// A file is next to be deleted. Nothing stops a deletion.
    fn deleting(&self, _path: &str) {}

    /// Bytes of the task that are done. Fails if the task was cancelled.
    fn moved(&self, _bytes: u64) -> Result<(), Failure> {
        Ok(())
    }
}

pub struct Unwatched;

impl Watch for Unwatched {}
