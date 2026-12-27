//! wxwright-mp: WeChat MP platform API adapter (PRD 3.2 适配器层).
//! Implements wxwright-core's `ImageTransport` with the permanent material
//! upload endpoint, and provides draft box / freepublish calls.
//!
//! Security (PRD 5.6): secrets live in the OS keychain (config file only
//! holds a reference); access_token is never logged (always masked).

use std::io::Read;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use wxwright_core::error::{Error, Result};
use wxwright_core::img::ImageTransport;

const API_BASE: &str = "https://api.weixin.qq.com";

// ------------------------------------------------------------------ creds ---

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Credentials {
    pub appid: String,
    pub secret: String,
}

/// One row of the `[mp.accounts]` config table. Exactly one of `secret_ref`
/// (keyring pointer) or `secret` (no-keyring fallback) is populated.
/// `nickname` / `avatar` (data URI) come from the account-info endpoint and
/// are display-only enrichment - binding works without them.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct AccountEntry {
    appid: String,
    #[serde(default)]
    label: String,
    #[serde(default)]
    nickname: String,
    #[serde(default)]
    avatar: String,
    #[serde(default)]
    secret_ref: String,
    #[serde(default)]
    secret: String,
}

/// Display-safe projection for status surfaces: never carries secrets.
#[derive(Debug, Clone, Serialize)]
pub struct AccountInfo {
    pub appid: String,
    pub label: String,
    pub nickname: String,
    pub avatar: String,
    pub active: bool,
}

pub fn config_path() -> std::path::PathBuf {
    wxwright_core::util::config_root().join("config.toml")
}

fn keyring_entry() -> Option<keyring::Entry> {
    keyring::Entry::new("wxwright", "mp-secret").ok()
}

/// Per-account keyring slot: service "wxwright", user "mp-secret:<appid>".
fn keyring_entry_for(appid: &str) -> Option<keyring::Entry> {
    keyring::Entry::new("wxwright", &format!("mp-secret:{}", appid)).ok()
}

fn read_config() -> toml::Value {
    std::fs::read_to_string(config_path())
        .ok()
        .and_then(|raw| toml::from_str(&raw).ok())
        .unwrap_or_else(|| toml::Value::Table(toml::map::Map::new()))
}

/// All configured accounts. Legacy single-account configs (`[mp] appid` +
/// `secret_ref = "keyring"`) migrate on read: they become one entry pointing
/// at the same keyring slot, so the existing secret is never moved or copied.
fn read_accounts(cfg: &toml::Value) -> Vec<AccountEntry> {
    let mp = cfg.get("mp");
    if let Some(list) = mp
        .and_then(|m| m.get("accounts"))
        .and_then(|a| a.as_array())
    {
        return list
            .iter()
            .filter_map(|v| AccountEntry::deserialize(v.clone()).ok())
            .filter(|a| !a.appid.is_empty())
            .collect();
    }
    let mp = match mp {
        Some(m) => m,
        None => return Vec::new(),
    };
    let appid = match mp.get("appid").and_then(|x| x.as_str()) {
        Some(a) if !a.is_empty() => a.to_string(),
        _ => return Vec::new(),
    };
    let secret_ref = mp
        .get("secret_ref")
        .and_then(|x| x.as_str())
        .unwrap_or("keyring")
        .to_string();
    let secret = mp
        .get("secret")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    vec![AccountEntry {
        appid,
        label: String::new(),
        nickname: String::new(),
        avatar: String::new(),
        secret_ref,
        secret,
    }]
}

fn read_active(cfg: &toml::Value, accounts: &[AccountEntry]) -> Option<String> {
    if let Some(a) = cfg
        .get("mp")
        .and_then(|m| m.get("active"))
        .and_then(|x| x.as_str())
    {
        if accounts.iter().any(|e| e.appid == a) {
            return Some(a.to_string());
        }
    }
    accounts.first().map(|e| e.appid.clone())
}

fn account_secret(entry: &AccountEntry) -> Option<String> {
    if !entry.secret.is_empty() {
        return Some(entry.secret.clone());
    }
    let user = entry
        .secret_ref
        .strip_prefix("keyring:")
        .unwrap_or("mp-secret");
    keyring::Entry::new("wxwright", user)
        .ok()?
        .get_password()
        .ok()
}

/// Rewrite the `[mp]` table, preserving every other section of config.toml.
fn persist_accounts(cfg: &mut toml::Value, accounts: &[AccountEntry], active: &str) -> Result<()> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(Error::Io)?;
    }
    if !cfg.is_table() {
        *cfg = toml::Value::Table(toml::map::Map::new());
    }
    let list: Vec<toml::Value> = accounts
        .iter()
        .map(|a| toml::Value::try_from(a).map_err(|e| Error::Upload(e.to_string())))
        .collect::<Result<_>>()?;
    let mut mp = toml::map::Map::new();
    mp.insert("active".into(), toml::Value::String(active.to_string()));
    mp.insert("accounts".into(), toml::Value::Array(list));
    cfg.as_table_mut()
        .unwrap()
        .insert("mp".into(), toml::Value::Table(mp));
    let body = toml::to_string_pretty(cfg).map_err(|e| Error::Upload(e.to_string()))?;
    // Owner-only permissions on Unix (the no-keyring fallback stores secrets
    // in this file; the keyring path stores only references).
    wxwright_core::util::write_private(&path, &body).map_err(Error::Io)?;
    Ok(())
}

/// Shared guidance for every "no credentials" answer (CLI / MCP / GUI): the
/// message must point at the fix AND at the no-login alternative, otherwise
/// an agent loops on a hint it cannot act on (MCP test report 2026-10-20).
pub const NO_CREDENTIALS_HINT: &str = "no WeChat MP credentials configured; run `wxwright login --appid <appid> --secret <secret>` (or bind the account in the GUI settings). With credentials, local images upload to mmbiz automatically; without them use https image URLs with image_mode=keep - local/base64 images do not survive a paste into the MP editor";

/// Explicit kill switch for ambient credential loading: `WXWRIGHT_MP_DISABLE=1`
/// makes `load_credentials` return `None` even when config/keyring holds an
/// account. Used when a tool converts Markdown on behalf of another service
/// and must not silently upload local images to the user's MP material library.
pub fn disable_requested(value: &str) -> bool {
    let v = value.trim();
    v == "1" || v.eq_ignore_ascii_case("true")
}

/// Load the ACTIVE account's credentials: env overrides > config+keychain.
/// Every consumer (CLI, MCP, GUI push/upload/drafts) follows the active
/// account automatically - switching is a config write, zero code paths.
pub fn load_credentials() -> Option<Credentials> {
    if std::env::var("WXWRIGHT_MP_DISABLE")
        .map(|v| disable_requested(&v))
        .unwrap_or(false)
    {
        return None;
    }
    if let (Ok(appid), Ok(secret)) = (
        std::env::var("WXWRIGHT_MP_APPID"),
        std::env::var("WXWRIGHT_MP_SECRET"),
    ) {
        if !appid.is_empty() && !secret.is_empty() {
            return Some(Credentials { appid, secret });
        }
    }
    let cfg = read_config();
    let accounts = read_accounts(&cfg);
    let active = read_active(&cfg, &accounts)?;
    let entry = accounts.iter().find(|e| e.appid == active)?;
    let secret = account_secret(entry)?;
    if secret.is_empty() {
        return None;
    }
    Some(Credentials {
        appid: entry.appid.clone(),
        secret,
    })
}

/// Display-safe account list for status surfaces.
pub fn list_accounts() -> Vec<AccountInfo> {
    let cfg = read_config();
    let accounts = read_accounts(&cfg);
    let active = read_active(&cfg, &accounts);
    accounts
        .into_iter()
        .map(|e| AccountInfo {
            active: active.as_deref() == Some(e.appid.as_str()),
            appid: e.appid,
            label: e.label,
            nickname: e.nickname,
            avatar: e.avatar,
        })
        .collect()
}

/// Add or update one account and make it the active one. The secret lands in
/// the OS keychain under `mp-secret:<appid>`; the config file only holds a
/// reference (PRD 5.6). `use_keyring = false` keeps the documented file
/// fallback for headless/CI setups.
pub fn upsert_account(creds: &Credentials, label: &str, use_keyring: bool) -> Result<()> {
    let appid = creds.appid.trim().to_string();
    let secret = creds.secret.trim().to_string();
    if appid.is_empty() || secret.is_empty() {
        return Err(Error::Upload("appid and secret are both required".into()));
    }
    let mut secret_field = String::new();
    let secret_ref = if use_keyring {
        let entry = keyring_entry_for(&appid)
            .ok_or_else(|| Error::Upload("OS keychain unavailable".into()))?;
        entry
            .set_password(&secret)
            .map_err(|e| {
                // Raw DPAPI codes (ERROR_NO_SUCH_LOGON_SESSION) mean nothing to
                // an agent on an SSH/headless box - name the fix and the
                // documented fallback (MCP test report 2026-10-20).
                Error::Upload(format!(
                    "keychain write failed: {e} - headless/SSH sessions have no user keychain (DPAPI); run login inside an interactive desktop session, or retry with --no-keyring to store the secret in the local config file"
                ))
            })?;
        format!("keyring:mp-secret:{}", appid)
    } else {
        secret_field = secret;
        String::new()
    };
    let mut cfg = read_config();
    let mut accounts = read_accounts(&cfg);
    let label = label.trim().to_string();
    if let Some(e) = accounts.iter_mut().find(|e| e.appid == appid) {
        e.label = label;
        e.secret_ref = secret_ref;
        e.secret = secret_field;
    } else {
        accounts.push(AccountEntry {
            appid: appid.clone(),
            label,
            nickname: String::new(),
            avatar: String::new(),
            secret_ref,
            secret: secret_field,
        });
    }
    persist_accounts(&mut cfg, &accounts, &appid)
}

/// Point the active account at another already-bound appid.
pub fn set_active_account(appid: &str) -> Result<()> {
    let appid = appid.trim();
    let mut cfg = read_config();
    let accounts = read_accounts(&cfg);
    if !accounts.iter().any(|e| e.appid == appid) {
        return Err(Error::Upload(format!("account {} is not bound", appid)));
    }
    persist_accounts(&mut cfg, &accounts, appid)
}

/// Remove one account (keyring slot included). If it was active, the first
/// remaining account becomes active.
pub fn remove_account(appid: &str) -> Result<()> {
    let appid = appid.trim();
    let mut cfg = read_config();
    let mut accounts = read_accounts(&cfg);
    let removed = match accounts.iter().position(|e| e.appid == appid) {
        Some(idx) => accounts.remove(idx),
        None => return Err(Error::Upload(format!("account {} is not bound", appid))),
    };
    if removed.secret_ref.starts_with("keyring:mp-secret:") {
        if let Some(entry) = keyring_entry_for(appid) {
            let _ = entry.delete_credential();
        }
    } else if removed.secret_ref == "keyring" {
        if let Some(entry) = keyring_entry() {
            let _ = entry.delete_credential();
        }
    }
    let next = accounts
        .first()
        .map(|e| e.appid.clone())
        .unwrap_or_default();
    persist_accounts(&mut cfg, &accounts, &next)
}

/// Store display-only enrichment (nickname + avatar data URI) for one account.
/// Never touches the secret or the active flag.
pub fn set_account_display(appid: &str, nickname: &str, avatar: &str) -> Result<()> {
    let appid = appid.trim();
    let mut cfg = read_config();
    let mut accounts = read_accounts(&cfg);
    let entry = accounts
        .iter_mut()
        .find(|e| e.appid == appid)
        .ok_or_else(|| Error::Upload(format!("account {} is not bound", appid)))?;
    entry.nickname = nickname.trim().to_string();
    entry.avatar = avatar.trim().to_string();
    let active = read_active(&cfg, &accounts).unwrap_or_default();
    persist_accounts(&mut cfg, &accounts, &active)
}

/// Credentials for ANY bound account (not just the active one) - used by the
/// account-info refresh so every bound account gets its nickname/avatar.
pub fn account_credentials(appid: &str) -> Result<Credentials> {
    let appid = appid.trim();
    let cfg = read_config();
    let accounts = read_accounts(&cfg);
    let entry = accounts
        .iter()
        .find(|e| e.appid == appid)
        .ok_or_else(|| Error::Upload(format!("account {} is not bound", appid)))?;
    let secret = account_secret(entry).unwrap_or_default();
    if secret.is_empty() {
        return Err(Error::Upload(format!(
            "account {} has no readable secret",
            appid
        )));
    }
    Ok(Credentials {
        appid: appid.to_string(),
        secret,
    })
}

/// Persist credentials. `use_keyring` stores the secret in the OS keychain
/// and only a reference in the config file (PRD 5.6); otherwise the secret
/// lands in the config file with 0600-ish discretion (documented risk).
/// Single-account entry point (CLI `wxwright login`): upserts + activates.
pub fn save_credentials(creds: &Credentials, use_keyring: bool) -> Result<()> {
    upsert_account(creds, "", use_keyring)
}

/// Unbind everything (CLI `wxwright logout` semantics).
pub fn clear_credentials() -> Result<()> {
    let mut cfg = read_config();
    for entry in read_accounts(&cfg) {
        if entry.secret_ref.starts_with("keyring:mp-secret:") {
            if let Some(e) = keyring_entry_for(&entry.appid) {
                let _ = e.delete_credential();
            }
        } else if entry.secret_ref == "keyring" {
            if let Some(e) = keyring_entry() {
                let _ = e.delete_credential();
            }
        }
    }
    if let Some(table) = cfg.as_table_mut() {
        table.remove("mp");
    }
    let path = config_path();
    if path.exists() {
        let body = toml::to_string_pretty(&cfg).map_err(|e| Error::Upload(e.to_string()))?;
        wxwright_core::util::write_private(&path, &body).map_err(Error::Io)?;
    }
    Ok(())
}

/// Mask a secret for logs (PRD 5.6: access_token always masked).
/// Mask a credential for display. The one implementation lives in
/// `wxwright_core::util`; this used to be a near-identical copy that disagreed
/// on the empty case.
pub fn mask(s: &str) -> String {
    wxwright_core::util::mask_secret(s)
}

// ------------------------------------------------------------------ client ---

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    expires_in: Option<u64>,
    errcode: Option<i64>,
    errmsg: Option<String>,
}

#[derive(Debug, Deserialize)]
struct GenericResponse {
    errcode: Option<i64>,
    errmsg: Option<String>,
    #[serde(default)]
    media_id: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

struct TokenCache {
    token: String,
    expires_at: Instant,
}

pub struct MpClient {
    appid: String,
    secret: String,
    agent: ureq::Agent,
    cache: Mutex<Option<TokenCache>>,
}

/// Build the `multipart/form-data` body WeChat's material endpoint expects.
///
/// Pulled out of `upload_material` so it can be asserted on directly: the test
/// it replaces only checked that a hardcoded boundary string was alphanumeric,
/// which says nothing about the body that is actually sent.
fn multipart_body(boundary: &str, filename: &str, mime: &str, bytes: &[u8]) -> Vec<u8> {
    let mut body: Vec<u8> = Vec::new();
    body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"media\"; filename=\"{}\"\r\nContent-Type: {}\r\n\r\n",
            // A quote in the name would close the header early.
            filename.replace('"', ""),
            mime
        )
        .as_bytes(),
    );
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{}--\r\n", boundary).as_bytes());
    body
}

impl MpClient {
    pub fn new(creds: Credentials) -> Self {
        MpClient {
            appid: creds.appid,
            secret: creds.secret,
            agent: ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(60))
                .build(),
            cache: Mutex::new(None),
        }
    }

    pub fn appid(&self) -> &str {
        &self.appid
    }

    /// Fresh or cached access_token. Cached value is reused until 5 minutes
    /// before expiry; on token-expiry errors callers may force refresh.
    pub fn access_token(&self, force_refresh: bool) -> Result<String> {
        if !force_refresh {
            if let Ok(guard) = self.cache.lock() {
                if let Some(c) = guard.as_ref() {
                    if Instant::now() < c.expires_at {
                        return Ok(c.token.clone());
                    }
                }
            }
        }
        let url = format!(
            "{}/cgi-bin/token?grant_type=client_credential&appid={}&secret={}",
            API_BASE, self.appid, self.secret
        );
        let resp: TokenResponse = self
            .agent
            .get(&url)
            .call()
            .map_err(ureq_err)?
            .into_json()
            .map_err(|e| Error::Upload(format!("json: {}", e)))?;
        match resp.access_token {
            Some(tok) if !tok.is_empty() => {
                let ttl = resp.expires_in.unwrap_or(7200).saturating_sub(300);
                if let Ok(mut guard) = self.cache.lock() {
                    *guard = Some(TokenCache {
                        token: tok.clone(),
                        expires_at: Instant::now() + Duration::from_secs(ttl),
                    });
                }
                Ok(tok)
            }
            _ => Err(Error::Upload(format!(
                "token fetch failed: errcode={:?} errmsg={:?}",
                resp.errcode,
                resp.errmsg.unwrap_or_default()
            ))),
        }
    }

    /// Upload an image to the permanent material library.
    /// Returns (media_id, mmbiz_url).
    pub fn upload_material(&self, bytes: Vec<u8>, filename: &str) -> Result<(String, String)> {
        self.upload_material_retry(bytes, filename, 2)
    }

    fn upload_material_retry(
        &self,
        bytes: Vec<u8>,
        filename: &str,
        attempts: u32,
    ) -> Result<(String, String)> {
        let mut last_err = String::new();
        for attempt in 0..attempts {
            if attempt > 0 {
                // Exponential backoff, capped: 500ms, 1s, 2s, 4s...
                let backoff = 500u64.saturating_mul(1u64 << attempt.min(3));
                std::thread::sleep(Duration::from_millis(backoff));
            }
            match self.upload_material_once(&bytes, filename) {
                Ok(v) => return Ok(v),
                Err(e) => last_err = e.to_string(),
            }
        }
        Err(Error::Upload(last_err))
    }

    fn upload_material_once(&self, bytes: &[u8], filename: &str) -> Result<(String, String)> {
        let v = self.with_token_retry(|force| self.upload_material_post(bytes, filename, force))?;
        let resp: GenericResponse =
            serde_json::from_value(v).map_err(|e| Error::Upload(format!("decode: {}", e)))?;
        check(&resp)?;
        match (resp.media_id, resp.url) {
            (Some(id), Some(u)) => Ok((id, u)),
            _ => Err(Error::Upload(
                "material upload: missing media_id/url".into(),
            )),
        }
    }

    fn upload_material_post(
        &self,
        bytes: &[u8],
        filename: &str,
        force_refresh: bool,
    ) -> Result<serde_json::Value> {
        let token = self.access_token(force_refresh)?;
        let url = format!(
            "{}/cgi-bin/material/add_material?access_token={}&type=image",
            API_BASE, token
        );
        let boundary = "wxwright boundary 7d3a9c1f";
        let mime = mime_of_filename(filename);
        let body = multipart_body(boundary, filename, mime, bytes);

        self.agent
            .post(&url)
            .set(
                "Content-Type",
                &format!("multipart/form-data; boundary={}", boundary),
            )
            .send_bytes(&body)
            .map_err(ureq_err)?
            .into_json()
            .map_err(|e| Error::Upload(format!("json: {}", e)))
    }

    /// Create a draft in the 草稿箱 (Drafts). `thumb_media_id` is required by
    /// the API; pass the media_id of one of the uploaded article images.
    pub fn draft_add(&self, article: &DraftArticle) -> Result<String> {
        let payload = serde_json::json!({
            "articles": [{
                "title": article.title,
                "author": article.author,
                "digest": article.digest,
                "content": article.content_html,
                "content_source_url": article.content_source_url,
                "thumb_media_id": article.thumb_media_id,
                "need_open_comment": 0,
                "only_fans_can_comment": 0,
            }]
        });
        let resp: GenericResponse = self.post_with_token("/cgi-bin/draft/add", &payload)?;
        check(&resp)?;
        resp.media_id
            .ok_or_else(|| Error::Upload("draft add: missing media_id".into()))
    }

    pub fn draft_list(&self, offset: u64, count: u64) -> Result<serde_json::Value> {
        let payload =
            serde_json::json!({ "offset": offset, "count": count.min(20), "no_content": 1 });
        // Official endpoint is batchget (/cgi-bin/draft/batch does not exist -
        // WeChat answered 40066 "invalid url", so this tool had never worked
        // against the live API).
        self.post_with_token_value("/cgi-bin/draft/batchget", &payload)
    }

    /// One full draft, news_item.content (the body HTML) included. The list
    /// endpoint runs with no_content=1, so pulling a body for editing needs
    /// this per-draft fetch.
    pub fn draft_get(&self, media_id: &str) -> Result<serde_json::Value> {
        self.post_with_token_value(
            "/cgi-bin/draft/get",
            &serde_json::json!({ "media_id": media_id }),
        )
    }

    /// Account nickname + avatar URL, for display surfaces (account switcher).
    /// Subject to the same IP whitelist as every other API call; callers must
    /// tolerate failure (the appid fallback stays).
    pub fn account_basic_info(&self) -> Result<(String, String)> {
        let token = self.access_token(false)?;
        let url = format!(
            "{}/cgi-bin/account/getaccountbasicinfo?access_token={}",
            API_BASE, token
        );
        let v: serde_json::Value = self
            .agent
            .get(&url)
            .call()
            .map_err(ureq_err)?
            .into_json()
            .map_err(|e| Error::Upload(format!("json: {}", e)))?;
        let gr: GenericResponse =
            serde_json::from_value(v.clone()).map_err(|e| Error::Upload(e.to_string()))?;
        check(&gr)?;
        let nickname = v
            .get("nickname")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        // The avatar lives at head_image_info.head_image_url (getAccountBasicInfo);
        // tolerate the flat head_img spelling older docs used.
        let head_img = v
            .pointer("/head_image_info/head_image_url")
            .or_else(|| v.get("head_img"))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        Ok((nickname, head_img))
    }

    /// GET a public (WeChat CDN) URL and return the body bytes - used to
    /// download account avatars so they display offline as data URIs. Goes
    /// through the same SSRF fence as article image fetch: the URL comes
    /// from an API response, not from the user, and must never be able to
    /// point this client at the LAN.
    pub fn fetch_url_bytes(&self, url: &str) -> Result<Vec<u8>> {
        fetch_public_bytes(url, 5 * 1024 * 1024, "avatar download")
    }

    /// Delete one draft by media_id. The complements of create: without it,
    /// a mistaken push can only be cleaned up by hand in the web console.
    pub fn draft_delete(&self, media_id: &str) -> Result<()> {
        let payload = serde_json::json!({ "media_id": media_id });
        let resp: GenericResponse = self.post_with_token("/cgi-bin/draft/delete", &payload)?;
        check(&resp)
    }

    pub fn draft_update(&self, media_id: &str, index: u64, article: &DraftArticle) -> Result<()> {
        let payload = serde_json::json!({
            "media_id": media_id,
            "index": index,
            "articles": {
                "title": article.title,
                "author": article.author,
                "digest": article.digest,
                "content": article.content_html,
                "content_source_url": article.content_source_url,
                "thumb_media_id": article.thumb_media_id,
                "need_open_comment": 0,
                "only_fans_can_comment": 0,
            }
        });
        let resp: GenericResponse = self.post_with_token("/cgi-bin/draft/update", &payload)?;
        check(&resp)?;
        Ok(())
    }

    /// freepublish (发布): makes the draft public on the account. This is NOT
    /// 群发 (mass send), which has no API and stays a human action in the MP
    /// backend. Caller must gate on explicit --yes.
    pub fn freepublish_submit(&self, draft_media_id: &str) -> Result<serde_json::Value> {
        let payload = serde_json::json!({ "media_id": draft_media_id });
        self.post_with_token_value("/cgi-bin/freepublish/submit", &payload)
    }

    /// POST a JSON payload with the cached token. `force_refresh` bypasses the
    /// cache (used by the retry path). Returns the raw body so callers decode
    /// into the shape they need.
    fn post_json(
        &self,
        path: &str,
        payload: &serde_json::Value,
        force_refresh: bool,
    ) -> Result<serde_json::Value> {
        let token = self.access_token(force_refresh)?;
        let url = format!("{}{}?access_token={}", API_BASE, path, token);
        self.agent
            .post(&url)
            .send_json(payload.clone())
            .map_err(ureq_err)?
            .into_json()
            .map_err(|e| Error::Upload(format!("json: {}", e)))
    }

    /// Run a token-authenticated request, transparently refreshing the token
    /// once when WeChat reports it as stale. Every authenticated call goes
    /// through here - previously only `post_with_token_value` retried, so a
    /// long session (batch upload, then draft create) died on token expiry.
    fn with_token_retry<F>(&self, call: F) -> Result<serde_json::Value>
    where
        F: Fn(bool) -> Result<serde_json::Value>,
    {
        let resp = call(false)?;
        if is_token_expired(&resp) {
            return call(true);
        }
        Ok(resp)
    }

    fn post_with_token(&self, path: &str, payload: &serde_json::Value) -> Result<GenericResponse> {
        let v = self.post_with_token_value(path, payload)?;
        serde_json::from_value(v).map_err(|e| Error::Upload(format!("decode: {}", e)))
    }

    fn post_with_token_value(
        &self,
        path: &str,
        payload: &serde_json::Value,
    ) -> Result<serde_json::Value> {
        let v = self.with_token_retry(|force| self.post_json(path, payload, force))?;
        ensure_ok(&v)?;
        Ok(v)
    }
}

#[derive(Debug, Clone, Default)]
pub struct DraftArticle {
    pub title: String,
    pub author: String,
    pub digest: String,
    pub content_html: String,
    pub content_source_url: String,
    pub thumb_media_id: String,
}

impl ImageTransport for MpClient {
    fn fetch(&self, url: &str) -> Result<Vec<u8>> {
        // The URL is document content: an article (possibly agent-written or
        // shared) naming http://169.254.169.254/... or a LAN address must
        // not turn the draft push into an SSRF probe whose response is then
        // uploaded to the material library and handed back as a URL.
        fetch_public_bytes(url, 64 * 1024 * 1024, "image download")
    }

    fn upload_material(&self, bytes: Vec<u8>, filename: &str) -> Result<(String, String)> {
        MpClient::upload_material(self, bytes, filename)
    }
}

fn check(resp: &GenericResponse) -> Result<()> {
    match resp.errcode {
        Some(code) if code != 0 => Err(Error::Upload(format!(
            "MP API error {}: {}",
            code,
            resp.errmsg.clone().unwrap_or_default()
        ))),
        _ => Ok(()),
    }
}

/// Raw-JSON endpoints (draft list/get, freepublish) used to return WeChat's
/// error body as if it were data: a 40164 IP-whitelist rejection arrived as
/// `{"errcode":40164,...}`, the GUI read `item` as an empty array and showed
/// "no drafts" instead of the real error. Every token call must fail loudly.
fn ensure_ok(v: &serde_json::Value) -> Result<()> {
    match v.get("errcode").and_then(|c| c.as_i64()) {
        Some(code) if code != 0 => Err(Error::Upload(format!(
            "MP API error {code}: {}",
            v.get("errmsg").and_then(|m| m.as_str()).unwrap_or_default()
        ))),
        _ => Ok(()),
    }
}

/// WeChat error codes that mean "the access_token is stale": 40001 invalid
/// credential, 40014 illegal token, 42001 token expired. Every call site
/// funnels through `with_token_retry` so a long-running session (a batch of
/// image uploads, then a draft create) cannot die half way through.
fn is_token_expired(v: &serde_json::Value) -> bool {
    matches!(
        v.get("errcode").and_then(|c| c.as_i64()),
        Some(40001) | Some(40014) | Some(42001)
    )
}

// ------------------------------------------------------------- SSRF fence ---
//
// Article image URLs and avatar URLs are untrusted input. Before this fence,
// `fetch` GET whatever the document named - loopback, LAN, cloud metadata
// (169.254.169.254) - followed redirects anywhere, and silently truncated
// the body at the cap. The response was then uploaded to the permanent
// material library and its URL returned to the caller, which is a complete
// SSRF read primitive.
//
// The fence: http/https only; the host must be a public IP literal or a
// hostname whose EVERY DNS answer is a public address; redirects are
// followed manually (max 5) with the full check re-run per hop; an
// over-limit body is an error, never a silent truncation.
//
// Residual risk, stated plainly: DNS is resolved once here for the check
// and again inside ureq for the connection (TOCTOU / DNS rebinding). A
// hostile authoritative server with a near-zero TTL could answer public
// first and private second. Closing that needs connecting to the validated
// address directly, which ureq does not expose; the check still removes the
// entire class of URLs that simply NAME an internal target.

/// A URL that survived `validate_public_url`, kept in pieces so redirect
/// targets can be resolved against it without re-parsing from scratch.
struct ParsedUrl {
    scheme: String,
    /// Host as it appears in an authority: bracketed for IPv6.
    host_display: String,
    port: Option<u16>,
    /// Path only (no query), always starting with `/`.
    path: String,
}

impl ParsedUrl {
    fn origin(&self) -> String {
        match self.port {
            Some(port) => format!("{}://{}:{}", self.scheme, self.host_display, port),
            None => format!("{}://{}", self.scheme, self.host_display),
        }
    }
}

fn ssrf_err(reason: &str) -> Error {
    // Host only, never the full URL: a signed image URL's query string is
    // the caller's business and does not belong in logs or toasts.
    Error::Upload(format!("refused non-public image URL: {reason}"))
}

/// True only for globally routable unicast addresses. Everything else -
/// loopback, private, link-local, CGNAT, documentation, benchmarking,
/// multicast, reserved - is refused, because none of it can be the public
/// image host the document claims to reference.
fn is_public_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => is_public_ipv4(v4),
        std::net::IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

fn is_public_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0                          // 0.0.0.0/8 "this host"
        || a == 10                    // 10.0.0.0/8 private
        || a == 127                   // 127.0.0.0/8 loopback
        || (a == 100 && (64..=127).contains(&b)) // 100.64.0.0/10 CGNAT
        || (a == 169 && b == 254)     // 169.254.0.0/16 link-local (cloud metadata)
        || (a == 172 && (16..=31).contains(&b)) // 172.16.0.0/12 private
        || (a == 192 && b == 0 && c == 0) // 192.0.0.0/24 IETF special registry
        || (a == 192 && b == 0 && c == 2) // 192.0.2.0/24 TEST-NET-1
        || (a == 192 && b == 88 && c == 99) // 192.88.99.0/24 deprecated 6to4 relay
        || (a == 192 && b == 168)     // 192.168.0.0/16 private
        || (a == 198 && (18..=19).contains(&b)) // 198.18.0.0/15 benchmarking
        || (a == 198 && b == 51 && c == 100) // 198.51.100.0/24 TEST-NET-2
        || (a == 203 && b == 0 && c == 113) // 203.0.113.0/24 TEST-NET-3
        || a >= 240) // 240.0.0.0/4 reserved, incl. 255.255.255.255
}

fn is_public_ipv6(ip: std::net::Ipv6Addr) -> bool {
    let seg = ip.segments();
    // IPv4-mapped ::ffff:a.b.c.d and NAT64 64:ff9b::a.b.c.d carry an IPv4
    // address in the last 32 bits; judge the embedded address, or
    // [::ffff:127.0.0.1] walks straight past a v6-only check.
    let embedded_v4 = |hi: u16, lo: u16| {
        std::net::Ipv4Addr::new(
            (hi >> 8) as u8,
            (hi & 0xff) as u8,
            (lo >> 8) as u8,
            (lo & 0xff) as u8,
        )
    };
    if seg[..5] == [0, 0, 0, 0, 0] && seg[5] == 0xffff {
        return is_public_ipv4(embedded_v4(seg[6], seg[7]));
    }
    if seg[..6] == [0x0064, 0xff9b, 0, 0, 0, 0] {
        return is_public_ipv4(embedded_v4(seg[6], seg[7]));
    }
    // 6to4 2002:<ipv4>::/48 embeds the relay's IPv4 in segments 1-2.
    if seg[0] == 0x2002 {
        return is_public_ipv4(embedded_v4(seg[1], seg[2]));
    }
    !(ip.is_loopback()                 // ::1
        || ip.is_unspecified()         // ::
        || (seg[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
        || (seg[0] & 0xfe00) == 0xfc00 // fc00::/7 unique-local
        || (seg[0] & 0xff00) == 0xff00 // ff00::/8 multicast
        || (seg[0] == 0x2001 && seg[1] == 0x0db8) // 2001:db8::/32 documentation
        || (seg[0] == 0x0100 && seg[1] == 0 && seg[2] == 0 && seg[3] == 0)) // 100::/64 discard
}

/// Ambiguous numeric host forms (`2130706433`, `0x7f000001`, `0177.0.0.1`,
/// `127.1`) are parsed as addresses by some resolvers and as names by
/// others. A fence that disagrees with the resolver about what the host IS
/// cannot be trusted, so anything that looks like a number in a non-canonical
/// spelling is refused outright; canonical dotted-quad goes through the IP
/// check, everything else must be a real hostname.
fn is_ambiguous_numeric_host(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() > 4 {
        return false;
    }
    let numeric_label = |s: &str| {
        !s.is_empty()
            && (s.bytes().all(|b| b.is_ascii_digit())
                || s.strip_prefix("0x")
                    .or_else(|| s.strip_prefix("0X"))
                    .map(|hex| !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()))
                    .unwrap_or(false))
    };
    if !labels.iter().all(|l| numeric_label(l)) {
        return false;
    }
    // Canonical dotted-quad (4 decimal labels, no leading zeros) is the one
    // numeric spelling every resolver reads the same way.
    let canonical = labels.len() == 4
        && labels.iter().all(|l| {
            l.bytes().all(|b| b.is_ascii_digit())
                && (l.len() == 1 || !l.starts_with('0'))
                && l.parse::<u16>().is_ok_and(|n| n <= 255)
        });
    !canonical
}

/// Parse and fence one URL. Hand-written on purpose: the workspace carries
/// no URL crate, and the grammar needed here (scheme, authority, path) is
/// small - but the parser-differential corners are not: userinfo
/// (`http://expected.example@127.0.0.1/`), ports, bracketed IPv6, trailing
/// dots, backslashes and embedded whitespace are all handled or refused.
fn validate_public_url(url: &str) -> Result<ParsedUrl> {
    let url = url.trim();
    // Browsers and some resolvers treat '\' as '/' and strip tabs/newlines;
    // ureq does not. Refuse the ambiguity instead of guessing which parser
    // the connection will follow.
    if url.bytes().any(|b| b <= 0x20 || b == b'\\') {
        return Err(ssrf_err("URL contains whitespace or backslashes"));
    }
    let (scheme_raw, rest) = url
        .split_once("://")
        .ok_or_else(|| ssrf_err("URL has no scheme"))?;
    let scheme = scheme_raw.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return Err(ssrf_err(&format!("scheme '{scheme}' is not http/https")));
    }
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    let tail = &rest[authority_end..];
    // Userinfo ends at the LAST '@'; everything before it is decoration the
    // eye reads as the host. The host is what follows.
    let host_port = match authority.rsplit_once('@') {
        Some((_, after)) => after,
        None => authority,
    };
    if host_port.is_empty() {
        return Err(ssrf_err("URL has no host"));
    }
    let (host, port, host_display) = if let Some(after_bracket) = host_port.strip_prefix('[') {
        let close = after_bracket
            .find(']')
            .ok_or_else(|| ssrf_err("unterminated IPv6 host"))?;
        let host = &after_bracket[..close];
        let remainder = &after_bracket[close + 1..];
        let port = if remainder.is_empty() {
            None
        } else if let Some(p) = remainder.strip_prefix(':') {
            Some(p.parse::<u16>().map_err(|_| ssrf_err("invalid port"))?)
        } else {
            return Err(ssrf_err("garbage after IPv6 host"));
        };
        (host.to_string(), port, format!("[{host}]"))
    } else {
        // Unbracketed colons mean a bare IPv6 literal or a malformed
        // authority; both are refused rather than reinterpreted.
        let mut parts = host_port.split(':');
        let host = parts.next().unwrap_or_default();
        let port = match (parts.next(), parts.next()) {
            (None, None) => None,
            (Some(p), None) => Some(p.parse::<u16>().map_err(|_| ssrf_err("invalid port"))?),
            _ => return Err(ssrf_err("malformed host:port")),
        };
        (host.to_string(), port, host.to_string())
    };
    if host.is_empty() || host.contains('%') {
        // '%' means a percent-encoded host or an IPv6 zone id; neither is a
        // public image host, and both are parser-differential bait.
        return Err(ssrf_err("empty or percent-encoded host"));
    }
    let host_lower = host.trim_end_matches('.').to_ascii_lowercase();
    if host_lower.is_empty() {
        return Err(ssrf_err("empty host"));
    }
    if host_lower == "localhost"
        || host_lower.ends_with(".localhost")
        || host_lower.ends_with(".local")
    {
        return Err(ssrf_err(&format!("host '{host_lower}' is a local name")));
    }
    let default_port = if scheme == "https" { 443 } else { 80 };
    if let Ok(ip) = host_lower.parse::<std::net::IpAddr>() {
        if !is_public_ip(ip) {
            return Err(ssrf_err(&format!(
                "host '{host_lower}' is not a public address"
            )));
        }
    } else {
        if is_ambiguous_numeric_host(&host_lower) {
            return Err(ssrf_err(&format!(
                "host '{host_lower}' is an ambiguous numeric address"
            )));
        }
        if !host_lower.contains('.') {
            // Single-label names resolve through search domains / mDNS /
            // NetBIOS - intranet by definition, never a public image host.
            return Err(ssrf_err(&format!(
                "host '{host_lower}' is not a public name"
            )));
        }
        // Every DNS answer must be public: a name with one public and one
        // private A record is a coin flip the attacker gets to weight.
        use std::net::ToSocketAddrs;
        let addrs: Vec<std::net::SocketAddr> = (host_lower.as_str(), port.unwrap_or(default_port))
            .to_socket_addrs()
            .map_err(|e| ssrf_err(&format!("host '{host_lower}' does not resolve: {e}")))?
            .collect();
        if addrs.is_empty() {
            return Err(ssrf_err(&format!("host '{host_lower}' does not resolve")));
        }
        if let Some(bad) = addrs.iter().find(|a| !is_public_ip(a.ip())) {
            return Err(ssrf_err(&format!(
                "host '{host_lower}' resolves to non-public address {}",
                bad.ip()
            )));
        }
    }
    // Path for redirect resolution: the tail up to '?' or '#', default "/".
    let path = if tail.starts_with('/') {
        let end = tail.find(['?', '#']).unwrap_or(tail.len());
        tail[..end].to_string()
    } else {
        "/".to_string()
    };
    Ok(ParsedUrl {
        scheme,
        host_display,
        port,
        path,
    })
}

/// Resolve a redirect `Location` against the URL that produced it. The
/// result is NOT trusted - the caller re-runs the full fence on it - this
/// only turns relative references into absolute URLs to fence.
fn resolve_redirect(base: &ParsedUrl, location: &str) -> Result<String> {
    let location = location.trim();
    if location.is_empty() || location.starts_with('#') {
        return Err(ssrf_err("redirect with an empty or fragment-only Location"));
    }
    let lower = location.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Ok(location.to_string());
    }
    if let Some(rest) = location.strip_prefix("//") {
        return Ok(format!("{}://{}", base.scheme, rest));
    }
    if location.starts_with('/') {
        return Ok(format!("{}{}", base.origin(), location));
    }
    if location.starts_with('?') {
        return Ok(format!("{}{}{}", base.origin(), base.path, location));
    }
    // Relative reference: merge into the directory of the current path.
    // Dot segments are left in place - the host is unchanged, so they cannot
    // move the request to a different machine, and the server resolves them.
    let dir_end = base.path.rfind('/').map(|i| i + 1).unwrap_or(1);
    Ok(format!(
        "{}{}{}",
        base.origin(),
        &base.path[..dir_end],
        location
    ))
}

/// GET `url` through the SSRF fence and return at most `limit` bytes.
/// Redirects are followed manually so every hop is fenced; a dedicated
/// agent is built per call because the shared `MpClient.agent` must keep
/// its default redirect behaviour for the WeChat API.
fn fetch_public_bytes(url: &str, limit: usize, what: &str) -> Result<Vec<u8>> {
    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(60))
        .build();
    let mut current = url.trim().to_string();
    for hop in 0..=5 {
        let parsed = validate_public_url(&current)?;
        let resp = agent.get(&current).call().map_err(ureq_err)?;
        let status = resp.status();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if hop == 5 {
                return Err(Error::Upload(format!(
                    "{what}: too many redirects (over 5)"
                )));
            }
            let location = resp
                .header("Location")
                .ok_or_else(|| Error::Upload(format!("{what}: redirect without Location")))?
                .to_string();
            current = resolve_redirect(&parsed, &location)?;
            continue;
        }
        let mut buf = Vec::new();
        resp.into_reader()
            .take(limit as u64 + 1)
            .read_to_end(&mut buf)
            .map_err(|e| Error::Upload(format!("{what}: {e}")))?;
        if buf.len() > limit {
            // The old code truncated at the cap and uploaded the stump as if
            // it were the image. Over-limit is a failure, said out loud.
            return Err(Error::Upload(format!(
                "{what}: body exceeds the {limit}-byte limit"
            )));
        }
        return Ok(buf);
    }
    unreachable!("the redirect loop returns or errors within 6 hops")
}

fn ureq_err(e: ureq::Error) -> Error {
    // ureq renders status errors as "{full_url}: status code {code}", and the
    // full URL carries the AppSecret / access_token as query parameters.
    // Redact before the message can reach stdout, a --json payload or a toast
    // (PRD 5.6: secrets are never logged).
    Error::Upload(format!(
        "http: {}",
        wxwright_core::util::redact_secrets(&e.to_string())
    ))
}

fn mime_of_filename(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".bmp") {
        "image/bmp"
    } else {
        "application/octet-stream"
    }
}

/// Network reachability probe for `wxwright doctor` (no credentials needed).
/// Any HTTP response counts as reachable - the endpoint answers 4xx to
/// parameterless requests, which still proves the network path works.
pub fn probe_reachable() -> bool {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(8))
        .build();
    match agent.get(&format!("{}/cgi-bin/token", API_BASE)).call() {
        Ok(_) => true,
        Err(ureq::Error::Status(_, _)) => true,
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mp_disable_kill_switch_recognizes_explicit_truthy_values() {
        assert!(disable_requested("1"));
        assert!(disable_requested(" true "));
        assert!(disable_requested("TRUE"));
        assert!(!disable_requested("0"));
        assert!(!disable_requested(""));
        assert!(!disable_requested("yes"));
    }

    /// Redirect config_root() at a throwaway dir for the duration of one test.
    /// config_root() reads APPDATA on Windows but XDG_CONFIG_HOME / HOME on
    /// Unix - all three must be pointed at the sandbox or CI Linux/macOS
    /// resolves the real home dir (whose wxwright/ subdir does not exist).
    /// These are process-global: the lock keeps config tests serial.
    struct ConfigIsolation {
        _guard: std::sync::MutexGuard<'static, ()>,
        prev: Vec<(String, Option<std::ffi::OsString>)>,
        dir: std::path::PathBuf,
    }
    impl ConfigIsolation {
        fn new(tag: &str) -> Self {
            static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
            let guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let dir = std::env::temp_dir().join(format!(
                "wxwright-mp-test-{}-{}",
                tag,
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("wxwright")).unwrap();
            let mut prev: Vec<(String, Option<std::ffi::OsString>)> = Vec::new();
            for key in ["APPDATA", "XDG_CONFIG_HOME", "HOME"] {
                prev.push((key.to_string(), std::env::var_os(key)));
                std::env::set_var(key, &dir);
            }
            Self {
                _guard: guard,
                prev,
                dir,
            }
        }
    }
    impl Drop for ConfigIsolation {
        fn drop(&mut self) {
            for (key, val) in &self.prev {
                match val {
                    Some(v) => std::env::set_var(key, v),
                    None => std::env::remove_var(key),
                }
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn multi_account_bind_switch_remove_with_legacy_migration() {
        let _iso = ConfigIsolation::new("multi");
        // Legacy single-account config: appid + plain secret (no keyring touch).
        std::fs::write(
            config_path(),
            "[mp]\nappid = \"wxold1111\"\nsecret = \"s1\"\n",
        )
        .unwrap();

        // Migration on read: the old pair is one active account.
        let accs = list_accounts();
        assert_eq!(accs.len(), 1, "legacy config migrates to one account");
        assert_eq!(accs[0].appid, "wxold1111");
        assert!(accs[0].active, "the single legacy account is active");
        assert_eq!(
            load_credentials().unwrap().secret,
            "s1",
            "legacy plain secret resolves"
        );

        // Bind a second account (no-keyring fallback) - it becomes active.
        upsert_account(
            &Credentials {
                appid: "wxnew2222".into(),
                secret: "s2".into(),
            },
            "测试号",
            false,
        )
        .unwrap();
        let accs = list_accounts();
        assert_eq!(accs.len(), 2);
        let active = accs.iter().find(|a| a.active).unwrap();
        assert_eq!(active.appid, "wxnew2222");
        assert_eq!(active.label, "测试号");
        let creds = load_credentials().unwrap();
        assert_eq!(creds.appid, "wxnew2222");
        assert_eq!(creds.secret, "s2");

        // Switch back to the migrated legacy account.
        set_active_account("wxold1111").unwrap();
        assert_eq!(load_credentials().unwrap().appid, "wxold1111");

        // Re-binding with a new secret updates in place (no duplicate row).
        upsert_account(
            &Credentials {
                appid: "wxold1111".into(),
                secret: "s1b".into(),
            },
            "老号",
            false,
        )
        .unwrap();
        let accs = list_accounts();
        assert_eq!(accs.len(), 2, "upsert must not duplicate");
        assert_eq!(load_credentials().unwrap().secret, "s1b");
        let old = accs.iter().find(|a| a.appid == "wxold1111").unwrap();
        assert_eq!(old.label, "老号");

        // Remove the active one: the other account takes over.
        remove_account("wxold1111").unwrap();
        let accs = list_accounts();
        assert_eq!(accs.len(), 1);
        assert_eq!(accs[0].appid, "wxnew2222");
        assert!(accs[0].active);
        assert_eq!(load_credentials().unwrap().appid, "wxnew2222");

        // Removing the last account leaves nothing bound.
        remove_account("wxnew2222").unwrap();
        assert!(list_accounts().is_empty());
        assert!(load_credentials().is_none());

        // Switching to a non-existent account is a hard error, never a silent
        // fallthrough to some other account.
        assert!(set_active_account("wxghost").is_err());
    }

    #[test]
    fn other_config_sections_survive_account_writes() {
        let _iso = ConfigIsolation::new("preserve");
        std::fs::write(
            config_path(),
            "[mp]\nappid = \"wxkeep\"\nsecret = \"s\"\n\n[future]\nkey = \"v\"\n",
        )
        .unwrap();
        upsert_account(
            &Credentials {
                appid: "wxkeep".into(),
                secret: "s2".into(),
            },
            "",
            false,
        )
        .unwrap();
        let raw = std::fs::read_to_string(config_path()).unwrap();
        assert!(raw.contains("[future]"), "foreign sections survive: {raw}");
        assert!(raw.contains("key = \"v\""));
        assert!(raw.contains("[[mp.accounts]]"), "new format present: {raw}");
    }

    #[test]
    fn mask_hides_secret() {
        assert_eq!(mask("short"), "***");
        let m = mask("abcdefghij12345678");
        assert!(m.starts_with("abcd"));
        assert!(m.ends_with("5678"));
        assert!(m.contains("****"));
        assert!(!m.contains("abcdefghij12345678"));
    }

    #[test]
    fn mime_detection() {
        assert_eq!(mime_of_filename("a.PNG"), "image/png");
        assert_eq!(mime_of_filename("b.gif"), "image/gif");
        assert_eq!(mime_of_filename("c.weird"), "application/octet-stream");
    }

    #[test]
    fn multipart_body_shape() {
        // Replaces a test that only checked the boundary string was
        // alphanumeric - it never looked at the body at all.
        let boundary = "wxwright boundary 7d3a9c1f";
        let payload: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x00, 0xFF];
        let body = multipart_body(boundary, "shot.png", "image/png", payload);
        let text = String::from_utf8_lossy(&body);

        // Opens with the boundary, closes with the terminator.
        assert!(
            text.starts_with(&format!("--{}\r\n", boundary)),
            "must open with the boundary: {text:?}"
        );
        assert!(
            text.ends_with(&format!("\r\n--{}--\r\n", boundary)),
            "must close with the terminator: {text:?}"
        );
        // The part headers name the field WeChat expects and carry the MIME.
        assert!(text.contains("name=\"media\""), "got: {text:?}");
        assert!(text.contains("filename=\"shot.png\""), "got: {text:?}");
        assert!(text.contains("Content-Type: image/png"), "got: {text:?}");
        assert!(text.contains("\r\n\r\n"), "headers end with a blank line");
        // The payload must survive byte-for-byte, including non-UTF-8 bytes.
        let start = body
            .windows(payload.len())
            .position(|w| w == payload)
            .expect("the payload bytes must appear verbatim in the body");
        assert!(start > 0, "the payload must come after the headers");
        // A quote in the file name must not be able to close the header early.
        let evil = multipart_body(boundary, "a\"b.png", "image/png", payload);
        let evil_text = String::from_utf8_lossy(&evil);
        assert!(
            !evil_text.contains("filename=\"a\"b.png\""),
            "an embedded quote must be stripped: {evil_text:?}"
        );
    }

    #[test]
    fn token_expiry_codes_are_recognised() {
        for code in [40001, 40014, 42001] {
            assert!(
                is_token_expired(&serde_json::json!({ "errcode": code })),
                "errcode {code} must trigger a refresh"
            );
        }
        assert!(!is_token_expired(&serde_json::json!({ "errcode": 0 })));
        assert!(!is_token_expired(&serde_json::json!({ "errcode": 48001 })));
        assert!(!is_token_expired(&serde_json::json!({ "media_id": "x" })));
    }

    /// Raw-JSON endpoints must not hand an error body to the UI as data: the
    /// drafts tab read `.item || []` and turned a 40164 into "empty drafts".
    #[test]
    fn raw_json_errors_are_not_silent_success() {
        let blocked = serde_json::json!({
            "errcode": 40164,
            "errmsg": "invalid ip 203.0.113.9 ipv6 ::ffff:1, not in whitelist"
        });
        let err = ensure_ok(&blocked).expect_err("40164 must be an error");
        let msg = err.to_string();
        assert!(msg.contains("40164"), "code must survive: {msg}");
        assert!(msg.contains("invalid ip"), "reason must survive: {msg}");
        assert!(ensure_ok(&serde_json::json!({ "item": [], "total_count": 0 })).is_ok());
        assert!(ensure_ok(&serde_json::json!({ "errcode": 0 })).is_ok());
    }

    #[test]
    fn http_errors_never_leak_the_app_secret() {
        // Reproduce the exact string ureq produces for a status error, then
        // run it through the same redaction the client applies.
        let raw = format!(
            "https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=wx0000&secret={}: status code 401",
            "THE-ACTUAL-APP-SECRET"
        );
        let redacted = wxwright_core::util::redact_secrets(&raw);
        assert!(
            !redacted.contains("THE-ACTUAL-APP-SECRET"),
            "the AppSecret must never survive redaction: {redacted}"
        );
        assert!(redacted.contains("status code 401"), "keep the diagnosis");
    }

    #[test]
    fn config_path_is_inside_the_user_config_dir() {
        let p = config_path();
        assert!(p.to_string_lossy().contains("wxwright"));
        assert!(p.to_string_lossy().ends_with("config.toml"));
    }

    // SSRF fence tests use IP literals and pre-DNS rejections only: a test
    // that resolves a real hostname would hang or flake on offline CI, and
    // the DNS branch is a thin loop over is_public_ip, which is pinned
    // directly below.
    #[test]
    fn ssrf_fence_refuses_non_public_literals() {
        for url in [
            "http://127.0.0.1/admin",
            "http://127.1.2.3/",
            "https://10.0.0.1/img.png",
            "http://172.16.0.5/",
            "http://172.31.255.1/",
            "http://192.168.1.1/",
            "http://169.254.169.254/latest/meta-data/",
            "http://0.0.0.0/",
            "http://100.64.0.1/",
            "http://198.18.0.1/",
            "http://[::1]/",
            "http://[::]/",
            "http://[fe80::1]/",
            "http://[fd00::1]/",
            "http://[ff02::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://[::ffff:10.0.0.1]/",
            "http://localhost:8761/callback",
            "http://printer.local/img.png",
            "http://sub.localhost/",
            "http://intranet/img.png",
        ] {
            assert!(validate_public_url(url).is_err(), "must refuse {url}");
        }
    }

    #[test]
    fn ssrf_fence_refuses_parser_differentials() {
        for url in [
            // Userinfo decoration: the eye reads a public name, the
            // connection goes to loopback.
            "http://cdn.example.com@127.0.0.1/img.png",
            "https://user:pass@192.168.0.1/",
            // Ambiguous numeric spellings of 127.0.0.1.
            "http://2130706433/",
            "http://0x7f000001/",
            "http://0177.0.0.1/",
            "http://127.1/",
            // Scheme and shape abuse.
            "ftp://8.8.8.8/img.png",
            "file:///etc/passwd",
            "http://8.8.8.8\\@127.0.0.1/",
            "http://[::1",
            "http://8.8.8.8:notaport/",
            "http:///img.png",
        ] {
            assert!(validate_public_url(url).is_err(), "must refuse {url}");
        }
    }

    #[test]
    fn ssrf_fence_admits_public_literals() {
        for url in [
            "https://8.8.8.8/img.png",
            "http://1.1.1.1:8080/a/b.jpg?x=1",
            "https://[2606:4700:4700::1111]/img.png",
            "https://[::ffff:8.8.8.8]/img.png",
            // Userinfo in front of a genuinely public host is harmless.
            "https://user@8.8.4.4/img.png",
        ] {
            assert!(validate_public_url(url).is_ok(), "must admit {url}");
        }
    }

    #[test]
    fn public_ip_table() {
        use std::net::IpAddr;
        for (ip, public) in [
            ("8.8.8.8", true),
            ("192.0.1.1", true), // outside 192.0.0.0/24
            ("172.15.0.1", true),
            ("172.32.0.1", true),
            ("100.63.0.1", true),
            ("100.128.0.1", true),
            ("203.0.113.9", false), // TEST-NET-3
            ("198.51.100.9", false),
            ("192.0.2.9", false),
            ("240.0.0.1", false),
            ("255.255.255.255", false),
            ("2001:4860:4860::8888", true),
            ("2001:db8::1", false),
            ("64:ff9b::a9fe:a9fe", false), // NAT64 carrying 169.254.169.254
            ("64:ff9b::808:808", true),    // NAT64 carrying 8.8.8.8
            ("2002:7f00:1::1", false),     // 6to4 carrying 127.0.0.1
        ] {
            assert_eq!(is_public_ip(ip.parse::<IpAddr>().unwrap()), public, "{ip}");
        }
    }

    #[test]
    fn redirect_targets_resolve_against_the_current_url() {
        let base = validate_public_url("https://8.8.8.8/a/b/pic.png?x=1").unwrap();
        assert_eq!(
            resolve_redirect(&base, "other.png").unwrap(),
            "https://8.8.8.8/a/b/other.png"
        );
        assert_eq!(
            resolve_redirect(&base, "/root.png").unwrap(),
            "https://8.8.8.8/root.png"
        );
        assert_eq!(
            resolve_redirect(&base, "//1.1.1.1/x.png").unwrap(),
            "https://1.1.1.1/x.png"
        );
        assert_eq!(
            resolve_redirect(&base, "?y=2").unwrap(),
            "https://8.8.8.8/a/b/pic.png?y=2"
        );
        assert_eq!(
            resolve_redirect(&base, "http://127.0.0.1/evil").unwrap(),
            "http://127.0.0.1/evil",
            "resolution does not fence; the next hop's validate does"
        );
        assert!(
            validate_public_url(&resolve_redirect(&base, "http://127.0.0.1/evil").unwrap())
                .is_err(),
            "a redirect into loopback must die at the next hop"
        );
        assert!(resolve_redirect(&base, "").is_err());
        assert!(resolve_redirect(&base, "#frag").is_err());
    }
}
