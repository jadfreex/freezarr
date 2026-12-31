//! The shared fixtures of fixtures/protocol, also read by web/src/jobs/parse.test.ts.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use super::agent::{Frame, Request, Response};
use super::manifest::Manifest;
use super::web::{PollRequest, PollResponse, Progress, ProgressReply, TaskResult};
use super::{RelPath, UnitPath};

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../fixtures/protocol");

/// One folder of fixtures for each message.
const MESSAGES: [&str; 8] = [
    "agent_request",
    "agent_response",
    "manifest",
    "poll_request",
    "poll_response",
    "progress",
    "progress_reply",
    "task_result",
];

/// Deserializes `json` as the message of `folder` and serializes it back.
fn parse(folder: &str, json: &str) -> serde_json::Result<Value> {
    fn round_trip<T: DeserializeOwned + Serialize>(json: &str) -> serde_json::Result<Value> {
        serde_json::to_value(serde_json::from_str::<T>(json)?)
    }
    match folder {
        "agent_request" => round_trip::<Frame<Request>>(json),
        "agent_response" => round_trip::<Frame<Response>>(json),
        "manifest" => round_trip::<Manifest>(json),
        "poll_request" => round_trip::<PollRequest>(json),
        "poll_response" => round_trip::<PollResponse>(json),
        "progress" => round_trip::<Progress>(json),
        "progress_reply" => round_trip::<ProgressReply>(json),
        "task_result" => round_trip::<TaskResult>(json),
        other => panic!("unknown fixture folder {other}"),
    }
}

/// The entries of a folder, by name.
fn entries(dir: &Path) -> Vec<(String, PathBuf)> {
    let mut entries: Vec<_> = fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("{}: {e}", dir.display()))
        .map(|entry| {
            let entry = entry.unwrap();
            (entry.file_name().into_string().unwrap(), entry.path())
        })
        .collect();
    entries.sort();
    entries
}

/// Every fixture under `root`, as (message folder, file name, content).
fn fixtures(root: &Path) -> Vec<(String, String, String)> {
    let mut all = Vec::new();
    let mut folders = BTreeSet::new();
    for (folder, path) in entries(root) {
        if path.is_dir() && folder != "invalid" {
            for (file, path) in entries(&path) {
                all.push((folder.clone(), file, fs::read_to_string(path).unwrap()));
                folders.insert(folder.clone());
            }
        }
    }
    assert_eq!(folders, MESSAGES.map(String::from).into(), "{root:?}");
    all
}

fn valid() -> Vec<(String, String, String)> {
    fixtures(Path::new(FIXTURES))
}

#[test]
fn every_valid_fixture_round_trips() {
    for (folder, file, json) in valid() {
        let written = parse(&folder, &json).unwrap_or_else(|e| panic!("{folder}/{file}: {e}"));
        let read: Value = serde_json::from_str(&json).unwrap();
        assert_eq!(written, read, "{folder}/{file}");
    }
}

#[test]
fn every_invalid_fixture_is_rejected_for_its_reason() {
    for (folder, file, json) in fixtures(&Path::new(FIXTURES).join("invalid")) {
        // The file name starts with the reason, so a typo elsewhere cannot pass for it.
        let reason = match file.split('-').next().unwrap() {
            "field" => "unknown field",
            "missing" => "missing field",
            "variant" => "unknown variant",
            "path" => "invalid path",
            "protocol" => "protocol 2, expected 1",
            "schema" => "schema 2, expected 1",
            other => panic!("{folder}/{file}: unknown reason {other}"),
        };
        match parse(&folder, &json) {
            Ok(_) => panic!("{folder}/{file} was accepted"),
            Err(e) => assert!(e.to_string().contains(reason), "{folder}/{file}: {e}"),
        }
    }
}

/// The JSON pointer of every object in `value`.
fn objects(value: &Value, pointer: String, found: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, item) in map {
                let key = key.replace('~', "~0").replace('/', "~1");
                objects(item, format!("{pointer}/{key}"), found);
            }
            found.push(pointer);
        }
        Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                objects(item, format!("{pointer}/{i}"), found);
            }
        }
        _ => {}
    }
}

#[test]
fn an_unknown_field_is_rejected_in_every_object() {
    for (folder, file, json) in valid() {
        let original: Value = serde_json::from_str(&json).unwrap();
        let mut pointers = Vec::new();
        objects(&original, String::new(), &mut pointers);
        for pointer in pointers {
            let mut changed = original.clone();
            let object = changed.pointer_mut(&pointer).unwrap();
            object["unexpected"] = Value::from(0);
            let result = parse(&folder, &changed.to_string());
            assert!(
                matches!(&result, Err(e) if e.to_string().contains("unknown field")),
                "{folder}/{file} at {pointer:?}: {result:?}"
            );
        }
    }
}

#[test]
fn paths_follow_the_shared_rules() {
    let json = fs::read_to_string(Path::new(FIXTURES).join("paths.json")).unwrap();
    let paths: Value = serde_json::from_str(&json).unwrap();
    for (key, accepted) in [("valid", true), ("invalid", false)] {
        for path in paths[key].as_array().unwrap() {
            let unit = serde_json::from_value::<UnitPath>(path.clone());
            let rel = serde_json::from_value::<RelPath>(path.clone());
            assert_eq!(unit.is_ok(), accepted, "UnitPath {path}");
            assert_eq!(rel.is_ok(), accepted, "RelPath {path}");
        }
    }
}
