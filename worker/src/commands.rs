//! What the commands used by hand do and print.

use std::path::Path;

use crate::archive::{self, Disk};
use crate::config;
use crate::fsroot::Failure;
use crate::library::Library;
use crate::protocol::web::ErrorCode;
use crate::protocol::{PROTOCOL, RelPath};

pub fn init_disk(config: &Path) -> anyhow::Result<()> {
    let config = config::load(config)?;
    let id = archive::init(&config.archive.root)?;
    println!("The disk is ready. Put its id in the [archive] section of the configuration:");
    println!("disk_id = \"{id}\"");
    Ok(())
}

/// Looks at everything and changes nothing. It does not try the filesystem of the library:
/// that takes writing on it.
pub fn check(path: &Path) -> anyhow::Result<()> {
    let config = config::load(path)?;
    let mut report = Report::default();
    report.line("config", Ok(path.display().to_string()));

    let disk = Disk::open(&config.archive.root, &config.archive.disk_id);
    let found = disk.as_ref().map_err(Clone::clone).and_then(|disk| {
        disk.check()?;
        Ok(format!("{} free", gb(disk.free_bytes()?)))
    });
    report.line("disk", found);

    match Library::spawn(&config.library.command) {
        Ok(mut library) => {
            let versions = format!(
                "version {} (this one is {}), protocol {PROTOCOL}",
                library.version,
                env!("CARGO_PKG_VERSION"),
            );
            report.line("agent", Ok(versions));
            for folder in ["movies", "tv"] {
                // A folder that is not there yet is measured at the one above it.
                let free = RelPath::try_from(folder.to_owned())
                    .map_err(|e| Failure::new(ErrorCode::Unsupported, e.to_string()))
                    .and_then(|dir| library.space(&dir));
                report.line(folder, free.map(|bytes| format!("{} free", gb(bytes))));
            }
        }
        Err(e) => report.line("agent", Err(e)),
    }
    anyhow::ensure!(!report.failed, "not everything is in order");
    Ok(())
}

#[derive(Default)]
struct Report {
    failed: bool,
}

impl Report {
    fn line(&mut self, what: &str, found: Result<String, Failure>) {
        match found {
            Ok(found) => println!("{what:<7} ok    {found}"),
            Err(failure) => {
                self.failed = true;
                println!("{what:<7} FAIL  {}: {failure}", code_name(failure.code));
            }
        }
    }
}

/// The code as the protocols write it.
pub fn code_name(code: ErrorCode) -> String {
    let name = serde_json::to_value(code).unwrap_or_default();
    name.as_str().unwrap_or_default().to_owned()
}

fn gb(bytes: u64) -> String {
    format!("{:.1} GB", bytes as f64 / 1e9)
}
