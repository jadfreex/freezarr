//! The client of the web: `POST`s JSON with the token of the worker.

use std::time::Duration;

use anyhow::{Context, bail};
use serde::Serialize;
use ureq::Agent;
use ureq::http::Uri;
use ureq::tls::{RootCerts, TlsConfig};

/// The longest answer is a task with every file of its units.
const ANSWER_LIMIT: u64 = 64 << 20;
/// The only hosts that are asked over http: what is sent to them does not leave the machine.
const THIS_MACHINE: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];
const NOT_PRIVATE: &str = "web.url has to start with https://, or with http:// to this machine \
    only (localhost, 127.0.0.1 or [::1]): the token would travel in the clear";

pub struct Web {
    agent: Agent,
    url: String,
    token: String,
}

/// What the web said, whatever its status.
pub struct Answer {
    pub status: u16,
    pub body: Vec<u8>,
}

/// A message as it is sent: compact, so that its size is what the web measures.
pub fn json(message: &impl Serialize) -> Vec<u8> {
    serde_json::to_vec(message).expect("a message to the web is JSON")
}

/// Whether `url` is asked over http, which is allowed only to this machine. The host is the
/// one of the URL as it will be asked: what its text begins with does not say where it goes.
fn over_http(url: &str) -> anyhow::Result<bool> {
    let asked: Uri = url.parse().context(NOT_PRIVATE)?;
    let here = asked.host().is_some_and(|host| {
        THIS_MACHINE
            .iter()
            .any(|this| host.eq_ignore_ascii_case(this))
    });
    match asked.scheme_str() {
        Some("https") => Ok(false),
        Some("http") if here => Ok(true),
        _ => bail!(NOT_PRIVATE),
    }
}

impl Web {
    /// The web at `url`, which has to be https unless it is on this machine.
    pub fn new(url: &str, token: &str) -> anyhow::Result<Self> {
        let url = url.trim_end_matches('/');
        let plain = over_http(&format!("{url}/api/worker/poll"))?;
        // The roots of the system, where a private CA goes.
        let tls = TlsConfig::builder()
            .root_certs(RootCerts::PlatformVerifier)
            .build();
        let mut config = Agent::config_builder()
            .http_status_as_error(false)
            // A redirect says that the configured URL is not the right one.
            .max_redirects(0)
            .tls_config(tls);
        // A proxy of the environment would take what is meant to stay here, token and all, to
        // another machine.
        if plain {
            config = config.proxy(None);
        }
        Ok(Self {
            agent: config.build().into(),
            url: url.to_owned(),
            token: format!("Bearer {token}"),
        })
    }

    /// An error is a web that could not be talked to in `patience`.
    pub fn post(
        &self,
        path: &str,
        message: &impl Serialize,
        patience: Duration,
    ) -> Result<Answer, ureq::Error> {
        self.send(path, &json(message), patience)
    }

    /// As [`Web::post`], with the message already written.
    pub fn send(&self, path: &str, json: &[u8], patience: Duration) -> Result<Answer, ureq::Error> {
        let mut response = self
            .agent
            .post(format!("{}{path}", self.url))
            .header("authorization", &self.token)
            .header("content-type", "application/json")
            .config()
            .timeout_global(Some(patience))
            .build()
            .send(json)?;
        let status = response.status().as_u16();
        let body = response.body_mut().with_config().limit(ANSWER_LIMIT);
        Ok(Answer {
            status,
            body: body.read_to_vec()?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_https_leaves_this_machine() {
        for url in [
            "https://freezarr.example.com",
            "https://freezarr.example.com:8443/",
            "http://localhost:8080",
            "HTTP://LocalHost",
            "http://127.0.0.1",
            "http://[::1]:8080/",
        ] {
            assert!(Web::new(url, "token").is_ok(), "{url}");
        }
        for url in [
            "http://freezarr.example.com",
            "http://localhost.example.com:8080",
            "http://127.0.0.1.example.com",
            "http://127.0.0.2",
            // The host is what follows the `@`.
            "http://localhost:80@freezarr.example.com",
            "http://127.0.0.1@freezarr.example.com:8080",
            "ftp://localhost",
            "freezarr.example.com",
            "",
        ] {
            let Err(why) = Web::new(url, "token") else {
                panic!("{url} is taken");
            };
            assert!(why.to_string().contains("https://"), "{url}: {why}");
        }
    }

    #[test]
    fn a_message_is_written_without_spaces() {
        let message = serde_json::json!({ "a": [1, 2], "b": { "c": null } });
        assert_eq!(json(&message), br#"{"a":[1,2],"b":{"c":null}}"#);
    }
}
