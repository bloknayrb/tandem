//! Reading the sidecar's `/health` answer: whose it is, and whether it is
//! Tandem's at all. `sidecar.rs` holds the poll loop that acts on it.

/// The `pid` a `/health` body reports, if it reports one at all.
///
/// `None` covers a non-JSON body, a body with no `pid` key, and a `pid` that is
/// not a `u32` — all of which mean "this responder did not identify itself",
/// never "this responder is ours". `/health` publishes `pid` to loopback
/// callers only, which is every caller here.
pub(crate) fn health_body_pid(body: &str) -> Option<u32> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()?
        .get("pid")?
        .as_u64()?
        .try_into()
        .ok()
}

/// Largest `/health` body worth reading. A real one is well under 1 KB; the cap
/// is for another program on the port, which is asked again on every poll.
pub(crate) const MAX_HEALTH_BODY_BYTES: usize = 64 * 1024;

/// Read a `/health` body, or an empty string when it cannot be read or is too
/// large to be Tandem's.
pub(crate) async fn read_health_body(mut resp: reqwest::Response) -> String {
    let mut bytes: Vec<u8> = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        if bytes.len() + chunk.len() > MAX_HEALTH_BODY_BYTES {
            return String::new();
        }
        bytes.extend_from_slice(&chunk);
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Is this the `/health` body of a Tandem older than the identity check?
///
/// The pid-less grace exists for that server alone. Without this test any
/// program answering 2xx on the port was taken for our sidecar: the real one
/// then exited on the busy port, which read as a crash after start-up, and the
/// user saw "restarted after a crash" three times instead of the dialog that
/// names the port. `transport` is what sets the body apart from the common
/// `{"status":"ok","version":"…"}` health check.
pub(crate) fn health_body_is_legacy_tandem(body: &str) -> bool {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    json.get("pid").is_none()
        && json["status"] == "ok"
        && json["version"].is_string()
        && json["transport"] == "http"
}
