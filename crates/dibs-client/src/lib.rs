//! A small blocking client for `simon`, the Dibs coordinator.
//!
//! It speaks the HTTP API of PROTOCOL.md section 9 and nothing more. Every
//! answer comes back as JSON with its status code, because several of the
//! interesting answers are not 200: a denied claim is 409 and carries the
//! holders and the places to work instead, a rejected landing is 422 and
//! carries the reason. Only failures to talk to the server at all, and
//! answers that are not JSON, are errors.
//!
//! The agent commands of the `dibs` tool are built on this crate. It is a
//! separate crate so that other Rust programs (a harness, a bot) can talk
//! to `simon` the same way.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub mod time;

/// Where the coordinator is and who we are, from the environment variables
/// the protocol names: `DIBS_URL`, `DIBS_AGENT` and `DIBS_TOKEN`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Config {
    /// Base URL, without the `/v1` part. Default `http://127.0.0.1:8080`.
    pub url: String,
    /// The agent name, once joined.
    pub agent: Option<String>,
    /// The bearer token from joining.
    pub token: Option<String>,
}

/// The address `simon` listens on when started without `--listen`.
pub const DEFAULT_URL: &str = "http://127.0.0.1:8080";

impl Config {
    /// Read the configuration from the process environment.
    pub fn from_env() -> Config {
        Config::from_lookup(|key| std::env::var(key).ok())
    }

    /// Read the configuration through a lookup function, for tests.
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Config {
        let nonempty = |key: &str| lookup(key).filter(|v| !v.trim().is_empty());
        Config {
            url: nonempty("DIBS_URL")
                .map(|u| u.trim().trim_end_matches('/').to_string())
                .unwrap_or_else(|| DEFAULT_URL.to_string()),
            agent: nonempty("DIBS_AGENT"),
            token: nonempty("DIBS_TOKEN"),
        }
    }
}

/// A failure to get a JSON answer from the server.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The request did not reach the server or the answer did not arrive.
    #[error("cannot reach simon at {url}: {message}")]
    Transport { url: String, message: String },
    /// The server answered with something that is not JSON.
    #[error("simon answered {status} with a body that is not JSON: {snippet}")]
    NotJson { status: u16, snippet: String },
    /// A command that needs an agent identity ran without one.
    #[error(
        "no agent identity: run `dibs join NAME` and export what it prints (DIBS_AGENT and DIBS_TOKEN)"
    )]
    NotJoined,
}

/// One answer: the HTTP status and the JSON body.
#[derive(Clone, Debug, PartialEq)]
pub struct Reply {
    pub status: u16,
    pub body: Value,
}

impl Reply {
    /// True for a 2xx status.
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// The stable error code of a failed request, `error.code`.
    pub fn error_code(&self) -> Option<&str> {
        self.body.pointer("/error/code").and_then(Value::as_str)
    }

    /// The readable error message of a failed request, `error.message`.
    pub fn error_message(&self) -> Option<&str> {
        self.body.pointer("/error/message").and_then(Value::as_str)
    }

    /// A one-line description of a failed request.
    pub fn describe_error(&self) -> String {
        match (self.error_code(), self.error_message()) {
            (Some(code), Some(message)) => format!("{message} ({code}, HTTP {})", self.status),
            _ => format!("HTTP {}: {}", self.status, self.body),
        }
    }
}

/// The answer to joining.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Joined {
    pub agent: String,
    pub token: String,
    #[serde(default)]
    pub color: i64,
}

/// How a claim request ended.
#[derive(Clone, Debug, PartialEq)]
pub enum Claim {
    /// 200: the agent has dibs. The body has `entities`, `trunk`,
    /// `lease_ms`, `expires` and `headsup`.
    Granted(Value),
    /// 409: someone else has dibs. `error.holders` and `error.suggestions`.
    Denied(Value),
    /// 202: waiting in line. `position`, `holders`.
    Queued(Value),
}

/// How a landing ended.
#[derive(Clone, Debug, PartialEq)]
pub enum Land {
    /// 200: on the trunk. `trunk`, `receipt`, `released`.
    Landed(Value),
    /// 422: the gate said no. `error.reason` and the details.
    Rejected(Value),
}

/// How an edit report ended.
#[derive(Clone, Debug, PartialEq)]
pub enum Edit {
    /// The agent has dibs on the entity.
    Allowed,
    /// 409: the agent has no dibs. `error.holder` is who has it, or null.
    Blocked(Value),
}

/// A blocking client for one coordinator.
pub struct Client {
    config: Config,
    http: ureq::Agent,
}

impl Client {
    /// A client for the configured coordinator. Requests time out after
    /// `timeout`; a landing waits for the check, so give it minutes.
    pub fn new(config: Config, timeout: Duration) -> Client {
        let http = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(5))
            .timeout(timeout)
            .user_agent(concat!("dibs/", env!("CARGO_PKG_VERSION")))
            .build();
        Client { config, http }
    }

    /// The configuration this client uses.
    pub fn config(&self) -> &Config {
        &self.config
    }

    /// The agent name, or [`Error::NotJoined`].
    pub fn agent(&self) -> Result<&str, Error> {
        self.config.agent.as_deref().ok_or(Error::NotJoined)
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.config.url, path)
    }

    /// Send one request. Any HTTP status comes back as a [`Reply`].
    pub fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        auth: bool,
    ) -> Result<Reply, Error> {
        let url = self.url(path);
        let mut request = self.http.request(method, &url);
        if auth {
            let token = self.config.token.as_deref().ok_or(Error::NotJoined)?;
            request = request.set("Authorization", &format!("Bearer {token}"));
        }
        let result = match body {
            Some(body) => request.send_json(body.clone()),
            None => request.call(),
        };
        let response = match result {
            Ok(response) => response,
            Err(ureq::Error::Status(_, response)) => response,
            Err(ureq::Error::Transport(transport)) => {
                return Err(Error::Transport {
                    url: self.config.url.clone(),
                    message: transport.to_string(),
                });
            }
        };
        let status = response.status();
        let text = read_body(response).map_err(|e| Error::Transport {
            url: self.config.url.clone(),
            message: format!("reading the answer: {e}"),
        })?;
        let body = if text.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text).map_err(|_| Error::NotJson {
                status,
                snippet: text.chars().take(200).collect(),
            })?
        };
        Ok(Reply { status, body })
    }

    /// `GET` returning the raw body, for the ledger in JSON Lines form.
    pub fn get_text(&self, path: &str) -> Result<(u16, String), Error> {
        let url = self.url(path);
        let response = match self.http.get(&url).call() {
            Ok(r) => r,
            Err(ureq::Error::Status(_, r)) => r,
            Err(ureq::Error::Transport(t)) => {
                return Err(Error::Transport {
                    url: self.config.url.clone(),
                    message: t.to_string(),
                });
            }
        };
        let status = response.status();
        let text = read_body(response).map_err(|e| Error::Transport {
            url: self.config.url.clone(),
            message: format!("reading the answer: {e}"),
        })?;
        Ok((status, text))
    }

    /// `GET /v1/healthz`.
    pub fn health(&self) -> Result<Reply, Error> {
        self.request("GET", "/v1/healthz", None, false)
    }

    /// `POST /v1/agents`. An empty name lets `simon` pick `agent-N`.
    pub fn join(&self, name: &str, model: &str) -> Result<Result<Joined, Reply>, Error> {
        let reply = self.request(
            "POST",
            "/v1/agents",
            Some(&json!({"name": name, "model": model})),
            false,
        )?;
        if !reply.ok() {
            return Ok(Err(reply));
        }
        let joined = serde_json::from_value(reply.body.clone()).map_err(|_| Error::NotJson {
            status: reply.status,
            snippet: reply.body.to_string(),
        })?;
        Ok(Ok(joined))
    }

    /// `DELETE /v1/agents/{agent}`.
    pub fn leave(&self) -> Result<Reply, Error> {
        let agent = self.agent()?.to_string();
        self.request(
            "DELETE",
            &format!("/v1/agents/{}", encode(&agent)),
            None,
            true,
        )
    }

    /// `GET /v1/map`, optionally for a path prefix.
    pub fn map(&self, path: Option<&str>) -> Result<Reply, Error> {
        self.map_query(&MapQuery {
            path,
            ..MapQuery::default()
        })
    }

    /// `GET /v1/map` narrowed by path, name or held entities.
    pub fn map_query(&self, query: &MapQuery) -> Result<Reply, Error> {
        self.request(
            "GET",
            &format!("/v1/map{}", query.query_string()),
            None,
            false,
        )
    }

    /// `GET /v1/who?entity=`.
    pub fn who(&self, entity: &str) -> Result<Reply, Error> {
        self.request(
            "GET",
            &format!("/v1/who?entity={}", encode(entity)),
            None,
            false,
        )
    }

    /// `POST /v1/claims`. `wait_ms` is simon's extension: with `wait`, hold
    /// the request open that long in case the claim comes through.
    pub fn claim(
        &self,
        entities: &[String],
        intent: &str,
        wait: bool,
        wait_ms: Option<u64>,
    ) -> Result<Result<Claim, Reply>, Error> {
        let mut body = json!({"entities": entities, "intent": intent, "wait": wait});
        if let Some(ms) = wait_ms {
            body["wait_ms"] = json!(ms);
        }
        let reply = self.request("POST", "/v1/claims", Some(&body), true)?;
        Ok(match reply.status {
            200 => Ok(Claim::Granted(reply.body)),
            202 => Ok(Claim::Queued(reply.body)),
            409 if reply.error_code() == Some("claim_denied") => Ok(Claim::Denied(reply.body)),
            _ => Err(reply),
        })
    }

    /// `DELETE /v1/claims`.
    pub fn release(&self, entities: &[String]) -> Result<Reply, Error> {
        self.request(
            "DELETE",
            "/v1/claims",
            Some(&json!({"entities": entities})),
            true,
        )
    }

    /// `POST /v1/lands`.
    pub fn land(&self, commit: &str, keep: bool) -> Result<Result<Land, Reply>, Error> {
        let reply = self.request(
            "POST",
            "/v1/lands",
            Some(&json!({"commit": commit, "keep": keep})),
            true,
        )?;
        Ok(match reply.status {
            200 => Ok(Land::Landed(reply.body)),
            422 => Ok(Land::Rejected(reply.body)),
            _ => Err(reply),
        })
    }

    /// `POST /v1/edits`, the edit hook's report.
    pub fn edit(
        &self,
        path: &str,
        entity: &str,
        added: u64,
        removed: u64,
    ) -> Result<Result<Edit, Reply>, Error> {
        let body = json!({"path": path, "entity": entity, "added": added, "removed": removed});
        let reply = self.request("POST", "/v1/edits", Some(&body), true)?;
        Ok(match reply.status {
            200 => Ok(Edit::Allowed),
            409 => Ok(Edit::Blocked(reply.body)),
            _ => Err(reply),
        })
    }

    /// `POST /v1/cost` with cumulative counters.
    pub fn cost(&self, counters: &Value) -> Result<Reply, Error> {
        self.request("POST", "/v1/cost", Some(counters), true)
    }

    /// `GET /v1/pubkey`.
    pub fn pubkey(&self) -> Result<Reply, Error> {
        self.request("GET", "/v1/pubkey", None, false)
    }

    /// The ledger as JSON Lines, `GET /v1/receipts?format=jsonl`.
    pub fn ledger_jsonl(&self) -> Result<(u16, String), Error> {
        self.get_text("/v1/receipts?format=jsonl")
    }
}

/// The largest answer the client reads, in bytes. ureq's `into_string`
/// stops at 10 MB, and the map of a large repository is bigger than that:
/// in run 1 of the collide experiment every `dibs call NAME` and `dibs map`
/// on the Git source tree failed with "response too big". Commands now ask
/// for the part of the map they need, and a whole map still reads.
pub const MAX_BODY: u64 = 1 << 30;

fn read_body(response: ureq::Response) -> std::io::Result<String> {
    use std::io::Read;
    let mut text = String::new();
    response
        .into_reader()
        .take(MAX_BODY)
        .read_to_string(&mut text)?;
    Ok(text)
}

/// A narrowed map request, `GET /v1/map?path=&name=&held=`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MapQuery<'a> {
    /// Only entities under this path prefix.
    pub path: Option<&'a str>,
    /// Only entities with this name (or a qualified name ending in it).
    pub name: Option<&'a str>,
    /// Only entities somebody holds.
    pub held: bool,
}

impl MapQuery<'_> {
    /// The query string, with its `?`, or empty.
    pub fn query_string(&self) -> String {
        let mut parts = Vec::new();
        if let Some(p) = self.path {
            parts.push(format!("path={}", encode(p)));
        }
        if let Some(n) = self.name {
            parts.push(format!("name={}", encode(n)));
        }
        if self.held {
            parts.push("held=1".to_string());
        }
        if parts.is_empty() {
            String::new()
        } else {
            format!("?{}", parts.join("&"))
        }
    }
}

/// Percent-encode a query or path value.
pub fn encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_reads_env_and_trims() {
        let c = Config::from_lookup(|k| match k {
            "DIBS_URL" => Some("http://x:9/ ".into()),
            "DIBS_AGENT" => Some("ann".into()),
            "DIBS_TOKEN" => Some("".into()),
            _ => None,
        });
        assert_eq!(c.url, "http://x:9");
        assert_eq!(c.agent.as_deref(), Some("ann"));
        assert_eq!(c.token, None);
        assert_eq!(Config::from_lookup(|_| None).url, DEFAULT_URL);
    }

    #[test]
    fn encode_escapes_entity_ids() {
        assert_eq!(encode("x/a.c#fn:f~2"), "x/a.c%23fn%3Af~2");
        assert_eq!(encode("a b*"), "a%20b%2A");
    }

    #[test]
    fn map_queries_build_their_query_string() {
        assert_eq!(MapQuery::default().query_string(), "");
        let q = MapQuery {
            path: Some("xdiff/"),
            name: Some("xdl_split"),
            held: true,
        };
        assert_eq!(q.query_string(), "?path=xdiff/&name=xdl_split&held=1");
    }

    #[test]
    fn answers_larger_than_ten_megabytes_are_read() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let big = format!("{{\"pad\":\"{}\"}}", "x".repeat(12 << 20));
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                big.len()
            );
            stream.write_all(head.as_bytes()).unwrap();
            stream.write_all(big.as_bytes()).unwrap();
        });
        let client = Client::new(
            Config {
                url: format!("http://127.0.0.1:{port}"),
                agent: None,
                token: None,
            },
            Duration::from_secs(30),
        );
        let reply = client.health().expect("a 12 MB answer reads");
        assert_eq!(reply.body["pad"].as_str().map(str::len), Some(12 << 20));
        server.join().unwrap();
    }

    #[test]
    fn reply_describes_errors() {
        let r = Reply {
            status: 409,
            body: json!({"error": {"code": "claim_denied", "message": "taken"}}),
        };
        assert_eq!(r.error_code(), Some("claim_denied"));
        assert_eq!(r.describe_error(), "taken (claim_denied, HTTP 409)");
        assert!(!r.ok());
    }

    #[test]
    fn unreachable_server_is_a_transport_error() {
        let config = Config {
            url: "http://127.0.0.1:1".into(),
            agent: None,
            token: None,
        };
        let client = Client::new(config, Duration::from_secs(2));
        assert!(matches!(client.health(), Err(Error::Transport { .. })));
        assert!(matches!(client.leave(), Err(Error::NotJoined)));
    }
}
