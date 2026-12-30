// Nothing uses these until the agent exists. The tests use them.
#[cfg_attr(not(test), expect(dead_code))]
mod fsroot;
#[cfg_attr(not(test), expect(dead_code))]
mod hash;
#[cfg_attr(not(test), expect(dead_code))]
mod protocol;

use clap::Parser;

/// Archives movies and seasons to an external disk and brings them back.
#[derive(Parser)]
#[command(version)]
struct Cli {}

fn main() {
    Cli::parse();
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn command_line_is_well_formed() {
        Cli::command().debug_assert();
    }
}
