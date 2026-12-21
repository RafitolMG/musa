//! HTTP client for the YTDL API (frontend/src/shared/api/client.ts). The
//! session is the same httponly cookie the web uses, kept in a jar here and
//! persisted in the settings.

use crate::model::*;
use reqwest::cookie::{CookieStore, Jar};
use reqwest::{Method, StatusCode};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use url::Url;

pub const SESSION_COOKIE: &str = "ytdl_session";

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// The status of an answer that came but wasn't what was asked for.
pub const UNREADABLE: u16 = 1;

impl ApiError {
    fn network(e: reqwest::Error) -> ApiError {
        ApiError { status: 0, message: e.to_string() }
    }

    fn unreadable(path: &str, e: serde_json::Error) -> ApiError {
        eprintln!("{path}: unexpected answer: {e}");
        ApiError { status: UNREADABLE, message: e.to_string() }
    }

    /// The server couldn't be reached: no answer, or only its proxy's.
    pub fn offline(&self) -> bool {
        self.status == 0
    }

    /// The server answers, but without the auth service it can't do a thing.
    pub fn unavailable(&self) -> bool {
        self.status == 503 && self.detail() == "auth service unreachable"
    }

    /// What a failed action tells the person: what the server said, or
    /// `fallback`. Never the network library's own text (English, with the
    /// URL in it), which is all there is when the server can't be reached.
    pub fn words(&self, fallback: String) -> String {
        if self.offline() || self.unavailable() || self.message.is_empty() {
            fallback
        } else {
            self.message.clone()
        }
    }

    /// The server's own word for it (`{"detail": "mfa_required"}`).
    pub fn detail(&self) -> &str {
        let prefix = format!("{}: ", self.status);
        self.message.strip_prefix(&prefix).unwrap_or("")
    }
}

pub type Result<T> = std::result::Result<T, ApiError>;

#[derive(Clone)]
pub struct Api {
    pub http: reqwest::Client,
    pub base: Url,
    jar: Arc<Jar>,
}

impl Api {
    pub fn new(server: &str, session: Option<&str>) -> Api {
        let base = Url::parse(server).unwrap_or_else(|_| Url::parse(crate::settings::DEFAULT_SERVER).unwrap());
        let jar = Arc::new(Jar::default());
        if let Some(s) = session {
            jar.add_cookie_str(&format!("{SESSION_COOKIE}={s}; Path=/"), &base);
        }
        let http = reqwest::Client::builder()
            .cookie_provider(jar.clone())
            .user_agent(concat!("ytdl-desktop/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .expect("http client");
        Api { http, base, jar }
    }

    /// The session cookie the server set, to keep for the next run.
    pub fn session(&self) -> Option<String> {
        let header = self.jar.cookies(&self.base)?;
        let header = header.to_str().ok()?;
        header.split(';').map(str::trim).find_map(|c| c.strip_prefix(&format!("{SESSION_COOKIE}=")).map(str::to_string))
    }

    /// Absolute URL for a root-relative path (`/api/...`); others pass through.
    pub fn url(&self, path: &str) -> String {
        if path.starts_with('/') {
            let mut u = self.base.clone();
            let (p, q) = path.split_once('?').unwrap_or((path, ""));
            u.set_path(p);
            u.set_query(if q.is_empty() { None } else { Some(q) });
            u.to_string()
        } else {
            path.to_string()
        }
    }

    async fn send(&self, method: Method, path: &str, body: Option<Value>) -> Result<reqwest::Response> {
        let mut req = self.http.request(method, self.url(path)).timeout(Duration::from_secs(60));
        if let Some(b) = body {
            req = req.json(&b);
        }
        let res = req.send().await.map_err(ApiError::network)?;
        if res.status().is_success() {
            return Ok(res);
        }
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        Err(answer_error(status, &text))
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let res = self.send(Method::GET, path, None).await?;
        let bytes = res.bytes().await.map_err(ApiError::network)?;
        serde_json::from_slice(&bytes).map_err(|e| ApiError::unreadable(path, e))
    }

    pub async fn post<T: DeserializeOwned>(&self, path: &str, body: Value) -> Result<T> {
        let res = self.send(Method::POST, path, Some(body)).await?;
        if res.status() == StatusCode::NO_CONTENT {
            return serde_json::from_value(Value::Null).map_err(|e| ApiError::unreadable(path, e));
        }
        let bytes = res.bytes().await.map_err(ApiError::network)?;
        serde_json::from_slice(&bytes).map_err(|e| ApiError::unreadable(path, e))
    }

    pub async fn call(&self, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
        let res = self.send(method, path, body).await?;
        let text = res.text().await.map_err(ApiError::network)?;
        Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    // ── auth ──
    pub async fn whoami(&self) -> Result<WhoAmI> {
        self.get("/api/auth/whoami").await
    }
    /// `code`: the second step's, once the server has asked for it.
    pub async fn login(&self, user: &str, password: &str, code: Option<&str>) -> Result<WhoAmI> {
        let mut body = json!({ "usernameOrEmail": user, "password": password });
        if let Some(code) = code {
            body["mfaCode"] = json!(code);
        }
        self.post("/api/auth/login", body).await
    }
    pub async fn logout(&self) -> Result<Value> {
        self.call(Method::POST, "/api/auth/logout", None).await
    }
    pub async fn auth_config(&self) -> Result<AuthConfig> {
        self.get("/api/auth/config").await
    }

    // ── app ──
    /// Which version this device runs, for the admin panel.
    pub async fn report_client(&self, version: &str, variant: &str) -> Result<Value> {
        let body = json!({ "platform": "desktop", "version": version, "variant": variant });
        self.call(Method::POST, "/api/app/client", Some(body)).await
    }

    // ── playlists ──
    pub async fn my_playlists(&self) -> Result<PlaylistsResponse> {
        self.get("/api/playlists?owner_id=me").await
    }

    // ── home ──
    pub async fn library(&self) -> Result<Items<Track>> {
        self.get("/api/library?limit=10000").await
    }
    pub async fn recent(&self, limit: u32) -> Result<Items<Track>> {
        self.get(&format!("/api/me/recent?limit={limit}")).await
    }
    pub async fn daily_mixes(&self, refresh: u32) -> Result<DailyMixes> {
        let tail = if refresh > 0 { format!("&refresh={refresh}") } else { String::new() };
        self.get(&format!("/api/catalog/daily-mixes?count=6&size=40{tail}")).await
    }
    pub async fn stats(&self, period: &str, offset: i64) -> Result<Stats> {
        let tz = enc(&crate::fmt::timezone());
        self.get(&format!("/api/me/stats?period={period}&offset={offset}&tz={tz}")).await
    }
    pub async fn explore(&self) -> Result<ExploreOverview> {
        self.get("/api/explore").await
    }
    pub async fn activity(&self, limit: u32) -> Result<Items<Track>> {
        self.get(&format!("/api/activity?limit={limit}")).await
    }
    pub async fn suggestions(&self, limit: u32, refresh: u32) -> Result<Discover> {
        let tail = if refresh > 0 { format!("&refresh={refresh}") } else { String::new() };
        self.get(&format!("/api/catalog/suggestions?limit={limit}{tail}")).await
    }
    pub async fn artist_images(&self, names: &[String]) -> Result<ArtistImages> {
        let q: Vec<String> = names.iter().map(|n| format!("name={}", enc(n))).collect();
        self.get(&format!("/api/artists/images?{}", q.join("&"))).await
    }
    pub async fn adopt(&self, t: &Track) -> Result<Value> {
        let path = format!("/api/catalog/tracks/{}/{}/{}/own", enc(&t.video_id), enc(&t.codec), enc(&t.bitrate));
        self.call(Method::POST, &path, None).await
    }
    pub async fn unown(&self, t: &Track) -> Result<Value> {
        let path = format!("/api/catalog/tracks/{}/{}/{}/own", enc(&t.video_id), enc(&t.codec), enc(&t.bitrate));
        self.call(Method::DELETE, &path, None).await
    }
}

/// An error answer. A 502-504 without the server's own `detail` comes from
/// the proxy in front of it: the server isn't there, as with no network.
/// The server's own (YouTube Music slow or down) are errors like any other.
pub fn answer_error(status: StatusCode, body: &str) -> ApiError {
    let own = serde_json::from_str::<Value>(body).ok().is_some_and(|v| v.get("detail").is_some());
    let code = status.as_u16();
    let message = format!("{code}: {}", detail(status, body));
    if matches!(code, 502..=504) && !own {
        return ApiError { status: 0, message };
    }
    ApiError { status: code, message }
}

/// What an error answer says: FastAPI's `detail`, or a short text. A page
/// from a proxy in front (its 502) is HTML: its status line instead.
fn detail(status: StatusCode, body: &str) -> String {
    match serde_json::from_str::<Value>(body).ok().and_then(|v| v.get("detail").cloned()) {
        Some(Value::String(s)) => s,
        Some(d) => d.to_string(),
        None if !body.trim().is_empty() && body.len() <= 200 && !body.contains('<') => body.trim().to_string(),
        None => status.canonical_reason().unwrap_or_default().to_string(),
    }
}

/// `encodeURIComponent`
pub fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_answers_read_short() {
        let s = StatusCode::BAD_GATEWAY;
        assert_eq!(detail(s, r#"{"detail": "mfa_required"}"#), "mfa_required");
        assert_eq!(detail(s, r#"{"detail": [{"type": "missing"}]}"#), r#"[{"type":"missing"}]"#);
        assert_eq!(detail(s, "<html><body><h1>502 Bad Gateway</h1></body></html>"), "Bad Gateway");
        assert_eq!(detail(s, ""), "Bad Gateway");
        assert_eq!(detail(StatusCode::TOO_MANY_REQUESTS, "slow down"), "slow down");
        let e = ApiError { status: 401, message: "401: mfa_invalid".into() };
        assert_eq!(e.detail(), "mfa_invalid");
        assert_eq!(ApiError { status: 0, message: "connection refused".into() }.detail(), "");
    }

    #[test]
    fn only_the_proxy_answering_is_offline() {
        let proxy = answer_error(StatusCode::BAD_GATEWAY, "<html><h1>502 Bad Gateway</h1></html>");
        assert!(proxy.offline());
        assert_eq!(proxy.message, "502: Bad Gateway");
        assert!(answer_error(StatusCode::GATEWAY_TIMEOUT, "").offline());
        let slow = answer_error(StatusCode::GATEWAY_TIMEOUT, r#"{"detail": "daily mixes timed out"}"#);
        assert!(!slow.offline() && !slow.unavailable());
        assert_eq!(slow.status, 504);
        assert_eq!(slow.detail(), "daily mixes timed out");
        let auth = answer_error(StatusCode::SERVICE_UNAVAILABLE, r#"{"detail": "auth service unreachable"}"#);
        assert!(auth.unavailable() && !auth.offline());
        assert!(!answer_error(StatusCode::SERVICE_UNAVAILABLE, r#"{"detail": "releases unavailable"}"#).unavailable());
    }

    #[test]
    fn offline_a_failure_says_it_in_the_apps_words() {
        let fallback = || "No se ha podido descargar".to_string();
        let net = ApiError { status: 0, message: "error sending request for url (https://musa.example/api/download)".into() };
        assert_eq!(net.words(fallback()), fallback());
        let proxy = answer_error(StatusCode::BAD_GATEWAY, "<html><h1>502 Bad Gateway</h1></html>");
        assert_eq!(proxy.words(fallback()), fallback());
        let auth = answer_error(StatusCode::SERVICE_UNAVAILABLE, r#"{"detail": "auth service unreachable"}"#);
        assert_eq!(auth.words(fallback()), fallback());
        // what the server itself said stays
        let busy = answer_error(StatusCode::TOO_MANY_REQUESTS, r#"{"detail": "too many downloads"}"#);
        assert_eq!(busy.words(fallback()), "429: too many downloads");
        assert_eq!(ApiError { status: 500, message: String::new() }.words(fallback()), fallback());
    }
}
