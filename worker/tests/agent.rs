//! The `agent` command as the executor runs it: the real binary, through its pipes.

use std::io::Write;
use std::process::{Command, Output, Stdio};

use serde_json::{Value, json};

/// Runs the agent on an empty folder, sends `input`, closes it and waits for the end.
fn agent(input: &[u8]) -> Output {
    let root = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_freezarr-worker"))
        .args(["agent", "--root"])
        .arg(root.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // It may leave before it has read everything.
    let _ = child.stdin.take().unwrap().write_all(input);
    child.wait_with_output().unwrap()
}

/// The standard output, which carries messages and nothing else.
fn answers(output: &Output) -> Vec<Value> {
    let lines = output.stdout.split_inclusive(|&b| b == b'\n');
    lines
        .map(|line| serde_json::from_slice(line).unwrap())
        .collect()
}

#[test]
fn it_answers_each_request_and_ends_with_its_input() {
    let output = agent(
        concat!(
            r#"{"body_len":0,"message":{"op":"hello","protocol":1}}"#,
            "\n",
            r#"{"body_len":0,"message":{"op":"list","dir":"movies/Gone (2001)"}}"#,
            "\n",
        )
        .as_bytes(),
    );
    assert!(output.status.success());
    assert_eq!(output.stderr, b"");
    let version = env!("CARGO_PKG_VERSION");
    assert_eq!(
        answers(&output),
        [
            json!({"body_len": 0, "message": {"op": "hello", "protocol": 1, "version": version}}),
            json!({"body_len": 0, "message": {"op": "list", "files": []}}),
        ]
    );
}

#[test]
fn a_line_over_the_limit_ends_it_with_an_error() {
    let output = agent(&vec![b' '; 2 << 20]);
    assert!(!output.status.success());
    assert!(!output.stderr.is_empty());
    let answers = answers(&output);
    assert_eq!(answers.len(), 1);
    assert_eq!(answers[0]["message"]["op"], "failed");
}
