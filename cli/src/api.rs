use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ureq::http::{Response, Uri};
use ureq::{Agent, Body};

use crate::Result;

const MAX_RESPONSE: u64 = 128 * 1024 * 1024;

#[derive(Clone)]
pub struct Api {
    base: String,
    token: Option<String>,
    http: Agent,
}

#[derive(Deserialize)]
pub struct LoginResponse {
    pub token: String,
    pub user: Account,
}

#[derive(Deserialize, Serialize)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub email: String,
}

#[derive(Deserialize, Serialize)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub duration: f64,
    #[serde(rename = "createdAt")]
    pub created_at: String,
}

#[derive(Deserialize, Serialize)]
pub struct SearchResponse {
    pub answer: String,
    pub hits: Vec<Hit>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub session_id: String,
    pub title: String,
    pub at: f64,
    pub text: String,
    pub url: String,
}

impl Api {
    pub fn new(base: &str, token: Option<String>, timeout_seconds: u64) -> Result<Self> {
        Self::connect(base, token, timeout_seconds, false)
    }

    pub fn direct(base: &str, token: String, timeout_seconds: u64) -> Result<Self> {
        Self::connect(base, Some(token), timeout_seconds, true)
    }

    fn connect(
        base: &str,
        token: Option<String>,
        timeout_seconds: u64,
        direct: bool,
    ) -> Result<Self> {
        let config = Agent::config_builder()
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(timeout_seconds)))
            .http_status_as_error(false);
        let config = if direct { config.proxy(None) } else { config }.build();
        Ok(Self {
            base: server_address(base)?,
            token,
            http: config.into(),
        })
    }

    pub fn get<R: DeserializeOwned>(&self, path: &str) -> Result<R> {
        Ok(serde_json::from_slice(&self.bytes(path)?)?)
    }

    pub fn get_limited<R: DeserializeOwned>(&self, path: &str, limit: u64) -> Result<R> {
        Ok(serde_json::from_slice(&self.get_bytes(path, limit)?)?)
    }

    pub fn bytes(&self, path: &str) -> Result<Vec<u8>> {
        self.get_bytes(path, MAX_RESPONSE)
    }

    fn get_bytes(&self, path: &str, limit: u64) -> Result<Vec<u8>> {
        let endpoint = format!("{}/api{path}", self.base);
        let mut request = self.http.get(endpoint.as_str());
        if let Some(token) = &self.token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        let route = path.split('?').next().unwrap_or(path);
        let response = request
            .call()
            .map_err(|error| format!("GET {route} failed ({error})"))?;
        read_response_limited(response, "GET", limit)
    }

    pub fn post<R: DeserializeOwned>(&self, path: &str, data: impl Serialize) -> Result<R> {
        self.post_serialized(path, &serde_json::to_vec(&data)?)
    }

    pub fn post_serialized<R: DeserializeOwned>(&self, path: &str, data: &[u8]) -> Result<R> {
        Ok(serde_json::from_slice(&self.post_bytes(
            path,
            data,
            "application/json",
            MAX_RESPONSE,
        )?)?)
    }

    pub fn post_message(&self, path: &str, data: impl Serialize) -> Result<()> {
        self.post_bytes(
            path,
            &serde_json::to_vec(&data)?,
            "application/json",
            MAX_RESPONSE,
        )?;
        Ok(())
    }

    pub fn mcp(&self, data: &[u8]) -> Result<Vec<u8>> {
        self.post_bytes(
            "/mcp",
            data,
            "application/json, text/event-stream",
            1024 * 1024,
        )
    }

    fn post_bytes(&self, path: &str, data: &[u8], accept: &str, limit: u64) -> Result<Vec<u8>> {
        let endpoint = format!("{}/api{path}", self.base);
        let mut request = self.http.post(endpoint.as_str());
        if let Some(token) = &self.token {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        let response = request
            .content_type("application/json")
            .header("Accept", accept)
            .send(data)
            .map_err(|error| format!("POST {path} failed ({error})"))?;
        read_response_limited(response, "POST", limit)
    }
}

fn read_response_limited(
    mut response: Response<Body>,
    method: &str,
    max_bytes: u64,
) -> Result<Vec<u8>> {
    let code = response.status();
    let limit = if code.is_success() { max_bytes } else { 8192 };
    let bytes = response.body_mut().with_config().limit(limit).read_to_vec();
    if code.is_success() {
        return Ok(bytes?);
    }
    let message = bytes
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|body| {
            body.get("error")
                .or_else(|| body.get("message"))
                .and_then(Value::as_str)
                .map(crate::redact::plain_text)
        })
        .unwrap_or_default();
    if code.as_u16() == 401 {
        return Err("AutoDocs rejected the account credentials (HTTP 401)".into());
    }
    Err(format!("{method} returned HTTP {code} {message}")
        .trim_end()
        .to_owned()
        .into())
}

pub fn server_address(value: &str) -> Result<String> {
    let value = value.trim().trim_end_matches('/');
    let uri: Uri = value
        .parse()
        .map_err(|_| "AutoDocs server must be an absolute HTTP or HTTPS URL")?;
    validate_uri(&uri)?;
    if uri.query().is_some() {
        return Err("The AutoDocs server URL cannot contain a query".into());
    }
    Ok(value.to_owned())
}

pub fn join_address(value: &str) -> Result<()> {
    let uri: Uri = value
        .parse()
        .map_err(|_| "Expected an absolute HTTP or HTTPS live room URL")?;
    validate_uri(&uri)
}

fn validate_uri(uri: &Uri) -> Result<()> {
    if !matches!(uri.scheme_str(), Some("http" | "https"))
        || uri.authority().is_none()
        || uri
            .authority()
            .is_some_and(|authority| authority.as_str().contains('@'))
    {
        return Err("Use an absolute HTTP or HTTPS URL without embedded credentials".into());
    }
    Ok(())
}

pub fn encode(value: &str) -> String {
    use std::fmt::Write as _;

    let mut output = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'~' => {
                output.push(char::from(byte));
            }
            _ => {
                let _ = write!(output, "%{byte:02X}");
            }
        }
    }
    output
}

pub fn session_path(id: &str) -> String {
    format!("/sessions/{}", encode(id))
}
