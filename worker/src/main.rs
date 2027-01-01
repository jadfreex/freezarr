mod agent;
mod archive;
mod commands;
mod config;
mod daemon;
mod engine;
mod fsroot;
mod hash;
mod host;
mod library;
mod protocol;
mod watch;
mod web;

use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::Context;
use clap::{Parser, Subcommand};

use crate::protocol::UnitPath;

/// What `--version` says: the version and the protocol, which the web and the agent have to share.
const VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), " (protocol 1)");

/// Archives movies and seasons to an external disk and brings them back.
#[derive(Parser)]
#[command(version = VERSION)]
struct Cli {
    /// The configuration, by default ~/.config/freezarr/worker.toml.
    #[arg(long, global = true)]
    config: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve one folder to the executor over the standard input and output.
    Agent(agent::Args),
    /// Ask the web for work and do it, until stopped.
    Daemon {
        /// For the tests: a recheck that ended well is good for less than its 5 minutes.
        #[arg(long, hide = true)]
        recheck_expires_after: Option<u64>,
    },
    /// Try the archive disk and, if it will do, mark it and print its id.
    InitDisk,
    /// Check the configuration, the disk, the connection, the versions and the space.
    Check,
    /// List the files of a movie or a season in the library.
    Inspect(Unit),
    /// Copy a unit to the disk and verify it. Deletes nothing.
    Archive(Unit),
    /// Read the copy of a unit again from the disk and compare it with its manifest.
    Verify(Unit),
    /// Delete from the library what is safely on the disk. Delete the videos in Sonarr or
    /// Radarr first.
    CleanSource(Unit),
    /// Copy a released unit back to the library, or what an unfinished clean-source deleted, and
    /// verify it. The copy stays on the disk.
    Restore(Unit),
    /// Delete the copy of a unit whose videos are in the library.
    DeleteArchive(Unit),
    /// List what is archived.
    List,
}

#[derive(clap::Args)]
struct Unit {
    /// The folder of a movie or of a season, relative to the media folder, such as
    /// "movies/Title (2001)".
    #[arg(value_parser = unit_path)]
    unit: UnitPath,
}

fn unit_path(text: &str) -> Result<UnitPath, String> {
    UnitPath::try_from(text.to_owned()).map_err(|e| e.to_string())
}

fn run(cli: Cli) -> anyhow::Result<()> {
    let path = || {
        cli.config
            .clone()
            .or_else(config::default_path)
            .context("there is no home folder: name the configuration with --config")
    };
    match cli.command {
        Command::Agent(args) => agent::run(args),
        Command::Daemon {
            recheck_expires_after,
        } => daemon::run(&path()?, recheck_expires_after),
        Command::InitDisk => commands::init_disk(&path()?),
        Command::Check => commands::check(&path()?),
        Command::Inspect(Unit { unit }) => commands::inspect(&path()?, unit),
        Command::Archive(Unit { unit }) => commands::archive(&path()?, &unit),
        Command::Verify(Unit { unit }) => commands::verify(&path()?, &unit),
        Command::CleanSource(Unit { unit }) => commands::clean_source(&path()?, &unit),
        Command::Restore(Unit { unit }) => commands::restore(&path()?, &unit),
        Command::DeleteArchive(Unit { unit }) => commands::delete_archive(&path()?, &unit),
        Command::List => commands::list(&path()?),
    }
}

fn main() -> ExitCode {
    let Err(error) = run(Cli::parse()) else {
        return ExitCode::SUCCESS;
    };
    match error.downcast_ref::<fsroot::Failure>() {
        Some(failure) => {
            let code = commands::code_name(failure.code);
            eprintln!("error ({code}): {failure}");
        }
        None => eprintln!("error: {error:#}"),
    }
    ExitCode::FAILURE
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn command_line_is_well_formed() {
        Cli::command().debug_assert();
    }

    #[test]
    fn the_version_names_the_protocol() {
        let protocol = format!("(protocol {})", protocol::PROTOCOL);
        assert!(VERSION.ends_with(&protocol), "{VERSION}");
    }

    #[test]
    fn the_agent_has_the_default_modes() {
        let cli = Cli::try_parse_from(["freezarr-worker", "agent", "--root", "/srv/media"]);
        let Command::Agent(args) = cli.unwrap().command else {
            panic!("not the agent");
        };
        assert_eq!((args.file_mode, args.dir_mode), (0o664, 0o2775));
    }
}
