//! The configuration of the executor: one TOML file, described by
//! `deploy/worker.example.toml`. A key it does not know stops the program.

use std::env;
use std::fs;
use std::io;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, ensure};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub library: Library,
    pub archive: Archive,
    #[serde(default)]
    pub library_limits: LibraryLimits,
    /// Only the daemon needs it, like the two sections below.
    pub web: Option<Web>,
    #[serde(default)]
    pub busy: Busy,
    #[serde(default)]
    pub power: Power,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Library {
    /// What starts the agent, usually `ssh` with a key that can do nothing else.
    pub command: Vec<String>,
    /// 0 is no limit. Holds for reading and for writing.
    #[serde(default)]
    pub bandwidth_mib_s: u64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Archive {
    pub root: PathBuf,
    /// The id that `init-disk` printed.
    #[serde(default)]
    pub disk_id: String,
    /// What stays free on the disk.
    #[serde(default = "twenty")]
    pub min_free_gib: u64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LibraryLimits {
    /// What stays free in the library when something comes back.
    #[serde(default = "ten")]
    pub min_free_gib: u64,
}

impl Default for LibraryLimits {
    fn default() -> Self {
        Self {
            min_free_gib: ten(),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Web {
    pub url: String,
    pub token_file: PathBuf,
    #[serde(default = "ten")]
    pub poll_seconds: u64,
}

/// What makes the daemon wait.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Busy {
    /// systemd units of the user: busy while one of them runs.
    #[serde(default)]
    pub user_units: Vec<String>,
    /// Lists of arguments: busy when one ends with a status other than 0.
    #[serde(default)]
    pub idle_commands: Vec<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Power {
    /// Keeps the machine from sleeping while a task runs.
    #[serde(default = "yes")]
    pub inhibit_sleep: bool,
}

impl Default for Power {
    fn default() -> Self {
        Self {
            inhibit_sleep: yes(),
        }
    }
}

fn yes() -> bool {
    true
}

fn ten() -> u64 {
    10
}

fn twenty() -> u64 {
    20
}

/// `$XDG_CONFIG_HOME/freezarr/worker.toml`, or the same under `~/.config`.
pub fn default_path() -> Option<PathBuf> {
    let base = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
    Some(base.join("freezarr/worker.toml"))
}

pub fn load(path: &Path) -> anyhow::Result<Config> {
    let text = fs::read_to_string(path)
        .with_context(|| format!("cannot read the configuration {}", path.display()))?;
    let config: Config = toml::from_str(&text)
        .with_context(|| format!("{} is not a valid configuration", path.display()))?;
    ensure!(
        !config.library.command.is_empty(),
        "library.command is empty"
    );
    ensure!(
        config.archive.root.is_absolute(),
        "archive.root must be an absolute path"
    );
    ensure!(
        config.busy.idle_commands.iter().all(|c| !c.is_empty()),
        "busy.idle_commands has an empty command"
    );
    if let Some(web) = &config.web {
        check_token_file(&web.token_file)?;
    }
    Ok(config)
}

/// Who reads the token can give orders to the executor: the program does not start if other
/// users can.
fn check_token_file(path: &Path) -> anyhow::Result<()> {
    match fs::metadata(path) {
        Ok(metadata) => {
            ensure!(
                metadata.permissions().mode() & 0o077 == 0,
                "other users can read the token in {}: run chmod 600 on it",
                path.display()
            );
            Ok(())
        }
        // Only the daemon needs it, and says so itself.
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("cannot look at {}", path.display())),
    }
}

#[cfg(test)]
mod tests {
    use std::fs::Permissions;

    use super::*;

    const EXAMPLE: &str = include_str!("../../deploy/worker.example.toml");

    const SHORTEST: &str = r#"
        [library]
        command = ["agent"]
        [archive]
        root = "/mnt/archive"
    "#;

    fn load_text(text: &str) -> anyhow::Result<Config> {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("worker.toml");
        fs::write(&path, text).unwrap();
        load(&path)
    }

    #[test]
    fn the_example_is_a_configuration() {
        let config = load_text(EXAMPLE).unwrap();
        assert_eq!(config.library.command[0], "ssh");
        assert_eq!(config.archive.min_free_gib, 20);
        assert_eq!(config.library_limits.min_free_gib, 10);
        assert_eq!(config.web.map(|web| web.poll_seconds), Some(10));
        assert!(config.busy.user_units.is_empty() && config.busy.idle_commands.is_empty());
        assert!(config.power.inhibit_sleep);
    }

    #[test]
    fn only_the_command_and_the_disk_are_needed() {
        let config = load_text(SHORTEST).unwrap();
        assert_eq!(config.library.bandwidth_mib_s, 0);
        assert_eq!(config.archive.disk_id, "");
        assert_eq!(config.archive.min_free_gib, 20);
        assert_eq!(config.library_limits.min_free_gib, 10);
        assert!(config.web.is_none());
        assert!(config.busy.user_units.is_empty() && config.power.inhibit_sleep);
        let off = load_text(&format!("{SHORTEST}\n[power]\ninhibit_sleep = false")).unwrap();
        assert!(!off.power.inhibit_sleep);
    }

    #[test]
    fn what_is_wrong_is_refused() {
        let wrong = [
            SHORTEST.replace("root =", "rooot ="),
            SHORTEST.replace("[archive]", "[archive]\nspare = 1"),
            format!("{SHORTEST}\n[unknown]"),
            SHORTEST.replace("[\"agent\"]", "[]"),
            SHORTEST.replace("/mnt/archive", "mnt/archive"),
            format!("{SHORTEST}\n[busy]\nidle_commands = [[]]"),
        ];
        for text in wrong {
            assert!(load_text(&text).is_err(), "{text}");
        }
    }

    #[test]
    fn a_token_that_others_can_read_stops_the_program() {
        let dir = tempfile::tempdir().unwrap();
        let token = dir.path().join("token");
        let web = format!("{SHORTEST}\n[web]\nurl = \"u\"\ntoken_file = {token:?}");
        // Not needed until the daemon runs.
        load_text(&web).unwrap();
        fs::write(&token, "secret").unwrap();
        for (mode, accepted) in [(0o600, true), (0o400, true), (0o640, false), (0o604, false)] {
            fs::set_permissions(&token, Permissions::from_mode(mode)).unwrap();
            assert_eq!(load_text(&web).is_ok(), accepted, "{mode:o}");
            // Read it again after making it readable by the owner, for the next round.
            fs::set_permissions(&token, Permissions::from_mode(0o600)).unwrap();
        }
    }
}
