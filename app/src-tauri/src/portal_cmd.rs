//! The Adobe Stock Contributor Portal in a second window of the app (login check for #33).

use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::core::portal::{self, FillOptions};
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
/// How long one fill may take before it is reported as failed.
const FILL_TIMEOUT: Duration = Duration::from_secs(30);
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
    let mut last_steps = Vec::new();
    loop {
        std::thread::sleep(POLL_INTERVAL);
        let state = portal::parse_state(&query(window, portal::STATE_CALL)?).map_err(AppError::Check)?;
        if state.steps != last_steps {
            let _ = app.emit(PROGRESS_EVENT, &state.steps);
            last_steps.clone_from(&state.steps);
        }
        if state.status.is_final() {
            let status = if state.status == portal::Status::Done { "done" } else { "error" };
            return Ok(PortalFillResult { status, steps: state.steps, error: state.error });
        }
        if started.elapsed() >= FILL_TIMEOUT {
            return Ok(PortalFillResult {
                status: "error",
                steps: state.steps,
                error: Some("портал не ответил за 30 секунд".to_string()),
            });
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
        let options = FillOptions { category: &category, generative_ai, fictional, save };
        fill_blocking(&app, &window, &options)
    })
    .await
    .map_err(|error| AppError::Check(error.to_string()))?
}
