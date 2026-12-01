//! Pure helpers for driving the Adobe Stock portal page: the options sent to the injected script and the
//! parsing of the state it reports back. No Tauri types.

use serde::{Deserialize, Serialize};

/// What the injected script is asked to fill in on the portal.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FillOptions<'a> {
    pub category: &'a str,
    pub generative_ai: bool,
    pub fictional: bool,
    pub save: bool,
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
        let options =
            FillOptions { category: "a\"); alert(1); (\"", generative_ai: true, fictional: false, save: true };
        let call = run_call(&options).unwrap();
        assert!(call.starts_with("window.__stockPortal.run({"));
        let json = call.strip_prefix("window.__stockPortal.run(").unwrap().strip_suffix(')').unwrap();
        let back: serde_json::Value = serde_json::from_str(json).unwrap();
        assert_eq!(back["category"], "a\"); alert(1); (\"");
        assert_eq!(back["generativeAi"], true);
        assert_eq!(back["fictional"], false);
        assert_eq!(back["save"], true);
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
