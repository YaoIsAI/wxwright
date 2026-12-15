//! Small shared utilities.

/// Query parameters whose values must never reach a log, an error message or
/// a status payload (PRD 5.6: access_token always masked).
const SECRET_KEYS: &[&str] = &[
    "secret",
    "appsecret",
    "access_token",
    "client_secret",
    "refresh_token",
    "session_key",
    "code",
    "code_verifier",
    "ticket",
];

/// Base directory for wxwright user state (settings.json, config.toml,
/// themes/, assets/). Mirrors `dirs::config_dir()` without pulling that
/// dependency into the engine: %APPDATA% on Windows, $XDG_CONFIG_HOME or
/// ~/.config elsewhere. Single definition shared by the CLI, the MP adapter
/// and the GUI, so `doctor` probes exactly the directory the app writes to.
pub fn config_root() -> std::path::PathBuf {
    #[cfg(windows)]
    let base = std::env::var_os("APPDATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("USERPROFILE")
                .map(|h| std::path::PathBuf::from(h).join("AppData").join("Roaming"))
                .unwrap_or_else(|| std::path::PathBuf::from("."))
        });
    #[cfg(not(windows))]
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("HOME")
                .map(|h| std::path::PathBuf::from(h).join(".config"))
                .unwrap_or_else(|| std::path::PathBuf::from("."))
        });
    base.join("wxwright")
}

/// Root of the managed article/asset library: `Documents/wxwright`
/// (`articles/` and `assets/` live under it). The GUI resolves this through
/// `dirs::document_dir().or_else(dirs::home_dir)`; core has no `dirs`
/// dependency, so this mirrors that semantic from the environment instead -
/// `%USERPROFILE%\Documents` on Windows, `$HOME/Documents` elsewhere, with
/// the current directory as the last resort, exactly like the GUI fallback.
///
/// Known limitation: when Windows redirects Documents into OneDrive, the
/// real folder is `%OneDrive%\Documents` and no environment variable names
/// the redirected Documents folder itself. `managed_library_roots` covers
/// the common OneDrive shapes; a Documents folder redirected somewhere
/// else entirely cannot be discovered from here.
pub fn managed_library_root() -> std::path::PathBuf {
    #[cfg(windows)]
    let home = std::env::var_os("USERPROFILE").map(std::path::PathBuf::from);
    #[cfg(not(windows))]
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    home.unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("Documents")
        .join("wxwright")
}

/// Every plausible managed-library root, primary first. The image fence
/// accepts a file under ANY of these: on a OneDrive-redirected Windows
/// machine the GUI writes assets under `%OneDrive%\Documents\wxwright`
/// while `managed_library_root` names `%USERPROFILE%\Documents\wxwright`,
/// and fencing to only one of them would reject the user's own library.
/// The extra candidates come from the process environment (set by the OS /
/// OneDrive client), never from document content, so a hostile article
/// cannot widen its own fence by naming a path.
#[cfg_attr(not(windows), allow(unused_mut))]
pub fn managed_library_roots() -> Vec<std::path::PathBuf> {
    let mut roots = vec![managed_library_root()];
    #[cfg(windows)]
    for key in ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"] {
        if let Some(dir) = std::env::var_os(key) {
            let candidate = std::path::PathBuf::from(dir)
                .join("Documents")
                .join("wxwright");
            if !roots.contains(&candidate) {
                roots.push(candidate);
            }
        }
    }
    roots
}

/// Replace the value of every credential-bearing query parameter with `***`.
///
/// Why this exists: `ureq`'s `Error::Status` Display renders as
/// `"{full_url}: status code {code}"`, so any 4xx/5xx on a WeChat API call
/// would otherwise print `...&secret=<AppSecret>` straight into CLI stdout,
/// JSON output and GUI toasts. Hand-written scanner - no regex on this path
/// (PRD 5.7-B keeps the engine regex-free).
///
/// A key only counts at a parameter boundary (start of string, or after
/// `?`/`&`/`;`/whitespace/quote) so that `errcode=` is never mistaken for
/// `code=`. Matching is ASCII-case-insensitive: `?SECRET=` leaks just as well
/// as `?secret=`.
pub fn redact_secrets(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev = '?';
    let mut rest = s;
    while !rest.is_empty() {
        let ch = match rest.chars().next() {
            Some(c) => c,
            None => break,
        };
        // `;` is a legal parameter separator (and shows up in cookie-shaped
        // strings), so it has to count as a boundary too.
        let at_boundary = matches!(
            prev,
            '?' | '&' | ';' | ' ' | '\t' | '\n' | '\r' | '"' | '\''
        );
        if at_boundary {
            if let Some(n) = match_secret_key(rest) {
                out.push_str(&rest[..n]); // keep the caller's own casing
                out.push_str("=***");
                let mut tail = &rest[n + 1..];
                while let Some(c) = tail.chars().next() {
                    if c == '&'
                        || c == ';'
                        || c.is_whitespace()
                        || c == '"'
                        || c == '\''
                        || c == ')'
                    {
                        break;
                    }
                    tail = &tail[c.len_utf8()..];
                }
                rest = tail;
                prev = '&';
                continue;
            }
        }
        out.push(ch);
        prev = ch;
        rest = &rest[ch.len_utf8()..];
    }
    out
}

/// Length of a credential parameter name at the head of `rest`, when it is
/// immediately followed by `=`. Case-insensitive; returns `None` otherwise.
fn match_secret_key(rest: &str) -> Option<usize> {
    let bytes = rest.as_bytes();
    SECRET_KEYS.iter().find_map(|k| {
        let n = k.len();
        if bytes.len() > n && bytes[..n].eq_ignore_ascii_case(k.as_bytes()) && bytes[n] == b'=' {
            Some(n)
        } else {
            None
        }
    })
}

/// Write a file that holds credentials with owner-only permissions on Unix
/// (0600). Windows inherits the per-user ACL of %APPDATA%, which already
/// restricts other local accounts; there is no portable equivalent of chmod
/// through std, so the difference is documented rather than faked.
pub fn write_private(path: &std::path::Path, contents: &str) -> std::io::Result<()> {
    std::fs::write(path, contents)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o600);
        std::fs::set_permissions(path, perms)?;
    }
    Ok(())
}

/// Mask a credential for display: four characters at each end, or `***` when
/// the value is too short to be partially revealed.
///
/// An empty input returns an empty string, so a caller can tell "no key
/// configured" apart from "a key is configured" - the GUI and the CLI used to
/// have two near-identical copies that disagreed on exactly this case.
pub fn mask_secret(s: &str) -> String {
    let n = s.chars().count();
    if n == 0 {
        return String::new();
    }
    if n <= 8 {
        return "***".into();
    }
    let head: String = s.chars().take(4).collect();
    let tail: String = s.chars().skip(n - 4).collect();
    format!("{}****{}", head, tail)
}

/// Truncate to `n` characters, appending an ellipsis when something was cut.
/// Character-based, so it never splits a multi-byte character.
pub fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        let t: String = s.chars().take(n).collect();
        format!("{}...", t)
    }
}

/// Proxy URL for outbound HTTP, from the conventional environment variables.
///
/// Why the engine exposes this at all: `ureq` (used by every host crate)
/// deliberately does not read the environment nor the Windows system proxy, so
/// on a machine behind a local proxy (Clash/Mihomo on 127.0.0.1:7897 and the
/// like) every call to a foreign endpoint failed with `os error 10060` while
/// `curl` - which does read `HTTPS_PROXY` - worked fine. The AI assistant and
/// cloud image generation were simply dead on such machines.
///
/// Returns the raw URL so core stays free of HTTP client types; each host
/// crate builds its own `ureq::Proxy` from it.
pub fn proxy_url_from_env() -> Option<String> {
    pick_proxy(
        std::env::var("HTTPS_PROXY").ok().as_deref(),
        std::env::var("https_proxy").ok().as_deref(),
        std::env::var("ALL_PROXY").ok().as_deref(),
        std::env::var("all_proxy").ok().as_deref(),
        std::env::var("HTTP_PROXY").ok().as_deref(),
        std::env::var("http_proxy").ok().as_deref(),
        std::env::var("NO_PROXY")
            .or_else(|_| std::env::var("no_proxy"))
            .ok()
            .as_deref(),
    )
}

/// The selection itself, over explicit values, so it is testable without
/// mutating process-global environment variables.
#[allow(clippy::too_many_arguments)]
fn pick_proxy(
    https: Option<&str>,
    https_lower: Option<&str>,
    all: Option<&str>,
    all_lower: Option<&str>,
    http: Option<&str>,
    http_lower: Option<&str>,
    no_proxy: Option<&str>,
) -> Option<String> {
    if let Some(no) = no_proxy {
        if no.split(',').any(|h| h.trim() == "*") {
            return None;
        }
    }
    [https, https_lower, all, all_lower, http, http_lower]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|v| !v.is_empty())
        .map(str::to_string)
}

/// Split text into lines, keeping line endings out of the returned strings.
pub fn split_lines(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in s.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        out.push(line.to_string());
    }
    if out.last().map(|l| l.is_empty()).unwrap_or(false) && out.len() > 1 {
        // Trailing newline produces one empty trailing line; drop it.
        out.pop();
    }
    out
}

/// Quick TCP reachability probe (used by `doctor` for local services like
/// ComfyUI on 127.0.0.1:8188). Any successful connect counts.
pub fn probe_tcp(host: &str, port: u16, timeout_ms: u64) -> bool {
    use std::net::{TcpStream, ToSocketAddrs};
    use std::time::Duration;
    if let Ok(addrs) = (host, port).to_socket_addrs() {
        for addr in addrs {
            if TcpStream::connect_timeout(&addr, Duration::from_millis(timeout_ms)).is_ok() {
                return true;
            }
        }
    }
    false
}

/// Strip YAML frontmatter from a Markdown document.
/// Returns (metadata pairs, body). Files without frontmatter pass through.
///
/// Strictness matters: a plain article that opens with a `---` horizontal
/// rule used to have everything up to the NEXT `---` silently swallowed as
/// fake frontmatter. The closing fence must sit alone on its line and the
/// header must parse at least one `key: value` pair, otherwise the document
/// is treated as having no frontmatter at all.
pub fn strip_frontmatter(md: &str) -> (Vec<(String, String)>, String) {
    // Windows-authored files carry CRLF; the old line detection only accepted
    // "\n", so every frontmatter block written by a Windows editor was
    // silently rendered as body text (platform/title/theme all ignored).
    let trimmed = md.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let Some(rest) = trimmed.strip_prefix("---") else {
        return (Vec::new(), md.to_string());
    };
    // The opening fence must be alone on its line too: "----" or "---text"
    // is just text.
    let after_open = if let Some(r) = rest.strip_prefix("\r\n") {
        r
    } else if let Some(r) = rest.strip_prefix('\n') {
        r
    } else if rest.is_empty() {
        ""
    } else {
        return (Vec::new(), md.to_string());
    };
    let mut header_end = after_open.len();
    let mut body_start = after_open.len();
    let mut found_close = false;
    let mut offset = 0usize;
    for line in after_open.split_inclusive('\n') {
        if line.trim_end_matches(['\r', '\n']).trim() == "---" {
            header_end = offset;
            body_start = offset + line.len();
            found_close = true;
            break;
        }
        offset += line.len();
    }
    if !found_close {
        return (Vec::new(), md.to_string());
    }
    let header = &after_open[..header_end];
    let mut pairs = Vec::new();
    for hl in header.lines() {
        let hl = hl.trim_end_matches('\r');
        if let Some((k, v)) = hl.split_once(':') {
            pairs.push((
                k.trim().to_string(),
                v.trim().trim_matches('"').trim_matches('\'').to_string(),
            ));
        }
    }
    // No keys means a pair of horizontal rules around prose, not frontmatter.
    if pairs.is_empty() {
        return (Vec::new(), md.to_string());
    }
    let body = after_open[body_start..]
        .trim_start_matches(['\r', '\n'])
        .to_string();
    (pairs, body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_frontmatter_roundtrip() {
        let (pairs, body) = strip_frontmatter("---\ntitle: \"你好\"\ntheme: minimal\n---\n\n# H\n");
        assert_eq!(pairs.iter().find(|(k, _)| k == "title").unwrap().1, "你好");
        assert_eq!(body.trim_start(), "# H\n");
        let (pairs2, body2) = strip_frontmatter("no frontmatter here");
        assert!(pairs2.is_empty());
        assert_eq!(body2, "no frontmatter here");
    }

    /// A plain article that OPENS with `---` (horizontal rule) and contains a
    /// second `---` further down used to lose everything in between: the
    /// scanner treated the two rules as frontmatter fences. The whole text
    /// must survive untouched.
    #[test]
    fn horizontal_rules_are_not_frontmatter() {
        let md = "---\n\n# 标题\n\n正文第一段。\n\n---\n\n正文第二段。\n";
        let (pairs, body) = strip_frontmatter(md);
        assert!(pairs.is_empty(), "no keys were present: {pairs:?}");
        assert_eq!(body, md, "the document must pass through whole");
    }

    /// The closing fence must sit alone on its line: "--- trailing" is text,
    /// not a fence, and must not end a frontmatter block.
    #[test]
    fn closing_fence_must_be_alone_on_its_line() {
        let md = "---\ntitle: x\n--- trailing\n\nbody here\n";
        let (pairs, body) = strip_frontmatter(md);
        assert!(pairs.is_empty(), "{pairs:?}");
        assert_eq!(body, md);
    }

    /// Degenerate frontmatter-only documents (closer is the last line, no
    /// trailing newline) must not panic and must not lose the pairs.
    #[test]
    fn frontmatter_only_document_has_empty_body() {
        let (pairs, body) = strip_frontmatter("---\ntitle: x\nplatform: wechat\n---");
        assert_eq!(
            pairs.iter().find(|(k, _)| k == "platform").unwrap().1,
            "wechat"
        );
        assert_eq!(body, "");
    }

    /// Windows-authored files use CRLF; frontmatter typed in Notepad/VS Code
    /// on Windows must not be rendered as body text.
    #[test]
    fn strip_frontmatter_accepts_crlf() {
        let md = "---\r\ntitle: 你好\r\ntheme: minimal\r\nplatform: xhs\r\n---\r\n\r\n# H\r\n";
        let (pairs, body) = strip_frontmatter(md);
        assert_eq!(pairs.iter().find(|(k, _)| k == "title").unwrap().1, "你好");
        assert_eq!(
            pairs.iter().find(|(k, _)| k == "platform").unwrap().1,
            "xhs"
        );
        assert_eq!(body, "# H\r\n");
    }

    #[test]
    fn probe_tcp_closed_port() {
        // Port 1 on localhost is practically never open.
        assert!(!super::probe_tcp("127.0.0.1", 1, 300));
    }

    #[test]
    fn split_lines_basic() {
        assert_eq!(super::split_lines("a\nb\r\nc"), vec!["a", "b", "c"]);
        assert_eq!(super::split_lines("a\n"), vec!["a"]);
        assert_eq!(super::split_lines(""), vec![""]);
    }

    #[test]
    fn redact_strips_wechat_secrets_from_ureq_style_messages() {
        // The exact shape ureq produces: "<full url>: status code <code>".
        let msg = "http: https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=wx1234567890&secret=SUPERSECRETVALUE: status code 401";
        let red = super::redact_secrets(msg);
        assert!(!red.contains("SUPERSECRETVALUE"), "got: {red}");
        assert!(red.contains("secret=***"), "got: {red}");
        assert!(red.contains("status code 401"), "keep the diagnosis: {red}");
        // appid is a public identifier (it is embedded in every article URL),
        // so it stays readable for debugging.
        assert!(red.contains("appid=wx1234567890"), "got: {red}");
    }

    #[test]
    fn redact_strips_access_token_and_oauth_material() {
        let msg = "https://api.weixin.qq.com/cgi-bin/draft/add?access_token=62_abcdefghijklmn";
        let red = super::redact_secrets(msg);
        assert!(!red.contains("62_abcdefghijklmn"), "got: {red}");
        assert!(red.contains("access_token=***"), "got: {red}");

        let oauth = "https://api.twitter.com/2/oauth2/token?code=AUTHCODE&code_verifier=VERIFIER123&client_id=abc";
        let red2 = super::redact_secrets(oauth);
        assert!(!red2.contains("AUTHCODE"), "got: {red2}");
        assert!(!red2.contains("VERIFIER123"), "got: {red2}");
        assert!(
            red2.contains("client_id=abc"),
            "client_id is public: {red2}"
        );
    }

    #[test]
    fn redact_does_not_mangle_errcode() {
        // "errcode" ends with "code" - a naive substring replace would corrupt it.
        let msg = "MP API error: errcode=40001 errmsg=invalid credential";
        assert_eq!(super::redact_secrets(msg), msg);
        let q = "https://x.y/cb?errcode=40001&state=abc";
        let red = super::redact_secrets(q);
        assert!(red.contains("errcode=40001"), "got: {red}");
        assert!(red.contains("state=abc"), "got: {red}");
    }

    #[test]
    fn redact_handles_multibyte_and_leaves_plain_text_alone() {
        assert_eq!(super::redact_secrets("普通错误信息"), "普通错误信息");
        let mixed = "上传失败: secret=密钥值&x=1";
        let red = super::redact_secrets(mixed);
        assert!(!red.contains("密钥值"), "got: {red}");
        assert!(red.contains("上传失败"), "got: {red}");
    }

    #[test]
    fn redact_covers_semicolon_separators_and_uppercase_keys() {
        // Both gaps were found by an independent verifier after the first fix
        // shipped: the boundary set only had `&`/`?` and matching was
        // case-sensitive, so these two shapes leaked in full.
        let semi = "?a=1;secret=LEAK;b=2";
        let red = super::redact_secrets(semi);
        assert!(
            !red.contains("LEAK"),
            "semicolon separator must redact: {red}"
        );
        assert!(red.contains("?a=1"), "unrelated params survive: {red}");

        for key in ["SECRET", "Secret", "ACCESS_TOKEN", "Client_Secret"] {
            let s = format!("?{key}=LEAKVALUE&ok=1");
            let red = super::redact_secrets(&s);
            assert!(
                !red.contains("LEAKVALUE"),
                "{key} must be redacted case-insensitively, got: {red}"
            );
        }
    }

    #[test]
    fn redact_still_ignores_substrings_of_other_names() {
        // Case-insensitive matching must not start eating unrelated names that
        // merely end with a secret key.
        for s in [
            "errcode=40001",
            "?errcode=40001&errmsg=bad",
            "?mysecret=not-a-credential",
            "secret_sauce=tasty",
        ] {
            assert_eq!(super::redact_secrets(s), s, "must not touch: {s}");
        }
    }

    #[test]
    fn mask_never_reveals_a_whole_secret() {
        assert_eq!(super::mask_secret(""), "", "empty stays empty, not ***");
        assert_eq!(super::mask_secret("short"), "***");
        assert_eq!(
            super::mask_secret("12345678"),
            "***",
            "8 chars is still short"
        );
        let m = super::mask_secret("sk-1234567890abcdefgh");
        assert!(m.starts_with("sk-1"), "got: {m}");
        assert!(m.ends_with("efgh"), "got: {m}");
        assert!(m.contains("****"), "got: {m}");
        assert!(
            !m.contains("sk-1234567890abcdefgh"),
            "the secret must not survive"
        );
    }

    #[test]
    fn truncate_is_character_based() {
        assert_eq!(super::truncate("abc", 5), "abc");
        assert_eq!(super::truncate("abcdefg", 3), "abc...");
        // Multi-byte input must not be split mid-character.
        assert_eq!(super::truncate("中文标题测试", 2), "中文...");
    }

    #[test]
    fn proxy_prefers_https_then_all_then_http() {
        let pick = |a, b, c, d, e, f, g| super::pick_proxy(a, b, c, d, e, f, g);
        // HTTPS_PROXY wins.
        assert_eq!(
            pick(
                Some("http://p1:1"),
                None,
                Some("http://p2:2"),
                None,
                None,
                None,
                None
            ),
            Some("http://p1:1".to_string())
        );
        // Falls through the chain in order.
        assert_eq!(
            pick(
                None,
                None,
                Some("socks5://p2:2"),
                None,
                Some("http://p3:3"),
                None,
                None
            ),
            Some("socks5://p2:2".to_string())
        );
        // Lowercase spellings are honoured too.
        assert_eq!(
            pick(None, None, None, None, None, Some("http://p6:6"), None),
            Some("http://p6:6".to_string())
        );
        // Nothing set.
        assert_eq!(pick(None, None, None, None, None, None, None), None);
        // Blank values do not count as configured.
        assert_eq!(pick(Some("  "), None, None, None, None, None, None), None);
        // Trailing whitespace is trimmed.
        assert_eq!(
            pick(Some(" http://p1:1 "), None, None, None, None, None, None),
            Some("http://p1:1".to_string())
        );
    }

    #[test]
    fn no_proxy_wildcard_disables_the_proxy() {
        let pick = |np: Option<&str>| {
            super::pick_proxy(Some("http://p1:1"), None, None, None, None, None, np)
        };
        assert_eq!(pick(Some("*")), None);
        assert_eq!(pick(Some(" * ")), None);
        assert_eq!(pick(Some("example.com,*")), None);
        // A concrete NO_PROXY list must not disable a foreign endpoint: the AI
        // hosts are never localhost, so the entry simply does not apply.
        assert_eq!(
            pick(Some("localhost,127.0.0.1,::1")),
            Some("http://p1:1".to_string())
        );
    }
}
