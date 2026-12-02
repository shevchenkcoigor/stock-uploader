//! The Adobe Stock Contributor Portal in a second window of the app (login check for #33).

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, UserAttentionType, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use tauri_plugin_notification::{NotificationExt, PermissionState};

use crate::core::portal::{self, CategoryGroup, FillOptions, GroupOutcome};
use crate::core::{backup, state};
use crate::db;
use crate::error::{AppError, AppResult};

const PORTAL_LABEL: &str = "portal";
const PORTAL_URL: &str = "https://contributor.stock.adobe.com/";
const PORTAL_TITLE: &str = "Adobe Stock Contributor Portal";
const PORTAL_WIDTH: f64 = 1280.0;
const PORTAL_HEIGHT: f64 = 900.0;

/// A test build may point the portal window at a local fake page.
#[cfg(any(feature = "e2e", test))]
const PORTAL_URL_ENV: &str = "STOCK_E2E_PORTAL_URL";

/// The override URL from the env value: only `http` and `https` with a host are accepted (a local fake page).
#[cfg(any(feature = "e2e", test))]
fn parse_override(raw: &str) -> AppResult<tauri::Url> {
    let url =
        raw.trim().parse::<tauri::Url>().map_err(|error| AppError::Check(format!("{PORTAL_URL_ENV}: {error}")))?;
    if matches!(url.scheme(), "http" | "https") && url.has_host() {
        Ok(url)
    } else {
        Err(AppError::Check(format!("{PORTAL_URL_ENV}: нужен адрес http(s) с хостом")))
    }
}

/// The address the portal window opens: the real portal, or in a test build (the `e2e` feature) the one named by `STOCK_E2E_PORTAL_URL`.
fn portal_url() -> AppResult<tauri::Url> {
    #[cfg(feature = "e2e")]
    if let Some(raw) = std::env::var_os(PORTAL_URL_ENV) {
        return parse_override(&raw.to_string_lossy());
    }
    PORTAL_URL.parse::<tauri::Url>().map_err(|error| AppError::Check(error.to_string()))
}

/// Opens the portal in its own window (or focuses it when already open); the login is kept in the webview's data.
#[tauri::command]
pub async fn portal_open(app: AppHandle) -> AppResult<()> {
    if let Some(window) = app.get_webview_window(PORTAL_LABEL) {
        return window.set_focus().map_err(|error| AppError::Check(error.to_string()));
    }
    let url = portal_url()?;
    WebviewWindowBuilder::new(&app, PORTAL_LABEL, WebviewUrl::External(url))
        .title(PORTAL_TITLE)
        .inner_size(PORTAL_WIDTH, PORTAL_HEIGHT)
        .build()
        .map(|_| ())
        .map_err(|error| AppError::Check(error.to_string()))
}

/// The script that fills in the portal form; generated from `app/src/portal`.
const INJECT_SCRIPT: &str = include_str!("../resources/portal-inject.js");
const POLL_INTERVAL: Duration = Duration::from_millis(300);
/// How long a fill may go without a new step before it is reported as failed.
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// The most one fill may take in total, however many steps it keeps reporting.
const FILL_TIMEOUT: Duration = Duration::from_secs(600);
/// How long to wait for the page to answer a single state query.
const REPLY_TIMEOUT: Duration = Duration::from_secs(5);
const PROGRESS_EVENT: &str = "portal-progress";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortalFillResult {
    status: &'static str,
    steps: Vec<String>,
    error: Option<String>,
    skipped: Vec<String>,
}

fn eval_error(error: tauri::Error) -> AppError {
    AppError::Check(format!("окно портала: {error}"))
}

/// Evaluates an expression in the portal page and returns the JSON the webview hands back.
fn query(window: &WebviewWindow, expression: &str) -> AppResult<String> {
    let (sender, receiver) = mpsc::channel();
    window
        .eval_with_callback(expression, move |value| {
            let _ = sender.send(value);
        })
        .map_err(eval_error)?;
    receiver.recv_timeout(REPLY_TIMEOUT).map_err(|_| AppError::Check("страница портала не ответила".to_string()))
}

/// A job id that is unique within the app's run: a counter and the time.
fn new_job_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let millis =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis());
    format!("{millis}-{}", COUNTER.fetch_add(1, Ordering::SeqCst))
}

/// How long to wait for a cancelled job to stop in the page.
const STOP_TIMEOUT: Duration = Duration::from_secs(5);

/// Tells the page to stop its job and waits (bounded) until it no longer reports `running`, so the next run
/// starts clean. Returns the last state read, if any.
fn stop_job(window: &WebviewWindow) -> Option<portal::PortalState> {
    if window.eval(portal::CANCEL_CALL).is_err() {
        return None;
    }
    let started = Instant::now();
    let mut last = None;
    while started.elapsed() < STOP_TIMEOUT {
        std::thread::sleep(POLL_INTERVAL);
        let state = query(window, portal::STATE_CALL).ok().and_then(|value| portal::parse_state(&value).ok());
        let running = state.as_ref().is_some_and(|state| state.status == portal::Status::Running);
        last = state;
        if !running {
            break;
        }
    }
    last
}

fn fill_blocking(
    app: &AppHandle,
    window: &WebviewWindow,
    options: &FillOptions,
    cancel: &AtomicBool,
) -> AppResult<PortalFillResult> {
    let job_id = new_job_id();
    let options = FillOptions { job_id: &job_id, ..*options };
    window.eval(INJECT_SCRIPT).map_err(eval_error)?;
    window.eval(portal::run_call(&options)?).map_err(eval_error)?;
    let started = Instant::now();
    let mut last_progress = started;
    let mut last_steps = Vec::new();
    let mut foreign_polls = 0;
    loop {
        std::thread::sleep(POLL_INTERVAL);
        if cancel.load(Ordering::SeqCst) {
            // The job may have finished (and saved) before it saw the cancel: then it is done, not cancelled.
            if let Some(state) = stop_job(window)
                && state.job_id.as_deref() == Some(job_id.as_str())
                && state.status == portal::Status::Done
            {
                return Ok(PortalFillResult {
                    status: "done",
                    steps: state.steps,
                    error: None,
                    skipped: state.skipped,
                });
            }
            return Ok(PortalFillResult {
                status: "error",
                steps: last_steps,
                error: Some(portal::CANCELLED.to_string()),
                skipped: Vec::new(),
            });
        }
        let state = portal::parse_state(&query(window, portal::STATE_CALL)?).map_err(AppError::Check)?;
        if state.job_id.as_deref() == Some(job_id.as_str()) {
            if state.steps != last_steps {
                let _ = app.emit(PROGRESS_EVENT, &state.steps);
                last_steps.clone_from(&state.steps);
                last_progress = Instant::now();
            }
            if state.status.is_final() {
                let status = if state.status == portal::Status::Done { "done" } else { "error" };
                return Ok(PortalFillResult { status, steps: state.steps, error: state.error, skipped: state.skipped });
            }
        } else {
            foreign_polls += 1;
            if foreign_polls >= portal::FOREIGN_STATE_POLLS {
                stop_job(window);
                return Ok(PortalFillResult {
                    status: "error",
                    steps: last_steps,
                    error: Some(portal::FOREIGN_STATE_ERROR.to_string()),
                    skipped: Vec::new(),
                });
            }
        }
        let timed_out = if last_progress.elapsed() >= IDLE_TIMEOUT {
            Some("портал не ответил за 30 секунд")
        } else if started.elapsed() >= FILL_TIMEOUT {
            Some("заполнение заняло больше 10 минут")
        } else {
            None
        };
        if let Some(message) = timed_out {
            stop_job(window);
            return Ok(PortalFillResult {
                status: "error",
                steps: last_steps,
                error: Some(message.to_string()),
                skipped: Vec::new(),
            });
        }
    }
}

/// Fills the category and AI ticks on the portal page open in the `portal` window, optionally saving.
#[tauri::command]
pub async fn portal_fill(
    app: AppHandle,
    category: String,
    content_type: String,
    generative_ai: bool,
    fictional: bool,
    save: bool,
) -> AppResult<PortalFillResult> {
    let window =
        app.get_webview_window(PORTAL_LABEL).ok_or_else(|| AppError::Check("окно портала не открыто".to_string()))?;
    tauri::async_runtime::spawn_blocking(move || {
        let options = FillOptions {
            category: &category,
            content_type: &content_type,
            generative_ai,
            fictional,
            save,
            job_id: "",
            files: None,
            skip_missing: false,
        };
        fill_blocking(&app, &window, &options, &AtomicBool::new(false))
    })
    .await
    .map_err(|error| AppError::Check(error.to_string()))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortalGroupResult {
    category: String,
    content_type: String,
    files: Vec<String>,
    status: &'static str,
    steps: Vec<String>,
    error: Option<String>,
    /// Names the portal does not list (already submitted), left out of the fill.
    skipped: Vec<String>,
}

/// Shared between `portal_fill_uploaded` and `portal_fill_cancel`.
#[derive(Default)]
pub struct PortalControl {
    /// Set by `portal_fill_cancel`, read by the running fill.
    cancel: AtomicBool,
    /// True while a `portal_fill_uploaded` run is in progress.
    running: AtomicBool,
}

/// Marks a run as in progress; the mark is removed when the guard is dropped, however the run ends.
struct RunGuard(AppHandle);

impl Drop for RunGuard {
    fn drop(&mut self) {
        self.0.state::<PortalControl>().running.store(false, Ordering::SeqCst);
    }
}

const GROUP_EVENT: &str = "portal-group";
const WAIT_EVENT: &str = "portal-wait";
/// Pause between retries while the portal has not listed the uploaded files yet.
const RETRY_PAUSE_SECS: u32 = 20;
/// How long to wait for the reloaded page to finish loading.
const LOAD_TIMEOUT: Duration = Duration::from_secs(30);

fn error_result(message: impl Into<String>) -> PortalFillResult {
    PortalFillResult { status: "error", steps: Vec::new(), error: Some(message.into()), skipped: Vec::new() }
}

/// Sleeps `seconds`, checking the cancel flag every second; returns false when cancelled.
fn pause(cancel: &AtomicBool, seconds: u32) -> bool {
    for _ in 0..seconds {
        if cancel.load(Ordering::SeqCst) {
            return false;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    !cancel.load(Ordering::SeqCst)
}

/// Reloads the portal page and waits until it reports `complete`.
fn reload_and_wait(window: &WebviewWindow, cancel: &AtomicBool) -> bool {
    if window.eval("location.reload()").is_err() {
        return false;
    }
    // Give the navigation time to start, so the old page is not read as loaded.
    if !pause(cancel, 2) {
        return false;
    }
    let started = Instant::now();
    while started.elapsed() < LOAD_TIMEOUT {
        if cancel.load(Ordering::SeqCst) {
            return false;
        }
        if query(window, "document.readyState").is_ok_and(|state| state.contains("complete")) {
            return true;
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    true
}

/// How one pass over a group ended.
enum GroupRun {
    /// Finished, filled or failed; the result is final.
    Done(PortalFillResult),
    /// The files are not in the portal yet; the result holds that error and the group is to be tried again later.
    Deferred(PortalFillResult),
}

/// Fills one group once. A wrong page is retried here (reloading the page) within what is left of the `wait_minutes` budget after `spent`; files
/// that the portal does not list yet are not waited for here: the group comes back as `Deferred`.
fn fill_group(
    app: &AppHandle,
    window: &WebviewWindow,
    options: &FillOptions,
    wait_minutes: u32,
    spent: Duration,
    cancel: &AtomicBool,
) -> GroupRun {
    let group_started = Instant::now();
    let mut attempt = 1;
    loop {
        let mut result =
            fill_blocking(app, window, options, cancel).unwrap_or_else(|error| error_result(error.to_string()));
        let elapsed = spent + group_started.elapsed();
        let cancelled = cancel.load(Ordering::SeqCst);
        let error = if result.status == "error" { result.error.as_deref() } else { None };
        match portal::next_step(error, cancelled, wait_minutes, elapsed, attempt) {
            portal::Next::Finish => return GroupRun::Done(result),
            portal::Next::Defer => return GroupRun::Deferred(result),
            portal::Next::Cancel => {
                // Only a result that the cancel itself ended (a retry that was still pending) becomes cancelled.
                if error.is_some_and(portal::is_retryable_error) {
                    result.error = Some(portal::CANCELLED.to_string());
                }
                return GroupRun::Done(result);
            }
            portal::Next::Retry => {}
        }
        let left = portal::minutes_left(wait_minutes, elapsed);
        let _ = app.emit(WAIT_EVENT, format!("портал не готов, попытка {attempt}, осталось {left} мин"));
        if !pause(cancel, RETRY_PAUSE_SECS) || !reload_and_wait(window, cancel) {
            if cancel.load(Ordering::SeqCst) {
                result.error = Some(portal::CANCELLED.to_string());
            }
            return GroupRun::Done(result);
        }
        attempt += 1;
    }
}

/// Turns a group's result into the final record (without emitting anything).
fn group_result(group: &CategoryGroup, result: PortalFillResult) -> PortalGroupResult {
    PortalGroupResult {
        category: group.category.clone(),
        content_type: group.content_type.clone(),
        files: group.files.clone(),
        status: result.status,
        steps: result.steps,
        error: result.error,
        skipped: result.skipped,
    }
}

/// Emits the `portal-group` end event for a finished group.
fn emit_finished(app: &AppHandle, result: &PortalGroupResult) {
    let _ = app.emit(
        GROUP_EVENT,
        portal::group_finished(
            &result.category,
            &result.content_type,
            &result.files,
            result.status,
            result.error.as_deref(),
            &result.skipped,
        ),
    );
}

/// Parameters of one `portal_fill_uploaded` run.
struct RunOptions {
    generative_ai: bool,
    fictional: bool,
    save: bool,
    wait_minutes: u32,
}

/// Runs one attempt at a group and reports its start; groups without a category fail at once.
fn run_group(
    app: &AppHandle,
    window: &WebviewWindow,
    group: &CategoryGroup,
    run: &RunOptions,
    spent: Duration,
    cancel: &AtomicBool,
) -> GroupRun {
    if group.category.is_empty() {
        return GroupRun::Done(error_result("у файлов нет категории, они не отправлены"));
    }
    let _ = app.emit(GROUP_EVENT, portal::group_started(&group.category, &group.content_type, &group.files));
    let options = FillOptions {
        category: &group.category,
        content_type: &group.content_type,
        generative_ai: run.generative_ai,
        fictional: run.fictional,
        save: run.save,
        job_id: "",
        files: Some(&group.files),
        skip_missing: true,
    };
    fill_group(app, window, &options, run.wait_minutes, spent, cancel)
}

/// The portal window and the run's state, as the scheduler in `core::portal` sees them.
struct RunHost<'a> {
    app: &'a AppHandle,
    window: &'a WebviewWindow,
    groups: &'a [CategoryGroup],
    run: &'a RunOptions,
    cancel: &'a AtomicBool,
    started: Instant,
    slots: Vec<Option<PortalGroupResult>>,
}

impl portal::Host for RunHost<'_> {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    fn now(&self) -> Duration {
        self.started.elapsed()
    }

    fn attempt(&mut self, index: usize, spent: Duration) -> portal::Verdict {
        let group = &self.groups[index];
        let (result, verdict) = match run_group(self.app, self.window, group, self.run, spent, self.cancel) {
            GroupRun::Done(result) if result.status == "error" => (result, portal::Verdict::Failed),
            GroupRun::Done(result) => (result, portal::Verdict::Done),
            GroupRun::Deferred(result) => (result, portal::Verdict::Missing),
        };
        let result = group_result(group, result);
        if verdict != portal::Verdict::Missing {
            emit_finished(self.app, &result);
        }
        self.slots[index] = Some(result);
        verdict
    }

    fn waiting(&mut self, index: usize) {
        let group = &self.groups[index];
        let _ = self.app.emit(GROUP_EVENT, portal::group_waiting(&group.category, &group.content_type, &group.files));
    }

    fn wait_round(&mut self, groups: usize, attempt: u32, minutes_left: u64) -> portal::Round {
        let _ = self.app.emit(
            WAIT_EVENT,
            format!("ждём файлы в портале: групп {groups}, попытка {attempt}, осталось {minutes_left} мин"),
        );
        if !pause(self.cancel, RETRY_PAUSE_SECS) {
            return portal::Round::Cancelled;
        }
        if reload_and_wait(self.window, self.cancel) {
            portal::Round::Ready
        } else if self.cancelled() {
            portal::Round::Cancelled
        } else {
            portal::Round::ReloadFailed
        }
    }
}

/// Fills every group as `portal::schedule` orders: a group whose files the portal does not list yet is deferred and
/// does not block the others; the deferred ones are retried together until `wait_minutes` have passed. Results
/// come in the groups' order; a group the run never reached has none.
fn fill_groups(
    app: &AppHandle,
    window: &WebviewWindow,
    groups: &[CategoryGroup],
    run: &RunOptions,
    cancel: &AtomicBool,
) -> Vec<PortalGroupResult> {
    let mut host = RunHost {
        app,
        window,
        groups,
        run,
        cancel,
        started: Instant::now(),
        slots: groups.iter().map(|_| None).collect(),
    };
    let fates = portal::schedule(&mut host, groups.len(), run.wait_minutes);
    let mut slots = host.slots;
    for (index, fate) in fates.into_iter().enumerate() {
        let error = match fate {
            portal::Fate::NotChecked => portal::NOT_CHECKED,
            portal::Fate::ReloadFailed => portal::RELOAD_FAILED,
            portal::Fate::Cancelled => portal::CANCELLED,
            portal::Fate::Missing => "",
            portal::Fate::NotRun | portal::Fate::Done | portal::Fate::Failed => continue,
        };
        let result = slots[index].get_or_insert_with(|| group_result(&groups[index], error_result(error)));
        if !error.is_empty() {
            result.status = "error";
            result.error = Some(error.to_string());
        }
        emit_finished(app, result);
    }
    slots.into_iter().flatten().collect()
}

/// Asks the running `portal_fill_uploaded` to stop; it returns the results so far with a «отменено» group.
#[tauri::command]
pub fn portal_fill_cancel(control: State<'_, PortalControl>) {
    control.cancel.store(true, Ordering::SeqCst);
}

/// Fills the category and AI ticks, one category at a time, for the uploaded files, saving after each group when `save` is set; stops after the first error. With `wait_minutes > 0` a group whose files the portal has not listed yet is deferred, the other groups go on, and the deferred ones are retried together (page reload every ~20 s) until that many minutes have passed since the last group was tried.
#[tauri::command]
pub async fn portal_fill_uploaded(
    app: AppHandle,
    control: State<'_, PortalControl>,
    generative_ai: bool,
    fictional: bool,
    save: bool,
    wait_minutes: u32,
) -> AppResult<Vec<PortalGroupResult>> {
    let window =
        app.get_webview_window(PORTAL_LABEL).ok_or_else(|| AppError::Check("окно портала не открыто".to_string()))?;
    if control.running.swap(true, Ordering::SeqCst) {
        return Err(AppError::Check("заполнение уже идёт".to_string()));
    }
    let guard = RunGuard(app.clone());
    control.cancel.store(false, Ordering::SeqCst);
    let groups = match db::open_read_only()? {
        Some(conn) => portal::uploaded_groups(&conn)?,
        None => Vec::new(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let cancel = &app.state::<PortalControl>().cancel;
        let run = RunOptions { generative_ai, fictional, save, wait_minutes };
        let results = fill_groups(&app, &window, &groups, &run, cancel);
        log_results(&results);
        notify_finished(&app, &results, wait_minutes);
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.request_user_attention(Some(UserAttentionType::Informational));
        }
        Ok(results)
    })
    .await
    .map_err(|error| AppError::Check(error.to_string()))?
}

/// Writes one Журнал event per finished group, in a single protected run; a failure is only reported on stderr.
fn log_results(results: &[PortalGroupResult]) {
    let database = db::db_path();
    if results.is_empty() || !database.exists() {
        return;
    }
    let written = backup::protected(&database, || {
        let conn = state::open_db(&database)?;
        for group in results {
            let (level, message) = portal::log_entry(
                &group.category,
                group.files.len(),
                &group.skipped,
                &group.steps,
                group.error.as_deref(),
            );
            state::log_event(&conn, portal::LOG_COMMAND, &message, level, None)?;
        }
        Ok(())
    });
    if let Err(error) = written {
        eprintln!("portal log: {error}");
    }
}

/// Shows the system notification for a finished run; a failure to show it is ignored.
fn notify_finished(app: &AppHandle, results: &[PortalGroupResult], wait_minutes: u32) {
    let outcomes: Vec<_> = results
        .iter()
        .map(|group| GroupOutcome {
            files: group.files.len(),
            skipped: group.skipped.len(),
            error: group.error.as_deref(),
        })
        .collect();
    let (title, body) = portal::finish_notification(&outcomes, wait_minutes);
    let notification = app.notification();
    // Desktop platforms always report `Granted`; a failure to show the notification must not fail the run.
    let granted = match notification.permission_state() {
        Ok(PermissionState::Granted) => true,
        _ => matches!(notification.request_permission(), Ok(PermissionState::Granted)),
    };
    if granted {
        let _ = notification.builder().title(title).body(body).show();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn override_accepts_local_http_pages() {
        for raw in ["http://127.0.0.1:8080/uploads.html", "http://localhost:3000/", " https://localhost/p "] {
            assert!(parse_override(raw).is_ok(), "{raw}");
        }
    }

    #[test]
    fn override_rejects_other_schemes_and_junk() {
        for raw in ["", "not a url", "file:///tmp/page.html", "javascript:alert(1)", "http://"] {
            assert!(parse_override(raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn real_portal_url_parses() {
        assert!(PORTAL_URL.parse::<tauri::Url>().is_ok());
    }
}
