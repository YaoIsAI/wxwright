//! Tauri commands: thin wrappers over the core pipeline.
//! Image handling in the GUI: preview/export inline local files as base64;
//! clipboard copy enforces the I-03 paste-safety rule.

use serde::Serialize;
use wxwright_core::img::ImageMode;
use wxwright_core::theme::{self, Theme};
use wxwright_core::{clipboard, pipeline, wrap_document, ConvertOptions};

// ------------------------------------------------------ file guards ---
//
// Every #[tauri::command] is reachable by any script running in the
// webview, so the generic file commands below are a trust boundary, not
// a convenience API: a single XSS in imported/AI content must not turn
// into arbitrary local file read/write. Each command therefore only
// accepts the file shapes the UI actually uses it for (extension
// allowlist + size cap). Extension checks use Path::extension, i.e. the
// final suffix only, so "x.md.exe" is an .exe and is rejected.

const MAX_TEXT_BYTES: u64 = 10 * 1024 * 1024;
const MAX_IMAGE_READ_BYTES: u64 = 32 * 1024 * 1024;
const MAX_IMAGE_WRITE_BYTES: usize = 64 * 1024 * 1024;
const TEXT_EXTS: &[&str] = &["md", "markdown", "txt"];
const IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp"];
const HTML_EXTS: &[&str] = &["html", "htm"];

fn guard_ext(path: &str, allowed: &[&str], what: &str) -> Result<(), String> {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default();
    if allowed.iter().any(|a| ext.eq_ignore_ascii_case(a)) {
        Ok(())
    } else {
        Err(format!(
            "已拒绝：{}只允许 {} 文件，收到「{}」",
            what,
            allowed.join(" / "),
            path
        ))
    }
}

fn guard_size_bytes(len: usize, max: usize, what: &str) -> Result<(), String> {
    if len <= max {
        Ok(())
    } else {
        Err(format!(
            "已拒绝：{}大小 {} 字节超过上限 {} MB",
            what,
            len,
            max / (1024 * 1024)
        ))
    }
}

/// Reject oversized base64 before decoding, so a hostile payload cannot
/// force a huge allocation just to be measured afterwards.
fn guard_base64_len(encoded_len: usize, max_decoded: usize, what: &str) -> Result<(), String> {
    // 4 base64 chars carry 3 bytes; allow one quad of padding slack.
    let max_encoded = (max_decoded / 3 + 1) * 4;
    if encoded_len <= max_encoded {
        Ok(())
    } else {
        Err(format!(
            "已拒绝：{}数据过大，解码后上限 {} MB",
            what,
            max_decoded / (1024 * 1024)
        ))
    }
}

/// Read side: extension allowlist plus an on-disk size cap. The metadata
/// call also refuses directories, which read would otherwise fail on
/// with a less clear error.
fn guard_readable(path: &str, allowed: &[&str], max: u64, what: &str) -> Result<(), String> {
    guard_ext(path, allowed, what)?;
    let meta = std::fs::metadata(path).map_err(|e| format!("read failed: {}", e))?;
    if !meta.is_file() {
        return Err(format!("已拒绝：{}的目标不是文件「{}」", what, path));
    }
    guard_size_bytes(meta.len() as usize, max as usize, what)
}

/// Write side: extension allowlist, and never write onto an existing
/// directory or other non-file (a symlink to a directory resolves here
/// too, since metadata follows links).
fn guard_writable(path: &str, allowed: &[&str], what: &str) -> Result<(), String> {
    guard_ext(path, allowed, what)?;
    if let Ok(meta) = std::fs::metadata(path) {
        if !meta.is_file() {
            return Err(format!("已拒绝：{}的目标不是文件「{}」", what, path));
        }
    }
    Ok(())
}

#[derive(Serialize)]
pub struct ThemeInfo {
    pub id: String,
    pub name: String,
    pub name_zh: String,
    pub description: String,
    pub description_zh: String,
}

#[tauri::command]
pub fn list_themes() -> Vec<ThemeInfo> {
    let mut all: Vec<ThemeInfo> = theme::builtin_themes()
        .unwrap_or_default()
        .into_iter()
        .map(|t| ThemeInfo {
            id: t.meta.id.clone(),
            name: t.meta.name.clone(),
            name_zh: t.meta.name_zh.clone(),
            description: t.meta.description.clone(),
            description_zh: t.meta.description_zh.clone(),
        })
        .collect();
    for t in theme::list_user_themes() {
        all.push(ThemeInfo {
            id: t.meta.id.clone(),
            name: t.meta.name.clone(),
            name_zh: t.meta.name_zh.clone(),
            description: t.meta.description.clone(),
            description_zh: t.meta.description_zh.clone(),
        });
    }
    all
}

pub(crate) fn load_theme_or_default(id: &str) -> Theme {
    theme::load_theme(id)
        .unwrap_or_else(|_| theme::load_builtin_theme("minimal").expect("builtin minimal"))
}

#[derive(Serialize)]
pub struct PreviewResult {
    pub html: String,
    pub stats: wxwright_core::ir::Stats,
    pub violations: Vec<wxwright_core::validator::Violation>,
    pub fixes: Vec<wxwright_core::normalizer::FixRecord>,
    pub image_warnings: Vec<String>,
}

#[tauri::command]
pub fn html_preview(html: String) -> Result<PreviewResult, String> {
    let norm = wxwright_core::normalizer::normalize_html(
        &html,
        wxwright_core::normalizer::NormalizeOptions::default(),
    )
    .map_err(|e| e.to_string())?;
    let violations = wxwright_core::validator::validate_html(&norm.html);
    Ok(PreviewResult {
        html: norm.html,
        stats: wxwright_core::ir::Stats::default(),
        fixes: norm.fixes,
        violations,
        image_warnings: Vec::new(),
    })
}

#[tauri::command]
pub fn convert_preview(markdown: String, theme_id: String) -> Result<PreviewResult, String> {
    let opts = ConvertOptions {
        theme: load_theme_or_default(&theme_id),
        image_mode: ImageMode::Inline,
        base_dir: None,
        transport: None,
    };
    let out = pipeline(&markdown, &opts).map_err(|e| e.to_string())?;
    Ok(PreviewResult {
        html: out.html,
        stats: out.stats,
        violations: out.violations,
        fixes: out.fixes,
        image_warnings: out
            .images
            .iter()
            .filter_map(|i| i.warning.clone())
            .collect(),
    })
}

#[derive(Serialize)]
pub struct CopyResult {
    pub copied: bool,
    pub html_flavor: bool,
    pub reason: Option<String>,
    pub blocking: Vec<wxwright_core::validator::Violation>,
    pub paste_hostile_images: Vec<String>,
}

#[tauri::command]
pub async fn copy_rich(markdown: String, theme_id: String) -> CopyResult {
    // Pipeline + clipboard round-trip; clipboard::copy_to_clipboard blocks on
    // the OS clipboard owner and must not run on the main thread.
    let join_err = |e: String| CopyResult {
        copied: false,
        html_flavor: false,
        reason: Some(format!("task join failed: {e}")),
        blocking: Vec::new(),
        paste_hostile_images: Vec::new(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let opts = ConvertOptions {
            theme: load_theme_or_default(&theme_id),
            image_mode: ImageMode::Keep,
            base_dir: None,
            transport: None,
        };
        let out = match pipeline(&markdown, &opts) {
            Ok(o) => o,
            Err(e) => {
                return CopyResult {
                    copied: false,
                    html_flavor: false,
                    reason: Some(e.to_string()),
                    blocking: Vec::new(),
                    paste_hostile_images: Vec::new(),
                }
            }
        };
        let blocking: Vec<_> = out.blocking_violations().into_iter().cloned().collect();
        if !blocking.is_empty() {
            return CopyResult {
                copied: false,
                html_flavor: false,
                reason: Some("blocking violations".into()),
                blocking,
                paste_hostile_images: Vec::new(),
            };
        }
        let paste_hostile: Vec<String> = out
            .images
            .iter()
            .filter(|i| i.paste_hostile())
            .map(|i| i.source.clone())
            .collect();
        if !paste_hostile.is_empty() {
            return CopyResult {
                copied: false,
                html_flavor: false,
                reason: Some("paste-hostile images".into()),
                blocking: Vec::new(),
                paste_hostile_images: paste_hostile,
            };
        }
        match clipboard::copy_to_clipboard(&out.html) {
            Ok(o) => CopyResult {
                copied: true,
                html_flavor: o.html_flavor,
                reason: None,
                blocking: Vec::new(),
                paste_hostile_images: Vec::new(),
            },
            Err(e) => CopyResult {
                copied: false,
                html_flavor: false,
                reason: Some(e.to_string()),
                blocking: Vec::new(),
                paste_hostile_images: Vec::new(),
            },
        }
    })
    .await
    .unwrap_or_else(|e| join_err(e.to_string()))
}

#[tauri::command]
pub async fn export_html(
    markdown: String,
    theme_id: String,
    path: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        guard_writable(&path, HTML_EXTS, "导出 HTML")?;
        let opts = ConvertOptions {
            theme: load_theme_or_default(&theme_id),
            image_mode: ImageMode::Inline,
            base_dir: None,
            transport: None,
        };
        // pipeline (not convert_markdown): the exported file gets opened in a
        // real browser, so it must pass the same normalize+validate chain as
        // every other write exit - convert_markdown skips normalizing and
        // could land event-handler markup on disk.
        let out = pipeline(&markdown, &opts).map_err(|e| e.to_string())?;
        let doc = wrap_document(&out.html, opts.theme.canvas());
        std::fs::write(&path, doc).map_err(|e| format!("write failed: {}", e))?;
        Ok(path)
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

#[tauri::command]
pub fn agent_card_markdown() -> String {
    wxwright_core::agentcard::card_markdown()
}

#[tauri::command]
pub fn copy_agent_card() -> Result<bool, String> {
    let card = wxwright_core::agentcard::card_markdown();
    wxwright_core::clipboard::copy_text(&card).map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn mcp_install(target: String) -> Result<wxwright_mcp::install::InstallOutcome, String> {
    wxwright_mcp::install::install(&target)
}

// ------------------------------------------------------ article library ---

use crate::articles::ArticleMeta;

#[tauri::command]
pub async fn list_articles() -> Vec<ArticleMeta> {
    // pollLibrary hits this every 4s; every call re-reads and re-parses the
    // whole library, so it must never run on the main thread.
    tauri::async_runtime::spawn_blocking(crate::articles::list_articles)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub fn library_dir() -> String {
    crate::articles::library_dir().to_string_lossy().to_string()
}

#[tauri::command]
pub async fn read_article(id: String) -> Result<crate::articles::Article, String> {
    tauri::async_runtime::spawn_blocking(move || crate::articles::read_article(&id))
        .await
        .map_err(|e| format!("task join failed: {e}"))?
}

#[tauri::command]
pub async fn save_article(
    id: Option<String>,
    title: String,
    theme: String,
    platform: Option<String>,
    format: Option<String>,
    markdown: String,
    draft_media_id: Option<String>,
) -> Result<ArticleMeta, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::articles::save_article(
            id,
            &title,
            &theme,
            platform.as_deref().unwrap_or("wechat"),
            format.as_deref().unwrap_or("markdown"),
            &markdown,
            draft_media_id.as_deref().unwrap_or(""),
        )
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

// ------------------------------------------------ platform export adapter --
/// Render the article for the active platform's primary copy action.
/// WeChat keeps its dedicated rich-text copy path; other platforms get
/// plain text / Markdown produced by the core export adapters.
#[tauri::command]
pub fn platform_export_text(
    platform: String,
    title: String,
    markdown: String,
) -> Result<String, String> {
    match wxwright_core::platform::export_kind(&platform) {
        wxwright_core::platform::ExportKind::RichTextDialect => {
            Err("wechat uses the dedicated rich-text copy".into())
        }
        wxwright_core::platform::ExportKind::Markdown => Ok(markdown),
        wxwright_core::platform::ExportKind::Caption => {
            let doc = wxwright_core::parser::parse_markdown(&markdown);
            Ok(wxwright_core::platform::render_caption(&doc, Some(&title)))
        }
    }
}

/// Per-platform preview model: WeChat keeps the dialect article; image-note
/// platforms get a note model (caption + resolved image list) rendered into
/// a feed-style shell by the frontend; Markdown-friendly hosts get plain
/// typographic HTML. This is the "same article, different channel shape" seam.
#[tauri::command]
pub fn platform_preview(
    platform: String,
    title: String,
    markdown: String,
    theme_id: String,
) -> Result<serde_json::Value, String> {
    match wxwright_core::platform::export_kind(&platform) {
        wxwright_core::platform::ExportKind::RichTextDialect => {
            Ok(serde_json::json!({ "mode": "article" }))
        }
        wxwright_core::platform::ExportKind::Markdown => {
            let doc = wxwright_core::parser::parse_markdown(&markdown);
            // resolve images through the same pipeline the dialect uses
            let opts = ConvertOptions {
                theme: load_theme_or_default(&theme_id),
                image_mode: ImageMode::Inline,
                base_dir: None,
                transport: None,
            };
            let out = pipeline(&markdown, &opts).map_err(|e| e.to_string())?;
            let resolved: Vec<String> = out.images.iter().map(|i| i.final_src.clone()).collect();
            Ok(serde_json::json!({
                "mode": "plain",
                "html": wxwright_core::platform::render_plain_html(&doc, &resolved),
            }))
        }
        wxwright_core::platform::ExportKind::Caption => {
            let opts = ConvertOptions {
                theme: load_theme_or_default(&theme_id),
                image_mode: ImageMode::Inline,
                base_dir: None,
                transport: None,
            };
            let out = pipeline(&markdown, &opts).map_err(|e| e.to_string())?;
            let images: Vec<String> = out
                .images
                .iter()
                .map(|i| i.final_src.clone())
                .filter(|s| !s.is_empty())
                .collect();
            let doc = wxwright_core::parser::parse_markdown(&markdown);
            let caption = wxwright_core::platform::render_caption(&doc, Some(&title));
            Ok(serde_json::json!({
                "mode": "note",
                "platform": platform,
                "title": title,
                "caption": caption,
                "images": images,
            }))
        }
    }
}

/// Platform-specific rule table (PRD §16). WeChat articles are validated by
/// the dialect engine; Xiaohongshu captions get their own limits here.
#[tauri::command]
pub fn platform_validate(
    platform: String,
    title: String,
    markdown: String,
    images: usize,
) -> Result<serde_json::Value, String> {
    match wxwright_core::platform::export_kind(&platform) {
        wxwright_core::platform::ExportKind::RichTextDialect => {
            Ok(serde_json::json!({ "mode": "dialect" }))
        }
        mode => {
            let doc = wxwright_core::parser::parse_markdown(&markdown);
            let cap = wxwright_core::platform::render_caption(&doc, Some(&title));
            let violations =
                wxwright_core::platform::validate_platform_caption(&platform, &title, &cap, images);
            let _ = mode;
            Ok(serde_json::json!({ "mode": "platform", "violations": violations }))
        }
    }
}

/// Same audit the one-click repair uses, exposed so the rule chip and the
/// 「校验」 button show the active platform's real verdict for every platform
/// (previously non-WeChat validation was a caption-only side path and the
/// panel fell back to the WeChat dialect result).
#[tauri::command]
pub async fn platform_audit(
    platform: String,
    title: String,
    markdown: String,
    format: String,
    theme_id: String,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let a = crate::fix::audit(&platform, &title, &markdown, &format, &theme_id)?;
        Ok::<serde_json::Value, String>(serde_json::json!({
            "platform": a.platform,
            "mode": a.mode,
            "caption": a.caption,
            "images": a.images,
            "violations": a.violations,
        }))
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

/// The platform's publishing brief (limits + editorial guidance), generated
/// from the same descriptor the validator reads. The assistant fetches this
/// on every send so its prompt follows the active platform.
#[tauri::command]
pub fn platform_agent_brief(platform: String, lang: String) -> String {
    wxwright_core::platform::agent_brief(&platform, &lang)
}

/// One-click repair for validation errors. Two model rounds max; the result
/// carries before/after violations so the UI can report exactly what changed.
#[tauri::command]
pub async fn ai_fix_article(
    platform: String,
    title: String,
    markdown: String,
    format: String,
    theme_id: String,
    lang: String,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let o = crate::fix::fix_article(&platform, &title, &markdown, &format, &theme_id, &lang)?;
        Ok::<serde_json::Value, String>(serde_json::json!({
            "changed": o.changed,
            "title": o.title,
            "content": o.content,
            "before": o.before,
            "after": o.after,
            "rounds": o.rounds,
        }))
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

#[tauri::command]
pub fn delete_article(id: String) -> Result<bool, String> {
    crate::articles::delete_article(&id)
}

// -------------------------------------------------------------- AI layer ---

#[tauri::command]
pub fn ai_settings() -> serde_json::Value {
    crate::ai::settings()
}

#[tauri::command]
pub fn ai_save_provider(provider: serde_json::Value) -> Result<serde_json::Value, String> {
    let p: crate::ai::Provider = serde_json::from_value(provider).map_err(|e| e.to_string())?;
    crate::ai::save_provider(p, "")
}

#[tauri::command]
pub fn ai_save_provider_with_key(
    provider: serde_json::Value,
    api_key: String,
) -> Result<serde_json::Value, String> {
    let p: crate::ai::Provider = serde_json::from_value(provider).map_err(|e| e.to_string())?;
    crate::ai::save_provider(p, &api_key)
}

#[tauri::command]
pub fn ai_delete_provider(id: String) -> Result<serde_json::Value, String> {
    crate::ai::delete_provider(&id)
}

#[tauri::command]
pub fn ai_set_active(id: String) -> Result<serde_json::Value, String> {
    crate::ai::set_active(&id)
}

#[tauri::command]
pub async fn ai_test(id: String) -> Result<String, String> {
    let id2 = id.clone();
    tauri::async_runtime::spawn_blocking(move || crate::ai::test_provider(&id2))
        .await
        .map_err(|e| format!("task join failed: {}", e))?
}

#[tauri::command]
pub async fn list_assets() -> Vec<crate::articles::AssetMeta> {
    tauri::async_runtime::spawn_blocking(crate::articles::list_assets)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn asset_data_uri(path: String) -> Result<String, String> {
    // Full image read + base64: large assets belong off the main thread.
    tauri::async_runtime::spawn_blocking(move || crate::articles::asset_data_uri(&path))
        .await
        .map_err(|e| format!("task join failed: {e}"))?
}

#[tauri::command]
pub async fn asset_thumb(path: String, size: Option<u32>) -> Result<String, String> {
    // Whole-image decode per grid cell; the asset grid fires one per image.
    tauri::async_runtime::spawn_blocking(move || {
        crate::articles::asset_thumb(&path, size.unwrap_or(320))
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

#[tauri::command]
pub fn delete_asset(path: String) -> Result<bool, String> {
    crate::articles::delete_asset(&path)
}

#[tauri::command]
pub async fn read_binary_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine as _;
        guard_readable(&path, IMAGE_EXTS, MAX_IMAGE_READ_BYTES, "读取图片附件")?;
        let bytes = std::fs::read(&path).map_err(|e| format!("read failed: {}", e))?;
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

#[tauri::command]
pub async fn extract_document_text(path: String) -> Result<crate::extract::ExtractedDoc, String> {
    // PDF/DOCX parsing is seconds-scale CPU work on real documents.
    tauri::async_runtime::spawn_blocking(move || crate::extract::extract(&path))
        .await
        .map_err(|e| format!("task join failed: {e}"))?
}

#[tauri::command]
pub async fn comfy_status() -> serde_json::Value {
    // probe() is a network call: keeping it off the main thread is the
    // difference between a momentary "offline" badge and a frozen UI.
    // The fast variant bounds an unreachable host to ~1s.
    tauri::async_runtime::spawn_blocking(crate::comfy::status_fast)
        .await
        .unwrap_or_else(
            |e| serde_json::json!({ "online": false, "error": format!("task join failed: {e}") }),
        )
}

#[tauri::command]
pub async fn comfy_list_models(url: String) -> Result<Vec<String>, String> {
    // /object_info can be a multi-MB payload on real installs: blocking IO.
    tauri::async_runtime::spawn_blocking(move || crate::comfy::list_models(&url))
        .await
        .map_err(|e| format!("task join failed: {e}"))?
}

// ------------------------------------------------------ wechat mp binding ---
#[tauri::command]
pub fn wx_bind_status() -> serde_json::Value {
    let accounts = wxwright_mp::list_accounts();
    let active = accounts.iter().find(|a| a.active);
    let display_name = |a: &wxwright_mp::AccountInfo| {
        if !a.nickname.is_empty() {
            a.nickname.clone()
        } else if !a.label.is_empty() {
            a.label.clone()
        } else {
            wxwright_mp::mask(&a.appid)
        }
    };
    serde_json::json!({
        "bound": !accounts.is_empty(),
        "appid": active.map(|a| wxwright_mp::mask(&a.appid)).unwrap_or_default(),
        "label": active.map(&display_name).unwrap_or_default(),
        "accounts": accounts
            .iter()
            .map(|a| serde_json::json!({
                // appid is an identifier, not a credential; it keys switching
                "appid": a.appid,
                "label": a.label,
                "nickname": a.nickname,
                "avatar": a.avatar,
                "name": display_name(a),
                "active": a.active,
            }))
            .collect::<Vec<_>>(),
    })
}

/// Fetch nickname + avatar from the account-info endpoint for every account
/// missing them (or one specific appid), and store them as display-only
/// enrichment. Best-effort: IP-whitelist / network failures come back in
/// `errors` and never break the binding.
#[tauri::command]
pub async fn wx_refresh_account_info(appid: Option<String>) -> Result<serde_json::Value, String> {
    use base64::Engine as _;
    tauri::async_runtime::spawn_blocking(move || {
        let targets: Vec<String> = match appid.as_deref() {
            Some(id) if !id.trim().is_empty() => vec![id.trim().to_string()],
            _ => wxwright_mp::list_accounts()
                .into_iter()
                .filter(|a| a.nickname.is_empty() || a.avatar.is_empty())
                .map(|a| a.appid)
                .collect(),
        };
        let mut updated = 0usize;
        let mut errors: Vec<String> = Vec::new();
        for id in targets {
            match (|| -> Result<(), String> {
                let creds = wxwright_mp::account_credentials(&id).map_err(|e| e.to_string())?;
                let client = wxwright_mp::MpClient::new(creds);
                let (nickname, head_img) =
                    client.account_basic_info().map_err(|e| e.to_string())?;
                let mut avatar = String::new();
                if !head_img.is_empty() {
                    let bytes = client
                        .fetch_url_bytes(&head_img)
                        .map_err(|e| e.to_string())?;
                    let mime = if head_img.contains(".png") {
                        "image/png"
                    } else {
                        "image/jpeg"
                    };
                    avatar = format!(
                        "data:{};base64,{}",
                        mime,
                        base64::engine::general_purpose::STANDARD.encode(&bytes)
                    );
                }
                wxwright_mp::set_account_display(&id, &nickname, &avatar)
                    .map_err(|e| e.to_string())?;
                Ok(())
            })() {
                Ok(()) => updated += 1,
                Err(e) => errors.push(format!("{}: {}", wxwright_mp::mask(&id), e)),
            }
        }
        Ok(serde_json::json!({
            "updated": updated,
            "errors": errors,
            "status": wx_bind_status(),
        }))
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

/// The drafts box as the GUI sees it: title / updated / media_id per item, so
/// a mistaken push can be cleaned up without leaving the app.
#[tauri::command]
pub async fn wx_draft_list(offset: u64, count: u64) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let creds = wxwright_mp::load_credentials()
            .ok_or("公众号未绑定：请先在 设置 → 公众号 API 完成绑定")?;
        let client = wxwright_mp::MpClient::new(creds);
        client.draft_list(offset, count).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

/// One draft WITH its body (news_item.content) - the drafts box "Edit" pull
/// fetches exactly the draft being opened, keeping the list light.
#[tauri::command]
pub async fn wx_draft_get(media_id: String) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let creds = wxwright_mp::load_credentials()
            .ok_or("公众号未绑定：请先在 设置 → 公众号 API 完成绑定")?;
        let client = wxwright_mp::MpClient::new(creds);
        client.draft_get(&media_id).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

#[tauri::command]
pub async fn wx_draft_delete(media_id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let creds = wxwright_mp::load_credentials()
            .ok_or("公众号未绑定：请先在 设置 → 公众号 API 完成绑定")?;
        let client = wxwright_mp::MpClient::new(creds);
        client.draft_delete(&media_id).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

/// Classify a WeChat API failure into something the UI can act on. The raw
/// message is kept for diagnostics, but the kind (and the IP extracted from
/// 40164) drives the banner and the self-service fix.
fn wx_problem(message: &str) -> serde_json::Value {
    let lower = message.to_ascii_lowercase();
    let kind = if message.contains("40164") || lower.contains("not in whitelist") {
        "ip_whitelist"
    } else if message.contains("40013") {
        "invalid_appid"
    } else if message.contains("40125") || message.contains("40001") {
        "invalid_secret"
    } else if message.contains("45009") {
        "quota"
    } else if lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("connect")
        || lower.contains("dns")
    {
        "network"
    } else {
        "unknown"
    };
    serde_json::json!({
        "kind": kind,
        "message": message,
        "ip": invalid_ip(message),
    })
}

fn invalid_ip(message: &str) -> Option<String> {
    let lower = message.to_ascii_lowercase();
    let start = lower.find("invalid ip ")? + "invalid ip ".len();
    let ip: String = message[start..]
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    (!ip.is_empty()).then_some(ip)
}

fn wx_bind_failure(kind: &str, message: &str) -> String {
    match kind {
        "invalid_appid" => "AppID 无效（微信返回 40013）。请核对公众号后台「设置与开发 → 基本配置」中的 AppID 后重试。".into(),
        "invalid_secret" => "AppSecret 无效或已重置（微信返回 40001/40125）。请到公众号后台重置 AppSecret，再重新绑定。".into(),
        "network" => format!("无法连接微信服务器，凭据未保存。请检查网络或代理后重试（原始信息：{message}）"),
        "quota" => format!("微信接口调用额度已用完，凭据未保存。请稍后重试（原始信息：{message}）"),
        _ => format!("微信校验失败，凭据未保存：{message}"),
    }
}

/// Bind (or update) a WeChat account, but only after the credentials have
/// actually produced an access token. A saved-but-invalid secret used to fail
/// later with a cryptic drafts error; an IP-whitelist block is a special case:
/// the credentials are valid, so the account is stored and returned with a
/// warning that carries the offending IP.
#[tauri::command]
pub async fn wx_bind(
    appid: String,
    secret: String,
    label: Option<String>,
) -> Result<serde_json::Value, String> {
    if appid.trim().is_empty() || secret.trim().is_empty() {
        return Err("AppID 和 AppSecret 不能为空".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let creds = wxwright_mp::Credentials {
            appid: appid.trim().to_string(),
            secret: secret.trim().to_string(),
        };
        let client = wxwright_mp::MpClient::new(creds.clone());
        let token = client.access_token(false);
        let info = if token.is_ok() {
            client.account_basic_info().ok()
        } else {
            None
        };
        let problem = match &token {
            Ok(_) => None,
            Err(e) => {
                let p = wx_problem(&e.to_string());
                if p["kind"].as_str() != Some("ip_whitelist") {
                    return Err(wx_bind_failure(
                        p["kind"].as_str().unwrap_or("unknown"),
                        &e.to_string(),
                    ));
                }
                Some(p)
            }
        };
        // keyring first; file fallback stays in %APPDATA% (outside any repo)
        wxwright_mp::upsert_account(&creds, label.as_deref().unwrap_or(""), true)
            .map_err(|e| e.to_string())?;
        let nickname = info.as_ref().map(|(n, _)| n.clone()).unwrap_or_default();
        if !nickname.is_empty() {
            let _ = wxwright_mp::set_account_display(&creds.appid, &nickname, "");
        }
        Ok(serde_json::json!({
            "bound": true,
            "ok": problem.is_none(),
            "appid": wxwright_mp::mask(&creds.appid),
            "nickname": nickname,
            "problem": problem,
        }))
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

/// Live health of the active account: token + account info. Unlike
/// `wx_bind_status` (local config only) this proves the current IP and secret
/// still work, and names the exact problem when they do not.
#[tauri::command]
pub async fn wx_check() -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(creds) = wxwright_mp::load_credentials() else {
            return Ok(serde_json::json!({
                "bound": false,
                "ok": false,
                "kind": "unbound",
                "message": "未绑定公众号",
            }));
        };
        let client = wxwright_mp::MpClient::new(creds.clone());
        match client.access_token(false) {
            Ok(_) => {
                let info = client.account_basic_info().ok();
                let nickname = info.as_ref().map(|(n, _)| n.clone()).unwrap_or_default();
                if !nickname.is_empty() {
                    let _ = wxwright_mp::set_account_display(&creds.appid, &nickname, "");
                }
                Ok(serde_json::json!({
                    "bound": true,
                    "ok": true,
                    "kind": "ok",
                    "appid": wxwright_mp::mask(&creds.appid),
                    "nickname": nickname,
                    "message": "接口连通，可读取草稿箱并推送草稿",
                }))
            }
            Err(e) => {
                let msg = e.to_string();
                let p = wx_problem(&msg);
                Ok(serde_json::json!({
                    "bound": true,
                    "ok": false,
                    "kind": p["kind"],
                    "appid": wxwright_mp::mask(&creds.appid),
                    "message": msg,
                    "ip": p["ip"],
                }))
            }
        }
    })
    .await
    .map_err(|e| format!("task join failed: {e}"))?
}

/// Point the active account at another already-bound appid; push / upload /
/// the drafts box all follow the active account via load_credentials().
#[tauri::command]
pub fn wx_account_switch(appid: String) -> Result<serde_json::Value, String> {
    wxwright_mp::set_active_account(&appid).map_err(|e| e.to_string())?;
    Ok(wx_bind_status())
}

/// Remove one account by appid, or every account when appid is omitted
/// (the settings pane removes per account; the full reset keeps CLI parity).
#[tauri::command]
pub fn wx_unbind(appid: Option<String>) -> Result<bool, String> {
    match appid {
        Some(id) if !id.trim().is_empty() => wxwright_mp::remove_account(id.trim())
            .map(|_| true)
            .map_err(|e| e.to_string()),
        _ => wxwright_mp::clear_credentials()
            .map(|_| true)
            .map_err(|e| e.to_string()),
    }
}

/// Push the current article to the MP draft box: dialect-render with the
/// article's theme, upload local images to mmbiz (Upload mode), gate on
/// blocking violations, then draft_add. The GUI's missing half of the
/// 「推送草稿」 promise - the same path `wxwright draft create` walks.
/// Push the current article to the MP draft box. `cover_image_path` is a
/// user-picked local image, used when the article has no inline image (the
/// MP drafts API requires a thumb_media_id cover); it gets uploaded to the
/// material library just like inline images.
#[tauri::command]
pub async fn wx_push_draft(
    title: String,
    markdown: String,
    theme_id: String,
    cover_image_path: Option<String>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let creds = wxwright_mp::load_credentials()
            .ok_or("公众号未绑定：请先在 设置 → 公众号 API 完成绑定")?;
        let client = wxwright_mp::MpClient::new(creds.clone());
        let (front, md) = wxwright_core::util::strip_frontmatter(&markdown);
        // Pull the byline and summary out of the frontmatter instead of sending
        // empty strings: the MP feed shows the digest under the title, and an
        // empty author drops the byline entirely.
        let fm = |keys: &[&str]| -> String {
            front
                .iter()
                .find(|(k, _)| keys.iter().any(|want| k.eq_ignore_ascii_case(want)))
                .map(|(_, v)| v.trim().to_string())
                .unwrap_or_default()
        };
        let author = fm(&["author"]);
        let digest: String = fm(&["digest", "summary", "description"])
            .chars()
            .take(120)
            .collect();
        // format: html frontmatter switches the source to direct HTML: the
        // compliance normalizer + validator are the whole chain (no template
        // render) - arbitrary HTML goes in, official-spec HTML goes to the
        // draft box. Local images in HTML mode still need manual upload.
        let is_html = front
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("format") && v.trim().eq_ignore_ascii_case("html"));
        let result = if is_html {
            let norm = wxwright_core::normalizer::normalize_html(
                &md,
                wxwright_core::normalizer::NormalizeOptions::default(),
            )
            .map_err(|e| e.to_string())?;
            let violations = wxwright_core::validator::validate_html(&norm.html);
            wxwright_core::PipelineOutput {
                html: norm.html,
                images: Vec::new(),
                stats: wxwright_core::ir::Stats::default(),
                links: Vec::new(),
                fixes: norm.fixes,
                violations,
            }
        } else {
            let mut opts = ConvertOptions::new(load_theme_or_default(&theme_id));
            opts.image_mode = ImageMode::Upload;
            opts.transport = Some(std::sync::Arc::new(wxwright_mp::MpClient::new(creds)));
            wxwright_core::pipeline(&md, &opts).map_err(|e| e.to_string())?
        };
        let blocks = result.blocking_violations();
        if !blocks.is_empty() {
            let list = blocks
                .iter()
                .map(|v| format!("{} {}", v.rule_id, v.message))
                .collect::<Vec<_>>()
                .join("; ");
            return Err(format!(
                "存在 {} 个阻断级违规，草稿未推送：{}",
                blocks.len(),
                list
            ));
        }
        if is_html {
            // I-03 for the direct-HTML entry: the img pipeline did not run.
            // One implementation in htmlutil (quote-aware) - hand-rolled
            // split("src=\"") scanners missed single-quoted data: URIs.
            let hostile = wxwright_core::htmlutil::paste_hostile_html_imgs(&result.html);
            if !hostile.is_empty() {
                return Err(format!(
                    "存在 {} 张图片无法在公众号正常显示（需为 mmbiz 或 https 直链），草稿未推送：{}",
                    hostile.len(),
                    hostile.join("; ")
                ));
            }
        }
        // I-03: the draft content must not carry base64 payloads, plain-http
        // hosts or images that failed to upload - the MP editor renders all
        // three as broken images. Previously only the CLI copy path enforced
        // this, so the GUI could push a draft that was guaranteed to look
        // broken to readers.
        let paste_hostile: Vec<String> = result
            .images
            .iter()
            .filter(|i| i.paste_hostile())
            .map(|i| i.source.clone())
            .collect();
        if !paste_hostile.is_empty() {
            return Err(format!(
                "存在 {} 张图片无法在公众号正常显示（需为 mmbiz 或微信可拉取的 https 直链），草稿未推送：{}。请检查网络后重试。",
                paste_hostile.len(),
                paste_hostile.join("; ")
            ));
        }
        let thumb = match result.images.iter().find_map(|i| i.media_id.clone()) {
            Some(t) => t,
            None => match cover_image_path.filter(|p| !p.trim().is_empty()) {
                Some(path) => {
                    let bytes = std::fs::read(&path)
                        .map_err(|e| format!("封面图读取失败: {e}"))?;
                    let filename = std::path::Path::new(&path)
                        .file_name()
                        .map(|f| f.to_string_lossy().to_string())
                        .unwrap_or_else(|| "cover.png".to_string());
                    client
                        .upload_material(bytes, &filename)
                        .map_err(|e| e.to_string())?
                        .0
                }
                None => {
                    // surface WHY the inline images have no media_id (IP
                    // whitelist is the classic one) instead of a dead end
                    let warnings = result
                        .images
                        .iter()
                        .filter_map(|i| i.warning.as_ref().cloned())
                        .collect::<Vec<_>>()
                        .join(" | ");
                    let hint = if warnings.contains("whitelist") || warnings.contains("40164") {
                        "。检测到 IP 白名单拦截：请到微信开发者平台（developers.weixin.qq.com）「我的业务 → 公众号/服务号 → 基础信息 → 开发密钥 → API IP 白名单」添加本机出口 IP 后重试（原公众平台「基本配置」已迁移至此）"
                    } else {
                        ""
                    };
                    return Err(format!(
                        "NO_COVER: 公众号草稿需要封面图——选择一张图片作为封面，或在文章中插入至少一张图片{}{}",
                        if warnings.is_empty() { "".to_string() } else { format!("（图片上传详情：{}）", warnings) },
                        hint
                    ));
                }
            },
        };
        let article = wxwright_mp::DraftArticle {
            title,
            author,
            digest,
            content_html: result.html.clone(),
            content_source_url: String::new(),
            thumb_media_id: thumb,
        };
        let media_id = client.draft_add(&article).map_err(|e| e.to_string())?;
        let warns = result.violations.iter().filter(|v| !v.is_block()).count();
        Ok(serde_json::json!({ "draft_media_id": media_id, "warnings": warns }))
    })
    .await
    .map_err(|e| format!("task join failed: {}", e))?
}

/// Replace a draft's content with a re-rendered article: the same render ->
/// gate -> upload chain as wx_push_draft, ending in draft_update instead of
/// draft_add. The thumb is kept when the re-render produces no media_id, so
/// updating a text-only edit does not demand a new cover.
#[tauri::command]
pub async fn wx_update_draft(
    media_id: String,
    title: String,
    markdown: String,
    theme_id: String,
    cover_image_path: Option<String>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let creds = wxwright_mp::load_credentials()
            .ok_or("公众号未绑定：请先在 设置 → 公众号 API 完成绑定")?;
        let client = wxwright_mp::MpClient::new(creds.clone());
        let (front, md) = wxwright_core::util::strip_frontmatter(&markdown);
        let fm = |keys: &[&str]| -> String {
            front
                .iter()
                .find(|(k, _)| keys.iter().any(|want| k.eq_ignore_ascii_case(want)))
                .map(|(_, v)| v.trim().to_string())
                .unwrap_or_default()
        };
        let author = fm(&["author"]);
        let digest: String = fm(&["digest", "summary", "description"])
            .chars()
            .take(120)
            .collect();
        // format: html frontmatter switches the source to direct HTML: the
        // compliance normalizer + validator are the whole chain (no template
        // render) - arbitrary HTML goes in, official-spec HTML goes to the
        // draft box. Local images in HTML mode still need manual upload.
        let is_html = front
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("format") && v.trim().eq_ignore_ascii_case("html"));
        let result = if is_html {
            let norm = wxwright_core::normalizer::normalize_html(
                &md,
                wxwright_core::normalizer::NormalizeOptions::default(),
            )
            .map_err(|e| e.to_string())?;
            let violations = wxwright_core::validator::validate_html(&norm.html);
            wxwright_core::PipelineOutput {
                html: norm.html,
                images: Vec::new(),
                stats: wxwright_core::ir::Stats::default(),
                links: Vec::new(),
                fixes: norm.fixes,
                violations,
            }
        } else {
            let mut opts = ConvertOptions::new(load_theme_or_default(&theme_id));
            opts.image_mode = ImageMode::Upload;
            opts.transport = Some(std::sync::Arc::new(wxwright_mp::MpClient::new(creds)));
            wxwright_core::pipeline(&md, &opts).map_err(|e| e.to_string())?
        };
        let blocks = result.blocking_violations();
        if !blocks.is_empty() {
            let list = blocks
                .iter()
                .map(|v| format!("{} {}", v.rule_id, v.message))
                .collect::<Vec<_>>()
                .join("; ");
            return Err(format!(
                "存在 {} 个阻断级违规，草稿未更新：{}",
                blocks.len(),
                list
            ));
        }
        if is_html {
            // I-03 for the direct-HTML entry: the img pipeline did not run.
            // One implementation in htmlutil (quote-aware) - hand-rolled
            // split("src=\"") scanners missed single-quoted data: URIs.
            let hostile = wxwright_core::htmlutil::paste_hostile_html_imgs(&result.html);
            if !hostile.is_empty() {
                return Err(format!(
                    "存在 {} 张图片无法在公众号正常显示（需为 mmbiz 或 https 直链），草稿未更新：{}",
                    hostile.len(),
                    hostile.join("; ")
                ));
            }
        }
        let paste_hostile: Vec<String> = result
            .images
            .iter()
            .filter(|i| i.paste_hostile())
            .map(|i| i.source.clone())
            .collect();
        if !paste_hostile.is_empty() {
            return Err(format!(
                "存在 {} 张图片无法在公众号正常显示（需为 mmbiz 或微信可拉取的 https 直链），草稿未更新：{}。",
                paste_hostile.len(),
                paste_hostile.join("; ")
            ));
        }
        let new_thumb = result.images.iter().find_map(|i| i.media_id.clone());
        let thumb = match new_thumb {
            Some(t) => Some(t),
            None => match cover_image_path.filter(|p| !p.trim().is_empty()) {
                Some(path) => {
                    let bytes = std::fs::read(&path).map_err(|e| format!("封面图读取失败: {e}"))?;
                    let filename = std::path::Path::new(&path)
                        .file_name()
                        .map(|f| f.to_string_lossy().to_string())
                        .unwrap_or_else(|| "cover.png".to_string());
                    Some(
                        client
                            .upload_material(bytes, &filename)
                            .map_err(|e| e.to_string())?
                            .0,
                    )
                }
                None => None,
            },
        };
        let thumb = match thumb {
            Some(t) => t,
            // No fresh media_id and no new cover: draft_update still needs a
            // thumb_media_id in its payload, and the current thumb is not
            // readable through the API - refuse with the reason instead of
            // silently clearing the cover.
            None => {
                return Err(
                    "NO_COVER: 更新后的文章没有可用的封面图。插入一张图片、或指定封面后重试（保留原封面需要公众号「获取草稿」接口，暂未开放给普通账号）"
                        .into(),
                )
            }
        };
        let article = wxwright_mp::DraftArticle {
            title,
            author,
            digest,
            content_html: result.html.clone(),
            content_source_url: String::new(),
            thumb_media_id: thumb,
        };
        client
            .draft_update(&media_id, 0, &article)
            .map_err(|e| e.to_string())?;
        let warns = result.violations.iter().filter(|v| !v.is_block()).count();
        Ok(serde_json::json!({ "draft_media_id": media_id, "warnings": warns }))
    })
    .await
    .map_err(|e| format!("task join failed: {}", e))?
}

// ---------------------------------------------------- AI generation jobs ---
#[tauri::command]
pub async fn ai_job_start(
    kind: String,
    params: serde_json::Value,
    app: tauri::AppHandle,
) -> Result<u64, String> {
    // registration is cheap but may fail fast (no provider): do it off-thread
    let k = kind.clone();
    tauri::async_runtime::spawn_blocking(move || crate::jobs::start_job(&k, params, app))
        .await
        .map_err(|e| format!("task join failed: {}", e))?
}

#[tauri::command]
pub fn ai_job_stop(id: u64) -> bool {
    crate::jobs::stop(id)
}

#[tauri::command]
pub fn list_platforms() -> serde_json::Value {
    serde_json::to_value(wxwright_core::platform::list_platforms()).unwrap_or(serde_json::json!([]))
}

#[tauri::command]
pub fn comfy_save_config(
    url: String,
    model: String,
    launch_path: Option<String>,
) -> Result<serde_json::Value, String> {
    crate::comfy::save_config(&url, &model, launch_path.as_deref().unwrap_or(""))
}

#[tauri::command]
pub async fn comfy_launch(launch_path: Option<String>) -> Result<serde_json::Value, String> {
    let lp = launch_path.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || crate::comfy::launch(&lp))
        .await
        .map_err(|e| format!("task join failed: {}", e))?
}

#[tauri::command]
pub fn ai_save_image_model(model: String) -> Result<(), String> {
    crate::ai::set_image_model(&model)
}

#[tauri::command]
pub fn write_file_base64(path: String, base64_data: String) -> Result<String, String> {
    use base64::Engine;
    guard_writable(&path, IMAGE_EXTS, "保存图片")?;
    guard_base64_len(base64_data.trim().len(), MAX_IMAGE_WRITE_BYTES, "保存图片")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.trim())
        .map_err(|e| format!("invalid base64: {}", e))?;
    guard_size_bytes(bytes.len(), MAX_IMAGE_WRITE_BYTES, "保存图片")?;
    std::fs::write(&path, bytes).map_err(|e| format!("write failed: {}", e))?;
    Ok(path)
}

#[tauri::command]
pub fn import_image_from_path(path: String) -> Result<String, String> {
    crate::articles::import_from_path(&std::path::PathBuf::from(&path))
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn import_image_bytes(filename: String, base64_data: String) -> Result<String, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_data.trim())
        .map_err(|e| format!("invalid base64: {}", e))?;
    crate::articles::import_from_bytes(&filename, &bytes).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn copy_text_plain(text: String) -> Result<(), String> {
    wxwright_core::clipboard::copy_text(&text).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ai_stop() {
    crate::ai::stop();
}

#[tauri::command]
pub async fn ai_chat(
    app: tauri::AppHandle,
    messages: serde_json::Value,
    temperature: Option<f64>,
    // Tool calling on by default. Read-only tools only (see
    // wxwright_mcp::ASSISTANT_TOOLS) - the assistant can check its own work,
    // but it cannot push to the user's 公众号 or touch the clipboard.
    enable_tools: Option<bool>,
) -> Result<(), String> {
    let temp = temperature.unwrap_or(0.7);
    let tools = enable_tools.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || crate::ai::chat(app, messages, temp, tools))
        .await
        .map_err(|e| format!("task join failed: {}", e))?
}

#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    guard_readable(&path, TEXT_EXTS, MAX_TEXT_BYTES, "导入文本")?;
    std::fs::read_to_string(&path).map_err(|e| format!("read failed: {}", e))
}

const SAMPLE: &str = r#"# wxwright 使用手册

一份 Markdown，写一次，全网发。wxwright 把公众号排版、多平台适配、AI 创作、图片生产全部收进一个桌面应用：左边写作，中间预览，右边就是你文章在真实手机上的样子。

## 一、三分钟上手

1. 左侧文章库点「新建文章」，或直接把 .md 文件拖进窗口。
2. 在中间编辑器写 Markdown，右侧真机预览实时刷新。
3. 点「校验」确认合规，点「复制富文本」，到公众号编辑器 Ctrl+V，排版零失真。

界面三栏：文章库、编辑器、真机预览（iPhone 15 Pro / Pixel 8 可切换，深浅色随你）。底部状态栏有字数统计、合规徽标，以及一只叫墨仔的猫——写作时它会陪你，记得摸摸它。

## 二、文章库

- 新建、导入（多选 .md）、搜索、重命名、删除都在侧栏完成。
- 文章头部 frontmatter 记录 title、theme、platform，切平台状态随文章保存。
- Ctrl+S 随时保存；底部「校验」按钮打开违规面板，每条违规都给出规则号与修法。

## 三、平台与渠道三件套

顶栏平台下拉可切换 7 个平台：微信公众号、小红书、知乎、Facebook、Instagram、X、LinkedIn。

切换的不只是预览外壳，而是「渠道三件套」整体联动：

- 预览形态：微信方言长文 / 小红书笔记详情 / 知乎文章页 / Facebook 卡片 / Instagram 帖子 / X 帖子 / LinkedIn 卡片，全部按真实产品的字号与配色 1:1 还原。
- 规则表：微信 R-1 至 R-4 官方规范、小红书 XHS 规则、知乎宽松模式，校验结果随平台切换。
- 导出物：「复制富文本」按钮按平台自动变形——微信出方言富文本，小红书出笔记文案，知乎出 Markdown 原文；小红书还支持一键导出 3:4 图组。

## 四、主题系统

内置三套主题：素黑、科技蓝、杂志。下拉即切，只影响微信公众号方言排版。

想要独特的？点主题旁的魔法棒，用一句话描述风格（例如「奶茶铺配色，奶咖色底，焦糖强调色」），AI 生成的新主题会自动通过公众号合规校验，CLI 也能复用。

## 五、AI 助手

顶栏「AI 助手」打开对话抽屉：

- 快捷指令：润色当前文章、续写、起 5 个标题、列提纲、生成头图文案。
- 附件能力：PDF / DOCX / HTML / 文本自动提取要点，图片走视觉模型。
- 对话里的「插入」「替换文章」「复制」按钮把生成结果直接落进正文。
- Enter 发送，Shift+Enter 换行；生成中按钮变成停止，随时中断。

AI 也能生成文章草稿：描述主题与结构，生成后一键替换正文，再人工润色，是效率最高的工作流。

## 六、四大工坊

- 海报工坊：HTML 生成 PNG，完全本地光栅化。头图 / 金句卡 / 图文卡三种模板，可用 AI 生成，可导出图组，产物自动进素材库。
- 尺寸工坊：任意图片适配平台标准尺寸（头图 2.35:1、方图、3:4 等），居中裁切或补白，支持 2x 导出。
- SVG 组件库：6 个公众号互动组件（点击闪烁、金句渐显等），参数可视化编辑，也可 AI 生成全新组件。插入时自动放在文末独立块并通过合规复检。
- AI 绘图：ComfyUI 本地出图（完全离线）与云端图像 API 双源，文生图与图生图都支持，产物直进素材库。

## 七、发布绑定（海外平台）

工具不提供云服务，海外平台发布使用你自己的开发者应用（BYO）：

- X 与 LinkedIn 已支持一键登录：填入自己应用的 Client ID（LinkedIn 另需 Secret），点「一键登录」，系统浏览器完成授权，令牌只存本机钥匙串。
- Facebook 与 Instagram 的凭据接口已就绪，登录流开放状态见引导页说明（Instagram 要求专业账户与公网图片地址）。
- 每个平台的逐步申请教程都在顶栏问号的「配置引导」里，含官方入口直达。

## 八、Agent 与自动化

- Agent 接入面板：一键把 MCP 配置写入 Claude Desktop、Cursor、VS Code、OpenCode；重启客户端即可看到 7 个 wxwright 工具（转换、校验、复制、主题、传图、草稿、列表）。
- Agent 接手卡：整段复制进任意 AI Agent 的系统提示，Agent 立刻接手。
- CLI 速查：`wxwright convert` 转换、`wxwright validate --strict` 校验（退出码 0/1/2）、`wxwright copy` 全链路到剪贴板、`wxwright doctor` 环境体检、`wxwright mcp serve` 手动启动 MCP。

## 九、设置与密钥安全

- AI Providers：支持 OpenAI / DeepSeek / 通义 / Kimi / 智谱等云服务，以及本地 Ollama 与 LM Studio；顶部厂商预设一键填充。
- 公众号 API 绑定：AppID 与 AppSecret 存入后可直接推送文章到公众号草稿箱。
- 所有密钥只进系统钥匙串（失败时回退本机用户目录），不进仓库、不进日志、不进导出文件。

## 十、常见问题

- 浏览器演示模式（无后端）里 AI 与文件功能提示不可用是预期行为，桌面端功能完整。
- 剪贴板粘贴要求图片为 mmbiz 或 https 直链；本地图片建议走引擎转换自动内联。
- 深色预览是近似效果，公众号深色模式的最终表现由微信自己的转换算法决定。
- 校验规则覆盖官方 R-1 至 R-4 全表：字体禁令、行高、固定宽度、渐变文字等都有违规样例与修复建议。

一句话总结：把排版交给 wxwright，你只管写。
"#;

#[tauri::command]
pub fn load_sample() -> String {
    SAMPLE.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_ext_accepts_allowlisted_case_insensitively() {
        assert!(guard_ext("a/b/article.md", TEXT_EXTS, "导入文本").is_ok());
        assert!(guard_ext("a/b/ARTICLE.MD", TEXT_EXTS, "导入文本").is_ok());
        assert!(guard_ext("note.Markdown", TEXT_EXTS, "导入文本").is_ok());
        assert!(guard_ext("note.txt", TEXT_EXTS, "导入文本").is_ok());
        assert!(guard_ext("img/photo.JPEG", IMAGE_EXTS, "保存图片").is_ok());
        assert!(guard_ext("out/page.HTML", HTML_EXTS, "导出 HTML").is_ok());
        assert!(guard_ext("out/page.htm", HTML_EXTS, "导出 HTML").is_ok());
    }

    #[test]
    fn guard_ext_rejects_other_extensions_and_none() {
        assert!(guard_ext("a/secret.toml", TEXT_EXTS, "导入文本").is_err());
        assert!(guard_ext("a/keys.json", TEXT_EXTS, "导入文本").is_err());
        assert!(guard_ext("a/photo.png", TEXT_EXTS, "导入文本").is_err());
        assert!(guard_ext("a/article.md", IMAGE_EXTS, "保存图片").is_err());
        assert!(guard_ext("a/run.exe", HTML_EXTS, "导出 HTML").is_err());
        assert!(guard_ext("a/noextension", TEXT_EXTS, "导入文本").is_err());
        assert!(guard_ext("a/trailingdot.", TEXT_EXTS, "导入文本").is_err());
        assert!(guard_ext(".md", TEXT_EXTS, "导入文本").is_err());
    }

    #[test]
    fn guard_ext_uses_final_suffix_only() {
        // Double extensions must not smuggle a payload past the allowlist:
        // Path::extension reports "exe" here, not "md".
        assert!(guard_ext("a/article.md.exe", TEXT_EXTS, "导入文本").is_err());
        assert!(guard_ext("a/poster.png.bat", IMAGE_EXTS, "保存图片").is_err());
        assert!(guard_ext("a/page.html.ps1", HTML_EXTS, "导出 HTML").is_err());
        // The mirror image is fine: the final suffix is what the OS and
        // downstream tools act on.
        assert!(guard_ext("a/archive.tar.md", TEXT_EXTS, "导入文本").is_ok());
    }

    #[test]
    fn guard_size_bytes_enforces_cap() {
        assert!(guard_size_bytes(0, 10, "导入文本").is_ok());
        assert!(guard_size_bytes(10, 10, "导入文本").is_ok());
        assert!(guard_size_bytes(11, 10, "导入文本").is_err());
        assert!(
            guard_size_bytes(MAX_IMAGE_WRITE_BYTES + 1, MAX_IMAGE_WRITE_BYTES, "保存图片").is_err()
        );
    }

    #[test]
    fn guard_base64_len_rejects_oversized_payload() {
        // 3 decoded bytes <-> 4 encoded chars.
        assert!(guard_base64_len(4, 3, "保存图片").is_ok());
        assert!(guard_base64_len(8, 3, "保存图片").is_ok());
        assert!(guard_base64_len(12, 3, "保存图片").is_err());
        let huge = (MAX_IMAGE_WRITE_BYTES / 3 + 2) * 4;
        assert!(guard_base64_len(huge, MAX_IMAGE_WRITE_BYTES, "保存图片").is_err());
    }

    #[test]
    fn guard_writable_rejects_existing_directory() {
        let dir = std::env::temp_dir().join("wxwright-guard-test.png");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.to_string_lossy().to_string();
        let result = guard_writable(&path, IMAGE_EXTS, "保存图片");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(result.is_err());
        // A not-yet-existing target with a good extension is writable.
        assert!(guard_writable("no/such/dir/poster.png", IMAGE_EXTS, "保存图片").is_ok());
    }

    #[test]
    fn guard_readable_rejects_missing_and_oversized() {
        assert!(guard_readable("no/such/file.md", TEXT_EXTS, MAX_TEXT_BYTES, "导入文本").is_err());
        let file = std::env::temp_dir().join("wxwright-guard-test.md");
        std::fs::write(&file, b"hello").expect("write temp file");
        let path = file.to_string_lossy().to_string();
        assert!(guard_readable(&path, TEXT_EXTS, MAX_TEXT_BYTES, "导入文本").is_ok());
        // Same file, cap below its size: rejected by the size leg.
        assert!(guard_readable(&path, TEXT_EXTS, 4, "导入文本").is_err());
        let _ = std::fs::remove_file(&file);
    }
}
