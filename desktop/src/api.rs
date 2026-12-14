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

impl ApiError {
    fn network(e: reqwest::Error) -> ApiError {
        ApiError { status: 0, message: e.to_string() }
    }
    pub fn offline(&self) -> bool {
        self.status == 0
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
        let detail = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.get("detail").map(|d| d.as_str().map(str::to_string).unwrap_or_else(|| d.to_string())))
            .unwrap_or(text);
        Err(ApiError { status: status.as_u16(), message: format!("{}: {detail}", status.as_u16()) })
    }

    pub async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        let res = self.send(Method::GET, path, None).await?;
        res.json().await.map_err(ApiError::network)
    }

    pub async fn post<T: DeserializeOwned>(&self, path: &str, body: Value) -> Result<T> {
        let res = self.send(Method::POST, path, Some(body)).await?;
        if res.status() == StatusCode::NO_CONTENT {
            return serde_json::from_value(Value::Null).map_err(|e| ApiError { status: 0, message: e.to_string() });
        }
        res.json().await.map_err(ApiError::network)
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
    pub async fn login(&self, user: &str, password: &str) -> Result<WhoAmI> {
        self.post("/api/auth/login", json!({ "usernameOrEmail": user, "password": password })).await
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

/// `encodeURIComponent`
pub fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}
