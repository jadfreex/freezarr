//! The library behind real SSH, with the key that can only start the agent.
//! `scripts/e2e/ssh.sh` runs these in a throwaway container with its own sshd; `cargo test`
//! leaves them out.

mod common;

use std::env;
use std::fs;
use std::io::{ErrorKind, Read};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use common::{Install, files, succeeded};

const EXAMPLE: &str = include_str!("../../deploy/worker.example.toml");
const LIBRARY: &str = "/srv/media";

fn keys() -> PathBuf {
    env::var_os("FREEZARR_SSH_KEYS")
        .expect("run scripts/e2e/ssh.sh")
        .into()
}

/// The `library.command` of the example, with a key of the test and its server.
fn ssh(key: &str) -> Vec<String> {
    let config: toml::Table = toml::from_str(EXAMPLE).unwrap();
    let example = config["library"]["command"].as_array().unwrap();
    let mut command: Vec<String> = example
        .iter()
        .map(|part| match part.as_str().unwrap() {
            "/home/user/.ssh/id_freezarr" => keys().join(key).to_str().unwrap().to_owned(),
            other => other.to_owned(),
        })
        .collect();
    assert_eq!(command.pop().as_deref(), Some("user@library-host"));
    let known = keys().join("known_hosts");
    command.extend([
        "-o".to_owned(),
        format!("UserKnownHostsFile={}", known.display()),
        "lib@127.0.0.1".to_owned(),
    ]);
    command
}

/// The same `ssh`, with more options before the destination and a command after it.
fn ssh_with(key: &str, options: &[&str], remote: &[&str]) -> Command {
    let mut command = ssh(key);
    let destination = command.pop().unwrap();
    let mut ssh = Command::new(&command[0]);
    ssh.args(&command[1..])
        .args(options)
        .arg(destination)
        .args(remote)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    ssh
}

#[test]
#[ignore = "needs sshd: scripts/e2e/ssh.sh runs it"]
fn the_whole_way_goes_through_the_limited_key() {
    let install = Install::reaching(LIBRARY.into(), ssh("limited"));
    let movie = "movies/Film (2001) 'quoted'";
    let video = format!("{movie}/Film (2001).mkv");
    // Three blocks, and every byte value.
    let content: Vec<u8> = (0..20 << 20).map(|i| (i * 7 + i / 251) as u8).collect();
    install.put(&video, &content);
    install.put(&format!("{movie}/subs/a b;c $(x).srt"), b"subtitle");
    let original = files(Path::new(LIBRARY));

    let report = install.ok(&["check"]);
    assert!(report.contains("agent   ok"), "{report}");
    install.ok(&["archive", movie]);
    fs::remove_file(install.library(&video)).unwrap();
    let typed = format!("{movie}\n");
    succeeded(install.at_a_terminal(&["clean-source", movie], &typed));
    assert_eq!(files(Path::new(LIBRARY)), []);
    install.ok(&["restore", movie]);
    assert!(files(Path::new(LIBRARY)) == original, "not as it was");
    succeeded(install.at_a_terminal(&["delete-archive", movie], &typed));
    assert_eq!(files(&install.disk("")).len(), 1, "only the mark is left");
    fs::remove_dir_all(install.library("movies")).unwrap();
}

#[test]
#[ignore = "needs sshd: scripts/e2e/ssh.sh runs it"]
fn no_other_command_is_run() {
    let proof = Path::new(LIBRARY).join("proof");
    let asked = ["touch", proof.to_str().unwrap(), ";", "id"];
    let output = ssh_with("limited", &[], &asked).output().unwrap();
    // The agent ran instead, found its input closed and left.
    assert!(output.status.success(), "{output:?}");
    assert_eq!(output.stdout, b"", "{output:?}");
    assert!(!proof.exists());

    // Without the limits, it is run.
    let output = ssh_with("control", &[], &asked).output().unwrap();
    assert!(String::from_utf8_lossy(&output.stdout).contains("uid="));
    assert!(proof.exists());
    fs::remove_file(proof).unwrap();
}

/// What answers on a local port: the banner of an SSH server, if the way to it is open.
fn banner(port: u16) -> String {
    let started = Instant::now();
    let mut stream = loop {
        match TcpStream::connect(("127.0.0.1", port)) {
            Ok(stream) => break stream,
            Err(e) if e.kind() == ErrorKind::ConnectionRefused => {
                if started.elapsed() > Duration::from_secs(5) {
                    return String::new();
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(e) => panic!("{e}"),
        }
    };
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut start = [0; 8];
    match stream.read_exact(&mut start) {
        Ok(()) => String::from_utf8_lossy(&start).into_owned(),
        Err(_) => String::new(),
    }
}

fn stop(mut ssh: Child) -> String {
    let _ = ssh.kill();
    let output = ssh.wait_with_output().unwrap();
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
#[ignore = "needs sshd: scripts/e2e/ssh.sh runs it"]
fn no_port_is_forwarded() {
    for (key, open, port) in [("control", true, 2201), ("limited", false, 2202)] {
        // From this side to the server.
        let forward = format!("127.0.0.1:{port}:127.0.0.1:22");
        let ssh = ssh_with(key, &["-N", "-L", &forward], &[]).spawn().unwrap();
        let answer = banner(port);
        let said = stop(ssh);
        assert_eq!(answer == "SSH-2.0-", open, "{key}: {answer:?} {said}");
        assert_eq!(
            said.contains("administratively prohibited"),
            !open,
            "{said}"
        );
    }

    // From the server back to this side.
    let asked = |key, port: u16| {
        let forward = format!("127.0.0.1:{port}:127.0.0.1:22");
        let options = ["-o", "ExitOnForwardFailure=yes", "-N", "-R", &forward];
        ssh_with(key, &options, &[])
    };
    let ssh = asked("control", 2203).spawn().unwrap();
    let answer = banner(2203);
    let said = stop(ssh);
    assert_eq!(answer, "SSH-2.0-", "{said}");

    let output = asked("limited", 2204).output().unwrap();
    assert!(!output.status.success(), "{output:?}");
    let said = String::from_utf8_lossy(&output.stderr);
    assert!(said.contains("remote port forwarding failed"), "{said}");
}

#[test]
#[ignore = "needs sshd: scripts/e2e/ssh.sh runs it"]
fn no_terminal_is_given() {
    for (key, given) in [("control", true), ("limited", false)] {
        let output = ssh_with(key, &["-tt"], &["true"]).output().unwrap();
        let said = String::from_utf8_lossy(&output.stderr);
        assert_eq!(
            said.contains("PTY allocation request failed"),
            !given,
            "{key}: {said}"
        );
    }

    // As the worker connects: no warning about a terminal that nobody needs.
    let output = ssh_with("limited", &[], &[]).output().unwrap();
    assert!(output.status.success(), "{output:?}");
    let said = String::from_utf8_lossy(&output.stderr);
    assert!(!said.contains("Pseudo-terminal"), "{said}");
}
