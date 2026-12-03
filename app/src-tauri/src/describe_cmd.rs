//! The description page's commands: list files, save edits, bulk edits, statuses, approve.

use rusqlite::Connection;
use serde::Serialize;

use crate::core::{backup, describe, metadata, state};
use crate::error::{AppError, AppResult};
use crate::{db, settings};

/// Runs a change against the database on a worker thread: guarded and backed up before and after.
pub(crate) async fn mutate<T: Send + 'static>(
    work: impl FnOnce(&Connection) -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(move || {
        let database = db::db_path();
        if let Some(parent) = database.parent() {
            std::fs::create_dir_all(parent)?;
        }
        backup::protected(&database, || work(&state::open_db(&database)?))
    })
    .await
    .map_err(|error| AppError::Check(error.to_string()))?
}

/// New, described, flagged and uploaded files (invalid ones stay on the scan page).
#[tauri::command]
pub async fn describe_files() -> AppResult<Vec<state::FileRow>> {
    tauri::async_runtime::spawn_blocking(|| {
        backup::guard_state_db(&db::db_path())?;
        match db::open_read_only()? {
            Some(conn) => state::files_to_describe(&conn),
            None => Ok(vec![]),
        }
    })
    .await
    .map_err(|error| AppError::Check(error.to_string()))?
}

/// The Settings title label, read only when a tick changes (`None` = unchanged needs no label).
/// An unreadable Settings file falls back to the default label instead of blocking the save.
fn ai_label(generative_ai: Option<bool>) -> String {
    if generative_ai.is_none() {
        return String::new();
    }
    settings::get_settings()
        .map(|loaded| loaded.settings.ai_title_label)
        .unwrap_or_else(|_| metadata::DEFAULT_AI_TITLE_LABEL.to_owned())
}

/// Saves a person's edit; `false` when the file is final (submitted) or not editable.
#[tauri::command]
pub async fn save_metadata(
    filename: String,
    title: String,
    keywords: Vec<String>,
    category: String,
    content_type: Option<String>,
    generative_ai: Option<bool>,
    fictional: Option<bool>,
) -> AppResult<bool> {
    let label = ai_label(generative_ai);
    mutate(move |conn| {
        let ai = state::AiEdit { generative_ai, fictional, label: &label };
        state::update_metadata(conn, &filename, title.trim(), &keywords, &category, content_type.as_deref(), ai)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkResult {
    edited: Option<usize>,
    moved: Option<usize>,
}

/// A keyword, category, File type and/or AI ticks for several files, and/or a new status; empty parts change nothing.
#[tauri::command]
pub async fn bulk_apply(
    names: Vec<String>,
    tag: String,
    category: Option<String>,
    content_type: Option<String>,
    generative_ai: Option<bool>,
    fictional: Option<bool>,
    status: Option<String>,
) -> AppResult<BulkResult> {
    let label = ai_label(generative_ai);
    mutate(move |conn| {
        let ai = state::AiEdit { generative_ai, fictional, label: &label };
        let wants_edit = !tag.trim().is_empty()
            || category.is_some()
            || content_type.is_some()
            || generative_ai.is_some()
            || fictional.is_some();
        let edited = wants_edit
            .then(|| state::bulk_edit(conn, &names, &tag, category.as_deref(), content_type.as_deref(), ai))
            .transpose()?;
        let moved = status.as_deref().map(|target| describe::set_status(conn, &names, target)).transpose()?;
        Ok(BulkResult { edited, moved: moved.as_ref().map(|report| report.count) })
    })
    .await
}

#[tauri::command]
pub async fn set_files_status(names: Vec<String>, status: String) -> AppResult<describe::ApproveReport> {
    mutate(move |conn| describe::set_status(conn, &names, &status)).await
}

/// Releases reviewed files into the upload queue; no names approves all of them.
#[tauri::command]
pub async fn approve_files(names: Option<Vec<String>>) -> AppResult<describe::ApproveReport> {
    mutate(move |conn| describe::approve(conn, names.as_deref())).await
}

/// Pixel sizes from the file headers (no decoding); (0, 0) when a file cannot be read.
#[tauri::command]
pub async fn image_sizes(paths: Vec<String>) -> Vec<(u32, u32)> {
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .iter()
            .map(|path| {
                image::ImageReader::open(path)
                    .and_then(|reader| reader.with_guessed_format())
                    .ok()
                    .and_then(|reader| reader.into_dimensions().ok())
                    .unwrap_or((0, 0))
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}
