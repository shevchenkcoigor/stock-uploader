//! Pure helpers for driving the Adobe Stock portal page: the options sent to the injected script and the
//! parsing of the state it reports back. No Tauri types.

use std::time::Duration;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::core::{categories, state};
use crate::error::AppResult;

/// What the injected script is asked to fill in on the portal.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FillOptions<'a> {
    pub category: &'a str,
    /// The portal's File type: `photo` or `illustration`; sent as `contentType`.
    pub content_type: &'a str,
    pub generative_ai: bool,
    pub fictional: bool,
    pub save: bool,
    /// Identifies this run in the page's state; `fill_blocking` sets it for every run.
    pub job_id: &'a str,
    /// Portal file names to select first; the script errors if none is on the page (or, without
    /// `skip_missing`, if any is missing).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<&'a [String]>,
    /// Select the names that are on the page and report the others in `skipped` instead of failing.
    pub skip_missing: bool,
}

/// The files of one category and File type to fill in together, or the files that cannot be sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CategoryGroup {
    /// The portal's category label; empty for the files that have no (known) category.
    pub category: String,
    /// `photo` or `illustration`.
    pub content_type: String,
    pub files: Vec<String>,
}

/// Groups `(flat file name, stored category code, File type)` triples by the portal's category label and type,
/// in order of first appearance. Files without a known category go last in one group with an empty label
/// (their type is the default).
pub fn group_by_category<'a>(files: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>) -> Vec<CategoryGroup> {
    let mut groups: Vec<CategoryGroup> = Vec::new();
    let mut missing = Vec::new();
    for (name, code, content_type) in files {
        let Some(label) = categories::category_name(code) else {
            missing.push(name.to_string());
            continue;
        };
        let content_type = state::effective_content_type(content_type);
        match groups.iter_mut().find(|group| group.category == label && group.content_type == content_type) {
            Some(group) => group.files.push(name.to_string()),
            None => groups.push(CategoryGroup {
                category: label.to_string(),
                content_type: content_type.to_string(),
                files: vec![name.to_string()],
            }),
        }
    }
    if !missing.is_empty() {
        groups.push(CategoryGroup {
            category: String::new(),
            content_type: state::DEFAULT_CONTENT_TYPE.to_string(),
            files: missing,
        });
    }
    groups
}

/// Groups the files with status `uploaded` by category and File type; reads only.
pub fn uploaded_groups(conn: &Connection) -> AppResult<Vec<CategoryGroup>> {
    let rows = state::uploaded_categories(conn)?;
    Ok(group_by_category(rows.iter().map(|(name, code, kind)| (name.as_str(), code.as_str(), kind.as_str()))))
}

/// The JS call that starts the script; the options are JSON-encoded, never spliced in as text.
pub fn run_call(options: &FillOptions) -> Result<String, serde_json::Error> {
    Ok(format!("window.__stockPortal.run({})", serde_json::to_string(options)?))
}

/// The JS expression whose value is the script's current state.
pub const STATE_CALL: &str = "window.__stockPortal.state()";

/// The JS call that asks the running job in the page to stop.
pub const CANCEL_CALL: &str = "window.__stockPortal.cancel()";

/// Polls that may return another job's state before the run gives up.
pub const FOREIGN_STATE_POLLS: u32 = 10;

/// The error when the page keeps answering with the state of another job.
pub const FOREIGN_STATE_ERROR: &str = "страница вернула состояние другой задачи";

const NOT_RUNNING: &str = "задача на странице не запущена";

/// Where the script is: still working, or finished one way or the other.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Idle,
    Running,
    Done,
    Error,
}

impl Status {
    pub fn is_final(self) -> bool {
        matches!(self, Status::Done | Status::Error)
    }
}

/// The script's state: its status, the steps finished so far and the error, if any.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortalState {
    /// The run this state belongs to; absent in states from an older script.
    #[serde(default, rename = "jobId")]
    pub job_id: Option<String>,
    pub status: Status,
    #[serde(default)]
    pub steps: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
    /// Names from `files` that the portal does not list and that the run left out.
    #[serde(default)]
    pub skipped: Vec<String>,
}

/// Parses what `eval_with_callback` delivers for `state()`: the callback value is JSON, and the script
/// returns its state as a JSON string, so the text is decoded twice. A plain object is accepted too.
pub fn parse_state(callback_value: &str) -> Result<PortalState, String> {
    let outer: serde_json::Value =
        serde_json::from_str(callback_value).map_err(|error| format!("неверный ответ страницы: {error}"))?;
    let value = match outer {
        serde_json::Value::String(text) => {
            serde_json::from_str(&text).map_err(|error| format!("неверное состояние страницы: {error}"))?
        }
        other => other,
    };
    if value.is_null() {
        return Err(NOT_RUNNING.to_string());
    }
    let state: PortalState =
        serde_json::from_value(value).map_err(|error| format!("неверное состояние страницы: {error}"))?;
    if state.status == Status::Idle {
        return Err(NOT_RUNNING.to_string());
    }
    Ok(state)
}

/// Start of the error that the page script gives when the files are not on the current Uploads page.
const FILES_MISSING_PREFIX: &str = "на текущей странице портала нет файлов";
/// Start of the error that the page script gives when the page is not the expected one.
const WRONG_PAGE_PREFIX: &str = "не та страница портала";

/// Whether a failed group may succeed after the portal has had time to list the uploaded files: the files are
/// not on the page yet, or the page is not ready after a reload. Any other error is final.
pub fn is_retryable_error(text: &str) -> bool {
    let text = text.trim_start();
    text.starts_with(FILES_MISSING_PREFIX) || text.starts_with(WRONG_PAGE_PREFIX)
}

/// Whether another wait-and-retry round still fits into the `wait_minutes` budget; 0 means never wait.
pub fn can_retry(wait_minutes: u32, elapsed: Duration) -> bool {
    wait_minutes > 0 && elapsed < Duration::from_secs(u64::from(wait_minutes) * 60)
}

/// Whole minutes left of the budget, rounded up, for the status line.
pub fn minutes_left(wait_minutes: u32, elapsed: Duration) -> u64 {
    let total = u64::from(wait_minutes) * 60;
    total.saturating_sub(elapsed.as_secs()).div_ceil(60)
}

/// How many times a group is tried when the portal shows the wrong page (not logged in, not Uploads).
pub const WRONG_PAGE_ATTEMPTS: u32 = 5;

/// Whether the error means the portal window is not on the Uploads page (or not logged in).
pub fn is_wrong_page_error(text: &str) -> bool {
    text.trim_start().starts_with(WRONG_PAGE_PREFIX)
}

/// What to do after one attempt at a group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Next {
    /// Return the attempt's result as it is.
    Finish,
    /// Return a cancelled result.
    Cancel,
    /// Wait, reload the page and try the group again.
    Retry,
}

/// Decides the step after attempt number `attempt` (from 1) of a group: `error` is the attempt's error, if any,
/// and `group_elapsed` the time since the group's first attempt.
pub fn next_step(
    error: Option<&str>,
    cancelled: bool,
    wait_minutes: u32,
    group_elapsed: Duration,
    attempt: u32,
) -> Next {
    if cancelled {
        return Next::Cancel;
    }
    let Some(error) = error.filter(|error| is_retryable_error(error)) else {
        return Next::Finish;
    };
    if !can_retry(wait_minutes, group_elapsed) || (is_wrong_page_error(error) && attempt >= WRONG_PAGE_ATTEMPTS) {
        return Next::Finish;
    }
    Next::Retry
}

/// Tells the user what to do when the portal never showed the Uploads page.
const WRONG_PAGE_ADVICE: &str = "Откройте в окне портала страницу Uploads и войдите в аккаунт";

/// The error text of the group that a cancelled run ends with.
pub const CANCELLED: &str = "отменено";

/// The outcome of one group, as far as the finishing notification cares.
#[derive(Debug, Clone, Copy)]
pub struct GroupOutcome<'a> {
    pub files: usize,
    pub skipped: usize,
    pub error: Option<&'a str>,
}

/// Title and body of the notification shown when a run ends; the last group holds the error, if any.
pub fn finish_notification(groups: &[GroupOutcome], wait_minutes: u32) -> (&'static str, String) {
    match groups.last().and_then(|group| group.error) {
        None => {
            let files: usize = groups.iter().map(|group| group.files).sum();
            let skipped: usize = groups.iter().map(|group| group.skipped).sum();
            let mut body = format!("Портал заполнен: {} групп, {files} файлов", groups.len());
            if skipped > 0 {
                body.push_str(&format!(
                    ", пропущено {skipped}: нет в портале (отправлены на проверку или ещё не появились)"
                ));
            }
            ("Портал заполнен", body)
        }
        Some(CANCELLED) => ("Заполнение отменено", "Заполнение отменено".to_string()),
        Some(error) if is_wrong_page_error(error) => ("Портал не готов", WRONG_PAGE_ADVICE.to_string()),
        Some(error) if wait_minutes > 0 && is_retryable_error(error) => {
            ("Файлы не появились в портале", format!("Файлы не появились в портале за {wait_minutes} мин"))
        }
        Some(error) => ("Ошибка заполнения портала", format!("Ошибка заполнения портала: {error}")),
    }
}

/// Payload of the `portal-group` event: where one group of the run stands.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GroupEvent<'a> {
    pub category: &'a str,
    pub content_type: &'a str,
    pub files: &'a [String],
    /// `running`, `done` or `error`.
    pub status: &'static str,
    pub error: Option<&'a str>,
    /// Names the portal does not list, left out of the fill.
    pub skipped: &'a [String],
}

/// The event for a group that starts.
pub fn group_started<'a>(category: &'a str, content_type: &'a str, files: &'a [String]) -> GroupEvent<'a> {
    GroupEvent { category, content_type, files, status: "running", error: None, skipped: &[] }
}

/// The event for a group that ended with `status` (`done` or `error`) and the error text, if any.
pub fn group_finished<'a>(
    category: &'a str,
    content_type: &'a str,
    files: &'a [String],
    status: &'static str,
    error: Option<&'a str>,
    skipped: &'a [String],
) -> GroupEvent<'a> {
    GroupEvent { category, content_type, files, status, error, skipped }
}

/// The `command` value of the events that the portal fill writes to the Журнал.
pub const LOG_COMMAND: &str = "portal_fill";

/// Level and message of the Журнал event for one finished group: the first line is the summary
/// («Портал: <category>, файлов N: готово» or «…: ошибка: <error>»), the steps follow, one per line.
pub fn log_entry(
    category: &str,
    files: usize,
    skipped: &[String],
    steps: &[String],
    error: Option<&str>,
) -> (&'static str, String) {
    let category = if category.is_empty() { "без категории" } else { category };
    let (level, outcome) = match error {
        None => ("info", "готово".to_string()),
        Some(error) => ("error", format!("ошибка: {error}")),
    };
    let mut message = format!("Портал: {category}, файлов {files}: {outcome}");
    if !skipped.is_empty() {
        message.push_str(&format!(
            "\nпропущено {}: нет в портале (отправлены на проверку или ещё не появились): {}",
            skipped.len(),
            skipped.join(", ")
        ));
    }
    for step in steps {
        message.push('\n');
        message.push_str(step);
    }
    (level, message)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_entry_has_a_summary_line_then_the_steps() {
        let steps = vec!["выбрано 2 файла".to_string(), "категория".to_string()];
        let (level, message) = log_entry("Animals", 2, &[], &steps, None);
        assert_eq!(level, "info");
        assert_eq!(message, "Портал: Animals, файлов 2: готово\nвыбрано 2 файла\nкатегория");
        let (level, message) = log_entry("", 1, &[], &[], Some("отменено"));
        assert_eq!(level, "error");
        assert_eq!(message, "Портал: без категории, файлов 1: ошибка: отменено");
    }

    #[test]
    fn group_events_serialize_in_camel_case() {
        let files = vec!["a.jpg".to_string()];
        let started = serde_json::to_value(group_started("Animals", "photo", &files)).unwrap();
        assert_eq!(
            started,
            serde_json::json!({"category": "Animals", "contentType": "photo", "files": ["a.jpg"], "status": "running", "error": null, "skipped": []})
        );
        let failed =
            serde_json::to_value(group_finished("Animals", "photo", &files, "error", Some("сбой"), &[])).unwrap();
        assert_eq!(failed["status"], "error");
        assert_eq!(failed["error"], "сбой");
    }

    #[test]
    fn state_reports_skipped_names() {
        let state = parse_state(r#"{"jobId":"j","status":"done","skipped":["b.jpg"]}"#).unwrap();
        assert_eq!(state.skipped, ["b.jpg"]);
        assert!(parse_state(r#"{"status":"done"}"#).unwrap().skipped.is_empty());
    }

    #[test]
    fn skipped_files_show_in_the_log_and_the_notification() {
        let skipped = vec!["b.jpg".to_string(), "c.jpg".to_string()];
        let (_, message) = log_entry("Food", 3, &skipped, &[], None);
        assert_eq!(
            message,
            "Портал: Food, файлов 3: готово\nпропущено 2: нет в портале (отправлены на проверку или ещё не появились): b.jpg, c.jpg"
        );
        let groups = [GroupOutcome { files: 3, skipped: 2, error: None }];
        let (_, body) = finish_notification(&groups, 0);
        assert_eq!(
            body,
            "Портал заполнен: 1 групп, 3 файлов, пропущено 2: нет в портале (отправлены на проверку или ещё не появились)"
        );
        let event = serde_json::to_value(group_finished("Food", &[], "done", None, &skipped)).unwrap();
        assert_eq!(event["skipped"], serde_json::json!(["b.jpg", "c.jpg"]));
    }

    #[test]
    fn state_carries_the_job_id() {
        let state = parse_state(r#"{"jobId":"j7","status":"running","steps":[]}"#).unwrap();
        assert_eq!(state.job_id.as_deref(), Some("j7"));
        let old = parse_state(r#"{"status":"done"}"#).unwrap();
        assert_eq!(old.job_id, None);
    }

    #[test]
    fn run_call_sends_the_job_id() {
        let options = FillOptions {
            category: "Food",
            content_type: "photo",
            generative_ai: false,
            fictional: false,
            save: false,
            job_id: "j9",
            files: None,
            skip_missing: false,
        };
        assert!(run_call(&options).unwrap().contains(r#""jobId":"j9""#));
    }

    #[test]
    fn next_step_decides_cancel_deadline_and_attempt_cap() {
        let missing = Some("на текущей странице портала нет файлов: a");
        let page = Some("не та страница портала, не найдено: a");
        let early = Duration::from_secs(10);
        assert_eq!(next_step(missing, true, 5, early, 1), Next::Cancel);
        assert_eq!(next_step(None, true, 5, early, 1), Next::Cancel);
        assert_eq!(next_step(None, false, 5, early, 1), Next::Finish);
        assert_eq!(next_step(Some("сбой"), false, 5, early, 1), Next::Finish);
        assert_eq!(next_step(missing, false, 0, early, 1), Next::Finish);
        assert_eq!(next_step(missing, false, 5, early, 50), Next::Retry);
        assert_eq!(next_step(missing, false, 5, Duration::from_secs(300), 1), Next::Finish);
        assert_eq!(next_step(page, false, 5, early, WRONG_PAGE_ATTEMPTS - 1), Next::Retry);
        assert_eq!(next_step(page, false, 5, early, WRONG_PAGE_ATTEMPTS), Next::Finish);
    }

    #[test]
    fn wrong_page_gets_its_own_notification() {
        let page = [GroupOutcome {
            files: 1, skipped: 0, error: Some("не та страница портала, не найдено: a")
        }];
        assert_eq!(finish_notification(&page, 5).1, WRONG_PAGE_ADVICE);
        assert_eq!(finish_notification(&page, 0).1, WRONG_PAGE_ADVICE);
    }

    #[test]
    fn finish_notification_covers_every_outcome() {
        let ok =
            [GroupOutcome { files: 2, skipped: 0, error: None }, GroupOutcome { files: 3, skipped: 0, error: None }];
        assert_eq!(finish_notification(&ok, 0).1, "Портал заполнен: 2 групп, 5 файлов");
        let cancelled = [GroupOutcome { files: 2, skipped: 0, error: Some(CANCELLED) }];
        assert_eq!(finish_notification(&cancelled, 5).1, "Заполнение отменено");
        let missing = [GroupOutcome {
            files: 1, skipped: 0, error: Some("на текущей странице портала нет файлов: a")
        }];
        assert_eq!(finish_notification(&missing, 5).1, "Файлы не появились в портале за 5 мин");
        assert!(finish_notification(&missing, 0).1.starts_with("Ошибка заполнения портала: на текущей"));
        let other = [GroupOutcome { files: 1, skipped: 0, error: Some("сбой") }];
        assert_eq!(finish_notification(&other, 5).1, "Ошибка заполнения портала: сбой");
    }

    #[test]
    fn retryable_errors_are_only_the_not_yet_listed_ones() {
        assert!(is_retryable_error("на текущей странице портала нет файлов (ищу только на ней): a.jpg"));
        assert!(is_retryable_error("не та страница портала, не найдено: a.jpg"));
        assert!(!is_retryable_error("категория не найдена"));
        assert!(!is_retryable_error(""));
    }

    #[test]
    fn retry_respects_the_deadline() {
        assert!(!can_retry(0, Duration::ZERO));
        assert!(can_retry(5, Duration::from_secs(299)));
        assert!(!can_retry(5, Duration::from_secs(300)));
    }

    #[test]
    fn minutes_left_rounds_up_and_stops_at_zero() {
        assert_eq!(minutes_left(5, Duration::ZERO), 5);
        assert_eq!(minutes_left(5, Duration::from_secs(181)), 2);
        assert_eq!(minutes_left(5, Duration::from_secs(600)), 0);
    }

    #[test]
    fn run_call_escapes_the_category() {
        let options = FillOptions {
            category: "a\"); alert(1); (\"",
            content_type: "illustration",
            generative_ai: true,
            fictional: false,
            save: true,
            job_id: "j1",
            files: None,
            skip_missing: false,
        };
        let call = run_call(&options).unwrap();
        assert!(call.starts_with("window.__stockPortal.run({"));
        let json = call.strip_prefix("window.__stockPortal.run(").unwrap().strip_suffix(')').unwrap();
        let back: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(back["category"], "a\"); alert(1); (\"");
        assert_eq!(back["contentType"], "illustration");
        assert_eq!(back["generativeAi"], true);
        assert_eq!(back["fictional"], false);
        assert_eq!(back["save"], true);
        assert!(back.get("files").is_none());
    }

    #[test]
    fn run_call_sends_the_files() {
        let files = vec!["a.jpg".to_string(), "b.jpg".to_string()];
        let options = FillOptions {
            category: "Food",
            content_type: "photo",
            generative_ai: false,
            fictional: false,
            save: false,
            job_id: "j2",
            files: Some(&files),
            skip_missing: true,
        };
        let call = run_call(&options).unwrap();
        let json = call.strip_prefix("window.__stockPortal.run(").unwrap().strip_suffix(')').unwrap();
        let back: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(back["files"], serde_json::json!(["a.jpg", "b.jpg"]));
        assert_eq!(back["skipMissing"], true);
    }

    #[test]
    fn groups_by_category_in_first_seen_order_and_flags_missing() {
        let groups = group_by_category([
            ("a.jpg", "7", "photo"),
            ("b.jpg", "", "photo"),
            ("c.jpg", "1", ""),
            ("d.jpg", "7", "photo"),
            ("e.jpg", "99", "illustration"),
        ]);
        let shape: Vec<(&str, Vec<&str>)> = groups
            .iter()
            .map(|group| (group.category.as_str(), group.files.iter().map(String::as_str).collect()))
            .collect();
        assert_eq!(shape, [("Food", vec!["a.jpg", "d.jpg"]), ("Animals", vec!["c.jpg"]), ("", vec!["b.jpg", "e.jpg"])]);
        assert!(group_by_category([]).is_empty());
    }

    #[test]
    fn groups_by_category_and_content_type() {
        let groups = group_by_category([
            ("a.jpg", "7", "photo"),
            ("b.jpg", "7", "illustration"),
            ("c.jpg", "7", ""),
            ("d.jpg", "7", "illustration"),
        ]);
        let shape: Vec<(&str, &str, Vec<&str>)> = groups
            .iter()
            .map(|g| (g.category.as_str(), g.content_type.as_str(), g.files.iter().map(String::as_str).collect()))
            .collect();
        assert_eq!(
            shape,
            [("Food", "photo", vec!["a.jpg", "c.jpg"]), ("Food", "illustration", vec!["b.jpg", "d.jpg"])]
        );
    }

    #[test]
    fn reads_only_uploaded_files_from_the_database() {
        let dir = tempfile::tempdir().unwrap();
        let conn = state::open_db(&dir.path().join("state.db")).unwrap();
        for (name, status, category) in
            [("a.jpg", "uploaded", "7"), ("b.jpg", "pending", "7"), ("c.jpg", "uploaded", "")]
        {
            conn.execute(
                "INSERT INTO files (path, filename, sha256, size, mtime_ns, root, status, category, updated_at) \
                 VALUES (?1, ?1, 'h', 1, 1, '/r', ?2, ?3, 'now')",
                rusqlite::params![name, status, category],
            )
            .unwrap();
        }
        let groups = uploaded_groups(&conn).unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!((groups[0].category.as_str(), &groups[0].files[..]), ("Food", &["a.jpg".to_string()][..]));
        assert_eq!(groups[1].category, "");
        assert_eq!(groups[0].content_type, "photo");
    }

    #[test]
    fn parses_double_encoded_state() {
        let inner = r#"{"status":"done","steps":["category","ai"]}"#;
        let outer = serde_json::to_string(inner).unwrap();
        let state = parse_state(&outer).unwrap();
        assert_eq!(state.status, Status::Done);
        assert_eq!(state.steps, ["category", "ai"]);
        assert_eq!(state.error, None);
    }

    #[test]
    fn parses_plain_object_state_with_error() {
        let state = parse_state(r#"{"status":"error","steps":[],"error":"нет поля"}"#).unwrap();
        assert!(state.status.is_final());
        assert_eq!(state.error.as_deref(), Some("нет поля"));
    }

    #[test]
    fn running_is_not_final() {
        assert!(!parse_state(r#"{"status":"running"}"#).unwrap().status.is_final());
    }

    #[test]
    fn idle_state_is_a_clear_error() {
        assert_eq!(parse_state(r#"{"status":"idle"}"#).unwrap_err(), "задача на странице не запущена");
        assert_eq!(parse_state("null").unwrap_err(), "задача на странице не запущена");
    }

    #[test]
    fn rejects_null_and_garbage() {
        assert!(parse_state("null").is_err());
        assert!(parse_state("not json").is_err());
        assert!(parse_state(r#""{\"status\":\"weird\"}""#).is_err());
    }
}
