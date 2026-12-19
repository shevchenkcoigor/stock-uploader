//! Throwaway dev harness (debug builds only): shows a Facebook test group as a child webview of the main window
//! (`fb_spike_open`), posts to it (`fb_spike_publish`) and runs JavaScript snippets from files in it, to find out
//! whether a post can be made by simulating a user. In release builds the commands are stubs that return an error.
//!
//! The snippet watcher is enabled by `STOCK_FB_SPIKE_DIR`. Layout of that directory:
//! - `in/NAME.js`: the body of an async function; moved to `done/` before it runs;
//! - `out/NAME.json`: `{"ok":true,"value":...}` or `{"ok":false,"error":"..."}`;
//! - `assets/`: jpg, png and mp4 files, given to the page as `window.__spikeFiles` and `window.__spikeFile(name)`;
//! - `status.json`: `{"url": ...}` of the window, refreshed every 2 s.

// The harness is dead code in release builds, where only the stub commands exist.
#![cfg_attr(not(debug_assertions), allow(dead_code, unused_imports))]

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use base64::Engine;
use serde::Serialize;
use serde_json::{Value, json};
use tauri::webview::WebviewBuilder;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, State, Webview, WebviewUrl};

use crate::error::{AppError, AppResult};
use crate::portal_cmd::PortalBounds;

const DIR_ENV: &str = "STOCK_FB_SPIKE_DIR";
const LABEL: &str = "facebook";
const URL: &str = "https://www.facebook.com/groups/1940468690257482?locale=uk_UA";
const WATCH_INTERVAL: Duration = Duration::from_millis(500);
const POLL_INTERVAL: Duration = Duration::from_millis(300);
const STATUS_INTERVAL: Duration = Duration::from_secs(2);
/// How long a snippet may run before the harness gives up on it.
const SNIPPET_TIMEOUT: Duration = Duration::from_secs(180);
/// The most the posting flow itself may take (the search for the new post is separate).
const PUBLISH_TIMEOUT: Duration = Duration::from_secs(480);
/// The posting flow; `__TEXT__` and `__GROUP__` are replaced by the JSON-encoded text and group id.
const PUBLISH_SCRIPT: &str = include_str!("../resources/fb-publish.js");
/// How long to wait for the page to answer one query (a loading page may never answer).
const REPLY_TIMEOUT: Duration = Duration::from_secs(5);
/// Where the view is created when `fb_spike_publish` needs one: off screen, at a desktop size (the layout and the
/// selectors depend on the size), and hidden right after.
const HIDDEN_X: f64 = -5000.0;
const HIDDEN_SIZE: (f64, f64) = (1280.0, 900.0);
/// Lists the posts of the group feed; `__GROUP__` is replaced by the JSON-encoded group id.
const POSTS_SCRIPT: &str = include_str!("../resources/fb-posts.js");
const GROUP_ID: &str = "1940468690257482";
/// How long to look for the new post after publishing.
const FIND_TIMEOUT: Duration = Duration::from_secs(120);
/// The pause before each reload, so Facebook has registered the post.
const FIND_PAUSE: Duration = Duration::from_secs(10);
/// How long the feed gets to render after the page finished loading.
const FEED_RENDER: Duration = Duration::from_secs(4);
/// The most a page load may take before the feed is read anyway.
const LOAD_CAP: Duration = Duration::from_secs(30);
/// One run of the posts script (it waits up to 10 s for the feed).
const POSTS_TIMEOUT: Duration = Duration::from_secs(40);
const FACEBOOK: &str = "https://www.facebook.com";
const STEP_APPEAR: &str = "wait for post to appear";
const STEP_FOUND: &str = "post found";
const STEP_MISSING: &str = "post not found yet";

/// Adds `File` helpers for the assets next to the data (`__spikeFiles`).
const FILE_HELPER: &str = "window.__spikeFile = (name) => new File([Uint8Array.from(atob(window.__spikeFiles[name].b64), c => c.charCodeAt(0))], name, {type: window.__spikeFiles[name].type});";

fn check_error(error: impl std::fmt::Display) -> AppError {
    AppError::Check(format!("facebook spike: {error}"))
}

/// The gate that serializes the commands that open, move, hide or close the view.
#[derive(Default)]
pub struct FbGate(tauri::async_runtime::Mutex<()>);

/// What `fb_spike_publish` returns.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FbPublishResult {
    /// `done` or `error`.
    status: &'static str,
    steps: Vec<String>,
    error: Option<String>,
    /// The id of the new post, when it was found in the feed.
    post_id: Option<String>,
    /// The absolute URL of the new post.
    post_url: Option<String>,
}

/// A post of the group feed.
#[derive(Debug, Clone)]
struct FeedPost {
    id: String,
    url: String,
    text: String,
}

/// The assets last given to the page; shared by the snippet watcher and the publish command.
static INJECTED: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
/// One script at a time in the page: both runners use `window.__spikeOut`. `fb_spike_publish` holds it for the whole run.
static RUN_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// Set while `fb_spike_publish` runs.
static PUBLISHING: AtomicBool = AtomicBool::new(false);
/// The id of the next script run; a script writes its result only while `window.__spikeRun` is still its id.
static RUN_ID: AtomicU64 = AtomicU64::new(1);

/// Marks a publish as running; the mark is removed on drop.
struct PublishGuard;

impl PublishGuard {
    fn acquire() -> AppResult<Self> {
        PUBLISHING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| check_error("a publish is already running"))
    }
}

impl Drop for PublishGuard {
    fn drop(&mut self) {
        PUBLISHING.store(false, Ordering::Release);
    }
}

/// An error while a publish runs: the page must not be reloaded or hidden under it.
fn ensure_not_publishing() -> AppResult<()> {
    if PUBLISHING.load(Ordering::Acquire) { Err(check_error("a publish is running")) } else { Ok(()) }
}

/// The `facebook` child webview, when it exists.
fn view(app: &AppHandle) -> Option<Webview> {
    app.get_webview(LABEL)
}

/// Reloads the page of the view; does nothing when it is not open.
fn reload_view(app: &AppHandle) -> AppResult<()> {
    view(app).map_or(Ok(()), |webview| webview.eval("location.reload()").map_err(check_error))
}

/// The posts currently in the feed of the group page; `None` when the script failed. The caller holds `RUN_LOCK`.
fn read_posts(app: &AppHandle, assets: &Path) -> Option<Vec<FeedPost>> {
    let body = POSTS_SCRIPT.replace("__GROUP__", &json!(GROUP_ID).to_string());
    let raw = run_unlocked(app, assets, &body, POSTS_TIMEOUT, |_| {});
    let out: Value = serde_json::from_str(&raw).ok()?;
    if out["ok"] != true {
        return None;
    }
    let list = out["value"].as_array()?;
    Some(
        list.iter()
            .filter_map(|item| {
                let field = |name: &str| item[name].as_str().map(String::from);
                Some(FeedPost { id: field("id")?, url: field("url")?, text: field("text").unwrap_or_default() })
            })
            .collect(),
    )
}

/// Waits until the reloaded page is complete and the feed had time to render; both waits are capped.
fn wait_loaded(app: &AppHandle) {
    // The reload has not started yet at the first moment, and the old page still says `complete`.
    std::thread::sleep(Duration::from_millis(1500));
    let started = Instant::now();
    while started.elapsed() < LOAD_CAP {
        let complete = view(app)
            .and_then(|webview| query(&webview, "document.readyState").ok())
            .is_some_and(|raw| raw == "\"complete\"");
        if complete {
            break;
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    std::thread::sleep(FEED_RENDER);
}

/// Reloads the feed until a post that was not in `baseline` and starts like `first_line` shows up. Only reads.
fn find_new_post(app: &AppHandle, assets: &Path, baseline: &HashSet<String>, first_line: &str) -> Option<FeedPost> {
    let wanted: String = first_line.chars().take(100).collect();
    let started = Instant::now();
    while started.elapsed() < FIND_TIMEOUT {
        std::thread::sleep(FIND_PAUSE);
        if reload_view(app).is_err() {
            return None;
        }
        wait_loaded(app);
        let posts = read_posts(app, assets).unwrap_or_default();
        // The article text begins with the author and the time, so the first line is looked for inside it.
        let hit = posts.into_iter().find(|post| !baseline.contains(&post.id) && post.text.contains(&wanted));
        if hit.is_some() {
            return hit;
        }
    }
    None
}

/// Starts the watcher threads when `STOCK_FB_SPIKE_DIR` is set; otherwise does nothing. Opens no window.
pub fn start(app: &AppHandle) {
    let Some(dir) = std::env::var_os(DIR_ENV).map(PathBuf::from) else {
        return;
    };
    for sub in ["in", "done", "out", "assets"] {
        if let Err(error) = fs::create_dir_all(dir.join(sub)) {
            eprintln!("facebook spike: {error}");
            return;
        }
    }
    let (app_for_status, dir_for_status) = (app.clone(), dir.clone());
    std::thread::spawn(move || status_loop(&app_for_status, &dir_for_status));
    let app = app.clone();
    std::thread::spawn(move || watch_loop(&app, &dir));
}

/// Writes `status.json` while the view exists.
fn status_loop(app: &AppHandle, dir: &Path) {
    loop {
        if let Some(view) = view(app) {
            let status = json!({"url": view.url().map(|url| url.to_string()).ok()});
            let _ = fs::write(dir.join("status.json"), status.to_string());
        }
        std::thread::sleep(STATUS_INTERVAL);
    }
}

/// Runs the snippets of `in/` one at a time, in name order.
fn watch_loop(app: &AppHandle, dir: &Path) {
    loop {
        std::thread::sleep(WATCH_INTERVAL);
        let Some(name) = next_snippet(&dir.join("in")) else {
            continue;
        };
        let (from, to) = (dir.join("in").join(&name), dir.join("done").join(&name));
        // Moved first, so a snippet never runs twice.
        if let Err(error) = fs::rename(&from, &to) {
            eprintln!("facebook spike: {}: {error}", from.display());
            continue;
        }
        let result = match fs::read_to_string(&to) {
            Ok(body) => run_body(app, &dir.join("assets"), &body, SNIPPET_TIMEOUT, |_| {}),
            Err(error) => failure(&error.to_string()),
        };
        let out = dir.join("out").join(Path::new(&name).with_extension("json"));
        if let Err(error) = fs::write(&out, result) {
            eprintln!("facebook spike: {}: {error}", out.display());
        }
    }
}

/// The first `*.js` file name of `dir` in name order.
fn next_snippet(dir: &Path) -> Option<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .ok()?
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| name.ends_with(".js"))
        .collect();
    names.sort();
    names.into_iter().next()
}

fn failure(error: &str) -> String {
    json!({"ok": false, "error": error}).to_string()
}

/// Runs the body of an async function in the view and returns the JSON text the page produced
/// (`{"ok":true,"value":..}` or `{"ok":false,"error":".."}`). `on_steps` gets `window.__spikeSteps` at every poll.
fn run_body(
    app: &AppHandle,
    assets: &Path,
    body: &str,
    timeout: Duration,
    on_steps: impl FnMut(Vec<String>),
) -> String {
    let _turn = RUN_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    run_unlocked(app, assets, body, timeout, on_steps)
}

/// `run_body` for a caller that already holds `RUN_LOCK`.
fn run_unlocked(
    app: &AppHandle,
    assets: &Path,
    body: &str,
    timeout: Duration,
    mut on_steps: impl FnMut(Vec<String>),
) -> String {
    let Some(webview) = view(app) else {
        return failure("facebook view not open");
    };
    if let Err(error) = inject_files(&webview, assets) {
        return failure(&error.to_string());
    }
    let run = RUN_ID.fetch_add(1, Ordering::Relaxed);
    let script = format!(
        "window.__spikeRun = {run}; window.__spikeOut = undefined; window.__spikeSteps = []; (async () => {{ const put = (v) => {{ if (window.__spikeRun === {run}) window.__spikeOut = v; }}; try {{ put(JSON.stringify({{ok:true, value: await (async () => {{ {body}\n }})()}})) }} catch (e) {{ put(JSON.stringify({{ok:false, error: String(e && e.stack || e)}})) }} }})()"
    );
    if let Err(error) = webview.eval(script) {
        return failure(&error.to_string());
    }
    let started = Instant::now();
    let mut last_steps = Vec::new();
    while started.elapsed() < timeout {
        std::thread::sleep(POLL_INTERVAL);
        let Some(webview) = view(app) else {
            return failure("facebook view not open");
        };
        // The page answers with a JSON string holding JSON; `null` fields mean not finished (or the page was reloaded).
        let state =
            query(&webview, "JSON.stringify({out: window.__spikeOut ?? null, steps: window.__spikeSteps || []})")
                .ok()
                .and_then(|raw| serde_json::from_str::<String>(&raw).ok())
                .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let Some(state) = state else { continue };
        let steps: Vec<String> = state["steps"]
            .as_array()
            .map(|list| list.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        if steps.len() > last_steps.len() {
            on_steps(steps.clone());
            last_steps = steps;
        }
        if let Some(out) = state["out"].as_str() {
            return out.to_string();
        }
    }
    failure("timeout")
}

/// Evaluates an expression in the page and returns the JSON the webview hands back.
fn query(webview: &Webview, expression: &str) -> AppResult<String> {
    let (sender, receiver) = mpsc::channel();
    webview
        .eval_with_callback(expression, move |value| {
            let _ = sender.send(value);
        })
        .map_err(check_error)?;
    receiver.recv_timeout(REPLY_TIMEOUT).map_err(|_| check_error("the page did not answer"))
}

/// Gives the page the assets when the folder changed since the last time or the page lost them (a reload).
fn inject_files(window: &Webview, assets: &Path) -> AppResult<()> {
    let mut injected = INJECTED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (signature, files) = read_assets(assets)?;
    let present = query(window, "typeof window.__spikeFiles").is_ok_and(|raw| raw == "\"object\"");
    if present && injected.as_deref() == Some(signature.as_str()) {
        return Ok(());
    }
    window.eval(format!("window.__spikeFiles = {files}; {FILE_HELPER}")).map_err(check_error)?;
    *injected = Some(signature);
    Ok(())
}

/// The assets as a JSON object text `{name: {type, b64}}` and a signature of their names, sizes and times.
fn read_assets(dir: &Path) -> AppResult<(String, String)> {
    let mut map = serde_json::Map::new();
    let mut signature = String::new();
    let mut entries: Vec<_> = fs::read_dir(dir)?.filter_map(Result::ok).collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        let extension = path.extension().and_then(|ext| ext.to_str()).map(str::to_lowercase);
        let mime = match extension.as_deref() {
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("png") => "image/png",
            Some("mp4") => "video/mp4",
            _ => continue,
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = entry.metadata()?;
        signature.push_str(&format!("{name}:{}:{:?};", meta.len(), meta.modified().ok()));
        let b64 = base64::engine::general_purpose::STANDARD.encode(fs::read(&path)?);
        map.insert(name, json!({"type": mime, "b64": b64}));
    }
    if map.is_empty() {
        return Err(check_error(format!("no jpg, png or mp4 files in {}", dir.display())));
    }
    Ok((signature, Value::Object(map).to_string()))
}

/// The assets folder; an error when the variable is unset or the folder is empty (`read_assets` also needs a media file).
fn assets_dir() -> AppResult<PathBuf> {
    let dir = std::env::var_os(DIR_ENV)
        .map(|dir| PathBuf::from(dir).join("assets"))
        .ok_or_else(|| check_error(format!("{DIR_ENV} is not set")))?;
    let empty = fs::read_dir(&dir).map_or(true, |mut entries| entries.next().is_none());
    if empty {
        return Err(check_error(format!("{} is empty", dir.display())));
    }
    Ok(dir)
}

/// Shows the Facebook group inside the main window at `bounds`; moves and shows the view when it already exists.
#[cfg(debug_assertions)]
#[tauri::command]
pub async fn fb_spike_open(app: AppHandle, gate: State<'_, FbGate>, bounds: PortalBounds) -> AppResult<()> {
    let _turn = gate.0.lock().await;
    let rect = bounds.to_rect();
    if let Some(webview) = view(&app) {
        webview.set_bounds(rect).map_err(check_error)?;
        return webview.show().map_err(check_error);
    }
    create_view(&app, rect).map(|_| ())
}

/// Adds the `facebook` child webview to the main window at `rect`.
fn create_view(app: &AppHandle, rect: Rect) -> AppResult<Webview> {
    let url = URL.parse::<tauri::Url>().map_err(check_error)?;
    let main = app.get_window("main").ok_or_else(|| check_error("main window not found"))?;
    // The default data store, so the login persists like the portal's.
    main.add_child(WebviewBuilder::new(LABEL, WebviewUrl::External(url)), rect.position, rect.size).map_err(check_error)
}

/// Creates the view off screen and hides it when it does not exist; leaves an existing one as it is.
fn ensure_view(app: &AppHandle) -> AppResult<()> {
    if view(app).is_some() {
        return Ok(());
    }
    let rect = Rect {
        position: LogicalPosition::new(HIDDEN_X, 0.0).into(),
        size: LogicalSize::new(HIDDEN_SIZE.0, HIDDEN_SIZE.1).into(),
    };
    create_view(app, rect)?.hide().map_err(check_error)
}

/// Makes sure the view shows the group page and has finished loading it.
fn prepare_page(app: &AppHandle) -> AppResult<()> {
    let webview = view(app).ok_or_else(|| check_error("facebook view not open"))?;
    let on_group = webview.url().is_ok_and(|url| url.path().contains(&format!("/groups/{GROUP_ID}")));
    if !on_group {
        let url = URL.parse::<tauri::Url>().map_err(check_error)?;
        webview.navigate(url).map_err(check_error)?;
    }
    wait_loaded(app);
    Ok(())
}

/// Moves and resizes the view; does nothing when it is not open.
#[cfg(debug_assertions)]
#[tauri::command]
pub async fn fb_spike_set_bounds(app: AppHandle, gate: State<'_, FbGate>, bounds: PortalBounds) -> AppResult<()> {
    let _turn = gate.0.lock().await;
    view(&app).map_or(Ok(()), |webview| webview.set_bounds(bounds.to_rect()).map_err(check_error))
}

/// Hides the view (the page and login stay); does nothing when it is not open.
#[cfg(debug_assertions)]
#[tauri::command]
pub async fn fb_spike_hide(app: AppHandle, gate: State<'_, FbGate>) -> AppResult<()> {
    let _turn = gate.0.lock().await;
    ensure_not_publishing()?;
    view(&app).map_or(Ok(()), |webview| webview.hide().map_err(check_error))
}

/// Closes the view; does nothing when it is not open.
#[cfg(debug_assertions)]
#[tauri::command]
pub async fn fb_spike_close(app: AppHandle, gate: State<'_, FbGate>) -> AppResult<()> {
    let _turn = gate.0.lock().await;
    view(&app).map_or(Ok(()), |webview| webview.close().map_err(check_error))
}

/// Reloads the page in the view (to see the new post); does nothing when it is not open.
#[cfg(debug_assertions)]
#[tauri::command]
pub async fn fb_spike_reload(app: AppHandle, gate: State<'_, FbGate>) -> AppResult<()> {
    let _turn = gate.0.lock().await;
    ensure_not_publishing()?;
    reload_view(&app)
}

/// Posts `text` and the files of `$STOCK_FB_SPIKE_DIR/assets` to the group, emitting
/// `fb-spike-progress` (the step names so far) while it runs. Before the composer opens it records the posts of the
/// feed; after a successful post it reloads the page every 10 s for up to 120 s (reading only) until the new post
/// shows up, and returns its id and URL (`null` when it did not show up: the post was still made).
///
/// Needs no view on screen: without a `facebook` view it creates one off screen (1280x900) and hides it; an existing
/// view keeps its visibility and bounds. A view on another page is first navigated to the group.
///
/// # Errors
/// When another publish is running, `STOCK_FB_SPIKE_DIR` has no assets folder, or the view cannot be created. A
/// folder without media files makes the run end with status `error`.
#[cfg(debug_assertions)]
#[tauri::command]
pub async fn fb_spike_publish(app: AppHandle, gate: State<'_, FbGate>, text: String) -> AppResult<FbPublishResult> {
    let _busy = PublishGuard::acquire()?;
    let assets = assets_dir()?;
    let body = PUBLISH_SCRIPT
        .replace("__TEXT__", &serde_json::to_string(&text)?)
        .replace("__GROUP__", &json!(GROUP_ID).to_string());
    {
        let _turn = gate.0.lock().await;
        ensure_view(&app)?;
    }
    let first_line = text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default().to_string();
    let (raw, steps, found) = tauri::async_runtime::spawn_blocking(move || -> AppResult<_> {
        // Held for the whole run, so a snippet of the watcher cannot run between the steps.
        let _turn = RUN_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        prepare_page(&app)?;
        let baseline: HashSet<String> =
            read_posts(&app, &assets).unwrap_or_default().into_iter().map(|post| post.id).collect();
        let mut seen = Vec::new();
        let raw = run_unlocked(&app, &assets, &body, PUBLISH_TIMEOUT, |steps| {
            let _ = app.emit("fb-spike-progress", &steps);
            seen = steps;
        });
        let done = serde_json::from_str::<Value>(&raw).is_ok_and(|out| out["ok"] == true);
        let mut found = None;
        if done {
            // The post is made; failing to find it must not turn it into an error.
            seen.push(STEP_APPEAR.to_string());
            let _ = app.emit("fb-spike-progress", &seen);
            found = find_new_post(&app, &assets, &baseline, &first_line);
            seen.push(if found.is_some() { STEP_FOUND } else { STEP_MISSING }.to_string());
            let _ = app.emit("fb-spike-progress", &seen);
        }
        Ok((raw, seen, found))
    })
    .await
    .map_err(check_error)??;
    let out: Value = serde_json::from_str(&raw)?;
    if out["ok"] == true {
        let post_url = found.as_ref().map(|post| absolute(&post.url));
        let post_id = found.map(|post| post.id);
        return Ok(FbPublishResult { status: "done", steps, error: None, post_id, post_url });
    }
    let error = out["error"].as_str().unwrap_or("unknown error").to_string();
    Ok(FbPublishResult { status: "error", steps, error: Some(error), post_id: None, post_url: None })
}

/// `url` against `https://www.facebook.com` when it is relative.
fn absolute(url: &str) -> String {
    if url.starts_with("http") { url.to_string() } else { format!("{FACEBOOK}/{}", url.trim_start_matches('/')) }
}

#[cfg(not(debug_assertions))]
fn only_debug() -> AppError {
    AppError::Check("the Facebook spike exists only in debug builds".to_string())
}

#[cfg(not(debug_assertions))]
#[tauri::command]
pub async fn fb_spike_open(_bounds: PortalBounds) -> AppResult<()> {
    Err(only_debug())
}

#[cfg(not(debug_assertions))]
#[tauri::command]
pub async fn fb_spike_set_bounds(_bounds: PortalBounds) -> AppResult<()> {
    Err(only_debug())
}

#[cfg(not(debug_assertions))]
#[tauri::command]
pub async fn fb_spike_hide() -> AppResult<()> {
    Err(only_debug())
}

#[cfg(not(debug_assertions))]
#[tauri::command]
pub async fn fb_spike_close() -> AppResult<()> {
    Err(only_debug())
}

#[cfg(not(debug_assertions))]
#[tauri::command]
pub async fn fb_spike_reload() -> AppResult<()> {
    Err(only_debug())
}

#[cfg(not(debug_assertions))]
#[tauri::command]
pub async fn fb_spike_publish(_text: String) -> AppResult<FbPublishResult> {
    Err(only_debug())
}
