//! What the commands used by hand do and print.

use std::io::{self, IsTerminal, Write};
use std::path::Path;

use crate::archive::{self, Disk};
use crate::config::{self, Config};
use crate::engine::{self, Engine, Settings, gb, shown};
use crate::fsroot::Failure;
use crate::library::Library;
use crate::protocol::manifest::ManifestStatus;
use crate::protocol::web::{ErrorCode, FileInfo, UnitRef};
use crate::protocol::{PROTOCOL, RelPath, UnitPath};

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

    let disk = open_disk(&config);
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

pub fn inspect(config: &Path, unit: UnitPath) -> anyhow::Result<()> {
    let config = config::load(config)?;
    // It reads the library only, but not while something else is working.
    let _lock = match open_disk(&config) {
        Err(failure) if failure.code != ErrorCode::DiskMissing => return Err(failure.into()),
        lock => lock,
    };
    let mut library = Library::spawn(&config.library.command)?;
    for found in engine::inspect(&mut library, &[UnitRef { unit }])? {
        println!("{}", shown(found.unit.as_str()));
        for file in &found.files {
            let links = if file.nlink == 1 { "link " } else { "links" };
            println!(
                "{:>10}  {:>2} {links}  {}",
                gb(file.size),
                file.nlink,
                shown(file.path.as_str())
            );
        }
        println!("{}", total(&found.files));
    }
    Ok(())
}

pub fn archive(config: &Path, unit: &UnitPath) -> anyhow::Result<()> {
    let config = config::load(config)?;
    let disk = ready_disk(&config)?;
    let mut library = Library::spawn(&config.library.command)?;
    let settings = Settings::new(&config);
    let copied = Engine::new(&disk, &mut library, settings).archive_by_hand(unit)?;
    println!(
        "Copied and verified: {}. Nothing was deleted.",
        total(&copied)
    );
    Ok(())
}

pub fn clean_source(config: &Path, unit: &UnitPath) -> anyhow::Result<()> {
    require_terminal()?;
    let config = config::load(config)?;
    let disk = ready_disk(&config)?;
    let mut library = Library::spawn(&config.library.command)?;
    let mut engine = Engine::new(&disk, &mut library, Settings::new(&config));
    let plan = engine.plan_clean_by_hand(unit)?;

    if plan.delete.is_empty() {
        println!("The library has no file of the copy left to delete.");
    } else {
        println!("These files will be deleted from the library:");
        for file in &plan.delete {
            let path = format!("{}/{}", unit.as_str(), file.path.as_str());
            println!("{:>10}  {}", gb(file.size), shown(&path));
        }
        println!("{}", total(&plan.delete));
    }
    if !plan.stay.is_empty() {
        println!("These stay, because they are not in the copy:");
        for path in &plan.stay {
            println!("  {}", shown(path.as_str()));
        }
    }
    println!("After this the copy on the disk is the only one. An archive is not a backup.");
    confirm(unit)?;

    let left = engine.clean(0, plan, None)?;
    println!("Released.");
    for path in left {
        println!("Left in the library: {}", shown(path.as_str()));
    }
    Ok(())
}

pub fn restore(config: &Path, unit: &UnitPath) -> anyhow::Result<()> {
    let config = config::load(config)?;
    let disk = ready_disk(&config)?;
    let mut library = Library::spawn(&config.library.command)?;
    let settings = Settings::new(&config);
    let restored = Engine::new(&disk, &mut library, settings).restore(0, unit)?;
    println!(
        "Restored and verified: {}. The copy is still on the disk.",
        total(&restored)
    );
    Ok(())
}

pub fn delete_archive(config: &Path, unit: &UnitPath) -> anyhow::Result<()> {
    require_terminal()?;
    let config = config::load(config)?;
    let disk = ready_disk(&config)?;
    let mut library = Library::spawn(&config.library.command)?;
    let mut engine = Engine::new(&disk, &mut library, Settings::new(&config));
    let plan = engine.plan_delete_by_hand(unit)?;

    if plan.is_done() {
        println!("There is no copy to delete.");
        return Ok(engine.delete(plan)?);
    }
    println!("These files will be deleted from the disk:");
    for file in &plan.delete {
        let path = format!("{}/{}", unit.as_str(), file.path.as_str());
        println!("{:>10}  {}", gb(file.size), shown(&path));
    }
    if !plan.missing.is_empty() {
        println!("Only the disk has these files: deleting them is final.");
        for path in &plan.missing {
            println!("  {}", shown(path.as_str()));
        }
    }
    if !plan.differ.is_empty() {
        println!("The library has these, but not as they were copied:");
        for path in &plan.differ {
            println!("  {}", shown(path.as_str()));
        }
    }
    // What a cut deletion already took from the disk is no longer there to be lost.
    let lost: Vec<_> = plan
        .replaced
        .iter()
        .filter(|video| plan.delete.iter().any(|file| file.path == video.path))
        .collect();
    if !lost.is_empty() {
        println!("Only the disk has this version of these videos: deleting it is final.");
        for file in lost {
            let path = format!("{}/{}", unit.as_str(), file.path.as_str());
            println!("{:>10}  {}", gb(file.size), shown(&path));
        }
        println!("These are the videos the library has now:");
        for file in &plan.videos {
            let path = format!("{}/{}", unit.as_str(), file.path.as_str());
            println!("{:>10}  {}", gb(file.size), shown(&path));
        }
    }
    println!(
        "Warning: this cannot tell whether Sonarr or Radarr recognize what is in the library."
    );
    confirm(unit)?;

    engine.delete(plan)?;
    println!("Deleted from the disk.");
    Ok(())
}

/// What deletes asks for the name of the unit at a terminal. No option skips it.
fn require_terminal() -> anyhow::Result<()> {
    anyhow::ensure!(
        io::stdin().is_terminal() && io::stdout().is_terminal(),
        "this deletes files and asks to be confirmed: run it at a terminal"
    );
    Ok(())
}

fn confirm(unit: &UnitPath) -> anyhow::Result<()> {
    print!(
        "To confirm, type the name of the unit, {}\n> ",
        shown(unit.as_str())
    );
    io::stdout().flush()?;
    let mut typed = String::new();
    io::stdin().read_line(&mut typed)?;
    anyhow::ensure!(
        typed.strip_suffix('\n') == Some(unit.as_str()),
        "that is not its name: nothing was deleted"
    );
    Ok(())
}

pub fn verify(config: &Path, unit: &UnitPath) -> anyhow::Result<()> {
    let config = config::load(config)?;
    let disk = ready_disk(&config)?;
    let found = engine::verify(&disk, unit)?;
    for problem in &found.problems {
        println!("{problem}");
    }
    anyhow::ensure!(
        found.problems.is_empty(),
        "{} of {} files are not as recorded",
        found.problems.len(),
        found.files
    );
    println!("As recorded: {} files, {}.", found.files, gb(found.bytes));
    Ok(())
}

pub fn list(config: &Path) -> anyhow::Result<()> {
    let config = config::load(config)?;
    let disk = ready_disk(&config)?;
    let (manifests, unreadable) = disk.manifests()?;
    for manifest in &manifests {
        let status = match manifest.status {
            ManifestStatus::Verified => "verified",
            ManifestStatus::Released => "released",
        };
        let bytes = manifest
            .files
            .iter()
            .fold(0_u64, |sum, f| sum.saturating_add(f.size));
        println!(
            "{:>10}  {status}  {}",
            gb(bytes),
            shown(manifest.unit.as_str())
        );
    }
    for bad in &unreadable {
        println!(
            "unreadable  {}: {}",
            shown(bad.unit.as_str()),
            shown(&bad.reason)
        );
    }
    if manifests.is_empty() && unreadable.is_empty() {
        println!("Nothing is archived.");
    }
    Ok(())
}

fn open_disk(config: &Config) -> Result<Disk, Failure> {
    Disk::open(&config.archive.root, &config.archive.disk_id)
}

/// The disk, once it has proved to be the configured one.
fn ready_disk(config: &Config) -> Result<Disk, Failure> {
    let disk = open_disk(config)?;
    disk.check()?;
    Ok(disk)
}

fn total(files: &[FileInfo]) -> String {
    let bytes = files
        .iter()
        .fold(0_u64, |sum, f| sum.saturating_add(f.size));
    format!("{} files, {}", files.len(), gb(bytes))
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
