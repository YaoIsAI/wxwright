//! Unified storage for `settings.json`.
//!
//! One file, several owners: AI providers (`providers`/`active`), the cloud
//! image model (`image_model`) and ComfyUI (`comfy`) all live side by side,
//! and future features will add keys of their own. Each owner used to read
//! the file, change its own keys and write the whole thing back with its own
//! code - and each copy had a different failure mode. Saving a provider
//! serialized only `AiSettings`, silently dropping `comfy`/`image_model`;
//! saving ComfyUI config fell back to `{}` on a parse error, silently
//! dropping every provider (including file-fallback API keys). A corrupt
//! file was therefore not an error but a delayed wipe: the next save, from
//! any owner, replaced it with just that owner's keys.
//!
//! This module is the single read/write path, with three rules:
//! 1. A file that exists but does not parse (or whose root is not an object)
//!    is an error, never an empty default. Callers may fall back to defaults
//!    for display, but a save refuses and leaves the original bytes in place
//!    so the user can repair or recover them by hand.
//! 2. Updates merge into the existing root object, so keys owned by other
//!    features (including ones this build does not know about) survive.
//! 3. Writes are atomic (temp file in the same directory, then rename) and
//!    private (`write_private`), serialized by a process-wide mutex so two
//!    owners saving at once cannot interleave read-modify-write cycles.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value};

/// Serializes every read-modify-write cycle in this process. Tauri commands
/// run on several threads (async commands via `spawn_blocking`), so without
/// this two saves could each merge into a stale snapshot and the later
/// rename would drop the earlier one's keys.
static SETTINGS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

/// Makes temp file names unique within the process; the pid in the name
/// covers two app instances sharing one config directory.
static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

fn lock_settings() -> std::sync::MutexGuard<'static, ()> {
    // Recover from poisoning instead of panicking, same policy as jobs.rs:
    // a thread that panicked mid-update may have left the file untouched or
    // fully renamed (the write is atomic), never half-written, so the lock
    // itself is still safe to take.
    SETTINGS_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

pub fn settings_path() -> PathBuf {
    wxwright_core::util::config_root().join("settings.json")
}

/// Load the whole settings root.
///
/// A missing file is a fresh install, not corruption, and loads as an empty
/// object. Anything else that prevents a faithful read - unreadable file,
/// invalid JSON, a root that is not an object - is an `Err` naming the
/// file, because silently treating it as empty is what used to turn one bad
/// byte into a full settings wipe on the next save.
pub fn load_root() -> Result<Value, String> {
    load_root_at(&settings_path())
}

fn load_root_at(path: &Path) -> Result<Value, String> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Value::Object(Map::new()));
        }
        Err(e) => {
            return Err(format!(
                "无法读取设置文件 {}：{}。原文件未做任何修改。",
                path.display(),
                e
            ));
        }
    };
    let value: Value = serde_json::from_str(&raw).map_err(|e| {
        format!(
            "设置文件 {} 已损坏（{}），为避免覆盖原有设置，已保留原文件且未做任何修改。请修复或删除该文件后重试。",
            path.display(),
            e
        )
    })?;
    if !value.is_object() {
        return Err(format!(
            "设置文件 {} 已损坏（根节点不是 JSON 对象），为避免覆盖原有设置，已保留原文件且未做任何修改。请修复或删除该文件后重试。",
            path.display()
        ));
    }
    Ok(value)
}

/// Merge a change into the settings root and persist it.
///
/// The closure receives the current root object and edits only the keys it
/// owns; every other key is written back untouched. Returning `Err` from
/// the closure aborts the update without writing, so a caller that discovers
/// the existing values are unusable (e.g. a `providers` field of the wrong
/// shape) can refuse instead of overwriting them with defaults.
///
/// The closure runs under the settings lock and must not call back into
/// this module (the lock is not reentrant).
pub fn update<F>(f: F) -> Result<(), String>
where
    F: FnOnce(&mut Map<String, Value>) -> Result<(), String>,
{
    update_at(&settings_path(), f)
}

fn update_at<F>(path: &Path, f: F) -> Result<(), String>
where
    F: FnOnce(&mut Map<String, Value>) -> Result<(), String>,
{
    let _guard = lock_settings();
    // Load first: on a corrupt file this errors before anything is written,
    // which is the whole point - the original bytes stay recoverable.
    let mut root = match load_root_at(path)? {
        Value::Object(map) => map,
        // load_root_at already rejects non-object roots; this arm exists so
        // the match stays total without an unwrap.
        _ => return Err("设置文件根节点不是 JSON 对象，已保留原文件。".into()),
    };
    f(&mut root)?;
    let body = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|e| format!("序列化设置失败：{}", e))?;

    let parent = path
        .parent()
        .ok_or_else(|| format!("设置文件路径 {} 没有父目录，无法保存。", path.display()))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("无法创建设置目录 {}：{}", parent.display(), e))?;

    // Write beside the target, then rename over it: a crash or power loss
    // mid-write leaves either the old file or the new one, never a torn
    // half. Same directory matters - rename across filesystems is a copy,
    // which is not atomic. On Windows, std::fs::rename replaces an existing
    // destination file.
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(".settings.json.tmp-{}-{}", std::process::id(), seq));
    let write_then_rename = || -> Result<(), String> {
        wxwright_core::util::write_private(&tmp, &body)
            .map_err(|e| format!("无法写入设置文件 {}：{}", path.display(), e))?;
        std::fs::rename(&tmp, path)
            .map_err(|e| format!("无法保存设置文件 {}：{}", path.display(), e))
    };
    if let Err(e) = write_then_rename() {
        // Best effort: do not leave temp files accumulating in the config
        // directory. The original settings file is untouched either way.
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Unique temp directory per test (pid + counter), so parallel tests in
    /// one process and stale leftovers from earlier runs cannot collide.
    fn temp_settings_path() -> PathBuf {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "wxwright-settings-test-{}-{}",
            std::process::id(),
            seq
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir.join("settings.json")
    }

    fn cleanup(path: &Path) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn owners_do_not_erase_each_other() {
        let path = temp_settings_path();
        update_at(&path, |root| {
            root.insert("providers".into(), json!([{ "id": "p1" }]));
            root.insert("active".into(), json!("p1"));
            Ok(())
        })
        .expect("write providers");
        update_at(&path, |root| {
            root.insert("comfy".into(), json!({ "url": "http://127.0.0.1:8188" }));
            root.insert("image_model".into(), json!("img-1"));
            Ok(())
        })
        .expect("write comfy");
        let root = load_root_at(&path).expect("reload");
        assert_eq!(root["providers"][0]["id"], "p1");
        assert_eq!(root["active"], "p1");
        assert_eq!(root["comfy"]["url"], "http://127.0.0.1:8188");
        assert_eq!(root["image_model"], "img-1");
        cleanup(&path);
    }

    #[test]
    fn corrupt_file_refuses_update_and_is_preserved() {
        let path = temp_settings_path();
        let original = "{ this is not json";
        std::fs::write(&path, original).expect("seed corrupt file");
        assert!(load_root_at(&path).is_err());
        let result = update_at(&path, |root| {
            root.insert("providers".into(), json!([]));
            Ok(())
        });
        assert!(result.is_err());
        // The refusal must be total: same bytes, no temp file left behind.
        assert_eq!(std::fs::read_to_string(&path).expect("reread"), original);
        let leftovers: Vec<_> = std::fs::read_dir(path.parent().expect("parent"))
            .expect("list temp dir")
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty());
        cleanup(&path);
    }

    #[test]
    fn unknown_keys_survive_updates() {
        let path = temp_settings_path();
        std::fs::write(
            &path,
            r#"{ "future_feature": { "enabled": true }, "providers": [] }"#,
        )
        .expect("seed file");
        update_at(&path, |root| {
            root.insert("comfy".into(), json!({ "model": "m.safetensors" }));
            Ok(())
        })
        .expect("update");
        let root = load_root_at(&path).expect("reload");
        assert_eq!(root["future_feature"]["enabled"], true);
        assert_eq!(root["comfy"]["model"], "m.safetensors");
        cleanup(&path);
    }

    #[test]
    fn non_object_root_refuses_update_and_is_preserved() {
        let path = temp_settings_path();
        std::fs::write(&path, "[1, 2, 3]").expect("seed file");
        assert!(load_root_at(&path).is_err());
        assert!(update_at(&path, |_| Ok(())).is_err());
        assert_eq!(std::fs::read_to_string(&path).expect("reread"), "[1, 2, 3]");
        cleanup(&path);
    }

    #[test]
    fn missing_file_loads_empty_and_update_creates_it() {
        let path = temp_settings_path();
        assert_eq!(load_root_at(&path).expect("load missing"), json!({}));
        update_at(&path, |root| {
            root.insert("image_model".into(), json!("img-1"));
            Ok(())
        })
        .expect("create via update");
        assert_eq!(load_root_at(&path).expect("reload")["image_model"], "img-1");
        cleanup(&path);
    }

    #[test]
    fn closure_error_aborts_without_writing() {
        let path = temp_settings_path();
        update_at(&path, |root| {
            root.insert("providers".into(), json!([{ "id": "p1" }]));
            Ok(())
        })
        .expect("seed via update");
        let before = std::fs::read_to_string(&path).expect("read before");
        let result = update_at(&path, |root| {
            root.insert("providers".into(), json!([]));
            Err("拒绝覆盖".to_string())
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(&path).expect("read after"), before);
        cleanup(&path);
    }
}
