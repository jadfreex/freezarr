//! What the daemon asks of the machine it runs on: whether it is busy, and not to sleep.

use std::io::{self, Read};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::config::Busy;

/// The states of a unit that is doing something. A `oneshot` service that runs is `activating`,
/// which `systemctl is-active` does not take for active.
const WORKING: [&str; 4] = ["active", "activating", "reloading", "deactivating"];
/// How long a command that says whether the machine is busy has to answer.
const PATIENCE: Duration = Duration::from_secs(30);

/// Why no work is to be done now, if there is a reason. What cannot be asked counts as busy: the
/// point is not to get in the way of a backup that may be running.
pub fn busy(busy: &Busy) -> Option<String> {
    let units = busy.user_units.iter().find_map(|unit| working(unit));
    units.or_else(|| busy.idle_commands.iter().find_map(|c| not_idle(c)))
}

fn working(unit: &str) -> Option<String> {
    let mut command = Command::new("systemctl");
    command
        .args(["--user", "show", "-p", "ActiveState", "--value", unit])
        .stdout(Stdio::piped());
    match finish(command) {
        Ok((status, state)) if status.success() => {
            let state = state.trim();
            WORKING
                .contains(&state)
                .then(|| format!("{unit} is {state}"))
        }
        Ok((status, _)) => Some(format!(
            "cannot ask systemd about {unit}: systemctl ended with {status}"
        )),
        Err(e) => Some(format!("cannot ask systemd about {unit}: {e}")),
    }
}

fn not_idle(argv: &[String]) -> Option<String> {
    let (program, args) = argv.split_first()?;
    let mut command = Command::new(program);
    command.args(args).stdout(Stdio::null());
    match finish(command) {
        Ok((status, _)) if status.success() => None,
        Ok((status, _)) => Some(format!("{program} says it is busy ({status})")),
        Err(e) => Some(format!("cannot run {program}: {e}")),
    }
}

/// Runs a command that answers soon, and returns how it ended and what it printed, if its
/// output is a pipe. What it prints has to be short: it is read once it ends.
fn finish(mut command: Command) -> io::Result<(ExitStatus, String)> {
    let mut child = command.stdin(Stdio::null()).spawn()?;
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            let mut printed = String::new();
            if let Some(mut output) = child.stdout.take() {
                output.read_to_string(&mut printed)?;
            }
            return Ok((status, printed));
        }
        if started.elapsed() > PATIENCE {
            child.kill()?;
            child.wait()?;
            let why = format!("no answer in {PATIENCE:?}");
            return Err(io::Error::new(io::ErrorKind::TimedOut, why));
        }
        thread::sleep(Duration::from_millis(20));
    }
}

/// Keeps the machine from sleeping while it lives: a child of `systemd-inhibit`, which holds the
/// lock for as long as its input is open. Without it the work goes on all the same.
pub struct Awake(Option<Child>);

impl Awake {
    pub fn new(wanted: bool, why: &str) -> Self {
        if !wanted {
            return Self(None);
        }
        let spawned = Command::new("systemd-inhibit")
            .args(["--what=sleep", "--mode=block", "--who=freezarr"])
            .arg(format!("--why={why}"))
            .arg("cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn();
        match spawned {
            Ok(child) => Self(Some(child)),
            Err(e) => {
                eprintln!("cannot keep the machine awake: cannot start systemd-inhibit: {e}");
                Self(None)
            }
        }
    }
}

impl Drop for Awake {
    fn drop(&mut self) {
        let Some(mut child) = self.0.take() else {
            return;
        };
        // `cat` ends with its input, and the lock with it.
        drop(child.stdin.take());
        match child.wait() {
            Ok(status) if status.success() => {}
            Ok(status) => {
                eprintln!("could not keep the machine awake: systemd-inhibit ended with {status}");
            }
            Err(e) => eprintln!("cannot wait for systemd-inhibit: {e}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn commands(commands: &[&[&str]]) -> Busy {
        let owned = |c: &&[&str]| c.iter().map(|&a| a.to_owned()).collect();
        Busy {
            user_units: Vec::new(),
            idle_commands: commands.iter().map(owned).collect(),
        }
    }

    #[test]
    fn a_command_that_does_not_end_well_means_busy() {
        assert_eq!(busy(&commands(&[])), None);
        assert_eq!(busy(&commands(&[&["true"], &["sh", "-c", "exit 0"]])), None);
        let said = busy(&commands(&[&["true"], &["sh", "-c", "exit 1"]])).unwrap();
        assert!(said.starts_with("sh says it is busy"), "{said}");
        let said = busy(&commands(&[&["/nowhere/idle"]])).unwrap();
        assert!(said.starts_with("cannot run /nowhere/idle"), "{said}");
        // What it prints is not looked at, however much it is.
        assert_eq!(
            busy(&commands(&[&["head", "-c", "1000000", "/dev/zero"]])),
            None
        );
    }
}
