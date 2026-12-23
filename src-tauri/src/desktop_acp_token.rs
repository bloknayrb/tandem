//! Per-launch shared secret for desktop ACP control/permission endpoints
//! (ADR-060 D5). Generated once per Tauri launch, never persisted to disk,
//! handed to the Node sidecar via `TANDEM_DESKTOP_ACP_TOKEN` and to the
//! trusted WebView via the `get_desktop_acp_token` Tauri command.

use std::sync::OnceLock;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};

pub(crate) const DESKTOP_ACP_TOKEN_ENV: &str = "TANDEM_DESKTOP_ACP_TOKEN";

pub(crate) fn desktop_acp_token() -> &'static str {
    static TOKEN: OnceLock<String> = OnceLock::new();
    TOKEN.get_or_init(|| {
        use rand::Rng;
        let mut bytes = [0u8; 32];
        rand::rng().fill_bytes(&mut bytes);
        URL_SAFE_NO_PAD.encode(bytes)
    })
}

/// Expose the per-launch desktop ACP token to the trusted WebView (ADR-060 D5).
#[tauri::command]
pub(crate) fn get_desktop_acp_token() -> String {
    desktop_acp_token().to_string()
}
