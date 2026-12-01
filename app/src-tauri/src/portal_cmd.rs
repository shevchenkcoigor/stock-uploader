//! The Adobe Stock Contributor Portal in a second window of the app (login check for #33).

use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::core::portal::{self, FillOptions};
use crate::db;
use crate::error::{AppError, AppResult};

const PORTAL_LABEL: &str = "portal";
const PORTAL_URL: &str = "https://contributor.stock.adobe.com/";
const PORTAL_TITLE: &str = "Adobe Stock Contributor Portal";
const PORTAL_WIDTH: f64 = 1280.0;
const PORTAL_HEIGHT: f64 = 900.0;

/// Opens the portal in its own window (or focuses it when already open); the login is kept in the webview's data.
#[tauri::command]
pub async fn portal_open(app: AppHandle) -> AppResult<()> {
    if let Some(window) = app.get_webview_window(PORTAL_LABEL) {
        return window.set_focus().map_err(|error| AppError::Check(error.to_string()));
    }
    let url = PORTAL_URL.parse::<tauri::Url>().map_err(|error| AppError::Check(error.to_string()))?;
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

fn fill_blocking(app: &AppHandle, window: &WebviewWindow, options: &FillOptions) -> AppResult<PortalFillResult> {
    window.eval(INJECT_SCRIPT).map_err(eval_error)?;
    window.eval(portal::run_call(options)?).map_err(eval_error)?;
    let started = Instant::now();
    let mut last_progress = started;
    let mut last_steps = Vec::new();
    loop {
        std::thread::sleep(POLL_INTERVAL);
        let state = portal::parse_state(&query(window, portal::STATE_CALL)?).map_err(AppError::Check)?;
        if state.steps != last_steps {
            let _ = app.emit(PROGRESS_EVENT, &state.steps);
            last_steps.clone_from(&state.steps);
            last_progress = Instant::now();
        }
        if state.status.is_final() {
            let status = if state.status == portal::Status::Done { "done" } else { "error" };
            return Ok(PortalFillResult { status, steps: state.steps, error: state.error });
        }
        // The page script has no stop call, so a timed-out run may still finish on its own in the page.
        let timed_out = if last_progress.elapsed() >= IDLE_TIMEOUT {
            Some("портал не ответил за 30 секунд")
        } else if started.elapsed() >= FILL_TIMEOUT {
            Some("заполнение заняло больше 10 минут")
        } else {
            None
        };
        if let Some(message) = timed_out {
            return Ok(PortalFillResult { status: "error", steps: state.steps, error: Some(message.to_string()) });
        }
    }
}

/// Fills the category and AI ticks on the portal page open in the `portal` window, optionally saving.
#[tauri::command]
pub async fn portal_fill(
    app: AppHandle,
    category: String,
    generative_ai: bool,
    fictional: bool,
    save: bool,
) -> AppResult<PortalFillResult> {
    let window =
        app.get_webview_window(PORTAL_LABEL).ok_or_else(|| AppError::Check("окно портала не открыто".to_string()))?;
    tauri::async_runtime::spawn_blocking(move || {
        let options = FillOptions { category: &category, generative_ai, fictional, save, files: None };
        fill_blocking(&app, &window, &options)
    })
    .await
    .map_err(|error| AppError::Check(error.to_string()))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortalGroupResult {
    category: String,
    files: Vec<String>,
    status: &'static str,
    steps: Vec<String>,
    error: Option<String>,
}

/// Fills the category and AI ticks, one category at a time, for the uploaded files, saving after each group when `save` is set; stops after the first error.
#[tauri::command]
pub async fn portal_fill_uploaded(
    app: AppHandle,
    generative_ai: bool,
    fictional: bool,
    save: bool,
) -> AppResult<Vec<PortalGroupResult>> {
    let window =
        app.get_webview_window(PORTAL_LABEL).ok_or_else(|| AppError::Check("окно портала не открыто".to_string()))?;
    let groups = match db::open_read_only()? {
        Some(conn) => portal::uploaded_groups(&conn)?,
        None => Vec::new(),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let mut results = Vec::new();
        for group in groups {
            let result = if group.category.is_empty() {
                PortalFillResult {
                    status: "error",
                    steps: Vec::new(),
                    error: Some("у файлов нет категории, они не отправлены".to_string()),
                }
            } else {
                let options = FillOptions {
                    category: &group.category,
                    generative_ai,
                    fictional,
                    save,
                    files: Some(&group.files),
                };
                fill_blocking(&app, &window, &options).unwrap_or_else(|error| PortalFillResult {
                    status: "error",
                    steps: Vec::new(),
                    error: Some(error.to_string()),
                })
            };
            let failed = result.status == "error";
            results.push(PortalGroupResult {
                category: group.category,
                files: group.files,
                status: result.status,
                steps: result.steps,
                error: result.error,
            });
            if failed {
                break;
            }
        }
        Ok(results)
    })
    .await
    .map_err(|error| AppError::Check(error.to_string()))?
}
