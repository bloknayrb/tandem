//! Delivering a file the operating system asked Tandem to open (#630).
//!
//! `open_candidate.rs` screens the path; this module gets a screened path to
//! the server, or keeps it until a server exists. The queue itself
//! (`PendingOpens`) and the flags it is locked with stay in `lib.rs`.

use std::path::Path;
use std::time::Duration;

use crate::sidecar::SpawnOutcome;
use crate::{
    post_batch_for_app, promote_healthy_and_drain, queue_open, try_queue_or_post, OpenRoute,
    PendingOpens, RejectionBatch, ScreenedOpenPath, CODE_OPEN_FAILED,
};
use tauri::Manager;

pub(crate) const OPEN_URL: &str = sidecar_url!("/api/open");

/// How long one open may take. Far above the shared client's 5 s: the server
/// answers only once the document is loaded, and a large one takes longer than
/// that, so the old limit reported files as failed that then opened.
const OPEN_TIMEOUT: Duration = Duration::from_secs(120);

/// POST `{ filePath }` to the sidecar's `/api/open` endpoint with the auth
/// token as a Bearer header. Loopback currently bypasses Bearer enforcement
/// (`src/server/auth/middleware.ts:156-185`) but we include the header anyway
/// for defense-in-depth.
pub(crate) async fn request_open_file(
    client: &reqwest::Client,
    auth_token: Option<&str>,
    path: &Path,
) -> Result<(), String> {
    request_open_file_at(client, OPEN_URL, auth_token, path).await
}

/// [`request_open_file`] with the URL as an argument, so a test can point it at
/// a loopback stub. No error text may carry the token.
async fn request_open_file_at(
    client: &reqwest::Client,
    url: &str,
    auth_token: Option<&str>,
    path: &Path,
) -> Result<(), String> {
    let body = serde_json::json!({ "filePath": path.to_string_lossy() });
    let mut req = client.post(url).timeout(OPEN_TIMEOUT).json(&body);
    if let Some(token) = auth_token {
        req = req.header("Authorization", format!("Bearer {token}"));
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("POST {url} failed: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();
        return Err(format!("POST {url} returned {status}: {body_text}"));
    }
    log::info!("Opened file via OS association: {}", path.display());
    Ok(())
}

/// Open the files of one OS batch: now if the server is up, once it is if it is
/// still starting, and with a refusal on screen if the app has given up on it.
/// `rejected` carries what the screener already refused, because one batch must
/// reach the one-slot rejection buffer once (#1416).
///
/// Shared by the macOS Apple-Event handler and the second-instance callback, so
/// a file double-clicked while Tandem is still starting waits on every platform
/// instead of failing on two of them.
pub(crate) fn open_from_os(
    app: &tauri::AppHandle,
    what: &'static str,
    paths: impl IntoIterator<Item = ScreenedOpenPath>,
    mut rejected: RejectionBatch,
) {
    let direct = route_opens(app.state::<PendingOpens>().inner(), paths, &mut rejected);
    tauri::async_runtime::spawn(post_batch_for_app(what, app.clone(), direct, rejected));
}

/// The half of [`open_from_os`] that needs no app: queues what must wait,
/// records what is refused, and returns what to POST now.
fn route_opens(
    state: &PendingOpens,
    paths: impl IntoIterator<Item = ScreenedOpenPath>,
    rejected: &mut RejectionBatch,
) -> Vec<ScreenedOpenPath> {
    let mut direct = Vec::new();
    for path in paths {
        match try_queue_or_post(state, path) {
            OpenRoute::Queued => {}
            OpenRoute::PostNow(path) => direct.push(path),
            OpenRoute::ServerUnavailable => rejected.record(CODE_OPEN_FAILED),
        }
    }
    direct
}

/// The server just became healthy: open everything that was waiting for it.
///
/// Spawned, never awaited. `start_sidecar`'s callers hold the `RestartGate`
/// until it returns, and a document that takes the server down while it loads
/// would otherwise find its own crash restart refused by that gate, leaving the
/// app with no server.
pub(crate) fn promote_and_deliver(handle: &tauri::AppHandle) -> SpawnOutcome {
    let drained = promote_healthy_and_drain(handle.state::<PendingOpens>().inner());
    tauri::async_runtime::spawn(post_batch_for_app(
        "drain",
        handle.clone(),
        drained,
        RejectionBatch::default(),
    ));
    SpawnOutcome::Started
}

/// The file this process was started with (Windows and Linux pass it on argv).
///
/// The first server attempt gets it through `TANDEM_OPEN_FILE`, so it opens in
/// place of the welcome document. If that attempt does not come up, for any
/// reason, the file moves to [`PendingOpens`], where a later attempt, the retry
/// dialog and Settings > Restart all find it and the "will open once the server
/// starts" message counts it. `Drop` is what makes "for any reason" true: every
/// `?` in `start_sidecar` passes through it.
pub(crate) struct ColdStartFile<'a> {
    state: &'a PendingOpens,
    path: Option<ScreenedOpenPath>,
}

impl<'a> ColdStartFile<'a> {
    pub(crate) fn new(state: &'a PendingOpens, path: Option<ScreenedOpenPath>) -> Self {
        Self { state, path }
    }

    /// The variable to start the next attempt with: the file, if it is still
    /// ours, or else no welcome document while files are waiting, or it would
    /// open beside them. A later attempt never gets the file itself: one that
    /// takes the server down would then stop every start.
    pub(crate) fn env(&self) -> Option<(&'static str, String)> {
        if let Some(path) = &self.path {
            return Some(("TANDEM_OPEN_FILE", path.to_string_lossy().into_owned()));
        }
        let waiting = !self.state.lock("start env").is_empty();
        waiting.then(|| ("TANDEM_NO_SAMPLE", "1".to_string()))
    }

    /// The attempt carrying the file is healthy: the server has it now, and
    /// reports its own failure to open it.
    pub(crate) fn delivered(&mut self) {
        self.path = None;
    }

    /// The attempt carrying the file failed. Idempotent.
    pub(crate) fn queue(&mut self) {
        if let Some(path) = self.path.take() {
            queue_open(self.state, path);
        }
    }
}

impl Drop for ColdStartFile<'_> {
    fn drop(&mut self) {
        self.queue();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{validate_open_candidate, FLAG_LOCK, SIDECAR_GAVE_UP, SIDECAR_HEALTHY};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{atomic::Ordering, Mutex};
    use std::thread::JoinHandle;

    const TOKEN: &str = "tok-must-not-leak";

    fn screened(dir: &tempfile::TempDir, stem: &str) -> ScreenedOpenPath {
        let path = dir.path().join(format!("{stem}.md"));
        std::fs::write(&path, b"x").expect("write fixture");
        validate_open_candidate(path).expect("fixture must pass the screener")
    }

    fn fresh_state() -> PendingOpens {
        PendingOpens(Mutex::new(Vec::new()))
    }

    fn set_flags(healthy: bool, gave_up: bool) {
        SIDECAR_HEALTHY.store(healthy, Ordering::Release);
        SIDECAR_GAVE_UP.store(gave_up, Ordering::Release);
    }

    /// Answer one request with `response` after `delay`; yields what was sent.
    fn stub(response: &'static str, delay: Duration) -> (String, JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let url = format!("http://{}/api/open", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .expect("read timeout");
            let mut seen = String::new();
            let mut buf = [0u8; 4096];
            // Head and body may arrive apart; the body is one JSON object.
            while !seen.ends_with('}') {
                let n = stream.read(&mut buf).expect("read request");
                assert!(n > 0, "connection closed early: {seen}");
                seen.push_str(&String::from_utf8_lossy(&buf[..n]));
            }
            std::thread::sleep(delay);
            let _ = stream.write_all(response.as_bytes());
            seen
        });
        (url, server)
    }

    fn open_at(client: &reqwest::Client, url: &str, token: Option<&str>) -> Result<(), String> {
        tauri::async_runtime::block_on(request_open_file_at(
            client,
            url,
            token,
            Path::new("/docs/a \"b\".md"),
        ))
    }

    fn client(timeout: Duration) -> reqwest::Client {
        crate::sidecar::build_http_client(timeout).expect("client")
    }

    const OK: &str = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";

    #[test]
    fn an_open_posts_the_path_with_the_bearer_token() {
        let (url, server) = stub(OK, Duration::ZERO);
        open_at(&client(Duration::from_secs(5)), &url, Some(TOKEN)).expect("200 is success");
        let seen = server.join().unwrap();
        assert!(seen.starts_with("POST /api/open HTTP/1.1\r\n"), "{seen}");
        assert!(
            seen.to_ascii_lowercase()
                .contains(&format!("\r\nauthorization: bearer {TOKEN}\r\n")),
            "{seen}"
        );
        let body = seen.split("\r\n\r\n").nth(1).expect("body");
        let body: serde_json::Value = serde_json::from_str(body).expect("JSON body");
        assert_eq!(body, serde_json::json!({ "filePath": "/docs/a \"b\".md" }));
    }

    #[test]
    fn an_open_without_a_token_sends_no_authorization() {
        let (url, server) = stub(OK, Duration::ZERO);
        open_at(&client(Duration::from_secs(5)), &url, None).expect("200 is success");
        let seen = server.join().unwrap().to_ascii_lowercase();
        assert!(!seen.contains("authorization"), "{seen}");
    }

    #[test]
    fn a_refused_open_reports_the_servers_answer_and_never_the_token() {
        let (url, server) = stub(
            "HTTP/1.1 413 Payload Too Large\r\nContent-Length: 9\r\nConnection: close\r\n\r\ntoo large",
            Duration::ZERO,
        );
        let err = open_at(&client(Duration::from_secs(5)), &url, Some(TOKEN)).unwrap_err();
        server.join().unwrap();
        assert!(err.contains("413") && err.contains("too large"), "{err}");
        assert!(!err.contains(TOKEN), "{err}");
    }

    #[test]
    fn an_unreachable_server_is_an_error_without_the_token() {
        // Bound then dropped, so nothing is listening there.
        let url = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            format!("http://{}/api/open", l.local_addr().unwrap())
        };
        let err = open_at(&client(Duration::from_secs(5)), &url, Some(TOKEN)).unwrap_err();
        assert!(err.contains("failed"), "{err}");
        assert!(!err.contains(TOKEN), "{err}");
    }

    #[test]
    fn a_slow_open_outlasts_the_shared_clients_timeout() {
        let (url, server) = stub(OK, Duration::from_millis(600));
        open_at(&client(Duration::from_millis(100)), &url, None)
            .expect("the open must use its own timeout, not the client's");
        server.join().unwrap();
    }

    #[test]
    fn a_batch_waits_posts_or_is_refused_with_the_server_state() {
        let _g = FLAG_LOCK.lock().unwrap();
        let dir = tempfile::TempDir::new().unwrap();
        let state = fresh_state();
        let (a, b) = (screened(&dir, "a"), screened(&dir, "b"));

        // Starting: both wait. The second launch of the same file adds nothing.
        set_flags(false, false);
        let mut rejected = RejectionBatch::default();
        assert!(route_opens(&state, [a.clone(), b.clone(), a.clone()], &mut rejected).is_empty());
        assert_eq!(*state.0.lock().unwrap(), vec![a.clone(), b.clone()]);
        assert_eq!(rejected.resolve(), None, "a waiting file is not a failure");

        // Up: handed back in order.
        set_flags(true, false);
        let mut rejected = RejectionBatch::default();
        assert_eq!(
            route_opens(&state, [b.clone(), a.clone()], &mut rejected),
            vec![b, a.clone()]
        );
        assert_eq!(rejected.resolve(), None);

        // Given up: refused, and it says so (#1416).
        set_flags(false, true);
        let mut rejected = RejectionBatch::default();
        assert!(route_opens(&state, [a], &mut rejected).is_empty());
        assert_eq!(rejected.resolve(), Some(CODE_OPEN_FAILED));

        set_flags(false, false);
    }

    #[test]
    fn a_cold_start_file_is_queued_unless_its_attempt_came_up() {
        let dir = tempfile::TempDir::new().unwrap();
        let file = screened(&dir, "cold");

        // An early return from `start_sidecar`, before or after attempt 0.
        let state = fresh_state();
        let cold = ColdStartFile::new(&state, Some(file.clone()));
        let path = file.to_string_lossy().into_owned();
        assert_eq!(cold.env(), Some(("TANDEM_OPEN_FILE", path)));
        drop(cold);
        assert_eq!(*state.0.lock().unwrap(), vec![file.clone()]);

        // The retry loop: queued for attempt 1, offered to no later attempt,
        // and queued only once.
        let state = fresh_state();
        let mut cold = ColdStartFile::new(&state, Some(file.clone()));
        cold.queue();
        assert_eq!(cold.env(), Some(("TANDEM_NO_SAMPLE", "1".to_string())));
        cold.queue();
        drop(cold);
        assert_eq!(*state.0.lock().unwrap(), vec![file.clone()]);

        // Attempt 0 healthy: the server has it, so opening it again would be a
        // second open.
        let state = fresh_state();
        let mut cold = ColdStartFile::new(&state, Some(file));
        cold.delivered();
        assert_eq!(cold.env(), None);
        drop(cold);
        assert!(state.0.lock().unwrap().is_empty());
    }
}
