//! The client of the web: `POST`s JSON with the token of the worker.

use std::time::Duration;

use serde::Serialize;
use ureq::Agent;

/// The longest answer is a task with every file of its units.
const ANSWER_LIMIT: u64 = 64 << 20;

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

impl Web {
    pub fn new(url: &str, token: &str) -> Self {
        let config = Agent::config_builder()
            .http_status_as_error(false)
            // A redirect says that the configured URL is not the right one.
            .max_redirects(0)
            .build();
        Self {
            agent: config.into(),
            url: url.trim_end_matches('/').to_owned(),
            token: format!("Bearer {token}"),
        }
    }

    /// An error is a web that could not be talked to in `patience`.
    pub fn post(
        &self,
        path: &str,
        message: &impl Serialize,
        patience: Duration,
    ) -> Result<Answer, ureq::Error> {
        let mut response = self
            .agent
            .post(format!("{}{path}", self.url))
            .header("authorization", &self.token)
            .config()
            .timeout_global(Some(patience))
            .build()
            .send_json(message)?;
        let status = response.status().as_u16();
        let body = response.body_mut().with_config().limit(ANSWER_LIMIT);
        Ok(Answer {
            status,
            body: body.read_to_vec()?,
        })
    }
}
