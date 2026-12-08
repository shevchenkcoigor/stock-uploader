//! The "Проверить" buttons: Claude Code is installed and runs, the SFTP login works.

use std::ffi::OsStr;
use std::io::Read;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::Command;
use std::process::{Child, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::core::env;
use crate::core::host_keys::{self, HostKeyPrompt, RememberedKey};
use crate::core::process::quiet_command;
use crate::core::sftp::{self, ConnectError};
use crate::error::{AppError, AppResult};
use crate::settings::{claude_path_setting, host_keys_file, sftp_login};

const NETWORK_TIMEOUT: Duration = Duration::from_secs(20);
// The official installer downloads a binary; sign-in waits for the person in the browser.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(300);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(300);
const STATUS_TIMEOUT: Duration = Duration::from_secs(30);
const POLL_INTERVAL: Duration = Duration::from_millis(100);
// A grandchild (a browser, the `curl | bash` pipeline) may keep a pipe open after the program exited.
const READER_GRACE: Duration = Duration::from_secs(2);
// How much of a program's output is shown in the window.
const OUTPUT_TAIL_CHARS: usize = 600;
// The official installers. Fixed text, never built from user input.
const INSTALL_BASH: &str = "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash";
// Windows PowerShell 5.1: TLS 1.2 may be off by default, and the output is decoded here as UTF-8. A PowerShell
// error ends with exit code 1 and its message alone; a link is cut out of it, or `output_tail` would drop the line.
// A native program's non-zero exit does not throw: then `claude` is simply not found.
// No double quotes: the whole script is one argument.
const INSTALL_POWERSHELL: &str = concat!(
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; ",
    "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}; ",
    "try { [Net.ServicePointManager]::SecurityProtocol = ",
    "[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12; ",
    "irm https://claude.ai/install.ps1 | iex } ",
    r"catch { [Console]::Error.WriteLine(($_.Exception.Message -replace 'https?://\S+', '')); exit 1 }",
);
const CLAUDE_NOT_FOUND: &str =
    "Claude Code (`claude`) не найден. Установите его и войдите в аккаунт, либо укажите путь выше.";
// Test builds only: the program that stands in for the installer.
const E2E_INSTALLER_ENV: &str = "STOCK_E2E_CLAUDE_INSTALLER";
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

/// The outcome of "Проверить Claude" that is not an error: `claude` is either found or not installed.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ClaudeCheck {
    Found { message: String },
    Missing { message: String },
}

#[tauri::command]
pub async fn check_claude() -> AppResult<ClaudeCheck> {
    tauri::async_runtime::spawn_blocking(run_check_claude).await.map_err(|error| AppError::Check(error.to_string()))?
}

fn run_check_claude() -> AppResult<ClaudeCheck> {
    let Some(found) = find_claude(&claude_path_setting()) else {
        return Ok(ClaudeCheck::Missing { message: CLAUDE_NOT_FOUND.into() });
    };
    let version = claude_version(&found)?;
    Ok(ClaudeCheck::Found { message: format!("Claude найден: {}\nВерсия: {version}", found.display()) })
}

/// What `claude --version` prints; an error when the program does not start or fails.
fn claude_version(found: &Path) -> AppResult<String> {
    let output = quiet_command(found)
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
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Whether the installer has to run.
#[derive(Debug, PartialEq, Eq)]
enum InstallStep {
    AlreadyInstalled(PathBuf),
    RunInstaller,
}

fn install_step(found: Option<PathBuf>) -> InstallStep {
    found.map_or(InstallStep::RunInstaller, InstallStep::AlreadyInstalled)
}

/// A program of Windows itself by its full folder, so that nothing on PATH can stand in for it.
fn system32(system_root: Option<&OsStr>) -> PathBuf {
    let root = system_root.filter(|root| !root.is_empty()).unwrap_or(OsStr::new(r"C:\Windows"));
    Path::new(root).join("System32")
}

/// The program that installs Claude Code and its arguments.
#[derive(Debug, PartialEq, Eq)]
struct Installer {
    program: PathBuf,
    args: &'static [&'static str],
}

/// The official installer of this OS. A test build (`test_build`) never downloads or runs it: it gets only the
/// stand-in the harness names, or nothing.
fn installer(
    test_build: bool,
    stand_in: Option<&str>,
    windows: bool,
    system_root: Option<&OsStr>,
) -> Option<Installer> {
    if test_build {
        let program = stand_in.map(str::trim).filter(|program| !program.is_empty())?;
        return Some(Installer { program: program.into(), args: &[] });
    }
    Some(if windows {
        Installer {
            program: system32(system_root).join("WindowsPowerShell").join("v1.0").join("powershell.exe"),
            args: &["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", INSTALL_POWERSHELL],
        }
    } else {
        Installer { program: "bash".into(), args: &["-c", INSTALL_BASH] }
    })
}

/// Installs Claude Code with the official installer, then looks for it.
/// Does nothing when `claude` is already found.
#[tauri::command]
pub async fn install_claude() -> AppResult<String> {
    tauri::async_runtime::spawn_blocking(run_install_claude)
        .await
        .map_err(|error| AppError::Check(error.to_string()))?
}

fn run_install_claude() -> AppResult<String> {
    if let InstallStep::AlreadyInstalled(path) = install_step(find_claude(&claude_path_setting())) {
        let version = claude_version(&path)?;
        return Ok(format!("Claude уже установлен: {}\nВерсия: {version}", path.display()));
    }
    let stand_in = std::env::var(E2E_INSTALLER_ENV).ok();
    let system_root = std::env::var_os("SystemRoot");
    match installer(cfg!(feature = "e2e"), stand_in.as_deref(), cfg!(windows), system_root.as_deref()) {
        Some(Installer { program, args }) => install_with(program, args),
        None => install_report("", None),
    }
}

/// Runs an installer program, then looks for `claude` and reports.
fn install_with(program: impl AsRef<Path>, args: &[&str]) -> AppResult<String> {
    let captured = run_captured(program, args, INSTALL_TIMEOUT)
        .map_err(|error| AppError::Check(format!("Установщик не запустился: {error}")))?;
    if !captured.success {
        return Err(AppError::Check(format!("Установка не удалась:\n{}", output_tail(&captured.output()))));
    }
    install_report(&captured.output(), find_claude(&claude_path_setting()).as_deref())
}

/// Where the official installer puts `claude`, as the user of that OS writes it.
fn install_dir_hint(windows: bool) -> &'static str {
    if windows { r"%USERPROFILE%\.local\bin" } else { "~/.local/bin" }
}

/// The message after a successful installer run: its output and where `claude` is now.
fn install_report(installer_output: &str, found: Option<&Path>) -> AppResult<String> {
    let Some(path) = found else {
        return Err(AppError::Check(format!(
            "Установщик завершился, но `claude` не найден (ожидался в {}). Укажите путь вручную.\n{}",
            install_dir_hint(cfg!(windows)),
            output_tail(installer_output)
        )));
    };
    let found = format!("Claude найден: {}", path.display());
    let tail = output_tail(installer_output);
    Ok(if tail.is_empty() { found } else { format!("{tail}\n{found}") })
}

/// Signs in to Claude Code (opens the browser), then reports the account status.
#[tauri::command]
pub async fn login_claude() -> AppResult<String> {
    tauri::async_runtime::spawn_blocking(run_login_claude).await.map_err(|error| AppError::Check(error.to_string()))?
}

fn run_login_claude() -> AppResult<String> {
    let found = find_claude(&claude_path_setting()).ok_or_else(|| AppError::Check(CLAUDE_NOT_FOUND.into()))?;
    login_with(&found, LOGIN_TIMEOUT, STATUS_TIMEOUT)
}

/// What `claude auth status` reports; other fields (organization ids and the like) are never read.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthStatus {
    logged_in: Option<bool>,
    email: Option<String>,
    subscription_type: Option<String>,
    login_expires_at: Option<serde_json::Value>,
}

/// Parses the JSON of `auth status`; anything unreadable counts as "not logged in".
fn parse_auth_status(stdout: &str) -> AuthStatus {
    serde_json::from_str(stdout.trim()).unwrap_or_default()
}

/// The expiry as `YYYY-MM-DD` (UTC): an RFC 3339 string, a bare date, or epoch milliseconds.
fn expiry_date(value: &serde_json::Value) -> Option<String> {
    let date = match value {
        serde_json::Value::String(text) => match chrono::DateTime::parse_from_rfc3339(text) {
            Ok(moment) => moment.with_timezone(&chrono::Utc).date_naive(),
            Err(_) => chrono::NaiveDate::parse_from_str(text.get(..10)?, "%Y-%m-%d").ok()?,
        },
        serde_json::Value::Number(millis) => chrono::DateTime::from_timestamp_millis(millis.as_i64()?)?.date_naive(),
        _ => return None,
    };
    Some(date.format("%Y-%m-%d").to_string())
}

/// The short Russian summary of a logged-in account; `None` when not logged in.
fn login_summary(status: &AuthStatus, headline: &str) -> Option<String> {
    if status.logged_in != Some(true) {
        return None;
    }
    let mut lines = vec![match status.email.as_deref().filter(|email| !email.is_empty()) {
        Some(email) => format!("{headline}: {email}"),
        None => headline.to_string(),
    }];
    if let Some(plan) = status.subscription_type.as_deref().filter(|plan| !plan.is_empty()) {
        lines.push(format!("Тариф: {plan}"));
    }
    if let Some(date) = status.login_expires_at.as_ref().and_then(expiry_date) {
        lines.push(format!("Вход действует до: {date}"));
    }
    Some(lines.join("\n"))
}

/// `auth status` exits non-zero when logged out, so only its stdout matters.
fn auth_status(program: &str, timeout: Duration) -> AuthStatus {
    run_captured(program, &["auth", "status"], timeout)
        .map(|captured| parse_auth_status(&captured.stdout))
        .unwrap_or_default()
}

fn login_with(claude: &Path, login_timeout: Duration, status_timeout: Duration) -> AppResult<String> {
    let program = claude.to_string_lossy();
    if let Some(summary) = login_summary(&auth_status(&program, status_timeout), "Уже выполнен вход") {
        return Ok(summary);
    }
    let login = run_captured(&*program, &["auth", "login"], login_timeout)
        .map_err(|error| AppError::Check(format!("Вход не выполнен: {error}")))?;
    if !login.success {
        return Err(AppError::Check(format!("Вход не выполнен:\n{}", output_tail(&login.output()))));
    }
    login_summary(&auth_status(&program, status_timeout), "Вход выполнен")
        .ok_or_else(|| AppError::Check("Вход не выполнен".into()))
}

/// What a finished program printed (stdout, then stderr) and whether it exited with success.
#[derive(Debug)]
struct Captured {
    success: bool,
    stdout: String,
    stderr: String,
}

impl Captured {
    fn output(&self) -> String {
        format!("{}{}", self.stdout, self.stderr)
    }
}

/// Reads a pipe on its own thread into a shared buffer; the receiver gets a message when the pipe is closed.
fn drain<R: Read + Send + 'static>(mut pipe: R) -> (Arc<Mutex<Vec<u8>>>, Receiver<()>) {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let (done, finished) = mpsc::channel();
    let shared = Arc::clone(&buffer);
    std::thread::spawn(move || {
        let mut chunk = [0_u8; 4096];
        while let Ok(read) = pipe.read(&mut chunk) {
            if read == 0 {
                break;
            }
            shared.lock().unwrap_or_else(std::sync::PoisonError::into_inner).extend_from_slice(&chunk[..read]);
        }
        let _ = done.send(());
    });
    (buffer, finished)
}

/// What the reader has captured; waits at most until `deadline` for the pipe to close.
fn collect((buffer, finished): (Arc<Mutex<Vec<u8>>>, Receiver<()>), deadline: Instant) -> String {
    let _ = finished.recv_timeout(deadline.saturating_duration_since(Instant::now()));
    let bytes = buffer.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Kills the program and what it started: on Unix its process group (it was started as the group leader), on
/// Windows its process tree.
fn kill_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        // no libc crate here: the `kill` utility takes a negative pid as a process group
        let _ = Command::new("kill")
            .args(["-KILL", "--"])
            .arg(format!("-{}", child.id()))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        // `/T` finds the children through their parent, so this runs while the parent is still alive
        let taskkill = system32(std::env::var_os("SystemRoot").as_deref()).join("taskkill.exe");
        let _ = quiet_command(taskkill)
            .args(["/T", "/F", "/PID"])
            .arg(child.id().to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Runs a program with no stdin and kills it and its children after `timeout`.
fn run_captured(program: impl AsRef<Path>, args: &[&str], timeout: Duration) -> Result<Captured, String> {
    let program = program.as_ref();
    let mut command = quiet_command(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // Windows PowerShell 5.1 given the module paths of PowerShell 7 may fail to load its own cmdlets
    if program.ends_with("powershell.exe") {
        command.env_remove("PSModulePath");
    }
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    let mut child = command.spawn().map_err(|error| format!("`{}`: {error}", program.display()))?;
    let stdout = child.stdout.take().map(drain);
    let stderr = child.stderr.take().map(drain);
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() >= timeout => {
                kill_tree(&mut child);
                return Err(format!("не завершился за {} с", timeout.as_secs()));
            }
            Ok(None) => std::thread::sleep(POLL_INTERVAL),
            Err(error) => return Err(error.to_string()),
        }
    };
    let deadline = Instant::now() + READER_GRACE;
    let stdout = stdout.map(|reader| collect(reader, deadline)).unwrap_or_default();
    let stderr = stderr.map(|reader| collect(reader, deadline)).unwrap_or_default();
    Ok(Captured { success: status.success(), stdout, stderr })
}

/// The last lines worth showing: trimmed, at most `OUTPUT_TAIL_CHARS` characters from the end.
/// Lines with a link are dropped: a sign-in URL carries a one-time OAuth state.
fn output_tail(text: &str) -> String {
    let kept: Vec<&str> = text.lines().filter(|line| !line.contains("http://") && !line.contains("https://")).collect();
    let text = kept.join("\n");
    let text = text.trim();
    let skipped = text.chars().count().saturating_sub(OUTPUT_TAIL_CHARS);
    if skipped == 0 { text.to_string() } else { format!("…{}", text.chars().skip(skipped).collect::<String>()) }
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
    #[cfg(unix)]
    use crate::core::caption::tests::fake_claude;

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

    #[test]
    fn long_output_keeps_only_its_end() {
        assert_eq!(output_tail("  ok \n"), "ok");
        let long = format!("{}end", "я".repeat(OUTPUT_TAIL_CHARS));
        let shown = output_tail(&long);
        assert!(shown.starts_with('…') && shown.ends_with("яend"));
        assert_eq!(shown.chars().count(), OUTPUT_TAIL_CHARS + 1);
    }

    #[test]
    fn links_are_not_shown_in_failure_output() {
        let shown = output_tail("Opening browser\nVisit https://claude.ai/oauth?state=abc\nhttp://x\nlogin failed");
        assert_eq!(shown, "Opening browser\nlogin failed");
    }

    #[test]
    fn the_claude_check_is_tagged_for_the_window() {
        let found = serde_json::to_value(ClaudeCheck::Found { message: "m".into() }).unwrap();
        assert_eq!(found, serde_json::json!({ "kind": "found", "message": "m" }));
        let missing = serde_json::to_value(ClaudeCheck::Missing { message: "n".into() }).unwrap();
        assert_eq!(missing, serde_json::json!({ "kind": "missing", "message": "n" }));
    }

    #[cfg(unix)]
    #[test]
    fn a_grandchild_holding_the_pipe_does_not_block_the_result() {
        let started = Instant::now();
        let done = run_captured("sh", &["-c", "echo hi; sleep 30 &"], Duration::from_secs(10)).unwrap();
        assert!(done.success && done.stdout == "hi\n");
        assert!(started.elapsed() < Duration::from_secs(8));
    }

    #[cfg(unix)]
    #[test]
    fn a_timeout_kills_the_whole_pipeline() {
        let started = Instant::now();
        let error = run_captured("sh", &["-c", "sleep 30 | sleep 30"], Duration::from_millis(300)).unwrap_err();
        assert!(error.contains("не завершился"));
        assert!(started.elapsed() < Duration::from_secs(8));
    }

    #[cfg(unix)]
    #[test]
    fn a_failing_installer_shows_its_output_and_a_missing_one_is_reported() {
        let error = install_with("sh", &["-c", "echo boom; exit 2"]).unwrap_err().to_string();
        assert!(error.starts_with("Установка не удалась:") && error.contains("boom"));
        let missing = install_with("/nonexistent/installer", &[]).unwrap_err().to_string();
        assert!(missing.starts_with("Установщик не запустился"));
    }

    #[test]
    fn the_install_command_fails_when_the_download_fails() {
        assert!(INSTALL_BASH.starts_with("set -o pipefail;"));
        assert!(INSTALL_POWERSHELL.starts_with("$ErrorActionPreference = 'Stop';"));
        assert!(INSTALL_POWERSHELL.ends_with("exit 1 }"));
    }

    #[test]
    fn windows_runs_the_official_script_with_the_system_powershell() {
        let root = OsStr::new(r"D:\Win");
        let chosen = installer(false, Some("ignored"), true, Some(root)).unwrap();
        let expected = Path::new(root).join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
        assert_eq!(chosen.program, expected);
        let flags = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", INSTALL_POWERSHELL];
        assert_eq!(chosen.args, flags);
        assert!(INSTALL_POWERSHELL.contains("irm https://claude.ai/install.ps1 | iex"));
        assert!(INSTALL_POWERSHELL.contains("Tls12") && !INSTALL_POWERSHELL.contains('"'));
        // without SystemRoot it is still a full path, never a PATH lookup
        let fallback = Path::new(r"C:\Windows").join("System32");
        assert_eq!(system32(None), fallback);
        assert_eq!(system32(Some(OsStr::new(""))), fallback);
    }

    #[test]
    fn other_systems_run_the_shell_installer() {
        let chosen = installer(false, None, false, None).unwrap();
        assert_eq!(chosen, Installer { program: "bash".into(), args: &["-c", INSTALL_BASH] });
    }

    #[test]
    fn a_test_build_runs_only_the_stand_in() {
        for windows in [false, true] {
            let chosen = installer(true, Some(" /tmp/fake.exe "), windows, None).unwrap();
            assert_eq!(chosen, Installer { program: "/tmp/fake.exe".into(), args: &[] });
            assert_eq!(installer(true, None, windows, None), None);
            assert_eq!(installer(true, Some("  "), windows, None), None);
        }
    }

    /// The real wrapper in the real Windows PowerShell, with the download replaced by a local failure or success.
    #[cfg(windows)]
    #[test]
    fn the_powershell_wrapper_reports_failure_and_success() {
        let run = |body: &str| {
            let script = INSTALL_POWERSHELL.replace("irm https://claude.ai/install.ps1 | iex", body);
            assert!(!script.contains("install.ps1"), "the real installer must not run in a test");
            let Installer { program, args } = installer(false, None, true, std::env::var_os("SystemRoot").as_deref())
                .expect("an installer outside a test build");
            let mut args = args.to_vec();
            *args.last_mut().unwrap() = &script;
            run_captured(program, &args, Duration::from_secs(60)).unwrap()
        };
        let failed = run("Write-Error 'сбой, see https://example.com/x'");
        assert!(!failed.success);
        assert_eq!(output_tail(&failed.output()), "сбой, see");
        let done = run("Write-Output 'готово'");
        assert!(done.success);
        assert_eq!(output_tail(&done.output()), "готово");
    }

    #[cfg(windows)]
    #[test]
    fn a_timeout_kills_the_grandchildren_too() {
        let dir = tempfile::tempdir().unwrap();
        let (outer, inner) = (dir.path().join("outer.cmd"), dir.path().join("inner.cmd"));
        std::fs::write(&outer, "@cmd /c \"%~dp0inner.cmd\"\r\n").unwrap();
        std::fs::write(&inner, "@ping -n 3 127.0.0.1 >NUL\r\n@echo x>\"%~dp0survived\"\r\n").unwrap();
        let error = run_captured(&outer, &[], Duration::from_millis(500)).unwrap_err();
        assert!(error.contains("не завершился"));
        // longer than the grandchild's two seconds of waiting
        std::thread::sleep(Duration::from_secs(3));
        assert!(!dir.path().join("survived").exists());
    }

    #[test]
    fn the_install_report_names_where_claude_is() {
        let path = Path::new("/home/u/.local/bin/claude");
        assert_eq!(install_report("", Some(path)).unwrap(), "Claude найден: /home/u/.local/bin/claude");
        let text = install_report("done\n", Some(path)).unwrap();
        assert_eq!(text, "done\nClaude найден: /home/u/.local/bin/claude");
        let missing = install_report("done", None).unwrap_err().to_string();
        assert!(missing.contains("не найден") && missing.contains("done"));
        assert!(missing.contains(install_dir_hint(cfg!(windows))));
    }

    #[test]
    fn the_install_folder_is_spelled_for_the_system() {
        assert_eq!(install_dir_hint(true), r"%USERPROFILE%\.local\bin");
        assert_eq!(install_dir_hint(false), "~/.local/bin");
    }

    #[test]
    fn the_installer_runs_only_when_claude_is_missing() {
        let path = PathBuf::from("/home/u/.local/bin/claude");
        assert_eq!(install_step(Some(path.clone())), InstallStep::AlreadyInstalled(path));
        assert_eq!(install_step(None), InstallStep::RunInstaller);
    }

    #[cfg(unix)]
    #[test]
    fn the_version_comes_from_the_program_or_its_failure() {
        let dir = tempfile::tempdir().unwrap();
        let claude = fake_claude(dir.path(), "2.1.0 (Claude Code)\n", 0);
        assert_eq!(claude_version(Path::new(&claude)).unwrap(), "2.1.0 (Claude Code)");
        std::fs::write(format!("{claude}.exit"), "1").unwrap();
        assert!(claude_version(Path::new(&claude)).unwrap_err().to_string().contains("завершился с ошибкой"));
        assert!(claude_version(Path::new("/nonexistent/claude")).unwrap_err().to_string().contains("не запустился"));
    }

    #[cfg(unix)]
    #[test]
    fn a_program_is_captured_and_timed_out() {
        let ok = run_captured("sh", &["-c", "echo out; echo err >&2"], Duration::from_secs(10)).unwrap();
        assert!(ok.success);
        assert_eq!(ok.output(), "out\nerr\n");
        let failed = run_captured("sh", &["-c", "echo bad; exit 3"], Duration::from_secs(10)).unwrap();
        assert!(!failed.success && failed.output() == "bad\n");
        let slow = run_captured("sleep", &["5"], Duration::from_millis(200)).unwrap_err();
        assert!(slow.contains("не завершился"));
        assert!(run_captured("/nonexistent/claude", &[], Duration::from_secs(1)).is_err());
    }

    #[cfg(unix)]
    const SECS_30: Duration = Duration::from_secs(30);

    #[cfg(unix)]
    #[test]
    fn a_logged_in_account_skips_the_login() {
        let dir = tempfile::tempdir().unwrap();
        let claude = fake_claude(dir.path(), "", 0);
        std::fs::write(
            format!("{claude}.status"),
            r#"{"loggedIn":true,"email":"me@example.com","subscriptionType":"max","loginExpiresAt":"2027-01-05T10:00:00Z","orgId":"secret"}"#,
        )
        .unwrap();
        let shown = login_with(Path::new(&claude), SECS_30, SECS_30).unwrap();
        assert_eq!(shown, "Уже выполнен вход: me@example.com\nТариф: max\nВход действует до: 2027-01-05");
        assert_eq!(std::fs::read_to_string(format!("{claude}.auth-args")).unwrap(), "auth status\n");
    }

    #[cfg(unix)]
    #[test]
    fn the_default_status_shows_only_the_email() {
        let dir = tempfile::tempdir().unwrap();
        let claude = fake_claude(dir.path(), "", 0);
        let shown = login_with(Path::new(&claude), SECS_30, SECS_30).unwrap();
        assert_eq!(shown, "Уже выполнен вход: me@example.com");
    }

    #[cfg(unix)]
    #[test]
    fn a_logged_out_account_logs_in_then_reads_the_status() {
        let dir = tempfile::tempdir().unwrap();
        let claude = fake_claude(dir.path(), "", 0);
        std::fs::write(format!("{claude}.status-before"), r#"{"loggedIn":false}"#).unwrap();
        std::fs::write(
            format!("{claude}.status"),
            r#"{"loggedIn":true,"email":"me@example.com","subscriptionType":"pro"}"#,
        )
        .unwrap();
        let shown = login_with(Path::new(&claude), SECS_30, SECS_30).unwrap();
        assert_eq!(shown, "Вход выполнен: me@example.com\nТариф: pro");
        let calls = std::fs::read_to_string(format!("{claude}.auth-args")).unwrap();
        assert_eq!(calls, "auth status\nauth login\nauth status\n");
    }

    #[cfg(unix)]
    #[test]
    fn a_login_that_leaves_the_account_logged_out_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let claude = fake_claude(dir.path(), "", 0);
        std::fs::write(format!("{claude}.status-before"), r#"{"loggedIn":false}"#).unwrap();
        std::fs::write(format!("{claude}.status"), r#"{"loggedIn":false}"#).unwrap();
        let error = login_with(Path::new(&claude), SECS_30, SECS_30).unwrap_err();
        assert_eq!(error.to_string(), "Вход не выполнен");
    }

    #[test]
    fn auth_status_json_is_summarised_without_extra_fields() {
        let full = parse_auth_status(
            r#"{"loggedIn":true,"email":"a@b.c","subscriptionType":"max","loginExpiresAt":"2027-03-09T23:59:59+00:00","orgId":"ORG-42"}"#,
        );
        let shown = login_summary(&full, "Вход выполнен").unwrap();
        assert_eq!(shown, "Вход выполнен: a@b.c\nТариф: max\nВход действует до: 2027-03-09");
        assert!(!shown.contains("ORG-42"));

        let bare = parse_auth_status(r#"{"loggedIn":true,"email":"a@b.c"}"#);
        assert_eq!(login_summary(&bare, "Уже выполнен вход").unwrap(), "Уже выполнен вход: a@b.c");
        let no_email = parse_auth_status(r#"{"loggedIn":true}"#);
        assert_eq!(login_summary(&no_email, "Вход выполнен").unwrap(), "Вход выполнен");
    }

    #[test]
    fn logged_out_or_unreadable_status_is_not_logged_in() {
        assert!(login_summary(&parse_auth_status(r#"{"loggedIn":false,"email":"a@b.c"}"#), "h").is_none());
        assert!(login_summary(&parse_auth_status(r#"{}"#), "h").is_none());
        assert!(login_summary(&parse_auth_status("Not logged in"), "h").is_none());
        assert!(login_summary(&parse_auth_status(""), "h").is_none());
    }

    #[test]
    fn the_expiry_is_formatted_as_a_date() {
        use serde_json::json;
        assert_eq!(expiry_date(&json!("2027-01-05T23:30:00Z")).as_deref(), Some("2027-01-05"));
        assert_eq!(expiry_date(&json!("2027-01-05T23:30:00-05:00")).as_deref(), Some("2027-01-06"));
        assert_eq!(expiry_date(&json!("2027-01-05")).as_deref(), Some("2027-01-05"));
        assert_eq!(expiry_date(&json!(1_798_000_000_000_i64)).as_deref(), Some("2026-12-23"));
        assert_eq!(expiry_date(&json!("soon")), None);
        assert_eq!(expiry_date(&json!(null)), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_login_shows_the_output() {
        let dir = tempfile::tempdir().unwrap();
        let claude = fake_claude(dir.path(), "", 0);
        std::fs::write(format!("{claude}.status-before"), r#"{"loggedIn":false}"#).unwrap();
        std::fs::write(format!("{claude}.login-exit"), "1").unwrap();
        let error = login_with(Path::new(&claude), SECS_30, SECS_30).unwrap_err();
        assert!(error.to_string().starts_with("Вход не выполнен:"));
        assert!(error.to_string().contains("login failed"));
    }
}
