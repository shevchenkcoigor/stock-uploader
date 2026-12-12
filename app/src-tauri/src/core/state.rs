//! The SQLite state database: schema, scan registration, upload queue, event log.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use chrono::Utc;
use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};

use super::metadata::Item;
use crate::error::{AppError, AppResult};

pub const PENDING: &str = "pending";
pub const INVALID: &str = "invalid";
pub const UPLOADED: &str = "uploaded";
/// The portal fill set category and ticks for the file and saved; only «mark submitted» is left.
pub const FILLED: &str = "filled";
pub const SUBMITTED: &str = "submitted";
pub const NEEDS_METADATA: &str = "needs_metadata";
pub const REVIEW: &str = "review";

const HASH_SUFFIX_CHARS: usize = 8;
const HASH_CHUNK_BYTES: usize = 1024 * 1024;

/// The portal's File type values; stored in `files.content_type`, where an empty value (an older row, or a
/// caption without a usable guess) means `photo`.
pub const CONTENT_TYPES: [&str; 2] = ["photo", "illustration"];
pub const DEFAULT_CONTENT_TYPE: &str = CONTENT_TYPES[0];

/// The stored value as a File type: empty or unknown reads as the default.
pub fn effective_content_type(stored: &str) -> &str {
    CONTENT_TYPES.iter().find(|known| **known == stored).copied().unwrap_or(DEFAULT_CONTENT_TYPE)
}

fn check_content_type(value: Option<&str>) -> AppResult<()> {
    match value {
        Some(value) if !CONTENT_TYPES.contains(&value) => {
            Err(AppError::Invalid(format!("неизвестный тип файла: {value}")))
        }
        _ => Ok(()),
    }
}

pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    filename TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    mtime_ns INTEGER NOT NULL DEFAULT 0,
    root TEXT NOT NULL DEFAULT '',
    people_visible INTEGER NOT NULL DEFAULT 0,
    content_type TEXT NOT NULL DEFAULT '',
    generative_ai INTEGER NOT NULL DEFAULT 1,
    fictional INTEGER NOT NULL DEFAULT 1,
    title TEXT NOT NULL DEFAULT '',
    keywords TEXT NOT NULL DEFAULT '[]',
    category TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,
    error TEXT,
    updated_at TEXT NOT NULL
);
-- Append-only history of what the commands did; never rewritten by other operations.
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    command TEXT NOT NULL,
    level TEXT NOT NULL,
    filename TEXT,
    message TEXT NOT NULL
);
-- The SFTP root is flat, so a name may be used by only one live (non-invalid) file.
CREATE UNIQUE INDEX IF NOT EXISTS files_live_filename
    ON files(filename) WHERE status != 'invalid';
";

/// Keywords as Python's `json.dumps(list)` writes them (`["a", "b"]`, non-ASCII as `\uXXXX`), so rows
/// written here are byte-identical to the ones the Python app writes.
pub fn keywords_json(keywords: &[String]) -> String {
    let encoded: Vec<String> = keywords
        .iter()
        .map(|word| {
            let quoted = serde_json::to_string(word).unwrap_or_else(|_| "\"\"".to_string());
            let mut out = String::with_capacity(quoted.len());
            for ch in quoted.chars() {
                if ch.is_ascii() {
                    out.push(ch);
                } else {
                    let mut units = [0u16; 2];
                    for unit in ch.encode_utf16(&mut units) {
                        out.push_str(&format!("\\u{unit:04x}"));
                    }
                }
            }
            out
        })
        .collect();
    format!("[{}]", encoded.join(", "))
}

pub fn parse_keywords(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}

/// Same text as Python's `datetime.now(UTC).isoformat(timespec="seconds")`.
pub fn now() -> String {
    Utc::now().format("%Y-%m-%dT%H:%M:%S+00:00").to_string()
}

/// Opens the database and brings its schema to `LATEST_VERSION`; refuses one written by a newer app.
pub fn open_db(path: &Path) -> AppResult<Connection> {
    let conn = Connection::open(path)?;
    migrate(&conn, &MIGRATIONS)?;
    Ok(conn)
}

/// One schema step; it runs inside a transaction that also moves `PRAGMA user_version`.
type Migration = fn(&Connection) -> AppResult<()>;

/// Numbered schema steps: `MIGRATIONS[n]` takes the database from version `n` to `n + 1`. Append only; never
/// edit or reorder a released step. `SCHEMA` is the frozen shape of version 1 (do not change it for later
/// versions: add a step instead). Databases of 0.1.x and 0.2.x carry version 0 and are the input of step 1.
const MIGRATIONS: [Migration; 2] = [initial_schema, fictional_off_by_default];

const LATEST_VERSION: i64 = MIGRATIONS.len() as i64;

/// Version 1: creates the tables of a new database and adds the columns an older database lacks.
fn initial_schema(conn: &Connection) -> AppResult<()> {
    conn.execute_batch(SCHEMA)?;
    add_missing_columns(conn)
}

/// Version 2: the «fictional» tick is off unless a person sets it. Resets the files not yet filled in the portal;
/// invalid ones too, because a rescan can bring them back with the tick they have. The column's `DEFAULT` is
/// still 1, so inserts must set the value.
fn fictional_off_by_default(conn: &Connection) -> AppResult<()> {
    conn.execute(
        "UPDATE files SET fictional = 0 WHERE status IN (?, ?, ?, ?, ?)",
        [NEEDS_METADATA, REVIEW, PENDING, UPLOADED, INVALID],
    )?;
    Ok(())
}

fn user_version(conn: &Connection) -> AppResult<i64> {
    Ok(conn.query_row("PRAGMA user_version", [], |row| row.get(0))?)
}

fn too_new(found: i64) -> AppError {
    if found < 0 {
        return AppError::StateDb(format!(
            "в базе данных записана неверная версия схемы ({found}); файл повреждён или создан не этим приложением"
        ));
    }
    AppError::StateDb(format!(
        "база данных создана более новой версией приложения (схема {found}, эта версия знает схему \
         {LATEST_VERSION}); обновите приложение или выберите другой файл базы"
    ))
}

/// Applies the steps after the database's version, each in its own write transaction, so a concurrent
/// process waits and then sees the finished step. Safe to run from several threads or processes.
fn migrate(conn: &Connection, steps: &[Migration]) -> AppResult<()> {
    loop {
        let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
        // read inside the write lock, so a concurrent migration is seen
        let found = user_version(&tx)?;
        let Ok(index) = usize::try_from(found) else { return Err(too_new(found)) };
        let Some(step) = steps.get(index) else {
            return if index == steps.len() { Ok(()) } else { Err(too_new(found)) };
        };
        step(&tx)?;
        tx.pragma_update(None, "user_version", found + 1)?;
        tx.commit()?;
    }
}

/// Columns added to `files` after the first release, with their definitions.
const ADDED_COLUMNS: [(&str, &str); 8] = [
    ("mtime_ns", "INTEGER NOT NULL DEFAULT 0"),
    ("root", "TEXT NOT NULL DEFAULT ''"),
    ("people_visible", "INTEGER NOT NULL DEFAULT 0"),
    ("content_type", "TEXT NOT NULL DEFAULT ''"),
    // the portal's AI ticks, per file; fictional only counts while generative_ai is on
    ("generative_ai", "INTEGER NOT NULL DEFAULT 1"),
    ("fictional", "INTEGER NOT NULL DEFAULT 1"),
    // the prepared copy that is uploaded, and a fingerprint of the metadata embedded in it
    ("export_path", "TEXT NOT NULL DEFAULT ''"),
    ("embedded_hash", "TEXT NOT NULL DEFAULT ''"),
];

fn files_columns(conn: &Connection) -> AppResult<Vec<String>> {
    let mut stmt = conn.prepare("SELECT name FROM pragma_table_info('files')")?;
    Ok(stmt.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?)
}

/// True when the schema is behind `LATEST_VERSION`. A file without `files` and without a version is not ours
/// and is left alone. Errors when the database is newer than this app.
pub fn needs_upgrade(conn: &Connection) -> AppResult<bool> {
    let found = user_version(conn)?;
    if !(0..=LATEST_VERSION).contains(&found) {
        return Err(too_new(found));
    }
    Ok(found < LATEST_VERSION && (found > 0 || !files_columns(conn)?.is_empty()))
}

/// Adds the columns of `ADDED_COLUMNS` that `files` lacks (databases created before they existed).
fn add_missing_columns(conn: &Connection) -> AppResult<()> {
    let columns = files_columns(conn)?;
    for (name, ddl) in ADDED_COLUMNS {
        if !columns.iter().any(|column| column == name) {
            conn.execute(&format!("ALTER TABLE files ADD COLUMN {name} {ddl}"), [])?;
        }
    }
    Ok(())
}

pub fn sha256_of(path: &Path) -> std::io::Result<String> {
    let mut digest = Sha256::new();
    let mut file = std::fs::File::open(path)?;
    let mut chunk = vec![0u8; HASH_CHUNK_BYTES];
    loop {
        let read = file.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        digest.update(&chunk[..read]);
    }
    Ok(digest.finalize().iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn log_event(
    conn: &Connection,
    command: &str,
    message: &str,
    level: &str,
    filename: Option<&str>,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO events (at, command, level, filename, message) VALUES (?, ?, ?, ?, ?)",
        params![now(), command, level, filename, message],
    )?;
    Ok(())
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ScanResult {
    pub added: usize,
    pub unchanged: usize,
    pub invalid: usize,
    pub needs_metadata: usize,
    pub changed_after_upload: Vec<String>,
}

/// What the scan needs to know about a file: size and modification time in nanoseconds.
struct Stat {
    size: i64,
    mtime_ns: i64,
}

fn stat_of(path: &Path) -> std::io::Result<Stat> {
    let meta = std::fs::metadata(path)?;
    let size = i64::try_from(meta.len()).unwrap_or(i64::MAX);
    #[cfg(unix)]
    let mtime_ns = {
        use std::os::unix::fs::MetadataExt;
        meta.mtime() * 1_000_000_000 + meta.mtime_nsec()
    };
    #[cfg(not(unix))]
    let mtime_ns = meta
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| i64::try_from(since.as_nanos()).unwrap_or(i64::MAX))
        .unwrap_or(0);
    Ok(Stat { size, mtime_ns })
}

struct KnownFile {
    id: i64,
    status: String,
    size: i64,
    mtime_ns: i64,
    sha256: String,
}

fn known_file(conn: &Connection, image: &Path) -> AppResult<Option<KnownFile>> {
    let row = conn
        .query_row(
            "SELECT id, status, size, mtime_ns, sha256 FROM files WHERE path = ?",
            [image.to_string_lossy()],
            |row| {
                Ok(KnownFile {
                    id: row.get(0)?,
                    status: row.get(1)?,
                    size: row.get(2)?,
                    mtime_ns: row.get(3)?,
                    sha256: row.get(4)?,
                })
            },
        )
        .optional()?;
    Ok(row.filter(|file| file.status != INVALID))
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

fn problems_of(
    conn: &Connection,
    image: &Path,
    digest: &str,
    check_image: &dyn Fn(&Path) -> Vec<String>,
) -> AppResult<Vec<String>> {
    let mut problems = check_image(image);
    let duplicate: Option<String> = conn
        .query_row(
            "SELECT path FROM files WHERE sha256 = ? AND path != ? AND status != ? LIMIT 1",
            params![digest, image.to_string_lossy(), INVALID],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(path) = duplicate {
        problems.push(format!("same content as {path}"));
    }
    Ok(problems)
}

/// The flat SFTP name; a content-hash suffix keeps names of different files apart.
fn remote_name(conn: &Connection, image: &Path, digest: &str) -> AppResult<String> {
    let name = file_name(image);
    let taken = conn
        .query_row(
            "SELECT 1 FROM files WHERE filename = ? AND path != ? AND status != ?",
            params![name, image.to_string_lossy(), INVALID],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !taken {
        return Ok(name);
    }
    let stem = image.file_stem().map(|stem| stem.to_string_lossy().into_owned()).unwrap_or_default();
    let suffix = image.extension().map(|ext| format!(".{}", ext.to_string_lossy())).unwrap_or_default();
    Ok(format!("{stem}_{}{suffix}", &digest[..HASH_SUFFIX_CHARS]))
}

struct Registration<'a> {
    image: &'a Path,
    filename: &'a str,
    digest: &'a str,
    stat: &'a Stat,
    item: Option<&'a Item>,
    status: &'a str,
    error: Option<&'a str>,
    root: &'a Path,
}

fn upsert(conn: &Connection, entry: &Registration) -> AppResult<()> {
    let keywords = entry.item.map(|item| keywords_json(&item.keywords)).unwrap_or_else(|| "[]".to_string());
    conn.execute(
        // `fictional` is set here (the column's default is 1) and kept on conflict: it is the person's choice
        "INSERT INTO files (path, filename, sha256, size, mtime_ns, root, title, keywords, category,
                            status, error, updated_at, fictional)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(path) DO UPDATE SET
            filename=excluded.filename, sha256=excluded.sha256, size=excluded.size,
            mtime_ns=excluded.mtime_ns, root=excluded.root, title=excluded.title,
            keywords=excluded.keywords,
            category=excluded.category, status=excluded.status, error=excluded.error,
            updated_at=excluded.updated_at",
        params![
            entry.image.to_string_lossy(),
            entry.filename,
            entry.digest,
            entry.stat.size,
            entry.stat.mtime_ns,
            entry.root.to_string_lossy(),
            entry.item.map(|item| item.title.as_str()).unwrap_or(""),
            keywords,
            entry.item.map(|item| item.category.as_str()).unwrap_or(""),
            entry.status,
            entry.error,
            now(),
        ],
    )?;
    Ok(())
}

pub type CheckImage<'a> = &'a dyn Fn(&Path) -> Vec<String>;
pub type ProgressFn<'a> = &'a mut dyn FnMut(usize, usize, &str);

/// Registers new files and skips known ones.
///
/// `on_progress(done, total, path)` runs before each file; `should_stop()` ends the scan early (what
/// was registered so far is kept). `check_image` runs only for new or changed files, so a rescan of a
/// big tree stays cheap: known files are recognised by size + mtime without hashing.
pub fn scan_folder(
    conn: &mut Connection,
    root: &Path,
    images: &[PathBuf],
    metadata: &HashMap<PathBuf, Item>,
    check_image: CheckImage,
    on_progress: ProgressFn,
    should_stop: &dyn Fn() -> bool,
) -> AppResult<ScanResult> {
    let tx = conn.transaction()?;
    let mut result = ScanResult::default();
    for (position, image) in images.iter().enumerate() {
        if should_stop() {
            break;
        }
        on_progress(position, images.len(), &image.to_string_lossy());
        let stat = stat_of(image)?;
        let mut known = known_file(&tx, image)?;
        // a metadata row appeared since the last scan
        if known.as_ref().is_some_and(|file| file.status == NEEDS_METADATA) && metadata.contains_key(image) {
            known = None;
        }
        if known.as_ref().is_some_and(|file| file.size == stat.size && file.mtime_ns == stat.mtime_ns) {
            result.unchanged += 1;
            continue;
        }
        let digest = sha256_of(image)?;
        if let Some(file) = known.as_ref().filter(|file| file.sha256 == digest) {
            tx.execute("UPDATE files SET mtime_ns = ? WHERE id = ?", params![stat.mtime_ns, file.id])?;
            result.unchanged += 1;
            continue;
        }
        if known.as_ref().is_some_and(|file| matches!(file.status.as_str(), UPLOADED | FILLED | SUBMITTED)) {
            result.changed_after_upload.push(file_name(image));
            continue;
        }
        let problems = problems_of(&tx, image, &digest, check_image)?;
        let base = Registration {
            image,
            filename: "",
            digest: &digest,
            stat: &stat,
            item: None,
            status: INVALID,
            error: None,
            root,
        };
        if !problems.is_empty() {
            let name = file_name(image);
            let error = problems.join("; ");
            upsert(&tx, &Registration { filename: &name, error: Some(&error), ..base })?;
            result.invalid += 1;
            continue;
        }
        let name = remote_name(&tx, image, &digest)?;
        match metadata.get(image) {
            Some(found) => {
                let item = Item { filename: name.clone(), ..found.clone() };
                upsert(&tx, &Registration { filename: &name, item: Some(&item), status: PENDING, ..base })?;
                result.added += 1;
            }
            None => {
                upsert(&tx, &Registration { filename: &name, status: NEEDS_METADATA, ..base })?;
                result.needs_metadata += 1;
            }
        }
    }
    tx.commit()?;
    Ok(result)
}

/// Invalid files under `root` as (path, error). Compared as paths, not with a LIKE pattern: a pattern
/// breaks on backslashes and treats `_` and `%` in folder names as wildcards.
pub fn invalid_files(conn: &Connection, root: &Path) -> AppResult<Vec<(String, String)>> {
    let mut stmt = conn.prepare("SELECT path, error FROM files WHERE status = ? ORDER BY path")?;
    let rows: Vec<(String, Option<String>)> =
        stmt.query_map([INVALID], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?;
    Ok(rows
        .into_iter()
        .filter(|(path, _)| Path::new(path).starts_with(root))
        .map(|(path, error)| (path, error.unwrap_or_default()))
        .collect())
}

// ---------------------------------------------------------------------------- description page

/// What the Description page lists and lets a person edit: new, described, flagged for review, uploaded, filled.
/// Invalid files stay on the scan page; submitted ones are final.
pub const EDITABLE_STATUSES: [&str; 5] = [NEEDS_METADATA, PENDING, REVIEW, UPLOADED, FILLED];
pub const MANUAL_REVIEW_REASON: &str = "Отмечено на проверку вручную";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRow {
    pub filename: String,
    pub path: String,
    pub size: i64,
    pub title: String,
    pub keywords: Vec<String>,
    pub category: String,
    /// `photo` or `illustration`.
    pub content_type: String,
    /// The portal's «created using generative AI» tick; the title carries the AI label while it is on.
    pub generative_ai: bool,
    /// The portal's «people and property are fictional» tick; meaningful only with `generative_ai`.
    pub fictional: bool,
    pub status: String,
    pub error: Option<String>,
    pub updated_at: String,
}

pub fn files_to_describe(conn: &Connection) -> AppResult<Vec<FileRow>> {
    let mut stmt = conn.prepare(
        "SELECT filename, path, size, title, keywords, category, status, error, updated_at, content_type,
                generative_ai, fictional
         FROM files WHERE status IN (?, ?, ?, ?, ?) ORDER BY id",
    )?;
    let rows = stmt
        .query_map(
            params![
                EDITABLE_STATUSES[0],
                EDITABLE_STATUSES[1],
                EDITABLE_STATUSES[2],
                EDITABLE_STATUSES[3],
                EDITABLE_STATUSES[4]
            ],
            |row| {
                Ok(FileRow {
                    filename: row.get(0)?,
                    path: row.get(1)?,
                    size: row.get(2)?,
                    title: row.get(3)?,
                    keywords: parse_keywords(&row.get::<_, String>(4)?),
                    category: row.get(5)?,
                    status: row.get(6)?,
                    error: row.get(7)?,
                    updated_at: row.get(8)?,
                    content_type: effective_content_type(&row.get::<_, String>(9)?).to_string(),
                    generative_ai: row.get(10)?,
                    fictional: row.get(11)?,
                })
            },
        )?
        .collect::<Result<_, _>>()?;
    Ok(rows)
}

/// Changes to the AI ticks of a file; `None` leaves a tick as it is. When `generative_ai` actually changes, the title
/// gets `label` appended (tick on) or stripped (tick off).
#[derive(Debug, Clone, Copy, Default)]
pub struct AiEdit<'a> {
    pub generative_ai: Option<bool>,
    pub fictional: Option<bool>,
    pub label: &'a str,
}

impl AiEdit<'_> {
    fn is_empty(&self) -> bool {
        self.generative_ai.is_none() && self.fictional.is_none()
    }

    /// The title after the tick changed from `was`; unchanged when the tick is not part of the edit or is the same.
    fn retitle(&self, title: &str, was: bool) -> String {
        match self.generative_ai {
            Some(true) if !was => super::metadata::with_ai_label(title, self.label),
            Some(false) if was => super::metadata::without_ai_label(title, self.label),
            _ => title.to_string(),
        }
    }
}

/// Saves a person's edit. A file waiting for metadata becomes pending once it has a title and keywords.
/// Only the editable statuses change: not invalid ones and not those already submitted.
pub fn update_metadata(
    conn: &Connection,
    filename: &str,
    title: &str,
    keywords: &[String],
    category: &str,
    content_type: Option<&str>,
    ai: AiEdit,
) -> AppResult<bool> {
    check_content_type(content_type)?;
    let keywords = keywords_json(keywords);
    let was: Option<bool> = conn
        .query_row("SELECT generative_ai FROM files WHERE filename = ?", [filename], |row| row.get(0))
        .optional()?;
    let title = &ai.retitle(title, was.unwrap_or(true));
    let changed = conn.execute(
        "UPDATE files SET title = ?, keywords = ?, category = ?, content_type = COALESCE(?, content_type),
         generative_ai = COALESCE(?, generative_ai), fictional = COALESCE(?, fictional), updated_at = ?,
         status = CASE WHEN status = ? AND ? != '' AND ? != '[]' THEN ? ELSE status END
         WHERE filename = ? AND status IN (?, ?, ?, ?, ?)",
        params![
            title,
            keywords,
            category,
            content_type,
            ai.generative_ai,
            ai.fictional,
            now(),
            NEEDS_METADATA,
            title,
            keywords,
            PENDING,
            filename,
            EDITABLE_STATUSES[0],
            EDITABLE_STATUSES[1],
            EDITABLE_STATUSES[2],
            EDITABLE_STATUSES[3],
            EDITABLE_STATUSES[4]
        ],
    )?;
    Ok(changed > 0)
}

/// Adds one keyword to, and/or sets the category, the File type and/or the AI ticks of, several files; returns how many
/// were touched. The keyword is appended (never twice, at most MAX_KEYWORDS), the category and type replace the old ones.
/// Ticking `fictional` skips files whose `generative_ai` ends up off: no card shows it there, and turning the AI tick on
/// later would declare it unnoticed.
pub fn bulk_edit(
    conn: &Connection,
    filenames: &[String],
    tag: &str,
    category: Option<&str>,
    content_type: Option<&str>,
    ai: AiEdit,
) -> AppResult<usize> {
    check_content_type(content_type)?;
    let tag = tag.trim();
    if filenames.is_empty() || (tag.is_empty() && category.is_none() && content_type.is_none() && ai.is_empty()) {
        return Ok(0);
    }
    let tx = conn.unchecked_transaction()?;
    let mut changed = 0;
    for filename in filenames {
        let row: Option<(String, String, String, bool)> = tx
            .query_row(
                "SELECT title, keywords, category, generative_ai FROM files WHERE filename = ? AND status IN (?, ?, ?, ?, ?)",
                params![
                    filename,
                    EDITABLE_STATUSES[0],
                    EDITABLE_STATUSES[1],
                    EDITABLE_STATUSES[2],
                    EDITABLE_STATUSES[3],
                    EDITABLE_STATUSES[4]
                ],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let Some((title, raw_keywords, old_category, was_ai)) = row else { continue };
        let fictional = ai.fictional.filter(|&on| !on || ai.generative_ai.unwrap_or(was_ai));
        let mut keywords = parse_keywords(&raw_keywords);
        if !tag.is_empty() && !keywords.iter().any(|word| word == tag) && keywords.len() < super::metadata::MAX_KEYWORDS
        {
            keywords.push(tag.to_string());
        }
        let category = category.unwrap_or(&old_category);
        update_metadata(&tx, filename, &title, &keywords, category, content_type, AiEdit { fictional, ..ai })?;
        changed += 1;
    }
    tx.commit()?;
    Ok(changed)
}

/// Moves files between the statuses of the Description page by hand; returns how many were moved.
/// Only files of those statuses move, and a file already in `status` is not counted. Everything but "new"
/// needs a title and keywords: a file without them stays as it is.
pub fn set_status(conn: &Connection, filenames: &[String], status: &str) -> AppResult<usize> {
    if status == FILLED || !EDITABLE_STATUSES.contains(&status) {
        return Err(AppError::Invalid(format!("not a status of the description page: {status}")));
    }
    if filenames.is_empty() {
        return Ok(0);
    }
    let needs_text = if status == NEEDS_METADATA { "" } else { " AND title != '' AND keywords != '[]'" };
    let reason = (status == REVIEW).then_some(MANUAL_REVIEW_REASON);
    let names = serde_json::to_string(filenames)?;
    let sql = format!(
        "UPDATE files SET status = ?, error = ?, updated_at = ? WHERE status != ? \
         AND status IN (?, ?, ?, ?, ?) AND filename IN (SELECT value FROM json_each(?)){needs_text}"
    );
    Ok(conn.execute(
        &sql,
        params![
            status,
            reason,
            now(),
            status,
            EDITABLE_STATUSES[0],
            EDITABLE_STATUSES[1],
            EDITABLE_STATUSES[2],
            EDITABLE_STATUSES[3],
            EDITABLE_STATUSES[4],
            names
        ],
    )?)
}

/// Releases flagged files into the pending queue; `None` approves all of them.
pub fn approve_reviewed(conn: &Connection, filenames: Option<&[String]>) -> AppResult<usize> {
    match filenames {
        None => Ok(conn.execute(
            "UPDATE files SET status = ?, error = NULL, updated_at = ? WHERE status = ?",
            params![PENDING, now(), REVIEW],
        )?),
        Some([]) => Ok(0),
        Some(names) => Ok(conn.execute(
            "UPDATE files SET status = ?, error = NULL, updated_at = ? WHERE status = ?
             AND filename IN (SELECT value FROM json_each(?))",
            params![PENDING, now(), REVIEW, serde_json::to_string(names)?],
        )?),
    }
}

/// Statuses whose files may be captioned again (their text is replaced).
pub const RECAPTIONABLE: [&str; 3] = [NEEDS_METADATA, PENDING, REVIEW];

/// Paths of new files waiting for a title and keywords; `names` narrows it to those files.
/// With `redo` the picked files that already have a description count too.
pub fn files_needing_metadata(
    conn: &Connection,
    limit: usize,
    names: Option<&[String]>,
    redo: bool,
) -> AppResult<Vec<PathBuf>> {
    let statuses: &[&str] = if redo && names.is_some() { &RECAPTIONABLE } else { &[NEEDS_METADATA] };
    let marks = vec!["?"; statuses.len()].join(",");
    let mut values: Vec<rusqlite::types::Value> = statuses.iter().map(|status| (*status).to_string().into()).collect();
    let mut sql = format!("SELECT path FROM files WHERE status IN ({marks})");
    if let Some(list) = names {
        sql.push_str(" AND filename IN (SELECT value FROM json_each(?))");
        values.push(serde_json::to_string(list)?.into());
    }
    sql.push_str(" ORDER BY id LIMIT ?");
    values.push(i64::try_from(limit).unwrap_or(i64::MAX).into());
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(values), |row| row.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?.into_iter().map(PathBuf::from).collect())
}

pub struct Generated<'a> {
    pub title: &'a str,
    pub keywords: &'a [String],
    pub category: &'a str,
    pub people_visible: bool,
    pub content_type: &'a str,
    pub review_reason: &'a str,
}

/// Attaches generated metadata. The file becomes pending (ready to upload), unless a review reason
/// is set: then it goes to `review` and stays out of the upload until a person approves it. Only a new file
/// is filled in, so what a person edited meanwhile is never overwritten; with `redo` a described or
/// flagged file is replaced too.
pub fn set_metadata(conn: &Connection, path: &Path, data: &Generated, redo: bool) -> AppResult<()> {
    let status = if data.review_reason.is_empty() { PENDING } else { REVIEW };
    let allowed: &[&str] = if redo { &RECAPTIONABLE } else { &[NEEDS_METADATA] };
    let marks = vec!["?"; allowed.len()].join(",");
    let reason = (!data.review_reason.is_empty()).then_some(data.review_reason);
    let mut values: Vec<rusqlite::types::Value> = vec![
        data.title.to_string().into(),
        keywords_json(data.keywords).into(),
        data.category.to_string().into(),
        i64::from(data.people_visible).into(),
        data.content_type.to_string().into(),
        status.to_string().into(),
        reason.map(str::to_string).into(),
        now().into(),
        path.to_string_lossy().into_owned().into(),
    ];
    values.extend(allowed.iter().map(|value| (*value).to_string().into()));
    conn.execute(
        &format!(
            "UPDATE files SET title = ?, keywords = ?, category = ?, people_visible = ?, content_type = ?, \
             status = ?, error = ?, updated_at = ? WHERE path = ? AND status IN ({marks})"
        ),
        rusqlite::params_from_iter(values),
    )?;
    Ok(())
}

/// The file's «generative AI» tick; on for an unknown file.
pub fn generative_ai_of(conn: &Connection, path: &Path) -> AppResult<bool> {
    let flag = conn
        .query_row("SELECT generative_ai FROM files WHERE path = ?", [path.to_string_lossy()], |row| row.get(0))
        .optional()?;
    Ok(flag.unwrap_or(true))
}

pub fn record_error(conn: &Connection, path: &Path, error: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE files SET error = ?, updated_at = ? WHERE path = ?",
        params![error, now(), path.to_string_lossy()],
    )?;
    Ok(())
}

/// A file as the upload queue shows it.
#[derive(Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueFile {
    pub path: String,
    pub filename: String,
    pub status: String,
    pub size: i64,
    pub error: Option<String>,
}

/// Every file that is part of the upload (pending, uploaded, filled or submitted) with its status, in upload order.
pub fn queue_files(conn: &Connection) -> AppResult<Vec<QueueFile>> {
    let mut stmt =
        conn.prepare("SELECT path, filename, status, size, error FROM files WHERE status IN (?, ?, ?, ?) ORDER BY id")?;
    let rows = stmt.query_map([PENDING, UPLOADED, FILLED, SUBMITTED], |row| {
        Ok(QueueFile {
            path: row.get(0)?,
            filename: row.get(1)?,
            status: row.get(2)?,
            size: row.get(3)?,
            error: row.get(4)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// A file waiting for upload: the original, the prepared copy that goes out, and its flat SFTP name.
#[derive(Debug, PartialEq, Eq)]
pub struct UploadFile {
    pub source: PathBuf,
    pub export: PathBuf,
    pub name: String,
}

/// Every pending file: what an upload run sends.
pub fn pending_files(conn: &Connection) -> AppResult<Vec<UploadFile>> {
    let mut stmt = conn.prepare("SELECT path, export_path, filename FROM files WHERE status = ? ORDER BY id")?;
    let rows = stmt.query_map(params![PENDING], |row| {
        Ok(UploadFile {
            source: PathBuf::from(row.get::<_, String>(0)?),
            export: PathBuf::from(row.get::<_, String>(1)?),
            name: row.get(2)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// What the portal fill needs to know about an uploaded file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadedFile {
    /// Flat SFTP name.
    pub name: String,
    pub category: String,
    pub content_type: String,
    pub generative_ai: bool,
    pub fictional: bool,
}

/// Every uploaded file, in scan order.
pub fn uploaded_categories(conn: &Connection) -> AppResult<Vec<UploadedFile>> {
    let mut stmt = conn.prepare(
        "SELECT filename, category, content_type, generative_ai, fictional FROM files WHERE status = ? ORDER BY id",
    )?;
    let rows = stmt.query_map(params![UPLOADED], |row| {
        Ok(UploadedFile {
            name: row.get(0)?,
            category: row.get(1)?,
            content_type: effective_content_type(&row.get::<_, String>(2)?).to_string(),
            generative_ai: row.get(3)?,
            fictional: row.get(4)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub fn mark_uploaded(conn: &Connection, path: &Path) -> AppResult<()> {
    conn.execute(
        "UPDATE files SET status = ?, error = NULL, updated_at = ? WHERE path = ?",
        params![UPLOADED, now(), path.to_string_lossy()],
    )?;
    Ok(())
}

/// Marks the `uploaded` or `filled` files with these flat names as submitted; other names and statuses are left alone.
pub fn mark_named_submitted(conn: &Connection, filenames: &[String]) -> AppResult<usize> {
    let mut stmt =
        conn.prepare("UPDATE files SET status = ?, updated_at = ? WHERE filename = ? AND status IN (?, ?)")?;
    let mut count = 0;
    for name in filenames {
        count += stmt.execute(params![SUBMITTED, now(), name, UPLOADED, FILLED])?;
    }
    Ok(count)
}

/// Marks only the `uploaded` files with these flat names as filled (the portal fill saved them); returns how many.
pub fn mark_named_filled(conn: &Connection, filenames: &[String]) -> AppResult<usize> {
    let mut stmt = conn.prepare("UPDATE files SET status = ?, updated_at = ? WHERE filename = ? AND status = ?")?;
    let mut count = 0;
    for name in filenames {
        count += stmt.execute(params![FILLED, now(), name, UPLOADED])?;
    }
    Ok(count)
}

/// Marks every uploaded or filled file as submitted; returns how many.
pub fn mark_all_submitted(conn: &Connection) -> AppResult<usize> {
    Ok(conn.execute(
        "UPDATE files SET status = ?, updated_at = ? WHERE status IN (?, ?)",
        params![SUBMITTED, now(), UPLOADED, FILLED],
    )?)
}

#[cfg(test)]
mod schema_tests {
    use super::*;

    #[test]
    fn every_files_column_is_original_or_upgraded() {
        const ORIGINAL: [&str; 10] =
            ["id", "path", "filename", "sha256", "size", "title", "keywords", "category", "status", "error"];
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        for column in files_columns(&conn).unwrap() {
            let known = ORIGINAL.contains(&column.as_str())
                || column == "updated_at"
                || ADDED_COLUMNS.iter().any(|(name, _)| *name == column);
            assert!(known, "`{column}` is in SCHEMA but neither original nor in ADDED_COLUMNS");
        }
    }

    fn old_files_table(conn: &Connection) {
        conn.execute_batch(
            "CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, filename TEXT NOT NULL,
                sha256 TEXT NOT NULL, size INTEGER NOT NULL, title TEXT NOT NULL DEFAULT '',
                keywords TEXT NOT NULL DEFAULT '[]', category TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL, error TEXT, updated_at TEXT NOT NULL);
             INSERT INTO files (path, filename, sha256, size, status, updated_at)
                VALUES ('/a.jpg', 'a.jpg', 'h', 1, 'pending', 't');",
        )
        .unwrap();
    }

    #[test]
    fn a_fresh_database_is_created_at_the_latest_version() {
        let dir = tempfile::tempdir().unwrap();
        let conn = open_db(&dir.path().join("s.db")).unwrap();
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        assert!(!needs_upgrade(&conn).unwrap());
        let columns = files_columns(&conn).unwrap();
        assert!(ADDED_COLUMNS.iter().all(|(name, _)| columns.iter().any(|column| column == name)));
    }

    #[test]
    fn an_old_database_keeps_its_rows_and_gets_the_latest_version() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.db");
        old_files_table(&Connection::open(&path).unwrap());
        assert!(needs_upgrade(&Connection::open(&path).unwrap()).unwrap());

        let conn = open_db(&path).unwrap();

        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        let (filename, ai): (String, i64) = conn
            .query_row("SELECT filename, generative_ai FROM files", [], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap();
        assert_eq!((filename.as_str(), ai), ("a.jpg", 1));
    }

    #[test]
    fn opening_twice_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.db");
        old_files_table(&Connection::open(&path).unwrap());
        drop(open_db(&path).unwrap());
        let conn = open_db(&path).unwrap();
        assert_eq!(user_version(&conn).unwrap(), LATEST_VERSION);
        let rows: i64 = conn.query_row("SELECT count(*) FROM files", [], |row| row.get(0)).unwrap();
        assert_eq!(rows, 1);
    }

    #[test]
    fn a_newer_database_is_refused_and_left_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.db");
        let raw = Connection::open(&path).unwrap();
        raw.pragma_update(None, "user_version", LATEST_VERSION + 1).unwrap();

        let error = open_db(&path).unwrap_err().to_string();
        assert!(error.contains("более новой версией"), "{error}");
        assert!(needs_upgrade(&raw).is_err());
        assert_eq!(user_version(&raw).unwrap(), LATEST_VERSION + 1);
        assert!(files_columns(&raw).unwrap().is_empty(), "nothing was created");
    }

    fn fictional_by_name(conn: &Connection) -> Vec<(String, bool)> {
        let mut stmt = conn.prepare("SELECT filename, fictional FROM files ORDER BY filename").unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().collect::<Result<_, _>>().unwrap()
    }

    #[test]
    fn version_2_turns_the_fictional_tick_off_for_files_not_yet_filled() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.db");
        let statuses = [NEEDS_METADATA, REVIEW, PENDING, UPLOADED, FILLED, SUBMITTED, INVALID];
        {
            let conn = Connection::open(&path).unwrap();
            migrate(&conn, &MIGRATIONS[..1]).unwrap();
            for status in statuses {
                conn.execute(
                    "INSERT INTO files (path, filename, sha256, size, status, updated_at)
                     VALUES (?1, ?1, ?1, 1, ?1, 't')",
                    [status],
                )
                .unwrap();
            }
            assert!(fictional_by_name(&conn).iter().all(|(_, on)| *on), "version 1 defaults to on");
            assert!(needs_upgrade(&conn).unwrap());
        }

        let conn = open_db(&path).unwrap();

        let kept: Vec<String> =
            fictional_by_name(&conn).into_iter().filter(|(_, on)| *on).map(|(name, _)| name).collect();
        assert_eq!(kept, [FILLED, SUBMITTED]);
        let ai: i64 = conn.query_row("SELECT min(generative_ai) FROM files", [], |row| row.get(0)).unwrap();
        assert_eq!(ai, 1);

        // the reset happens once: a tick a person sets afterwards stays
        conn.execute("UPDATE files SET fictional = 1", []).unwrap();
        drop(conn);
        let conn = open_db(&path).unwrap();
        assert!(fictional_by_name(&conn).iter().all(|(_, on)| *on));
    }

    #[test]
    fn scanned_files_start_with_fictional_off_and_a_rescan_keeps_the_tick() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = open_db(&dir.path().join("s.db")).unwrap();
        let images: Vec<PathBuf> = ["a.jpg", "b.jpg", "c.jpg"].iter().map(|name| dir.path().join(name)).collect();
        for image in &images {
            std::fs::write(image, image.to_string_lossy().as_bytes()).unwrap();
        }
        let item = Item {
            filename: "a.jpg".into(),
            title: "Fox".into(),
            keywords: vec!["fox".into()],
            category: String::new(),
        };
        let metadata = HashMap::from([(images[0].clone(), item)]);
        let check = |image: &Path| if image.ends_with("c.jpg") { vec!["bad".to_string()] } else { Vec::new() };
        let scan = |conn: &mut Connection| {
            scan_folder(conn, dir.path(), &images, &metadata, &check, &mut |_, _, _| {}, &|| false).unwrap()
        };
        let ticks = |a, b, c| vec![("a.jpg".to_string(), a), ("b.jpg".to_string(), b), ("c.jpg".to_string(), c)];

        scan(&mut conn);
        assert_eq!(fictional_by_name(&conn), ticks(false, false, false));
        let ai: i64 = conn.query_row("SELECT min(generative_ai) FROM files", [], |row| row.get(0)).unwrap();
        assert_eq!(ai, 1);

        conn.execute("UPDATE files SET fictional = 1 WHERE filename = 'b.jpg'", []).unwrap();
        std::fs::write(&images[1], b"changed content").unwrap();
        scan(&mut conn);
        assert_eq!(fictional_by_name(&conn), ticks(false, true, false));
    }

    fn add_note(conn: &Connection) -> AppResult<()> {
        conn.execute_batch("ALTER TABLE files ADD COLUMN note TEXT NOT NULL DEFAULT 'n';")?;
        Ok(())
    }

    fn index_note(conn: &Connection) -> AppResult<()> {
        conn.execute_batch("CREATE INDEX files_note ON files(note);")?;
        Ok(())
    }

    fn failing(conn: &Connection) -> AppResult<()> {
        conn.execute_batch("CREATE TABLE half_done (x INTEGER);")?;
        Err(AppError::Invalid("boom".into()))
    }

    #[test]
    fn migrations_run_in_order_from_the_stored_version() {
        let chain: [Migration; 3] = [initial_schema, add_note, index_note];
        let conn = Connection::open_in_memory().unwrap();
        old_files_table(&conn);

        migrate(&conn, &chain[..1]).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 1);
        assert!(!files_columns(&conn).unwrap().contains(&"note".to_string()));

        migrate(&conn, &chain).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 3);
        let note: String = conn.query_row("SELECT note FROM files", [], |row| row.get(0)).unwrap();
        assert_eq!(note, "n");
        let indexes: i64 = conn
            .query_row("SELECT count(*) FROM sqlite_master WHERE name = 'files_note'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(indexes, 1);

        migrate(&conn, &chain).unwrap();
        assert_eq!(user_version(&conn).unwrap(), 3, "a second run applies nothing");
    }

    #[test]
    fn a_failing_step_rolls_back_and_keeps_earlier_steps() {
        let chain: [Migration; 3] = [initial_schema, add_note, failing];
        let conn = Connection::open_in_memory().unwrap();

        assert!(migrate(&conn, &chain).is_err());

        assert_eq!(user_version(&conn).unwrap(), 2);
        let half: i64 = conn
            .query_row("SELECT count(*) FROM sqlite_master WHERE name = 'half_done'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(half, 0);
    }

    #[test]
    fn parallel_migrations_apply_each_step_once() {
        // a plain ADD COLUMN fails if two threads both run it, so a missing lock shows up as an error
        let chain: [Migration; 2] = [initial_schema, add_note];
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.db");
        old_files_table(&Connection::open(&path).unwrap());
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    let conn = Connection::open(&path).unwrap();
                    conn.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
                    migrate(&conn, &chain).unwrap();
                });
            }
        });
        assert_eq!(user_version(&Connection::open(&path).unwrap()).unwrap(), 2);
    }

    #[test]
    fn a_negative_version_is_reported_as_corrupt_not_newer() {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", -1).unwrap();
        let error = migrate(&conn, &MIGRATIONS).unwrap_err().to_string();
        assert!(error.contains("неверная версия"), "{error}");
    }
}
