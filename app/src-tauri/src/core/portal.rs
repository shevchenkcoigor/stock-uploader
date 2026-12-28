//! Pure helpers for driving the Adobe Stock portal page: the options sent to the injected script and the
//! parsing of the state it reports back. No Tauri types.

use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use url::Url;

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
    /// With `files` and `skip_missing=false`, pages before the missing file may already be filled and saved before the error.
    pub skip_missing: bool,
}

/// The files of one category and File type to fill in together, or the files that cannot be sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CategoryGroup {
    /// The portal's category label; empty for the files that have no (known) category.
    pub category: String,
    /// `photo` or `illustration`.
    pub content_type: String,
    /// The «generative AI» tick of every file in the group.
    pub generative_ai: bool,
    /// The «fictional people and property» tick; false whenever `generative_ai` is.
    pub fictional: bool,
    pub files: Vec<String>,
}

/// One file as the portal grouping sees it.
#[derive(Debug, Clone, Copy)]
pub struct FillFile<'a> {
    /// Flat SFTP name.
    pub name: &'a str,
    /// Stored category code.
    pub category: &'a str,
    /// Stored File type.
    pub content_type: &'a str,
    pub generative_ai: bool,
    /// As stored: only counts while `generative_ai` is on.
    pub fictional: bool,
}

/// Groups files by the portal's category label, File type and AI ticks, in order of first appearance. Fictional only
/// counts with generative AI. Files without a known category go last, one group per tick pair, with an empty label
/// (their type is the default).
pub fn group_by_category<'a>(files: impl IntoIterator<Item = FillFile<'a>>) -> Vec<CategoryGroup> {
    let mut groups: Vec<CategoryGroup> = Vec::new();
    let mut missing: Vec<CategoryGroup> = Vec::new();
    for file in files {
        let (label, content_type, known) = match categories::category_name(file.category) {
            Some(label) => (label, state::effective_content_type(file.content_type), true),
            None => ("", state::DEFAULT_CONTENT_TYPE, false),
        };
        let fictional = file.generative_ai && file.fictional;
        let target = if known { &mut groups } else { &mut missing };
        let found = target.iter_mut().find(|group| {
            group.category == label
                && group.content_type == content_type
                && group.generative_ai == file.generative_ai
                && group.fictional == fictional
        });
        match found {
            Some(group) => group.files.push(file.name.to_string()),
            None => target.push(CategoryGroup {
                category: label.to_string(),
                content_type: content_type.to_string(),
                generative_ai: file.generative_ai,
                fictional,
                files: vec![file.name.to_string()],
            }),
        }
    }
    groups.extend(missing);
    groups
}

/// Groups the files with status `uploaded` by category, File type and AI ticks; with `only` just those flat names.
/// Reads only.
pub fn uploaded_groups(conn: &Connection, only: Option<&[String]>) -> AppResult<Vec<CategoryGroup>> {
    let rows = state::uploaded_categories(conn)?;
    let wanted = |name: &str| only.is_none_or(|names| names.iter().any(|candidate| candidate == name));
    Ok(group_by_category(rows.iter().filter(|row| wanted(&row.name)).map(|row| FillFile {
        name: &row.name,
        category: &row.category,
        content_type: &row.content_type,
        generative_ai: row.generative_ai,
        fictional: row.fictional,
    })))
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

/// The expression that tells how far the page is loaded. The blank page a webview starts with is `complete` too,
/// so it counts as no page.
pub const LOAD_STATE_CALL: &str = r#"location.protocol === "about:" ? "" : document.readyState"#;

/// How far the page in the portal webview is loaded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageLoad {
    /// No page answers: the first one has not arrived yet (the webview drops the answer until then).
    Absent,
    /// The page is there, but not all of it.
    Loading,
    Complete,
    /// The portal webview is gone: there is nothing left to wait for.
    Closed,
}

/// Reads what `eval_with_callback` delivers for `LOAD_STATE_CALL`.
pub fn parse_page_load(callback_value: &str) -> PageLoad {
    match serde_json::from_str::<String>(callback_value).as_deref() {
        Ok("complete") => PageLoad::Complete,
        Ok("loading" | "interactive") => PageLoad::Loading,
        _ => PageLoad::Absent,
    }
}

/// How waiting for the page ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoadWait {
    /// There is a page to work with.
    Loaded,
    Cancelled,
    /// No page arrived in time.
    TimedOut,
    /// The portal was closed.
    Closed,
}

/// The error for a page that did not arrive in time.
pub const NOT_LOADED: &str = "страница портала не загрузилась, проверьте сеть и попробуйте ещё раз";

/// The error for a portal that was closed during a run.
pub const PORTAL_CLOSED: &str = "окно портала закрыто, заполнение прервано";

/// Asks `probe` every `poll` until the page is complete. A page that is still loading after `timeout` is used as it
/// is (a hanging image or tracker must not stop the fill); only no page at all is `TimedOut`. A closed portal
/// ends the wait at once.
pub fn wait_for_page(
    mut probe: impl FnMut() -> PageLoad,
    cancelled: impl Fn() -> bool,
    timeout: Duration,
    poll: Duration,
) -> LoadWait {
    let started = Instant::now();
    loop {
        if cancelled() {
            return LoadWait::Cancelled;
        }
        let load = probe();
        match load {
            PageLoad::Complete => return LoadWait::Loaded,
            PageLoad::Closed => return LoadWait::Closed,
            PageLoad::Absent | PageLoad::Loading => {}
        }
        if started.elapsed() >= timeout {
            return if load == PageLoad::Loading { LoadWait::Loaded } else { LoadWait::TimedOut };
        }
        std::thread::sleep(poll);
    }
}

/// Waits `duration`, asking every `poll` whether the run was cancelled or the portal closed: either ends the wait
/// at once (`Cancelled` wins), otherwise it ends `Ready`.
pub fn pause(cancelled: impl Fn() -> bool, closed: impl Fn() -> bool, duration: Duration, poll: Duration) -> Round {
    let started = Instant::now();
    loop {
        if cancelled() {
            return Round::Cancelled;
        }
        if closed() {
            return Round::Closed;
        }
        let left = duration.saturating_sub(started.elapsed());
        if left.is_zero() {
            return Round::Ready;
        }
        std::thread::sleep(poll.min(left));
    }
}

/// Start of the error that the page script gives when the files are not on the current Uploads page.
const FILES_MISSING_PREFIX: &str = "в портале нет файлов";
/// Start of the error that the page script gives when the page is not the expected one.
const WRONG_PAGE_PREFIX: &str = "не та страница портала";

/// Where the portal window is, compared with the page the fill needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageCheck {
    /// The target page: fill.
    Right,
    /// Another page of the same site: navigate to the target.
    Navigate,
    /// Another site (for example the Adobe login): leave it alone, a login may be in progress.
    Elsewhere,
}

/// Whether `segment` is a locale path segment: `en`, or `en-US`.
fn is_locale(segment: &str) -> bool {
    let mut parts = segment.split('-');
    let language = parts.next().unwrap_or("");
    let region = parts.next();
    parts.next().is_none()
        && language.len() == 2
        && language.bytes().all(|byte| byte.is_ascii_lowercase())
        && region.is_none_or(|region| region.len() == 2 && region.bytes().all(|byte| byte.is_ascii_uppercase()))
}

/// Whether both paths are the same Uploads page; a target of the form `/<locale>/uploads` accepts any locale.
fn same_page(current: &str, target: &str) -> bool {
    let (current, target) = (current.trim_end_matches('/'), target.trim_end_matches('/'));
    if current == target {
        return true;
    }
    let localized = |path: &'_ str| -> bool {
        path.strip_prefix('/').and_then(|rest| rest.strip_suffix("/uploads")).is_some_and(is_locale)
    };
    localized(target) && localized(current)
}

/// Compares the window's address with the target: same host and page (trailing slash, query, fragment and, for the
/// real portal, the locale are ignored) is `Right`.
pub fn page_check(current: &Url, target: &Url) -> PageCheck {
    if current.host_str() != target.host_str() || current.port_or_known_default() != target.port_or_known_default() {
        return PageCheck::Elsewhere;
    }
    if same_page(current.path(), target.path()) { PageCheck::Right } else { PageCheck::Navigate }
}

/// Start of the error for a window that is on another site (login): it is waited out, never retried by reloading.
const OFF_SITE_PREFIX: &str = "окно портала на ";

/// The error for a window that is on another site.
pub fn elsewhere_error(current: &Url) -> String {
    format!(
        "{OFF_SITE_PREFIX}{}, войдите в аккаунт Adobe и откройте страницу Uploads",
        current.host_str().unwrap_or("другом сайте")
    )
}

/// The error for a portal window that stays off the Uploads page after navigating (or navigation failed).
pub fn uploads_failed_error(current: &Url) -> String {
    format!("не удалось открыть страницу Uploads: окно на {current}")
}

/// Whether the error means the window is on another site.
pub fn is_off_site_error(text: &str) -> bool {
    text.trim_start().starts_with(OFF_SITE_PREFIX)
}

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

/// Whether the error means the group's files are not on the current Uploads page.
pub fn is_files_missing_error(text: &str) -> bool {
    text.trim_start().starts_with(FILES_MISSING_PREFIX)
}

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
    /// Wait without reloading until the window is back on the portal's site, then try the group again.
    WaitForSite,
    /// Leave the group for later: its files are not in the portal yet, and the other groups must not wait for them.
    Defer,
}

/// Decides the step after attempt number `attempt` (from 1) of a group: `error` is the attempt's error, if any,
/// and `group_elapsed` the time since the group's first attempt. Missing files are deferred (the caller owns the
/// wait budget of the deferred groups); a wrong page is retried in place, up to `WRONG_PAGE_ATTEMPTS`.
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
    if error.is_some_and(is_off_site_error) {
        return if can_retry(wait_minutes, group_elapsed) { Next::WaitForSite } else { Next::Finish };
    }
    let Some(error) = error.filter(|error| is_retryable_error(error)) else {
        return Next::Finish;
    };
    if is_files_missing_error(error) {
        return if wait_minutes > 0 { Next::Defer } else { Next::Finish };
    }
    if !can_retry(wait_minutes, group_elapsed) || (is_wrong_page_error(error) && attempt >= WRONG_PAGE_ATTEMPTS) {
        return Next::Finish;
    }
    Next::Retry
}

/// How one attempt at a group ended, as the scheduler sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// Filled.
    Done,
    /// Failed for good.
    Failed,
    /// The files are not in the portal yet.
    Missing,
}

/// What a group ended with in a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fate {
    /// Not reached: the run stopped before it.
    NotRun,
    Done,
    Failed,
    /// The files never appeared within the budget.
    Missing,
    /// Deferred, then the run stopped on an error before it was tried again.
    NotChecked,
    /// Deferred, then the page could not be reloaded for a retry.
    ReloadFailed,
    /// Deferred, then the portal was closed while waiting for a retry.
    Closed,
    Cancelled,
}

/// How a wait (a pause, alone or with a page reload or a login) ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Round {
    Ready,
    Cancelled,
    ReloadFailed,
    /// The portal was closed.
    Closed,
}

impl Round {
    /// The error that replaces a group's own when the wait was broken off; `None` leaves the group's error.
    pub fn halt_error(self) -> Option<&'static str> {
        match self {
            Round::Cancelled => Some(CANCELLED),
            Round::Closed => Some(PORTAL_CLOSED),
            Round::Ready | Round::ReloadFailed => None,
        }
    }
}

/// What the scheduler needs from the outside world: the groups, the clock and the portal window.
pub trait Host {
    fn cancelled(&self) -> bool;
    /// Time since the run started, monotonic.
    fn now(&self) -> Duration;
    /// Tries group `index` once; `spent` is the wait budget already used.
    fn attempt(&mut self, index: usize, spent: Duration) -> Verdict;
    /// Group `index` is left for a retry.
    fn waiting(&mut self, index: usize);
    /// Announces retry round `attempt` for `groups` deferred groups, pauses and reloads the page.
    fn wait_round(&mut self, groups: usize, attempt: u32, minutes_left: u64) -> Round;
}

fn mark(fates: &mut [Fate], indexes: &[usize], fate: Fate) {
    for &index in indexes {
        fates[index] = fate;
    }
}

/// Decides the order of a run over `groups` groups: every group is tried once, in order; a group with missing
/// files is deferred and does not block the others; then the deferred ones are retried in rounds while the
/// `wait_minutes` budget (counted from the end of the first pass) lasts. A failure or a cancel stops the run; groups
/// still deferred then end `NotChecked` or `Cancelled`. Returns one fate per group, in the groups' order.
pub fn schedule(host: &mut impl Host, groups: usize, wait_minutes: u32) -> Vec<Fate> {
    let mut fates = vec![Fate::NotRun; groups];
    let mut deferred: Vec<usize> = Vec::new();
    for index in 0..groups {
        if host.cancelled() {
            fates[index] = Fate::Cancelled;
            mark(&mut fates, &deferred, Fate::Cancelled);
            return fates;
        }
        match host.attempt(index, Duration::ZERO) {
            Verdict::Done => fates[index] = Fate::Done,
            Verdict::Failed => {
                fates[index] = Fate::Failed;
                let rest = if host.cancelled() { Fate::Cancelled } else { Fate::NotChecked };
                mark(&mut fates, &deferred, rest);
                return fates;
            }
            Verdict::Missing => {
                host.waiting(index);
                fates[index] = Fate::Missing;
                deferred.push(index);
            }
        }
    }
    let start = host.now();
    let mut round = 1;
    while !deferred.is_empty() {
        if host.cancelled() {
            mark(&mut fates, &deferred, Fate::Cancelled);
            break;
        }
        let spent = host.now().saturating_sub(start);
        if !can_retry(wait_minutes, spent) {
            break;
        }
        match host.wait_round(deferred.len(), round, minutes_left(wait_minutes, spent)) {
            Round::Ready => {}
            Round::Cancelled => {
                mark(&mut fates, &deferred, Fate::Cancelled);
                break;
            }
            Round::ReloadFailed => {
                mark(&mut fates, &deferred, Fate::ReloadFailed);
                break;
            }
            Round::Closed => {
                mark(&mut fates, &deferred, Fate::Closed);
                break;
            }
        }
        // The pause may have used up the budget.
        if !can_retry(wait_minutes, host.now().saturating_sub(start)) {
            break;
        }
        round += 1;
        let mut still = Vec::new();
        for (position, &index) in deferred.iter().enumerate() {
            if host.cancelled() {
                mark(&mut fates, &deferred[position..], Fate::Cancelled);
                return fates;
            }
            match host.attempt(index, host.now().saturating_sub(start)) {
                Verdict::Done => fates[index] = Fate::Done,
                Verdict::Failed => {
                    fates[index] = Fate::Failed;
                    let rest = if host.cancelled() { Fate::Cancelled } else { Fate::NotChecked };
                    mark(&mut fates, &deferred[position + 1..], rest);
                    mark(&mut fates, &still, rest);
                    return fates;
                }
                Verdict::Missing => {
                    host.waiting(index);
                    still.push(index);
                }
            }
        }
        deferred = still;
    }
    fates
}

/// Tells the user what to do when the portal never showed the Uploads page.
const WRONG_PAGE_ADVICE: &str = "Откройте в окне портала страницу Uploads и войдите в аккаунт";

/// The error text of a group that was never tried because the run stopped on an error.
pub const NOT_CHECKED: &str = "не проверено: прогон остановлен";

/// The error text of the deferred groups when the page could not be reloaded for a retry.
pub const RELOAD_FAILED: &str = "не удалось перезагрузить страницу портала";

/// The error text of the group that a cancelled run ends with.
pub const CANCELLED: &str = "отменено";

/// The outcome of one group, as far as the finishing notification cares.
#[derive(Debug, Clone, Copy)]
pub struct GroupOutcome<'a> {
    pub files: usize,
    pub skipped: usize,
    pub error: Option<&'a str>,
}

/// Title and body of the notification shown when a run ends; a cancel wins, then a real error, then missing files.
pub fn finish_notification(groups: &[GroupOutcome], wait_minutes: u32) -> (&'static str, String) {
    let errors = || groups.iter().filter_map(|group| group.error);
    let error = errors()
        .find(|error| *error == CANCELLED)
        .or_else(|| errors().find(|error| !is_files_missing_error(error) && *error != NOT_CHECKED))
        .or_else(|| errors().next());
    match error {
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
        Some(error) if wait_minutes > 0 && is_files_missing_error(error) => {
            let missing = errors().filter(|error| is_files_missing_error(error)).count();
            let done = groups.iter().filter(|group| group.error.is_none()).count();
            (
                "Файлы не появились в портале",
                format!("Не появились файлы: групп {missing}, за {wait_minutes} мин; заполнено групп: {done}"),
            )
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
    /// `running`, `waiting` (files not in the portal yet, retried after the other groups), `done` or `error`.
    pub status: &'static str,
    pub error: Option<&'a str>,
    /// Names the portal does not list, left out of the fill.
    pub skipped: &'a [String],
}

/// The event for a group that starts.
pub fn group_started<'a>(category: &'a str, content_type: &'a str, files: &'a [String]) -> GroupEvent<'a> {
    GroupEvent { category, content_type, files, status: "running", error: None, skipped: &[] }
}

/// The event for a group whose files are not in the portal yet: it waits for a retry while the other groups go on.
pub fn group_waiting<'a>(category: &'a str, content_type: &'a str, files: &'a [String]) -> GroupEvent<'a> {
    GroupEvent { category, content_type, files, status: "waiting", error: None, skipped: &[] }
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

/// After a group was filled and saved: moves its files (minus the skipped ones) from `uploaded` to `filled` and
/// writes a Журнал event with how many moved; returns that count. Nothing is written when none moved.
pub fn mark_group_filled(conn: &Connection, category: &str, files: &[String], skipped: &[String]) -> AppResult<usize> {
    let names: Vec<String> = files.iter().filter(|name| !skipped.contains(name)).cloned().collect();
    let count = state::mark_named_filled(conn, &names)?;
    if count > 0 {
        let category = if category.is_empty() { "без категории" } else { category };
        let message = format!("Портал: {category}: файлов со статусом «заполнено»: {count}");
        state::log_event(conn, LOG_COMMAND, &message, "info", None)?;
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs `wait_for_page` over the given answers; the last one repeats.
    fn wait_over(answers: &[PageLoad], timeout: Duration) -> (LoadWait, usize) {
        let mut asked = 0;
        let probe = || {
            let answer = answers[asked.min(answers.len() - 1)];
            asked += 1;
            answer
        };
        let outcome = wait_for_page(probe, || false, timeout, Duration::ZERO);
        (outcome, asked)
    }

    #[test]
    fn page_load_answers_are_read() {
        assert_eq!(parse_page_load(r#""complete""#), PageLoad::Complete);
        assert_eq!(parse_page_load(r#""loading""#), PageLoad::Loading);
        assert_eq!(parse_page_load(r#""interactive""#), PageLoad::Loading);
        for none in [r#""""#, "", "null", "junk"] {
            assert_eq!(parse_page_load(none), PageLoad::Absent, "{none}");
        }
    }

    #[test]
    fn waits_until_the_page_is_complete() {
        let answers = [PageLoad::Absent, PageLoad::Absent, PageLoad::Loading, PageLoad::Complete];
        assert_eq!(wait_over(&answers, Duration::from_secs(60)), (LoadWait::Loaded, 4));
    }

    #[test]
    fn a_page_that_never_arrives_times_out() {
        assert_eq!(wait_over(&[PageLoad::Absent], Duration::ZERO), (LoadWait::TimedOut, 1));
    }

    #[test]
    fn a_closed_portal_ends_the_wait_at_once() {
        let answers = [PageLoad::Absent, PageLoad::Closed, PageLoad::Complete];
        assert_eq!(wait_over(&answers, Duration::from_secs(60)), (LoadWait::Closed, 2));
    }

    #[test]
    fn a_page_still_loading_at_the_deadline_is_used() {
        assert_eq!(wait_over(&[PageLoad::Loading], Duration::ZERO), (LoadWait::Loaded, 1));
    }

    #[test]
    fn cancel_stops_the_wait() {
        let asked = std::cell::Cell::new(0);
        let probe = || {
            asked.set(asked.get() + 1);
            PageLoad::Absent
        };
        let outcome = wait_for_page(probe, || asked.get() == 2, Duration::from_secs(60), Duration::ZERO);
        assert_eq!((outcome, asked.get()), (LoadWait::Cancelled, 2));
    }

    #[test]
    fn a_pause_runs_its_full_time() {
        let started = Instant::now();
        let duration = Duration::from_millis(20);
        assert_eq!(pause(|| false, || false, duration, Duration::from_millis(5)), Round::Ready);
        assert!(started.elapsed() >= duration);
    }

    #[test]
    fn a_closed_portal_ends_a_pause_at_once() {
        let asked = std::cell::Cell::new(0);
        let closed = || {
            asked.set(asked.get() + 1);
            asked.get() == 3
        };
        assert_eq!(pause(|| false, closed, Duration::from_secs(2), Duration::from_millis(1)), Round::Closed);
        assert_eq!(asked.get(), 3);
    }

    #[test]
    fn cancel_wins_over_a_closed_portal_in_a_pause() {
        let ended = pause(|| true, || true, Duration::from_secs(60), Duration::ZERO);
        assert_eq!(ended, Round::Cancelled);
        assert_eq!(ended.halt_error(), Some(CANCELLED));
        assert_eq!(Round::Closed.halt_error(), Some(PORTAL_CLOSED));
        assert_eq!(Round::ReloadFailed.halt_error(), None);
    }

    fn url(text: &str) -> Url {
        text.parse().unwrap()
    }

    #[test]
    fn page_check_right_ignores_slash_query_and_fragment() {
        let target = url("https://contributor.stock.adobe.com/en/uploads");
        for current in [
            "https://contributor.stock.adobe.com/en/uploads",
            "https://contributor.stock.adobe.com/en/uploads/",
            "https://contributor.stock.adobe.com/en/uploads?page=2#x",
        ] {
            assert_eq!(page_check(&url(current), &target), PageCheck::Right, "{current}");
        }
    }

    #[test]
    fn page_check_navigates_on_another_path_of_the_same_host() {
        let target = url("https://contributor.stock.adobe.com/en/uploads");
        assert_eq!(page_check(&url("https://contributor.stock.adobe.com/en/dashboard"), &target), PageCheck::Navigate);
        assert_eq!(page_check(&url("https://contributor.stock.adobe.com/"), &target), PageCheck::Navigate);
    }

    #[test]
    fn page_check_leaves_another_host_alone() {
        let target = url("https://contributor.stock.adobe.com/en/uploads");
        assert_eq!(page_check(&url("https://auth.services.adobe.com/en_US/index.html"), &target), PageCheck::Elsewhere);
        let local = url("http://127.0.0.1:5000/uploads");
        assert_eq!(page_check(&url("http://127.0.0.1:5001/uploads"), &local), PageCheck::Elsewhere);
    }

    #[test]
    fn elsewhere_error_is_waited_out_not_retried() {
        let text = elsewhere_error(&url("https://auth.services.adobe.com/x"));
        assert!(is_off_site_error(&text));
        assert!(!is_retryable_error(&text));
        let early = Duration::from_secs(10);
        assert_eq!(next_step(Some(&text), false, 5, early, 1), Next::WaitForSite);
        assert_eq!(next_step(Some(&text), false, 5, early, 50), Next::WaitForSite);
        assert_eq!(next_step(Some(&text), false, 0, early, 1), Next::Finish);
        assert_eq!(next_step(Some(&text), false, 5, Duration::from_secs(300), 1), Next::Finish);
        assert_eq!(next_step(Some(&text), true, 5, early, 1), Next::Cancel);
    }

    #[test]
    fn any_locale_is_the_uploads_page_of_the_real_portal() {
        let target = url("https://contributor.stock.adobe.com/en/uploads");
        for path in ["/de/uploads", "/pt-BR/uploads/", "/fr/uploads?x=1"] {
            let current = url(&format!("https://contributor.stock.adobe.com{path}"));
            assert_eq!(page_check(&current, &target), PageCheck::Right, "{path}");
        }
        for path in ["/english/uploads", "/en/uploads/x", "/en-us/uploads", "/uploads"] {
            let current = url(&format!("https://contributor.stock.adobe.com{path}"));
            assert_eq!(page_check(&current, &target), PageCheck::Navigate, "{path}");
        }
    }

    #[test]
    fn the_test_target_is_compared_exactly() {
        let target = url("http://127.0.0.1:5000/uploads");
        assert_eq!(page_check(&url("http://127.0.0.1:5000/de/uploads"), &target), PageCheck::Navigate);
    }

    #[test]
    fn failed_navigation_names_the_current_url() {
        let text = uploads_failed_error(&url("https://contributor.stock.adobe.com/en/dashboard"));
        assert_eq!(
            text,
            "не удалось открыть страницу Uploads: окно на https://contributor.stock.adobe.com/en/dashboard"
        );
        assert!(!is_retryable_error(&text) && !is_off_site_error(&text));
    }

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
        let event = serde_json::to_value(group_finished("Food", "photo", &[], "done", None, &skipped)).unwrap();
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
        let missing = Some("в портале нет файлов: a");
        let page = Some("не та страница портала, не найдено: a");
        let early = Duration::from_secs(10);
        assert_eq!(next_step(missing, true, 5, early, 1), Next::Cancel);
        assert_eq!(next_step(None, true, 5, early, 1), Next::Cancel);
        assert_eq!(next_step(None, false, 5, early, 1), Next::Finish);
        assert_eq!(next_step(Some("сбой"), false, 5, early, 1), Next::Finish);
        assert_eq!(next_step(missing, false, 0, early, 1), Next::Finish);
        assert_eq!(next_step(missing, false, 5, early, 50), Next::Defer);
        assert_eq!(next_step(missing, false, 5, Duration::from_secs(300), 1), Next::Defer);
        assert_eq!(next_step(page, false, 5, Duration::from_secs(300), 1), Next::Finish);
        assert_eq!(next_step(page, false, 5, early, 1), Next::Retry);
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
        let missing = [GroupOutcome { files: 1, skipped: 0, error: Some("в портале нет файлов: a") }];
        assert_eq!(finish_notification(&missing, 5).1, "Не появились файлы: групп 1, за 5 мин; заполнено групп: 0");
        let mixed = [
            GroupOutcome { files: 1, skipped: 0, error: Some("в портале нет файлов: a") },
            GroupOutcome { files: 4, skipped: 0, error: None },
        ];
        assert_eq!(finish_notification(&mixed, 5).1, "Не появились файлы: групп 1, за 5 мин; заполнено групп: 1");
        let hard_after_missing = [
            GroupOutcome { files: 1, skipped: 0, error: Some("в портале нет файлов: a") },
            GroupOutcome { files: 4, skipped: 0, error: Some("сбой") },
        ];
        assert_eq!(finish_notification(&hard_after_missing, 5).1, "Ошибка заполнения портала: сбой");
        assert!(finish_notification(&missing, 0).1.starts_with("Ошибка заполнения портала: в портале нет"));
        let other = [GroupOutcome { files: 1, skipped: 0, error: Some("сбой") }];
        assert_eq!(finish_notification(&other, 5).1, "Ошибка заполнения портала: сбой");
    }

    #[test]
    fn waiting_event_has_its_own_status() {
        let files = vec!["a.jpg".to_string()];
        assert_eq!(serde_json::to_value(group_waiting("Food", "photo", &files)).unwrap()["status"], "waiting");
        assert!(is_files_missing_error("в портале нет файлов: a"));
        assert!(!is_files_missing_error("не та страница портала"));
    }

    #[test]
    fn retryable_errors_are_only_the_not_yet_listed_ones() {
        assert!(is_retryable_error("в портале нет файлов (ищу только на текущей странице): a.jpg"));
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

    /// Files with both AI ticks on.
    fn tuples<'a>(rows: impl IntoIterator<Item = (&'a str, &'a str, &'a str)>) -> Vec<FillFile<'a>> {
        rows.into_iter()
            .map(|(name, category, content_type)| FillFile {
                name,
                category,
                content_type,
                generative_ai: true,
                fictional: true,
            })
            .collect()
    }

    fn flagged(name: &str, generative_ai: bool, fictional: bool) -> FillFile<'_> {
        FillFile { name, category: "7", content_type: "photo", generative_ai, fictional }
    }

    #[test]
    fn groups_split_by_ai_ticks_and_fictional_needs_generative_ai() {
        let groups = group_by_category([
            flagged("a.jpg", true, true),
            flagged("b.jpg", true, false),
            flagged("c.jpg", false, true),
            flagged("d.jpg", false, false),
            flagged("e.jpg", true, true),
        ]);
        let shape: Vec<(bool, bool, Vec<&str>)> = groups
            .iter()
            .map(|g| (g.generative_ai, g.fictional, g.files.iter().map(String::as_str).collect()))
            .collect();
        assert_eq!(
            shape,
            [
                (true, true, vec!["a.jpg", "e.jpg"]),
                (true, false, vec!["b.jpg"]),
                (false, false, vec!["c.jpg", "d.jpg"])
            ]
        );
    }

    #[test]
    fn files_filter_keeps_only_named_uploaded_files() {
        let dir = tempfile::tempdir().unwrap();
        let conn = state::open_db(&dir.path().join("state.db")).unwrap();
        for (name, status, ai) in
            [("a.jpg", "uploaded", 1), ("b.jpg", "uploaded", 0), ("c.jpg", "filled", 1), ("d.jpg", "uploaded", 1)]
        {
            conn.execute(
                "INSERT INTO files (path, filename, sha256, size, mtime_ns, root, status, category, generative_ai, updated_at) \
                 VALUES (?1, ?1, 'h', 1, 1, '/r', ?2, '7', ?3, 'now')",
                rusqlite::params![name, status, ai],
            )
            .unwrap();
        }
        let only = ["a.jpg", "b.jpg", "c.jpg"].map(String::from);
        let groups = uploaded_groups(&conn, Some(&only)).unwrap();
        let shape: Vec<(bool, Vec<&str>)> =
            groups.iter().map(|g| (g.generative_ai, g.files.iter().map(String::as_str).collect())).collect();
        // c.jpg is filled and d.jpg is not named: neither is included
        assert_eq!(shape, [(true, vec!["a.jpg"]), (false, vec!["b.jpg"])]);
        // a saved group still moves exactly its own files, whatever its ticks
        assert_eq!(mark_group_filled(&conn, "Food", &groups[1].files, &[]).unwrap(), 1);
        let left = uploaded_groups(&conn, None).unwrap();
        assert_eq!(
            left.iter().flat_map(|g| g.files.iter().map(String::as_str)).collect::<Vec<_>>(),
            ["a.jpg", "d.jpg"]
        );
    }

    #[test]
    fn groups_by_category_in_first_seen_order_and_flags_missing() {
        let groups = group_by_category(tuples([
            ("a.jpg", "7", "photo"),
            ("b.jpg", "", "photo"),
            ("c.jpg", "1", ""),
            ("d.jpg", "7", "photo"),
            ("e.jpg", "99", "illustration"),
        ]));
        let shape: Vec<(&str, Vec<&str>)> = groups
            .iter()
            .map(|group| (group.category.as_str(), group.files.iter().map(String::as_str).collect()))
            .collect();
        assert_eq!(shape, [("Food", vec!["a.jpg", "d.jpg"]), ("Animals", vec!["c.jpg"]), ("", vec!["b.jpg", "e.jpg"])]);
        assert!(group_by_category([]).is_empty());
    }

    #[test]
    fn groups_by_category_and_content_type() {
        let groups = group_by_category(tuples([
            ("a.jpg", "7", "photo"),
            ("b.jpg", "7", "illustration"),
            ("c.jpg", "7", ""),
            ("d.jpg", "7", "illustration"),
        ]));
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
        let groups = uploaded_groups(&conn, None).unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!((groups[0].category.as_str(), &groups[0].files[..]), ("Food", &["a.jpg".to_string()][..]));
        assert_eq!(groups[1].category, "");
        assert_eq!(groups[0].content_type, "photo");
    }

    #[test]
    fn a_saved_group_marks_only_its_uploaded_files_filled() {
        let dir = tempfile::tempdir().unwrap();
        let conn = state::open_db(&dir.path().join("state.db")).unwrap();
        for (name, status) in
            [("a.jpg", "uploaded"), ("b.jpg", "uploaded"), ("c.jpg", "pending"), ("d.jpg", "uploaded")]
        {
            conn.execute(
                "INSERT INTO files (path, filename, sha256, size, mtime_ns, root, status, category, updated_at) \
                 VALUES (?1, ?1, 'h', 1, 1, '/r', ?2, '7', 'now')",
                rusqlite::params![name, status],
            )
            .unwrap();
        }
        let files = ["a.jpg", "b.jpg", "c.jpg"].map(String::from);
        let skipped = ["b.jpg".to_string()];
        assert_eq!(mark_group_filled(&conn, "Food", &files, &skipped).unwrap(), 1);
        let statuses: Vec<String> = conn
            .prepare("SELECT status FROM files ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(statuses, ["filled", "uploaded", "pending", "uploaded"]);
        // filled files are not refilled; the rest still are
        let left = uploaded_groups(&conn, None).unwrap();
        assert_eq!(left.iter().map(|g| g.files.len()).sum::<usize>(), 2);
        let logged: String =
            conn.query_row("SELECT message FROM events WHERE command = ?", [LOG_COMMAND], |r| r.get(0)).unwrap();
        assert!(logged.contains("«заполнено»: 1"), "{logged}");
        assert_eq!(mark_group_filled(&conn, "Food", &files, &skipped).unwrap(), 0);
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

    struct Fake {
        /// Verdicts per group, consumed one per attempt; the last one repeats.
        script: Vec<Vec<Verdict>>,
        log: Vec<String>,
        clock: Duration,
        cancel_after_attempts: Option<usize>,
        attempts: usize,
        reload: Round,
    }

    impl Fake {
        fn new(script: Vec<Vec<Verdict>>) -> Self {
            Fake {
                script,
                log: Vec::new(),
                clock: Duration::ZERO,
                cancel_after_attempts: None,
                attempts: 0,
                reload: Round::Ready,
            }
        }
    }

    impl Host for Fake {
        fn cancelled(&self) -> bool {
            self.cancel_after_attempts.is_some_and(|limit| self.attempts >= limit)
        }
        fn now(&self) -> Duration {
            self.clock
        }
        fn attempt(&mut self, index: usize, spent: Duration) -> Verdict {
            self.attempts += 1;
            self.log.push(format!("try {index} @{}", spent.as_secs()));
            let verdicts = &mut self.script[index];
            if verdicts.len() > 1 { verdicts.remove(0) } else { verdicts[0] }
        }
        fn waiting(&mut self, index: usize) {
            self.log.push(format!("wait {index}"));
        }
        fn wait_round(&mut self, groups: usize, attempt: u32, _left: u64) -> Round {
            self.log.push(format!("round {attempt} of {groups}"));
            self.clock += Duration::from_secs(20);
            self.reload
        }
    }

    use Fate::*;
    use Verdict as V;

    #[test]
    fn a_missing_group_does_not_block_the_others() {
        let mut host = Fake::new(vec![vec![V::Missing], vec![V::Done], vec![V::Done]]);
        let fates = schedule(&mut host, 3, 5);
        assert_eq!(&host.log[..4], ["try 0 @0", "wait 0", "try 1 @0", "try 2 @0"]);
        assert_eq!(&host.log[4..6], ["round 1 of 1", "try 0 @20"]);
        assert_eq!(fates[1], Done);
        assert_eq!(fates[2], Done);
    }

    #[test]
    fn a_deferred_group_is_found_in_a_later_round() {
        let mut host = Fake::new(vec![vec![V::Missing, V::Missing, V::Done], vec![V::Done]]);
        assert_eq!(schedule(&mut host, 2, 5), [Done, Done]);
        assert!(host.log.contains(&"round 2 of 1".to_string()));
    }

    #[test]
    fn a_group_that_never_appears_ends_missing_when_the_budget_is_spent() {
        let mut host = Fake::new(vec![vec![V::Missing], vec![V::Done]]);
        // 1 minute = three rounds of 20 s; the third pause uses the budget up before its attempt.
        assert_eq!(schedule(&mut host, 2, 1), [Missing, Done]);
        assert_eq!(host.log.iter().filter(|line| line.starts_with("try 0")).count(), 3);
        let mut none = Fake::new(vec![vec![V::Missing]]);
        assert_eq!(schedule(&mut none, 1, 0), [Missing]);
        assert!(!none.log.iter().any(|line| line.starts_with("round")));
    }

    #[test]
    fn a_hard_error_stops_the_run_and_leaves_deferred_groups_unchecked() {
        let mut host = Fake::new(vec![vec![V::Missing], vec![V::Failed], vec![V::Done]]);
        assert_eq!(schedule(&mut host, 3, 5), [NotChecked, Failed, NotRun]);
        let mut late = Fake::new(vec![vec![V::Missing], vec![V::Missing], vec![V::Done, V::Failed]]);
        // group 2 is fine in pass 1; make group 1 fail in the retry round instead
        late.script[1] = vec![V::Missing, V::Failed];
        assert_eq!(schedule(&mut late, 3, 5), [NotChecked, Failed, Done]);
    }

    #[test]
    fn a_failed_reload_ends_the_deferred_groups_with_their_own_fate() {
        let mut host = Fake::new(vec![vec![V::Missing], vec![V::Done]]);
        host.reload = Round::ReloadFailed;
        assert_eq!(schedule(&mut host, 2, 5), [ReloadFailed, Done]);
    }

    #[test]
    fn a_portal_closed_between_rounds_ends_the_deferred_groups_without_another_try() {
        let mut host = Fake::new(vec![vec![V::Missing], vec![V::Done], vec![V::Missing]]);
        host.reload = Round::Closed;
        assert_eq!(schedule(&mut host, 3, 5), [Closed, Done, Closed]);
        assert_eq!(host.log.last().map(String::as_str), Some("round 1 of 2"));
    }

    #[test]
    fn cancel_marks_the_deferred_groups_cancelled() {
        let mut host = Fake::new(vec![vec![V::Missing], vec![V::Done], vec![V::Done]]);
        host.cancel_after_attempts = Some(2);
        assert_eq!(schedule(&mut host, 3, 5), [Cancelled, Done, Cancelled]);
        assert!(!host.log.iter().any(|line| line.starts_with("round")));
        let mut reloading = Fake::new(vec![vec![V::Missing]]);
        reloading.reload = Round::Cancelled;
        assert_eq!(schedule(&mut reloading, 1, 5), [Cancelled]);
    }
}
