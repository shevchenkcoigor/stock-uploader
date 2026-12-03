//! The "Проверить" buttons: Claude Code is installed and runs, the SFTP login works.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::Serialize;

use crate::core::env;
use crate::core::host_keys::{self, HostKeyPrompt, RememberedKey};
use crate::core::sftp::{self, ConnectError};
use crate::error::{AppError, AppResult};
use crate::settings::{claude_path_setting, host_keys_file, sftp_login};

const NETWORK_TIMEOUT: Duration = Duration::from_secs(20);
const CLAUDE_ENV: &str = "STOCK_CLAUDE_PATH";
const LEGACY_CLAUDE_ENV: &str = "ADOBE_CLAUDE_PATH";
// Apps started from Finder do not get the shell's PATH, so look where Claude Code usually installs itself.
const CLAUDE_DIRS: [&str; 6] =
    ["~/.local/bin", "~/.claude/local", "~/.npm-global/bin", "~/.bun/bin", "/opt/homebrew/bin", "/usr/local/bin"];

fn home_relative(dir: &str) -> PathBuf {
    match dir.strip_prefix("~/") {
        Some(rest) => dirs::home_dir().unwrap_or_default().join(rest),
        None => PathBuf::from(dir),
    }
}

fn nvm_bins() -> Vec<PathBuf> {
    let versions = home_relative("~/.nvm/versions/node");
    std::fs::read_dir(versions)
        .map(|entries| entries.flatten().map(|entry| entry.path().join("bin")).collect())
        .unwrap_or_default()
}

/// File names Claude Code installs as: a native `.exe` is preferred over the npm `.cmd` shim on Windows.
fn claude_names(windows: bool) -> &'static [&'static str] {
    if windows { &["claude.exe", "claude.cmd"] } else { &["claude"] }
}

/// The usual Windows install directories (native installer, npm, `claude migrate-installer`).
fn windows_dirs(home: &Path, appdata: Option<&Path>, local_appdata: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = vec![home.join(".local").join("bin"), home.join(".claude").join("local")];
    if let Some(appdata) = appdata {
        dirs.push(appdata.join("npm"));
    }
    if let Some(local) = local_appdata {
        dirs.push(local.join("Programs").join("claude"));
        dirs.push(local.join("Programs").join("claude-code"));
    }
    dirs.push(home.join(".bun").join("bin"));
    dirs
}

/// Every candidate executable: each directory in order, and in it each name in order.
fn candidates(dirs: impl IntoIterator<Item = PathBuf>, names: &[&str]) -> Vec<PathBuf> {
    dirs.into_iter().flat_map(|dir| names.iter().map(move |name| dir.join(name))).collect()
}

fn usual_dirs() -> Vec<PathBuf> {
    if cfg!(windows) {
        let var = |name| std::env::var_os(name).map(PathBuf::from);
        windows_dirs(&dirs::home_dir().unwrap_or_default(), var("APPDATA").as_deref(), var("LOCALAPPDATA").as_deref())
    } else {
        CLAUDE_DIRS.iter().map(|dir| home_relative(dir)).chain(nvm_bins()).collect()
    }
}

fn on_path() -> Vec<PathBuf> {
    std::env::var_os("PATH").map(|paths| std::env::split_paths(&paths).collect()).unwrap_or_default()
}

/// The configured path (setting, then the env variable), else the first `claude` on PATH or a usual dir.
/// A test build (the `e2e` feature) runs only the stand-in named by the env variable, never an installed one.
pub fn find_claude(configured: &str) -> Option<PathBuf> {
    let stand_in_only = cfg!(feature = "e2e");
    let configured = if stand_in_only || configured.trim().is_empty() {
        env::var(CLAUDE_ENV, LEGACY_CLAUDE_ENV).and_then(|value| value.into_string().ok()).unwrap_or_default()
    } else {
        configured.to_string()
    };
    if !configured.trim().is_empty() {
        let path = PathBuf::from(configured.trim());
        return path.exists().then_some(path);
    }
    if stand_in_only {
        return None;
    }
    candidates(on_path().into_iter().chain(usual_dirs()), claude_names(cfg!(windows)))
        .into_iter()
        .find(|path| is_file(path))
}

fn is_file(path: &Path) -> bool {
    path.is_file()
}

#[tauri::command]
pub async fn check_claude() -> AppResult<String> {
    tauri::async_runtime::spawn_blocking(run_check_claude).await.map_err(|error| AppError::Check(error.to_string()))?
}

fn run_check_claude() -> AppResult<String> {
    let found = find_claude(&claude_path_setting()).ok_or_else(|| {
        AppError::Check(
            "Claude Code (`claude`) не найден. Установите его и войдите в аккаунт, либо укажите путь выше.".into(),
        )
    })?;
    let output = Command::new(&found)
        .arg("--version")
        .stdin(Stdio::null())
        .output()
        .map_err(|error| AppError::Check(format!("`{}` не запустился: {error}", found.display())))?;
    if !output.status.success() {
        return Err(AppError::Check(format!(
            "`{} --version` завершился с ошибкой: {}",
            found.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(format!("Claude найден: {}\nВерсия: {}", found.display(), String::from_utf8_lossy(&output.stdout).trim()))
}

/// The outcome of "Проверить SFTP" that is not an error.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SftpCheck {
    Ok {
        message: String,
    },
    /// The server's key is not the expected one: the user has to accept it before the password is sent.
    HostKey {
        prompt: HostKeyPrompt,
    },
}

#[tauri::command]
pub async fn check_sftp() -> AppResult<SftpCheck> {
    tauri::async_runtime::spawn_blocking(run_check_sftp).await.map_err(|error| AppError::Check(error.to_string()))?
}

/// Connects and logs in without transferring anything.
fn run_check_sftp() -> AppResult<SftpCheck> {
    let login = sftp_login()?;
    let mut remembered = None;
    let outcome = sftp::log_in(&login.as_login(), &host_keys_file(), NETWORK_TIMEOUT, &mut |key| {
        remembered = Some(key);
    });
    match outcome {
        Ok(_session) => {
            let message = format!("Вход выполнен: {}@{}:{}", login.user, login.host, login.port);
            Ok(SftpCheck::Ok { message: with_remembered(message, remembered.as_ref()) })
        }
        Err(ConnectError::HostKey(prompt)) => Ok(SftpCheck::HostKey { prompt }),
        // a refused password leaves the first key stored, so its fingerprint is shown here too
        Err(ConnectError::Failed(error)) => {
            Err(AppError::Check(with_remembered(capitalized(&error), remembered.as_ref())))
        }
    }
}

/// Adds the fingerprint of a key remembered on this very connection to what the window shows.
fn with_remembered(message: String, remembered: Option<&RememberedKey>) -> String {
    match remembered {
        Some(RememberedKey { host, port, fingerprint }) => {
            format!("{message}\nКлюч сервера {host}:{port} запомнен: {fingerprint}")
        }
        None => message,
    }
}

/// Stores the unexpected server key the user was shown and accepted; the next connection is verified against it.
#[tauri::command]
pub async fn trust_sftp_host_key(host: String, port: u16, fingerprint: String) -> AppResult<()> {
    // off the UI thread: saving waits for the file lock
    tauri::async_runtime::spawn_blocking(move || {
        host_keys::trust(&host_keys_file(), &host, port, &fingerprint)
            .map_err(|error| AppError::Check(capitalized(&error)))
    })
    .await
    .map_err(|error| AppError::Check(error.to_string()))?
}

/// The core's messages continue a sentence; shown alone they start one.
fn capitalized(text: &str) -> String {
    let mut rest = text.chars();
    rest.next().map(|first| first.to_uppercase().chain(rest).collect()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_check_result_is_tagged_for_the_window() {
        let ok = SftpCheck::Ok { message: "m".into() };
        assert_eq!(serde_json::to_value(ok).unwrap(), serde_json::json!({ "kind": "ok", "message": "m" }));

        let prompt = HostKeyPrompt {
            host: "h".into(),
            port: 22,
            key_type: "ssh-rsa".into(),
            fingerprint: "SHA256:new".into(),
            previous_fingerprint: "SHA256:old".into(),
        };
        let asked = serde_json::to_value(SftpCheck::HostKey { prompt }).unwrap();
        assert_eq!(asked["kind"], "hostKey");
        assert_eq!(asked["prompt"]["previousFingerprint"], "SHA256:old");
    }

    #[test]
    fn a_newly_remembered_key_is_named_in_the_message() {
        assert_eq!(with_remembered("ok".into(), None), "ok");
        let key = RememberedKey { host: "h".into(), port: 22, fingerprint: "SHA256:first".into() };
        assert_eq!(with_remembered("ok".into(), Some(&key)), "ok\nКлюч сервера h:22 запомнен: SHA256:first");
    }

    #[test]
    fn a_message_shown_alone_starts_with_a_capital() {
        assert_eq!(capitalized("нет соединения: x"), "Нет соединения: x");
        assert_eq!(capitalized(""), "");
    }

    #[test]
    fn the_first_existing_candidate_wins_and_exe_beats_cmd() {
        let (first, second) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::fs::write(first.path().join("claude.cmd"), "").unwrap();
        std::fs::write(second.path().join("claude.exe"), "").unwrap();
        let dirs = [first.path().to_path_buf(), second.path().to_path_buf()];
        let found = candidates(dirs.clone(), claude_names(true)).into_iter().find(|path| is_file(path));
        assert_eq!(found, Some(first.path().join("claude.cmd")));
        std::fs::write(first.path().join("claude.exe"), "").unwrap();
        let found = candidates(dirs, claude_names(true)).into_iter().find(|path| is_file(path));
        assert_eq!(found, Some(first.path().join("claude.exe")));
    }
}
