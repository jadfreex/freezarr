mod agent;
mod fsroot;
mod hash;
// The web's messages and the manifest are not used until the engine exists. The tests use them.
#[cfg_attr(not(test), expect(dead_code))]
mod protocol;

use clap::{Parser, Subcommand};

/// Archives movies and seasons to an external disk and brings them back.
#[derive(Parser)]
#[command(version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve one folder to the executor over the standard input and output.
    Agent(agent::Args),
}

fn main() -> anyhow::Result<()> {
    match Cli::parse().command {
        Command::Agent(args) => agent::run(args),
    }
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
        let Command::Agent(args) = cli.unwrap().command;
        assert_eq!((args.file_mode, args.dir_mode), (0o664, 0o2775));
    }
}
