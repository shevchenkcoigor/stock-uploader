//! Pure helpers for driving the Adobe Stock portal page: the options sent to the injected script and the
//! parsing of the state it reports back. No Tauri types.

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::core::{categories, state};
use crate::error::AppResult;

/// What the injected script is asked to fill in on the portal.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FillOptions<'a> {
    pub category: &'a str,
    pub generative_ai: bool,
    pub fictional: bool,
    pub save: bool,
    /// Portal file names to select first; the script errors if any is missing on the page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<&'a [String]>,
}

/// The files of one category to fill in together, or the files that cannot be sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CategoryGroup {
    /// The portal's category label; empty for the files that have no (known) category.
    pub category: String,
    pub files: Vec<String>,
}

/// Groups `(flat file name, stored category code)` pairs by the portal's category label, in order of first
/// appearance. Files without a known category go last in one group with an empty label.
pub fn group_by_category<'a>(files: impl IntoIterator<Item = (&'a str, &'a str)>) -> Vec<CategoryGroup> {
    let mut groups: Vec<CategoryGroup> = Vec::new();
    let mut missing = Vec::new();
    for (name, code) in files {
        let Some(label) = categories::category_name(code) else {
            missing.push(name.to_string());
            continue;
        };
        match groups.iter_mut().find(|group| group.category == label) {
            Some(group) => group.files.push(name.to_string()),
            None => groups.push(CategoryGroup { category: label.to_string(), files: vec![name.to_string()] }),
        }
    }
    if !missing.is_empty() {
        groups.push(CategoryGroup { category: String::new(), files: missing });
    }
    groups
}

/// Groups the files with status `uploaded` by category; reads only.
pub fn uploaded_groups(conn: &Connection) -> AppResult<Vec<CategoryGroup>> {
    let rows = state::uploaded_categories(conn)?;
    Ok(group_by_category(rows.iter().map(|(name, code)| (name.as_str(), code.as_str()))))
}

/// The JS call that starts the script; the options are JSON-encoded, never spliced in as text.
pub fn run_call(options: &FillOptions) -> Result<String, serde_json::Error> {
    Ok(format!("window.__stockPortal.run({})", serde_json::to_string(options)?))
}

/// The JS expression whose value is the script's current state.
pub const STATE_CALL: &str = "window.__stockPortal.state()";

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
    pub status: Status,
    #[serde(default)]
    pub steps: Vec<String>,
    #[serde(default)]
    pub error: Option<String>,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_call_escapes_the_category() {
        let options = FillOptions {
            category: "a\"); alert(1); (\"",
            generative_ai: true,
            fictional: false,
            save: true,
            files: None,
        };
        let call = run_call(&options).unwrap();
        assert!(call.starts_with("window.__stockPortal.run({"));
        let json = call.strip_prefix("window.__stockPortal.run(").unwrap().strip_suffix(')').unwrap();
        let back: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(back["category"], "a\"); alert(1); (\"");
        assert_eq!(back["generativeAi"], true);
        assert_eq!(back["fictional"], false);
        assert_eq!(back["save"], true);
        assert!(back.get("files").is_none());
    }

    #[test]
    fn run_call_sends_the_files() {
        let files = vec!["a.jpg".to_string(), "b.jpg".to_string()];
        let options =
            FillOptions { category: "Food", generative_ai: false, fictional: false, save: false, files: Some(&files) };
        let call = run_call(&options).unwrap();
        let json = call.strip_prefix("window.__stockPortal.run(").unwrap().strip_suffix(')').unwrap();
        let back: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(back["files"], serde_json::json!(["a.jpg", "b.jpg"]));
    }

    #[test]
    fn groups_by_category_in_first_seen_order_and_flags_missing() {
        let groups =
            group_by_category([("a.jpg", "7"), ("b.jpg", ""), ("c.jpg", "1"), ("d.jpg", "7"), ("e.jpg", "99")]);
        let shape: Vec<(&str, Vec<&str>)> = groups
            .iter()
            .map(|group| (group.category.as_str(), group.files.iter().map(String::as_str).collect()))
            .collect();
        assert_eq!(shape, [("Food", vec!["a.jpg", "d.jpg"]), ("Animals", vec!["c.jpg"]), ("", vec!["b.jpg", "e.jpg"])]);
        assert!(group_by_category([]).is_empty());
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
