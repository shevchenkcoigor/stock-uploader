//! Marking the uploaded and filled files as submitted: the portal steps (category, AI and fictional-people ticks,
//! send for review) are manual, so the user tells the app when they are done.

use rusqlite::Connection;
use serde::Serialize;

use super::state;
use crate::error::AppResult;

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmittedReport {
    pub count: usize,
}

/// Records that everything uploaded so far was submitted in the portal (a manual step). Files that are
/// not on SFTP yet are left alone: they cannot have been submitted.
pub fn mark_submitted(conn: &Connection) -> AppResult<SubmittedReport> {
    let count = state::mark_all_submitted(conn)?;
    state::log_event(conn, "submitted", &format!("{count} files marked submitted"), "info", None)?;
    Ok(SubmittedReport { count })
}

/// Records that the `uploaded` or `filled` files with these flat names were submitted in the portal (for the files the
/// portal no longer lists). Names that are unknown or neither are ignored.
pub fn mark_files_submitted(conn: &Connection, filenames: &[String]) -> AppResult<SubmittedReport> {
    let count = state::mark_named_submitted(conn, filenames)?;
    state::log_event(conn, "submitted", &format!("{count} files marked submitted"), "info", None)?;
    Ok(SubmittedReport { count })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_uploaded_files_are_marked_submitted() {
        let dir = tempfile::tempdir().unwrap();
        let conn = state::open_db(&dir.path().join("state.db")).unwrap();
        for (name, status) in
            [("a.jpg", "uploaded"), ("b.jpg", "pending"), ("c.jpg", "needs_metadata"), ("d.jpg", "filled")]
        {
            conn.execute(
                "INSERT INTO files (path, filename, size, sha256, root, status, updated_at)
                 VALUES (?, ?, 5, ?, '/r', ?, 't')",
                rusqlite::params![format!("/r/{name}"), name, name, status],
            )
            .unwrap();
        }
        let done = mark_submitted(&conn).unwrap();
        assert_eq!(done.count, 2);
        let statuses: Vec<String> = conn
            .prepare("SELECT status FROM files ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(statuses, ["submitted", "pending", "needs_metadata", "submitted"]);
        let message: String =
            conn.query_row("SELECT message FROM events ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap();
        assert_eq!(message, "2 files marked submitted");
    }

    #[test]
    fn named_files_are_marked_only_when_uploaded() {
        let dir = tempfile::tempdir().unwrap();
        let conn = state::open_db(&dir.path().join("state.db")).unwrap();
        for (name, status) in [
            ("a.jpg", "uploaded"),
            ("b.jpg", "uploaded"),
            ("c.jpg", "pending"),
            ("d.jpg", "submitted"),
            ("e.jpg", "invalid"),
            ("f.jpg", "filled"),
        ] {
            conn.execute(
                "INSERT INTO files (path, filename, size, sha256, root, status, updated_at)
                 VALUES (?, ?, 5, ?, '/r', ?, 't')",
                rusqlite::params![format!("/r/{name}"), name, name, status],
            )
            .unwrap();
        }
        let names = ["a.jpg", "c.jpg", "d.jpg", "e.jpg", "f.jpg", "zzz.jpg"].map(String::from);
        assert_eq!(mark_files_submitted(&conn, &names).unwrap().count, 2);
        let statuses: Vec<String> = conn
            .prepare("SELECT status FROM files ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(statuses, ["submitted", "uploaded", "pending", "submitted", "invalid", "submitted"]);
        let left = crate::core::portal::uploaded_groups(&conn, None).unwrap();
        assert_eq!(left.iter().map(|g| g.files.len()).sum::<usize>(), 1);
    }
}
