mod agent;
mod archive;
mod commands;
mod config;
mod fsroot;
mod hash;
mod library;
// The web's messages and the manifest are not used until the engine and the daemon exist. The
// tests use them.
#[cfg_attr(not(test), expect(dead_code))]
mod protocol;

use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::Context;
use clap::{Parser, Subcommand};

/// Archives movies and seasons to an external disk and brings them back.
#[derive(Parser)]
#[command(version)]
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
    /// Try the archive disk and, if it will do, mark it and print its id.
    InitDisk,
    /// Check the configuration, the disk, the connection, the versions and the space.
    Check,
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
        Command::InitDisk => commands::init_disk(&path()?),
        Command::Check => commands::check(&path()?),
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
    fn the_agent_has_the_default_modes() {
        let cli = Cli::try_parse_from(["freezarr-worker", "agent", "--root", "/srv/media"]);
        let Command::Agent(args) = cli.unwrap().command else {
            panic!("not the agent");
        };
        assert_eq!((args.file_mode, args.dir_mode), (0o664, 0o2775));
    }
}
