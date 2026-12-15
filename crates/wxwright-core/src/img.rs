//! Image pipeline (PRD 4.2): resolve every image to a paste-safe source.
//!
//! - local files: real pixel width via the image crate -> data-w / data-ratio
//!   (I-01), then inline base64 or upload to mmbiz depending on mode;
//! - http(s) URLs: kept as-is in degrade mode, uploaded in upload mode;
//! - outcomes and warnings are collected for the conversion report (I-03).

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine;

use crate::error::{Error, Result};

/// Transport abstraction: core never does network IO itself (PRD 3.1).
/// Implemented by wxwright-mp (fetch + material upload).
pub trait ImageTransport: Send + Sync {
    fn fetch(&self, url: &str) -> Result<Vec<u8>>;
    /// Returns (media_id, mmbiz_url).
    fn upload_material(&self, bytes: Vec<u8>, filename: &str) -> Result<(String, String)>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageMode {
    /// Local files become base64 data URIs (self-contained HTML export).
    Inline,
    /// Upload everything possible to mmbiz (requires credentials).
    Upload,
    /// Keep http(s) URLs; local files are inlined with a warning.
    Keep,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ImageOutcome {
    pub source: String,
    pub final_src: String,
    pub data_w: Option<u32>,
    pub data_ratio: Option<String>,
    pub media_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    /// True when the image ended up inlined as base64 (clipboard-unsafe).
    pub inlined: bool,
    /// True when the image is now a mmbiz.qpic.cn URL.
    pub mmbiz: bool,
}

impl ImageOutcome {
    /// True when this image cannot survive a paste into the MP editor or a
    /// draft push (PRD I-03): the payload must reference a mmbiz URL or an
    /// https URL WeChat can fetch. base64 payloads, plain-`http` hosts and
    /// images that failed to load all break after paste.
    ///
    /// One predicate shared by `wxwright copy`, the GUI copy button and the
    /// GUI draft push - previously each site filtered slightly differently and
    /// the draft path had no gate at all.
    pub fn paste_hostile(&self) -> bool {
        if self.mmbiz {
            return false;
        }
        if self.inlined || self.source.starts_with("data:") {
            return true;
        }
        if self.final_src.is_empty() {
            // Read/upload failed: the renderer emits a placeholder, which is
            // not something the reader should ever see in a published article.
            return true;
        }
        self.final_src.to_ascii_lowercase().starts_with("http://")
    }

    /// Paste hostility as a dry run should predict it. A dry run never uploads,
    /// so a readable local image is inlined here while the real run would paste
    /// a mmbiz URL; base64 input, unreadable files and `http://` keep the real
    /// verdict because an upload would not rescue them.
    pub fn dry_run_hostile(&self, uploads_enabled: bool) -> bool {
        let would_upload = uploads_enabled
            && self.inlined
            && !self.source.starts_with("data:")
            && !self.final_src.is_empty();
        !would_upload && self.paste_hostile()
    }
}

pub struct Resolved {
    pub src: String,
    pub data_w: Option<u32>,
    pub data_ratio: Option<String>,
    pub failed: bool,
}

pub struct ImgPipeline {
    mode: ImageMode,
    base_dir: Option<PathBuf>,
    transport: Option<Arc<dyn ImageTransport>>,
    outcomes: RefCell<Vec<ImageOutcome>>,
}

impl ImgPipeline {
    pub fn new(
        mode: ImageMode,
        base_dir: Option<PathBuf>,
        transport: Option<Arc<dyn ImageTransport>>,
    ) -> Self {
        ImgPipeline {
            mode,
            base_dir,
            transport,
            outcomes: RefCell::new(Vec::new()),
        }
    }

    pub fn outcomes(&self) -> Vec<ImageOutcome> {
        self.outcomes.borrow().clone()
    }

    /// Resolve one image source into a final src + dimension metadata.
    pub fn resolve(&self, src: &str) -> Resolved {
        let outcome = self.resolve_outcome(src);
        let failed = outcome
            .warning
            .as_ref()
            .map(|w| w.contains("unavailable") || w.contains("无法加载"))
            .unwrap_or(false)
            && outcome.final_src.is_empty();
        Resolved {
            src: if failed {
                String::new()
            } else {
                outcome.final_src.clone()
            },
            data_w: outcome.data_w,
            data_ratio: outcome.data_ratio,
            failed,
        }
    }

    fn record(&self, o: ImageOutcome) {
        self.outcomes.borrow_mut().push(o);
    }

    fn resolve_outcome(&self, src: &str) -> ImageOutcome {
        let mut o = ImageOutcome {
            source: src.to_string(),
            final_src: String::new(),
            data_w: None,
            data_ratio: None,
            media_id: None,
            warning: None,
            inlined: false,
            mmbiz: false,
        };

        if src.starts_with("data:") {
            match dims_from_data_uri(src) {
                Ok((w, h)) => {
                    o.data_w = Some(w);
                    o.data_ratio = Some(ratio(h, w));
                }
                Err(e) => o.warning = Some(e),
            }
            o.final_src = src.to_string();
            o.inlined = true;
            o.warning = Some(o.warning.clone().unwrap_or_else(|| {
                "base64 inline image: paste-hostile, upload to mmbiz for reliable rendering".into()
            }));
            self.record(o.clone());
            return o;
        }

        let lower = src.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            if self.mode == ImageMode::Upload {
                if let Some(t) = &self.transport {
                    match t
                        .fetch(src)
                        .and_then(|bytes| upload_bytes(t.as_ref(), bytes, src))
                    {
                        Ok((media_id, url)) => {
                            o.final_src = url.clone();
                            o.media_id = Some(media_id);
                            o.mmbiz = url.contains("mmbiz.qpic.cn");
                        }
                        Err(e) => {
                            o.final_src = src.to_string();
                            o.warning = Some(format!("upload failed, kept original URL: {}", e));
                        }
                    }
                } else {
                    o.final_src = src.to_string();
                    o.warning = Some(
                        "no credentials configured, kept original URL (hotlink may fail)".into(),
                    );
                }
            } else {
                o.final_src = src.to_string();
                o.warning = Some("external URL image: WeChat may block or expire it; upload to mmbiz for zero-distortion".into());
            }
            self.record(o.clone());
            return o;
        }

        // Local file (absolute or relative to the markdown file).
        let path = match &self.base_dir {
            Some(base) => base.join(src),
            None => PathBuf::from(src),
        };
        // Keep this a PathBuf. The old code round-tripped it through String to
        // "avoid the \\?\ prefix", which never stripped the prefix and did
        // substitute U+FFFD for a non-UTF-8 file name on Unix - making the file
        // unopenable.
        //
        // The fence: a document is untrusted input (an article can arrive
        // from an agent, a paste, or a shared file), so a local image path
        // may only read inside the article's own directory or the managed
        // library. Without this, `![x](/home/user/.ssh/id_ed25519)` - or a
        // `../` walk out of the article folder - was read, base64-inlined
        // into the export, or uploaded to the material library, and MCP
        // convert handed the whole HTML back to the caller.
        let mut roots: Vec<PathBuf> = Vec::new();
        if let Some(base) = &self.base_dir {
            roots.push(base.clone());
        }
        roots.extend(crate::util::managed_library_roots());
        match read_fenced_image(&path, &roots) {
            Ok((canonical, bytes, (w, h))) => {
                o.data_w = Some(w);
                o.data_ratio = Some(ratio(h, w));
                let mime = sniffed_mime(&bytes).unwrap_or_else(|| mime_of(&canonical));
                if self.mode == ImageMode::Upload {
                    if let Some(t) = &self.transport {
                        let fname = canonical
                            .file_name()
                            .map(|f| f.to_string_lossy().to_string())
                            .unwrap_or_else(|| "image.png".into());
                        let for_upload = bytes.clone();
                        match upload_bytes(t.as_ref(), for_upload, &fname) {
                            Ok((media_id, url)) => {
                                o.final_src = url;
                                o.media_id = Some(media_id);
                                o.mmbiz = true;
                            }
                            Err(e) => {
                                o.final_src = inline_data_uri(mime, bytes);
                                o.inlined = true;
                                o.warning =
                                    Some(format!("upload failed, inlined as base64: {}", e));
                            }
                        }
                    } else {
                        o.final_src = inline_data_uri(mime, bytes);
                        o.inlined = true;
                        o.warning = Some("no credentials: inlined as base64 (clipboard-unsafe, file export only)".into());
                    }
                } else {
                    o.final_src = inline_data_uri(mime, bytes);
                    o.inlined = true;
                }
            }
            Err(warning) => {
                // final_src stays empty and every rejection warning carries
                // "unavailable" + 无法加载, which is exactly what resolve()
                // keys its `failed` verdict on - the renderer emits a
                // placeholder instead of a leaked or broken payload.
                o.warning = Some(warning);
            }
        }
        self.record(o.clone());
        o
    }
}

fn upload_bytes(t: &dyn ImageTransport, bytes: Vec<u8>, name: &str) -> Result<(String, String)> {
    t.upload_material(bytes, name)
        .map_err(|e| Error::Upload(e.to_string()))
}

fn ratio(h: u32, w: u32) -> String {
    if w == 0 {
        return "1".into();
    }
    let r = h as f64 / w as f64;
    let s = format!("{:.4}", r);
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

fn mime_of(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

fn inline_data_uri(mime: &str, bytes: Vec<u8>) -> String {
    format!(
        "data:{};base64,{}",
        mime,
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

/// Largest local image the pipeline will read. Article images are a few MB;
/// anything past this is a mistake or an attempt to make the export (or the
/// material upload) carry a file that was never an image.
const MAX_LOCAL_IMAGE_BYTES: u64 = 32 * 1024 * 1024;

/// A fenced image that passed every check: canonical path, raw bytes and
/// sniffed pixel dimensions.
type FencedImage = (PathBuf, Vec<u8>, (u32, u32));

/// Read a local image only if it survives the fence. Returns the canonical
/// path, the bytes and the pixel dimensions; every rejection is a warning
/// string carrying "unavailable" + 无法加载 so `resolve()` marks the image
/// failed and no payload is emitted.
///
/// The checks, in order (cheapest and most decisive first):
/// 1. canonicalize - resolves `..`, symlinks and junctions, so the prefix
///    test below compares real locations, not spellings. A path that does
///    not exist fails here with the same message as before the fence.
/// 2. the canonical path must sit under one of `roots` (each canonicalized
///    the same way; a root that does not exist simply matches nothing).
/// 3. size cap from metadata, before a single byte is read.
/// 4. content must parse as a real raster image (`dims_from_bytes` sniffs
///    the magic bytes via the image crate). A text file renamed `.png` -
///    the classic exfiltration shape - is refused here even inside the
///    fence. SVG is refused too: it is XML text, not a raster the image
///    crate can verify, and inlining unverified markup is the hole this
///    fence exists to close.
fn read_fenced_image(path: &Path, roots: &[PathBuf]) -> std::result::Result<FencedImage, String> {
    let canonical = path
        .canonicalize()
        .map_err(|e| format!("image unavailable: {} ({})", path.display(), e))?;
    let inside = roots.iter().any(|root| {
        root.canonicalize()
            .map(|root| canonical.starts_with(&root))
            .unwrap_or(false)
    });
    if !inside {
        return Err(format!(
            "image unavailable: {} is outside the allowed image directories (article folder / managed library), refused / 图片路径在允许目录外，已拒绝，无法加载",
            path.display()
        ));
    }
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("image unavailable: {} ({})", path.display(), e))?;
    if !meta.is_file() {
        return Err(format!(
            "image unavailable: {} is not a file / 不是图片文件，无法加载",
            path.display()
        ));
    }
    if meta.len() > MAX_LOCAL_IMAGE_BYTES {
        return Err(format!(
            "image unavailable: {} is {} bytes, over the {}-byte local image limit / 图片超过大小上限，无法加载",
            path.display(),
            meta.len(),
            MAX_LOCAL_IMAGE_BYTES
        ));
    }
    let bytes = std::fs::read(&canonical)
        .map_err(|e| format!("image unavailable: {} ({})", path.display(), e))?;
    let dims = dims_from_bytes(&bytes).map_err(|_| {
        format!(
            "image unavailable: {} is not a valid image (content check failed) / 不是有效图片，无法加载",
            path.display()
        )
    })?;
    Ok((canonical, bytes, dims))
}

/// MIME type from magic bytes, so an extensionless or misnamed file still
/// inlines with a truthful `data:` type instead of the extension's claim.
fn sniffed_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) {
        Some("image/x-icon")
    } else {
        None
    }
}

pub fn dims_from_bytes(bytes: &[u8]) -> Result<(u32, u32)> {
    let cursor = std::io::Cursor::new(bytes);
    let reader = image::ImageReader::new(cursor)
        .with_guessed_format()
        .map_err(|e| Error::Image(e.to_string()))?;
    reader
        .into_dimensions()
        .map_err(|e| Error::Image(e.to_string()))
}

pub fn dims_from_path(path: &Path) -> Result<(u32, u32)> {
    let reader = image::ImageReader::open(path)
        .map_err(|e| Error::Image(e.to_string()))?
        .with_guessed_format()
        .map_err(|e| Error::Image(e.to_string()))?;
    reader
        .into_dimensions()
        .map_err(|e| Error::Image(e.to_string()))
}

fn dims_from_data_uri(src: &str) -> std::result::Result<(u32, u32), String> {
    let b64 = src
        .split(";base64,")
        .nth(1)
        .ok_or("data URI without base64 payload")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("invalid base64: {}", e))?;
    dims_from_bytes(&bytes).map_err(|e| e.to_string())
}

// ------------------------------------------------------------ platform fit ---

/// Per-platform target for article images. Rich-text platforms get a width
/// clamp only (the MP editor scales down by itself); image-note platforms
/// also get their primary cover shape as a centre-crop, so a 3:2 landscape
/// photograph lands on Xiaohongshu as a real 3:4 instead of a broken frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImageProfile {
    pub max_width: u32,
    /// (w, h) shape to centre-crop to; `None` keeps the source aspect.
    pub cover_aspect: Option<(u32, u32)>,
}

/// One image fitted to a profile.
#[derive(Debug, Clone, serde::Serialize)]
pub struct FitResult {
    /// The fitted image. When nothing had to change this is the untouched
    /// input buffer, so compliant images never pay a re-encode quality tax.
    #[serde(skip)]
    pub bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// True when the aspect changed (a centre-crop happened).
    pub cropped: bool,
    /// True when the width was clamped down.
    pub resized: bool,
}

/// Centre-crop to the profile's aspect (cover semantics) and clamp the width
/// to `max_width`, never upscaling. PNG stays PNG so transparency survives;
/// everything else re-encodes as JPEG q85. An image that already fits comes
/// back byte-for-byte untouched - compliant inputs pay no quality tax.
/// GIF returns an error rather than silently dropping animation frames; the
/// caller decides whether to pass the original through.
pub fn fit_to_profile(bytes: &[u8], profile: &ImageProfile) -> Result<FitResult> {
    let reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| Error::Image(e.to_string()))?;
    let src_format = reader.format();
    if src_format == Some(image::ImageFormat::Gif) {
        return Err(Error::Image(
            "gif cannot be fitted (animation would be lost); pass it through unfitted".into(),
        ));
    }
    let mut img = reader.decode().map_err(|e| Error::Image(e.to_string()))?;

    let (w, h) = (img.width(), img.height());
    let mut cropped = false;
    if let Some((aw, ah)) = profile.cover_aspect {
        let src_ratio = w as f64 / h as f64;
        let target = aw as f64 / ah as f64;
        if (src_ratio - target).abs() > 0.001 {
            cropped = true;
            if src_ratio > target {
                // Wider than the target: trim the left/right flanks.
                let nw = ((h as f64) * target).round().max(1.0) as u32;
                let x = (w - nw) / 2;
                img = img.crop_imm(x, 0, nw, h);
            } else {
                // Taller than the target: trim top/bottom.
                let nh = ((w as f64) / target).round().max(1.0) as u32;
                let y = (h - nh) / 2;
                img = img.crop_imm(0, y, w, nh);
            }
        }
    }
    let mut resized = false;
    let (w, h) = (img.width(), img.height());
    if w > profile.max_width {
        resized = true;
        let scale = profile.max_width as f64 / w as f64;
        let nh = ((h as f64) * scale).round().max(1.0) as u32;
        img = img.resize_exact(profile.max_width, nh, image::imageops::FilterType::Lanczos3);
    }
    let (w, h) = (img.width(), img.height());
    if !cropped && !resized {
        return Ok(FitResult {
            bytes: bytes.to_vec(),
            width: w,
            height: h,
            cropped,
            resized,
        });
    }
    if w == 0 || h == 0 {
        return Err(Error::Image("fitted image collapsed to zero size".into()));
    }

    let mut out = Vec::new();
    let write_err = |e: image::ImageError| Error::Image(e.to_string());
    if src_format == Some(image::ImageFormat::Png) {
        img.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .map_err(write_err)?;
    } else {
        let enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85);
        img.to_rgb8().write_with_encoder(enc).map_err(write_err)?;
    }
    Ok(FitResult {
        bytes: out,
        width: w,
        height: h,
        cropped,
        resized,
    })
}

#[cfg(test)]
mod fit_tests {
    use super::*;

    fn solid_png(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbaImage::from_fn(w, h, |x, _| {
            if x < 4 {
                image::Rgba([255, 0, 0, 255])
            } else {
                image::Rgba([0, 128, 255, 255])
            }
        });
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn landscape_is_cropped_to_the_target_shape() {
        // 1600x900 (16:9) -> 3:4 target: crop flanks to 607x900... the exact
        // crop keeps the full height and narrows the width; output must be
        // portrait with the target ratio.
        let bytes = solid_png(1600, 900);
        let p = ImageProfile {
            max_width: 1080,
            cover_aspect: Some((3, 4)),
        };
        let r = fit_to_profile(&bytes, &p).expect("fit ok");
        assert!(r.cropped && !r.resized, "crop only: {:?}", r);
        let ratio = r.width as f64 / r.height as f64;
        assert!(
            (ratio - 0.75).abs() < 0.01,
            "output must be 3:4, got {}x{}",
            r.width,
            r.height
        );
    }

    #[test]
    fn oversized_width_is_clamped_never_upscaled() {
        // 2000x1500 (4:3), target 1:1 max 1080: crop to 1500x1500, then
        // clamp to 1080x1080.
        let bytes = solid_png(2000, 1500);
        let p = ImageProfile {
            max_width: 1080,
            cover_aspect: Some((1, 1)),
        };
        let r = fit_to_profile(&bytes, &p).expect("fit ok");
        assert!(r.cropped && r.resized);
        assert_eq!((r.width, r.height), (1080, 1080));

        // Below the width clamp nothing is scaled (never upscale), but the
        // cover shape still applies: 800x600 crops to a centred 600x600.
        let small = solid_png(800, 600);
        let r2 = fit_to_profile(&small, &p).expect("fit ok");
        assert!(r2.cropped && !r2.resized);
        assert_eq!((r2.width, r2.height), (600, 600));
    }

    #[test]
    fn compliant_images_pass_through_byte_for_byte() {
        let bytes = solid_png(1080, 1440);
        let p = ImageProfile {
            max_width: 1080,
            cover_aspect: Some((3, 4)),
        };
        let r = fit_to_profile(&bytes, &p).expect("fit ok");
        assert!(!r.cropped && !r.resized);
        // The pass-through returns the original buffer unchanged, so a
        // compliant image never pays a re-encode quality tax.
        assert_eq!(r.bytes, bytes);
        assert_eq!(r.width, 1080);
        assert_eq!(r.height, 1440);
    }

    #[test]
    fn aspect_only_clamp_keeps_the_source_shape() {
        let bytes = solid_png(2000, 900);
        let p = ImageProfile {
            max_width: 1080,
            cover_aspect: None,
        };
        let r = fit_to_profile(&bytes, &p).expect("fit ok");
        assert!(!r.cropped && r.resized);
        assert_eq!((r.width, r.height), (1080, 486));
    }
}

#[cfg(test)]
mod gate_tests {
    use super::ImageOutcome;

    fn outcome(source: &str, final_src: &str, inlined: bool, mmbiz: bool) -> ImageOutcome {
        ImageOutcome {
            source: source.into(),
            final_src: final_src.into(),
            data_w: None,
            data_ratio: None,
            media_id: None,
            warning: None,
            inlined,
            mmbiz,
        }
    }

    /// A dry run must not disagree with the real copy about anything except the
    /// image a real run would have uploaded. Each other case is pinned both
    /// ways so a future "optimistic" prediction cannot hide a paste failure.
    #[test]
    fn dry_run_prediction_only_relaxes_uploadable_local_images() {
        let local = outcome("a.png", "data:image/png;base64,AAAA", true, false);
        assert!(local.paste_hostile());
        assert!(!local.dry_run_hostile(true), "with creds it would upload");
        assert!(
            local.dry_run_hostile(false),
            "without creds it stays inlined"
        );

        let b64_source = outcome(
            "data:image/png;base64,AAAA",
            "data:image/png;base64,AAAA",
            true,
            false,
        );
        assert!(
            b64_source.dry_run_hostile(true),
            "base64 input is never uploaded"
        );

        let missing = outcome("gone.png", "", false, false);
        assert!(
            missing.dry_run_hostile(true),
            "an unreadable image has no src"
        );

        let insecure = outcome("http://x/y.png", "http://x/y.png", false, false);
        assert!(
            insecure.dry_run_hostile(true),
            "http is not rescued by a prediction"
        );

        let https = outcome("https://x/y.png", "https://x/y.png", false, false);
        assert!(!https.dry_run_hostile(true));

        let uploaded = outcome("a.png", "https://mmbiz.qpic.cn/1", false, true);
        assert!(!uploaded.paste_hostile() && !uploaded.dry_run_hostile(false));
    }
}

#[cfg(test)]
mod fence_tests {
    use super::*;

    /// Throwaway directory tree: <root>/article/ is the fence root,
    /// <root>/outside.png sits next to it. Removed on drop.
    struct Sandbox {
        root: PathBuf,
        article: PathBuf,
    }
    impl Sandbox {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "wxwright-img-fence-{}-{}",
                tag,
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&root);
            let article = root.join("article");
            std::fs::create_dir_all(&article).unwrap();
            Sandbox { root, article }
        }
    }
    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn tiny_png() -> Vec<u8> {
        let img = image::RgbaImage::from_fn(2, 2, |_, _| image::Rgba([10, 20, 30, 255]));
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn image_inside_the_article_dir_resolves() {
        let sb = Sandbox::new("inside");
        std::fs::write(sb.article.join("pic.png"), tiny_png()).unwrap();
        let pipe = ImgPipeline::new(ImageMode::Inline, Some(sb.article.clone()), None);
        let r = pipe.resolve("pic.png");
        assert!(!r.failed, "a real image inside the fence must resolve");
        assert!(
            r.src.starts_with("data:image/png;base64,"),
            "inlined with the sniffed mime: {}",
            &r.src[..r.src.len().min(40)]
        );
        assert_eq!(r.data_w, Some(2));
    }

    #[test]
    fn dot_dot_escape_is_refused() {
        let sb = Sandbox::new("escape");
        // A perfectly valid image - just not inside the fence. Validity must
        // not rescue a path the document had no business naming.
        std::fs::write(sb.root.join("outside.png"), tiny_png()).unwrap();
        let pipe = ImgPipeline::new(ImageMode::Inline, Some(sb.article.clone()), None);
        let r = pipe.resolve("../outside.png");
        assert!(r.failed, "../ must not walk out of the article dir");
        assert!(r.src.is_empty(), "no payload may be emitted");
        let outcomes = pipe.outcomes();
        let warning = outcomes[0].warning.as_deref().unwrap_or_default();
        assert!(
            warning.contains("unavailable") && warning.contains("无法加载"),
            "rejection must trip resolve()'s failed verdict: {warning}"
        );
    }

    #[test]
    fn absolute_path_outside_the_roots_is_refused() {
        let sb = Sandbox::new("absolute");
        let outside = sb.root.join("outside.png");
        std::fs::write(&outside, tiny_png()).unwrap();
        // Roots are passed explicitly here: the pipeline also admits the
        // managed library, which a test cannot relocate - and must not need
        // to, since the temp tree is never inside it.
        let err = read_fenced_image(&outside, std::slice::from_ref(&sb.article))
            .expect_err("absolute path outside every root must be refused");
        assert!(err.contains("unavailable"), "got: {err}");

        let pipe = ImgPipeline::new(ImageMode::Inline, Some(sb.article.clone()), None);
        let r = pipe.resolve(&outside.to_string_lossy());
        assert!(r.failed && r.src.is_empty(), "pipeline must refuse it too");
    }

    #[test]
    fn non_image_content_is_refused_even_inside_the_fence() {
        let sb = Sandbox::new("fake");
        // The exfiltration shape: a text file wearing an image extension.
        std::fs::write(
            sb.article.join("fake.png"),
            b"this is not an image, it is a secret wearing a .png name",
        )
        .unwrap();
        let pipe = ImgPipeline::new(ImageMode::Inline, Some(sb.article.clone()), None);
        let r = pipe.resolve("fake.png");
        assert!(r.failed, "content check must refuse non-image bytes");
        assert!(r.src.is_empty());
        let outcomes = pipe.outcomes();
        let warning = outcomes[0].warning.as_deref().unwrap_or_default();
        assert!(warning.contains("not a valid image"), "got: {warning}");
    }

    #[test]
    fn oversized_local_image_is_refused_before_reading() {
        let sb = Sandbox::new("oversize");
        let big = sb.article.join("big.png");
        // Sparse file: metadata reports the size the cap keys on, without
        // the test writing 32MB of real bytes.
        let f = std::fs::File::create(&big).unwrap();
        f.set_len(MAX_LOCAL_IMAGE_BYTES + 1).unwrap();
        drop(f);
        let err = read_fenced_image(&big, std::slice::from_ref(&sb.article))
            .expect_err("over the cap must be refused");
        assert!(err.contains("unavailable"), "got: {err}");
    }

    #[test]
    fn missing_file_keeps_the_unavailable_verdict() {
        let sb = Sandbox::new("missing");
        let pipe = ImgPipeline::new(ImageMode::Inline, Some(sb.article.clone()), None);
        let r = pipe.resolve("gone.png");
        assert!(r.failed && r.src.is_empty());
    }
}
