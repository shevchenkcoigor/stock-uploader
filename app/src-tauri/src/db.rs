//! Where `state.db` lives and how it is opened.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use rusqlite::{Connection, OpenFlags};

use crate::core::{backup, env, state};
use crate::error::AppResult;
use crate::prefs;

const DB_FILE_NAME: &str = "state.db";
const DB_ENV_VAR: &str = "STOCK_STATE_DB";
const LEGACY_DB_ENV_VAR: &str = "ADOBE_STATE_DB";

pub fn db_path() -> PathBuf {
    if let Some(path) = env::var(DB_ENV_VAR, LEGACY_DB_ENV_VAR) {
        return PathBuf::from(path);
    }
    chosen_db(prefs::db_path_override(), &prefs::old_data_dir(), &prefs::data_dir())
}

/// The user's own database path wins, unless it is just the old default spelled out.
fn chosen_db(saved: Option<PathBuf>, old_dir: &Path, data_dir: &Path) -> PathBuf {
    saved.filter(|path| *path != old_dir.join(DB_FILE_NAME)).unwrap_or_else(|| data_dir.join(DB_FILE_NAME))
}

/// Where the prepared copies of the pictures are written: next to the database.
pub fn export_dir() -> PathBuf {
    db_path().parent().map_or_else(|| PathBuf::from("export"), |dir| dir.join("export"))
}

/// Opens the database read-only; `None` when it does not exist yet (an empty app).
/// If the schema is behind the app's, it is migrated first (after a backup); a database written by a newer app
/// is refused with an error.
pub fn open_read_only() -> AppResult<Option<Connection>> {
    open_read_only_at(&db_path())
}

/// Databases whose upgrade failed in this process; also serialises the upgrades.
static UPGRADE: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

fn open_read_only_at(path: &Path) -> AppResult<Option<Connection>> {
    if !path.exists() {
        return Ok(None);
    }
    let conn = open_flags(path)?;
    if !state::needs_upgrade(&conn)? {
        return Ok(Some(conn));
    }
    let mut gave_up = UPGRADE.lock().unwrap_or_else(PoisonError::into_inner);
    if gave_up.contains(path) {
        return Ok(Some(conn));
    }
    // another thread may have upgraded it while this one waited for the lock
    let conn = open_flags(path)?;
    if !state::needs_upgrade(&conn)? {
        return Ok(Some(conn));
    }
    drop(conn);
    if let Err(error) = upgrade(path) {
        eprintln!("could not upgrade {}, reading it as it is: {error}", path.display());
        gave_up.insert(path.to_path_buf());
    }
    Ok(Some(open_flags(path)?))
}

/// Backs up and migrates; refuses before any backup when the file cannot be written.
fn upgrade(path: &Path) -> AppResult<()> {
    std::fs::OpenOptions::new().write(true).open(path)?;
    backup::protected(path, || state::open_db(path).map(drop))
}

fn open_flags(path: &Path) -> AppResult<Connection> {
    Ok(Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_path_wins_but_the_old_default_follows_the_move() {
        let (old, new) = (Path::new("/support/old"), Path::new("/support/new"));
        let pick = |saved: Option<&str>| chosen_db(saved.map(PathBuf::from), old, new);

        assert_eq!(pick(Some("/mine/s.db")), PathBuf::from("/mine/s.db"));
        assert_eq!(pick(Some("/support/old/state.db")), new.join("state.db"));
        assert_eq!(pick(None), new.join("state.db"));
    }

    #[test]
    fn an_old_schema_is_upgraded_before_the_first_read() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, filename TEXT NOT NULL,
                    sha256 TEXT NOT NULL, size INTEGER NOT NULL, title TEXT NOT NULL DEFAULT '',
                    keywords TEXT NOT NULL DEFAULT '[]', category TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL, error TEXT, updated_at TEXT NOT NULL);
                 INSERT INTO files (path, filename, sha256, size, status, updated_at)
                    VALUES ('/a.jpg', 'a.jpg', 'h', 1, 'pending', 't');",
            )
            .unwrap();

        let conn = open_read_only_at(&path).unwrap().expect("the file exists");

        let (ai, fictional, export_path): (i64, i64, String) = conn
            .query_row("SELECT generative_ai, fictional, export_path FROM files", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .unwrap();
        assert_eq!((ai, fictional, export_path.as_str()), (1, 0, ""));
        assert!(!backup::list_backups(&backup::backup_dir_for(&path), "state").is_empty(), "backed up first");
    }

    #[test]
    fn a_database_without_files_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let conn = Connection::open(dir.path().join("x.db")).unwrap();
        assert!(!state::needs_upgrade(&conn).unwrap());
    }

    fn old_db(path: &Path) {
        Connection::open(path)
            .unwrap()
            .execute_batch(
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
    fn parallel_reads_of_an_old_database_upgrade_it_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        old_db(&path);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    let conn = open_read_only_at(&path).unwrap().unwrap();
                    conn.query_row("SELECT generative_ai FROM files", [], |row| row.get::<_, i64>(0)).unwrap();
                });
            }
        });
        // one backup before and one after the single upgrade
        assert_eq!(backup::list_backups(&backup::backup_dir_for(&path), "state").len(), 2);
    }

    #[test]
    fn an_upgrade_that_cannot_write_makes_no_backups_and_reads_as_before() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        old_db(&path);
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&path, permissions).unwrap();
        for _ in 0..3 {
            let conn = open_read_only_at(&path).unwrap().unwrap();
            conn.query_row("SELECT title FROM files", [], |row| row.get::<_, String>(0)).unwrap();
        }
        assert!(backup::list_backups(&backup::backup_dir_for(&path), "state").is_empty());
    }

    #[test]
    fn open_read_only_leaves_a_file_without_files_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("x.db");
        Connection::open(&path).unwrap().execute_batch("CREATE TABLE other (x INTEGER);").unwrap();
        let conn = open_read_only_at(&path).unwrap().unwrap();
        let tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master", [], |row| row.get(0)).unwrap();
        assert_eq!(tables, 1);
        assert!(backup::list_backups(&backup::backup_dir_for(&path), "x").is_empty());
    }

    fn version_of(path: &Path) -> i64 {
        Connection::open(path).unwrap().query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap()
    }

    #[test]
    fn a_newer_database_is_refused_without_a_backup_or_change() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        old_db(&path);
        Connection::open(&path).unwrap().pragma_update(None, "user_version", 99).unwrap();

        let error = open_read_only_at(&path).unwrap_err().to_string();

        assert!(error.contains("более новой версией"), "{error}");
        assert!(backup::list_backups(&backup::backup_dir_for(&path), "state").is_empty());
        assert_eq!(version_of(&path), 99);
        let columns = state::needs_upgrade(&Connection::open(&path).unwrap());
        assert!(columns.is_err());
    }

    #[test]
    fn a_version_zero_database_with_every_column_is_stamped_after_one_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        drop(state::open_db(&path).unwrap());
        Connection::open(&path).unwrap().pragma_update(None, "user_version", 0).unwrap();

        drop(open_read_only_at(&path).unwrap().unwrap());

        assert_eq!(version_of(&path), 2);
        assert_eq!(backup::list_backups(&backup::backup_dir_for(&path), "state").len(), 2, "before and after");
    }

    #[test]
    fn a_read_only_version_zero_file_is_read_as_is_without_repeated_backups() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        drop(state::open_db(&path).unwrap());
        Connection::open(&path).unwrap().pragma_update(None, "user_version", 0).unwrap();
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&path, permissions).unwrap();
        for _ in 0..3 {
            let conn = open_read_only_at(&path).unwrap().unwrap();
            conn.query_row("SELECT count(*) FROM files", [], |row| row.get::<_, i64>(0)).unwrap();
        }
        assert!(backup::list_backups(&backup::backup_dir_for(&path), "state").is_empty());
        assert_eq!(version_of(&path), 0);
    }
}
