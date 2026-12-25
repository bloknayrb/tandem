//! Removes what an earlier version's Cowork setup wrote into each workspace.
//!
//! Tandem v0.28.0 and earlier could register themselves as a plugin in every
//! Cowork workspace on Windows. That setup is gone (it supersedes ADR-055), but
//! an updated install can still hold the entries, auth token included. The
//! desktop uninstall scrub (`uninstall_scrub.rs`) is the only caller.
//!
//! Edits three Cowork registry JSON files inside each workspace's VM directory
//! with the lock-read-modify-write primitive from `cowork_atomic_json`. **It only
//! removes.** `tests/build/no-cowork-setup.test.ts` fails if a writer comes back.
//!
//! **Token handling:** never log file contents; the entry removed holds the token.

#![cfg(target_os = "windows")]

use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::cowork_atomic_json::{
    plugin_file_exists, sweep_orphaned_temps_in, with_locked_json, CoworkError, SweepOutcome,
    ORPHAN_MIN_AGE,
};
use crate::cowork_workspace_scan::{probe, Probe};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/// Plugin ID the old setup registered under.
const TANDEM_PLUGIN_ID: &str = "tandem";

/// Marketplace entry identifier: `<plugin-id>@<marketplace-id>`.
const TANDEM_ENABLED_KEY: &str = "tandem@tandem";

// ---------------------------------------------------------------------------
// Output types
// ---------------------------------------------------------------------------

/// Status of a single JSON file during an uninstall pass.
#[derive(Debug, Clone, PartialEq)]
pub enum WriteStatus {
    /// The Tandem entry was removed.
    Ok,
    /// No Tandem entry, so nothing to remove.
    NothingToRemove,
    /// File was locked and the lock timeout expired.
    Locked,
    /// The file's JSON structure did not match the expected schema.
    SchemaDrift,
    /// Write failed for a reason captured in the message.
    Failed(String),
}

/// Per-workspace result of an uninstall pass.
#[derive(Debug, Clone)]
pub struct WorkspaceWriteReport {
    /// The workspace ID component of the path (the vm dir's parent).
    pub workspace_id: String,
    /// Result for `installed_plugins.json`.
    pub installed_plugins: WriteStatus,
    /// Result for `known_marketplaces.json`.
    pub known_marketplaces: WriteStatus,
    /// Result for `cowork_settings.json`.
    pub cowork_settings: WriteStatus,
}

// ---------------------------------------------------------------------------
// Uninstall
// ---------------------------------------------------------------------------

/// Remove the Tandem plugin entry from all three Cowork registry files for a
/// single workspace VM directory.
///
/// Leaves all other plugin entries (context7, Anthropic's own) intact.
pub fn uninstall_tandem_plugin_from_workspace(
    ws_path: &Path,
) -> Result<WorkspaceWriteReport, CoworkError> {
    let workspace_id = parent_component(ws_path);

    // Write-time revalidation (#433): the path is checked again here, before
    // any file I/O, not only when the scan listed it.
    let ws_path = match crate::cowork_workspace_scan::revalidate_resolved_path(ws_path) {
        Ok(p) => p,
        Err(reason) => {
            log::warn!("[cowork-cleanup] write-time revalidation failed: {reason}");
            let failed = WriteStatus::Failed(format!("revalidation failed: {reason}"));
            return Ok(WorkspaceWriteReport {
                workspace_id,
                installed_plugins: failed.clone(),
                known_marketplaces: failed.clone(),
                cowork_settings: failed,
            });
        }
    };
    let ws_path = ws_path.as_path();

    let plugins_dir = ws_path.join("cowork_plugins");

    // `plugin_file_exists`, not `exists()`, which follows a link at the file
    // or at `cowork_plugins` (#2144). Absent is "nothing to remove"; a link is
    // refused and reported as `Failed`.
    let remove_from = |name: &str, remove: fn(&mut Value) -> Result<WriteStatus, CoworkError>| {
        let path = plugins_dir.join(name);
        match plugin_file_exists(&path) {
            Ok(false) => WriteStatus::NothingToRemove,
            Ok(true) => write_status_from(with_locked_json(&path, remove)),
            Err(e) => write_status_from(Err(e)),
        }
    };
    let installed_status = remove_from("installed_plugins.json", remove_installed_plugins);
    let known_status = remove_from("known_marketplaces.json", remove_known_marketplaces);
    let settings_status = remove_from("cowork_settings.json", remove_cowork_settings);

    Ok(WorkspaceWriteReport {
        workspace_id,
        installed_plugins: installed_status,
        known_marketplaces: known_status,
        cowork_settings: settings_status,
    })
}

/// Delete the temp files a Cowork write leaves when it dies between writing
/// and renaming, from one workspace's `cowork_plugins` (#2144).
///
/// Such a temp can hold the whole `installed_plugins.json`, auth token included.
/// See `cowork_atomic_json::sweep_orphaned_temps_in` for why it holds all three
/// registry locks. A workspace with no `cowork_plugins` (the scan admits
/// UUID-pair dirs without one) is `Ok`, with nothing done.
pub fn sweep_orphaned_temps(ws_path: &Path) -> Result<SweepOutcome, String> {
    let ws_path = crate::cowork_workspace_scan::revalidate_resolved_path(ws_path)?;
    let plugins_dir = ws_path.join("cowork_plugins");
    match probe(&plugins_dir) {
        Probe::Absent | Probe::Other => Ok(SweepOutcome::default()),
        _ => sweep_orphaned_temps_in(&plugins_dir, ORPHAN_MIN_AGE).map_err(|e| e.to_string()),
    }
}

// ---------------------------------------------------------------------------
// JSON mutation helpers — installed_plugins.json
// ---------------------------------------------------------------------------

/// Remove the Tandem entry from `installed_plugins.json`.
fn remove_installed_plugins(json: &mut Value) -> Result<WriteStatus, CoworkError> {
    let obj = json.as_object_mut().ok_or_else(|| CoworkError::SchemaDriftSuspected {
        file: PathBuf::from("installed_plugins.json"),
        detail: "expected top-level object".into(),
    })?;

    let mut removed = false;
    for key in ["mcpServers", "servers"] {
        if let Some(servers) = obj.get_mut(key).and_then(|v| v.as_object_mut()) {
            if servers.remove(TANDEM_PLUGIN_ID).is_some() {
                removed = true;
            }
        }
    }

    Ok(if removed {
        WriteStatus::Ok
    } else {
        WriteStatus::NothingToRemove
    })
}

// ---------------------------------------------------------------------------
// JSON mutation helpers — known_marketplaces.json
// ---------------------------------------------------------------------------

/// Remove the Tandem marketplace entry from `known_marketplaces.json`.
fn remove_known_marketplaces(json: &mut Value) -> Result<WriteStatus, CoworkError> {
    let removed = json
        .get_mut("marketplaces")
        .and_then(|m| m.as_object_mut())
        .and_then(|m| m.remove(TANDEM_PLUGIN_ID))
        .is_some();
    Ok(if removed { WriteStatus::Ok } else { WriteStatus::NothingToRemove })
}

// ---------------------------------------------------------------------------
// JSON mutation helpers — cowork_settings.json
// ---------------------------------------------------------------------------

/// Remove `tandem@tandem` from `enabledPlugins`.
fn remove_cowork_settings(json: &mut Value) -> Result<WriteStatus, CoworkError> {
    if let Some(arr) = json
        .get_mut("enabledPlugins")
        .and_then(|v| v.as_array_mut())
    {
        let before = arr.len();
        arr.retain(|v| v.as_str() != Some(TANDEM_ENABLED_KEY));
        return Ok(if arr.len() < before {
            WriteStatus::Ok
        } else {
            WriteStatus::NothingToRemove
        });
    }

    if let Some(map) = json
        .get_mut("enabledPlugins")
        .and_then(|v| v.as_object_mut())
    {
        let removed = map.remove(TANDEM_ENABLED_KEY).is_some();
        return Ok(if removed { WriteStatus::Ok } else { WriteStatus::NothingToRemove });
    }

    Ok(WriteStatus::NothingToRemove)
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

/// Convert a `CoworkError` to a `WriteStatus`.
fn write_status_from(result: Result<WriteStatus, CoworkError>) -> WriteStatus {
    match result {
        Ok(s) => s,
        Err(CoworkError::LockTimeout { .. }) => WriteStatus::Locked,
        Err(CoworkError::SchemaDriftSuspected { .. }) => WriteStatus::SchemaDrift,
        Err(e) => WriteStatus::Failed(e.to_string()),
    }
}

/// Extract the parent directory's leaf name (one level above `path`).
fn parent_component(path: &Path) -> String {
    path.parent()
        .and_then(Path::file_name)
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;
    use tempfile::TempDir;

    /// Acquire the process-wide env lock, create a temp workspace dir, and set
    /// the override.  Returns the guard, the TempDir (must stay alive), and the
    /// ws path.  The guard serializes all tests in this module AND
    /// `cowork_workspace_scan` tests against the shared `TANDEM_COWORK_ROOT_OVERRIDE`
    /// env var.
    fn temp_ws() -> (std::sync::MutexGuard<'static, ()>, TempDir, PathBuf) {
        let guard = crate::COWORK_ENV_LOCK.lock().unwrap();
        let dir = TempDir::new().unwrap();
        // Set the override so the scan accepts the temp root.
        std::env::set_var("TANDEM_COWORK_ROOT_OVERRIDE", dir.path().to_str().unwrap());
        let ws_path = dir.path().join("ws-abc").join("vm-123");
        fs::create_dir_all(&ws_path).unwrap();
        (guard, dir, ws_path)
    }

    #[test]
    fn test_uninstall_removes_only_tandem() {
        let (_guard, _dir, ws_path) = temp_ws();
        let plugins_dir = ws_path.join("cowork_plugins");
        fs::create_dir_all(&plugins_dir).unwrap();

        let existing = json!({
            "mcpServers": {
                "context7": { "type": "stdio", "command": "npx", "args": ["-y", "@upstash/context7-mcp"] },
                "tandem": { "type": "stdio", "command": "npx", "args": ["-y", "tandem-editor", "mcp-stdio"], "env": {} }
            }
        });
        fs::write(
            plugins_dir.join("installed_plugins.json"),
            serde_json::to_string_pretty(&existing).unwrap(),
        ).unwrap();
        fs::write(plugins_dir.join("known_marketplaces.json"), "{}").unwrap();
        fs::write(plugins_dir.join("cowork_settings.json"), "{}").unwrap();

        let report = uninstall_tandem_plugin_from_workspace(&ws_path).unwrap();
        std::env::remove_var("TANDEM_COWORK_ROOT_OVERRIDE");
        assert_eq!(report.installed_plugins, WriteStatus::Ok);

        let content = fs::read_to_string(plugins_dir.join("installed_plugins.json")).unwrap();
        let json: Value = serde_json::from_str(&content).unwrap();
        assert!(json["mcpServers"]["context7"].is_object(), "context7 was removed by uninstall");
        assert!(json["mcpServers"]["tandem"].is_null() || !json["mcpServers"]["tandem"].is_object(), "tandem not removed");
    }

    /// Every shape an earlier version's installer could write. The fallback
    /// `servers` key can hold the token.
    #[test]
    fn every_shape_the_old_setup_wrote_is_removed() {
        let mut fallback = json!({ "servers": { "tandem": { "env": {} }, "other": {} } });
        assert_eq!(remove_installed_plugins(&mut fallback).unwrap(), WriteStatus::Ok);
        assert_eq!(fallback, json!({ "servers": { "other": {} } }));

        let mut markets = json!({ "marketplaces": { "tandem": {}, "other": {} } });
        assert_eq!(remove_known_marketplaces(&mut markets).unwrap(), WriteStatus::Ok);
        assert_eq!(markets, json!({ "marketplaces": { "other": {} } }));

        let mut array = json!({ "enabledPlugins": ["tandem@tandem", "other@x"] });
        assert_eq!(remove_cowork_settings(&mut array).unwrap(), WriteStatus::Ok);
        assert_eq!(array, json!({ "enabledPlugins": ["other@x"] }));

        let mut map = json!({ "enabledPlugins": { "tandem@tandem": true, "other@x": true } });
        assert_eq!(remove_cowork_settings(&mut map).unwrap(), WriteStatus::Ok);
        assert_eq!(map, json!({ "enabledPlugins": { "other@x": true } }));
        assert_eq!(remove_cowork_settings(&mut map).unwrap(), WriteStatus::NothingToRemove);
    }

    #[test]
    fn test_schema_drift_fires_on_array() {
        let (_guard, _dir, ws_path) = temp_ws();
        let plugins_dir = ws_path.join("cowork_plugins");
        fs::create_dir_all(&plugins_dir).unwrap();

        // Top-level is an array — schema drift.
        fs::write(plugins_dir.join("installed_plugins.json"), "[1,2,3]").unwrap();

        let result = uninstall_tandem_plugin_from_workspace(&ws_path).unwrap();
        std::env::remove_var("TANDEM_COWORK_ROOT_OVERRIDE");
        assert_eq!(result.installed_plugins, WriteStatus::SchemaDrift);
    }

    #[test]
    fn test_uninstall_refuses_a_junction_at_a_registry_file_name() {
        // #2144: a junction to a LIVE dir at the file's name. Old code:
        // `exists()` followed it (true), the locked read failed with "Access is
        // denied" — also `Failed`, so the message is what tells them apart.
        let (_guard, dir, ws_path) = temp_ws();
        let plugins = ws_path.join("cowork_plugins");
        fs::create_dir_all(&plugins).unwrap();
        let target = dir.path().join("live-target");
        fs::create_dir_all(&target).unwrap();
        let link = plugins.join("installed_plugins.json");
        crate::cowork_workspace_scan::test_fs::junction(&link, &target);
        fs::write(
            plugins.join("known_marketplaces.json"),
            r#"{"marketplaces":{"tandem":{}}}"#,
        )
        .unwrap();

        let report = uninstall_tandem_plugin_from_workspace(&ws_path).unwrap();
        std::env::remove_var("TANDEM_COWORK_ROOT_OVERRIDE");
        let _ = fs::remove_dir(&link);

        match &report.installed_plugins {
            WriteStatus::Failed(msg) => assert!(msg.contains("reparse point"), "got: {msg}"),
            other => panic!("expected a reparse-point refusal, got {other:?}"),
        }
        // The other two files are still handled.
        assert_eq!(report.known_marketplaces, WriteStatus::Ok);
        assert_eq!(report.cowork_settings, WriteStatus::NothingToRemove);
    }

    /// Back-date a file so the sweep's age gate treats it as an orphan.
    fn age(path: &Path) {
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(7200))
            .unwrap();
    }

    #[test]
    fn test_sweep_removes_old_orphans_and_keeps_everything_else() {
        let (_guard, _dir, ws_path) = temp_ws();
        let plugins = ws_path.join("cowork_plugins");
        fs::create_dir_all(&plugins).unwrap();
        for name in crate::cowork_atomic_json::PLUGIN_FILES {
            fs::write(plugins.join(name), "{}").unwrap();
            fs::write(plugins.join(format!(".{name}.tandem-lock")), "").unwrap();
        }
        let rust_orphan = plugins.join(".tandem-tmp-1a2b-18f0c3d2e4-0");
        let cli_orphan = plugins.join(".tandem-scrub-tmp-0b30dd94-eb52-48e2-851c-025e7b9a45ad");
        let fresh = plugins.join(".tandem-tmp-ff-ee-1");
        for p in [&rust_orphan, &cli_orphan, &fresh] {
            fs::write(p, r#"{"mcpServers":{"tandem":{"env":{"TANDEM_AUTH_TOKEN":"x"}}}}"#).unwrap();
        }
        age(&rust_orphan);
        age(&cli_orphan);

        let outcome = sweep_orphaned_temps(&ws_path).unwrap();
        std::env::remove_var("TANDEM_COWORK_ROOT_OVERRIDE");

        assert_eq!(outcome, SweepOutcome { removed: 2, left: 1, ..Default::default() });
        assert!(!rust_orphan.exists() && !cli_orphan.exists());
        assert!(fresh.exists(), "a temp younger than the gate may be a live write");
        for name in crate::cowork_atomic_json::PLUGIN_FILES {
            assert!(plugins.join(name).exists(), "{name} removed");
            assert!(plugins.join(format!(".{name}.tandem-lock")).exists());
        }
    }

    #[test]
    fn test_sweep_of_a_workspace_without_cowork_plugins_does_nothing() {
        let (_guard, _dir, ws_path) = temp_ws();
        let outcome = sweep_orphaned_temps(&ws_path);
        std::env::remove_var("TANDEM_COWORK_ROOT_OVERRIDE");
        assert_eq!(outcome, Ok(SweepOutcome::default()));
        assert!(!ws_path.join("cowork_plugins").exists(), "nothing may be created");
    }

    #[test]
    fn test_uninstall_rejects_unscanned_path() {
        // Uninstall's write-time revalidation (#433) must reject
        // a path outside every Cowork root, leaving existing files untouched.
        let _guard = crate::COWORK_ENV_LOCK.lock().unwrap();
        std::env::remove_var("TANDEM_COWORK_ROOT_OVERRIDE");

        let dir = TempDir::new().unwrap();
        let ws = dir.path().join("ws").join("vm");
        let plugins_dir = ws.join("cowork_plugins");
        fs::create_dir_all(&plugins_dir).unwrap();
        // Pre-existing registry file the rejected uninstall must NOT mutate.
        fs::write(
            plugins_dir.join("installed_plugins.json"),
            r#"{"mcpServers":{"tandem":{}}}"#,
        )
        .unwrap();

        let report = uninstall_tandem_plugin_from_workspace(&ws).unwrap();
        assert!(
            matches!(report.installed_plugins, WriteStatus::Failed(_)),
            "expected revalidation failure, got {report:?}"
        );
        // The tandem entry is still present — nothing was removed.
        let content = fs::read_to_string(plugins_dir.join("installed_plugins.json")).unwrap();
        assert!(
            content.contains("tandem"),
            "rejected uninstall must not rewrite the file"
        );
    }
}
