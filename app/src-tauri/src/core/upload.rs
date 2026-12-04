//! Uploading the pending files: the status is written after
//! each file, so an interrupted run resumes where it stopped.

use rusqlite::Connection;
use std::collections::HashMap;

use super::export::{ExportReadiness, export_readiness, readiness_text};
use super::host_keys::{HostKeyPrompt, RememberedKey};
use super::sftp::{ConnectError, Uploader};
use super::state;
use crate::error::AppResult;

#[derive(Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadReport {
    pub total: usize,
    pub uploaded: usize,
    /// Flat names of the files sent successfully in this run (not the ones already on SFTP).
    pub uploaded_files: Vec<String>,
    pub failed: Vec<String>,
    /// The whole run could not start or was cut off (DNS, login, ...).
    pub error: Option<String>,
    /// Why nothing was sent: the files have no up-to-date copies with embedded metadata yet.
    pub blocked: Option<String>,
    /// Why nothing was sent: the server's key is not the expected one and the user has to accept it first.
    pub host_key: Option<HostKeyPrompt>,
    pub stopped: bool,
}

/// One step of a run: a file finished, or a chunk of the current one went out.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadProgress {
    pub done: usize,
    pub total: usize,
    pub message: String,
    pub file: String,
    pub sent: u64,
    pub size: u64,
}

/// Uploads every pending file; uploaded and submitted ones are skipped. `connect` is called only when there is something
/// to send, and passes on a server key it has remembered for the first time, which goes into the log.
pub fn upload_pending(
    conn: &Connection,
    connect: impl FnOnce(&mut dyn FnMut(RememberedKey)) -> Result<Box<dyn Uploader>, ConnectError>,
    on_progress: &mut dyn FnMut(UploadProgress),
    should_stop: &dyn Fn() -> bool,
) -> AppResult<UploadReport> {
    let files = state::pending_files(conn)?;
    let total = files.len();
    let mut report = UploadReport { total, ..UploadReport::default() };
    if files.is_empty() {
        return Ok(report);
    }
    let readiness = export_readiness(conn)?;
    if readiness != ExportReadiness::Ready {
        let reason = readiness_text(readiness);
        state::log_event(conn, "upload", &format!("refused, {reason}"), "warning", None)?;
        report.blocked = Some(reason);
        return Ok(report);
    }
    state::log_event(conn, "upload", &format!("started, {total} files"), "info", None)?;
    let mut remembered = None;
    let connected = connect(&mut |key| remembered = Some(key));
    // also when the login then failed: the key stays stored, and this is where its fingerprint is shown
    if let Some(RememberedKey { host, port, fingerprint }) = remembered {
        let message = format!("remembered host key of {host}:{port}: {fingerprint}");
        state::log_event(conn, "upload", &message, "info", None)?;
    }
    let mut uploader = match connected {
        Ok(uploader) => uploader,
        Err(ConnectError::Failed(error)) => return fail_run(conn, report, &error),
        Err(ConnectError::HostKey(prompt)) => return report_unexpected_host_key(conn, report, prompt),
    };
    let mut errors: HashMap<String, String> = HashMap::new();
    let mut done = 0;
    for file in &files {
        let name = &file.name;
        if should_stop() {
            report.stopped = true;
            break;
        }
        let size = std::fs::metadata(&file.export).map_or(0, |meta| meta.len());
        let progress = |message: String, sent: u64, done: usize| UploadProgress {
            done,
            total,
            message,
            file: name.clone(),
            sent,
            size,
        };
        on_progress(progress(format!("uploading {name}"), 0, done));
        let outcome = uploader
            .put(&file.export, name, &mut |sent| on_progress(progress(format!("uploading {name}"), sent, done)));
        done += 1;
        match outcome {
            Ok(()) => {
                state::mark_uploaded(conn, &file.source)?;
                state::log_event(conn, "upload", &format!("uploaded as {name}"), "info", Some(name))?;
                report.uploaded += 1;
                report.uploaded_files.push(name.clone());
                on_progress(progress(format!("uploaded {name}"), size, done));
            }
            Err(error) => {
                state::record_error(conn, &file.source, &error)?;
                errors.insert(name.clone(), error.clone());
                report.failed.push(name.clone());
                on_progress(progress(format!("FAILED {name}: {error}"), 0, done));
            }
        }
    }
    for name in &report.failed {
        let text = errors.get(name).map_or("upload failed", String::as_str);
        state::log_event(conn, "upload", text, "error", Some(name))?;
    }
    let level = if report.failed.is_empty() { "info" } else { "error" };
    state::log_event(
        conn,
        "upload",
        &format!(
            "{}, {} uploaded, {} failed",
            if report.stopped { "cancelled" } else { "finished" },
            report.uploaded,
            report.failed.len()
        ),
        level,
        None,
    )?;
    Ok(report)
}

/// DNS, network or login problems end the whole run; the files stay pending.
fn fail_run(conn: &Connection, mut report: UploadReport, error: &str) -> AppResult<UploadReport> {
    let message = format!("cannot upload: {error}");
    state::log_event(conn, "upload", &message, "error", None)?;
    report.error = Some(message);
    Ok(report)
}

/// The server's key is not the expected one: nothing was sent, and the report carries the question for the user.
fn report_unexpected_host_key(
    conn: &Connection,
    mut report: UploadReport,
    prompt: HostKeyPrompt,
) -> AppResult<UploadReport> {
    let HostKeyPrompt { host, port, fingerprint, previous_fingerprint: previous, .. } = &prompt;
    let message = format!("not sent, unexpected host key of {host}:{port}: expected {previous}, got {fingerprint}");
    state::log_event(conn, "upload", &message, "error", None)?;
    report.host_key = Some(prompt);
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::export::prepare_pending;
    use image::{ExtendedColorType, codecs::jpeg::JpegEncoder};
    use std::path::Path;

    struct Fake {
        sent: Vec<String>,
        fail_on: Option<&'static str>,
    }

    impl Uploader for Fake {
        fn put(&mut self, local: &Path, remote: &str, on_bytes: &mut dyn FnMut(u64)) -> Result<(), String> {
            assert!(local.to_string_lossy().contains("export"), "uploads the prepared copy, not {local:?}");
            if self.fail_on == Some(remote) {
                return Err("Permission denied".to_string());
            }
            on_bytes(5);
            self.sent.push(remote.to_string());
            Ok(())
        }
    }

    fn setup(count: usize) -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let conn = state::open_db(&dir.path().join("state.db")).unwrap();
        for index in 0..count {
            let path = dir.path().join(format!("p{index}.jpg"));
            let file = std::fs::File::create(&path).unwrap();
            JpegEncoder::new(std::io::BufWriter::new(file))
                .encode(&vec![index as u8; 16 * 16 * 3], 16, 16, ExtendedColorType::Rgb8)
                .unwrap();
            conn.execute(
                "INSERT INTO files (path, filename, size, sha256, root, status, title, keywords, category, updated_at)
                 VALUES (?, ?, 5, ?, '/r', 'pending', ?, '[\"k\"]', '1', 't')",
                rusqlite::params![
                    path.to_string_lossy(),
                    format!("p{index}.jpg"),
                    format!("h{index}"),
                    format!("Photo {index} Generative AI")
                ],
            )
            .unwrap();
        }
        // copies come first: files are uploaded only once its pictures carry their metadata
        let report =
            prepare_pending(&conn, &dir.path().join("export"), "Generative AI", &mut |_, _, _| {}, &|| false).unwrap();
        assert!(report.problems.is_empty(), "{:?}", report.problems);
        (dir, conn)
    }

    fn statuses(conn: &Connection) -> Vec<(String, Option<String>)> {
        let mut stmt = conn.prepare("SELECT status, error FROM files ORDER BY id").unwrap();
        stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().collect::<Result<_, _>>().unwrap()
    }

    #[test]
    fn every_file_is_uploaded_and_marked_one_by_one() {
        let (_dir, conn) = setup(3);
        let mut steps = Vec::new();
        let report = upload_pending(
            &conn,
            |_| Ok(Box::new(Fake { sent: vec![], fail_on: None })),
            &mut |p| steps.push(p.message),
            &|| false,
        )
        .unwrap();
        assert_eq!((report.total, report.uploaded, report.failed.len(), report.stopped), (3, 3, 0, false));
        assert!(statuses(&conn).iter().all(|(status, error)| status == "uploaded" && error.is_none()));
        assert_eq!(steps.last().unwrap(), "uploaded p2.jpg");
        assert_eq!(report.uploaded_files, ["p0.jpg", "p1.jpg", "p2.jpg"]);
    }

    #[test]
    fn a_failed_file_keeps_its_error_and_stays_pending_while_the_rest_go_on() {
        let (_dir, conn) = setup(3);
        let report = upload_pending(
            &conn,
            |_| Ok(Box::new(Fake { sent: vec![], fail_on: Some("p1.jpg") })),
            &mut |_| {},
            &|| false,
        )
        .unwrap();
        assert_eq!((report.uploaded, report.failed.clone()), (2, vec!["p1.jpg".to_string()]));
        assert_eq!(report.uploaded_files, ["p0.jpg", "p2.jpg"]);
        let rows = statuses(&conn);
        assert_eq!(rows[1], ("pending".to_string(), Some("Permission denied".to_string())));
        assert_eq!(rows[2].0, "uploaded");
    }

    #[test]
    fn files_without_current_copies_is_not_uploaded() {
        let (_dir, conn) = setup(2);
        let never = |_: &mut dyn FnMut(RememberedKey)| -> Result<Box<dyn Uploader>, ConnectError> {
            panic!("must not connect")
        };

        // a title changed after the copies were made: they are stale
        conn.execute("UPDATE files SET title = 'Edited later Generative AI' WHERE filename = 'p0.jpg'", []).unwrap();
        let stale = upload_pending(&conn, never, &mut |_| {}, &|| false).unwrap();
        assert_eq!(stale.blocked, Some(readiness_text(ExportReadiness::Stale)));
        assert_eq!(stale.uploaded, 0);

        // no copies at all
        conn.execute("UPDATE files SET embedded_hash = '', export_path = ''", []).unwrap();
        let missing = upload_pending(&conn, never, &mut |_| {}, &|| false).unwrap();
        assert_eq!(missing.blocked, Some(readiness_text(ExportReadiness::Missing)));
        assert!(statuses(&conn).iter().all(|(status, _)| status == "pending"));
        let last: String =
            conn.query_row("SELECT message FROM events ORDER BY id DESC LIMIT 1", [], |r| r.get(0)).unwrap();
        assert!(last.starts_with("refused, "), "{last}");
    }

    #[test]
    fn a_connection_failure_ends_the_run_and_leaves_everything_pending() {
        let (_dir, conn) = setup(2);
        let refused =
            |_: &mut dyn FnMut(RememberedKey)| Err(ConnectError::Failed("вход не выполнен: bad password".to_string()));
        let report = upload_pending(&conn, refused, &mut |_| {}, &|| false).unwrap();
        assert_eq!(report.error.as_deref(), Some("cannot upload: вход не выполнен: bad password"));
        assert!(statuses(&conn).iter().all(|(status, _)| status == "pending"));
    }

    #[test]
    fn an_unexpected_host_key_is_reported_and_nothing_is_sent() {
        let (_dir, conn) = setup(2);
        let prompt = HostKeyPrompt {
            host: "sftp.example.com".to_string(),
            port: 22,
            key_type: "ssh-rsa".to_string(),
            fingerprint: "SHA256:new".to_string(),
            previous_fingerprint: "SHA256:old".to_string(),
        };
        let asked = prompt.clone();
        let report = upload_pending(&conn, |_| Err(ConnectError::HostKey(asked)), &mut |_| {}, &|| false).unwrap();
        assert_eq!(report.host_key, Some(prompt));
        assert_eq!((report.total, report.uploaded, report.error, report.blocked), (2, 0, None, None));
        assert!(statuses(&conn).iter().all(|(status, error)| status == "pending" && error.is_none()));
        let (message, level) = events(&conn).pop().unwrap();
        assert_eq!(level, "error");
        assert_eq!(
            message,
            "not sent, unexpected host key of sftp.example.com:22: expected SHA256:old, got SHA256:new"
        );
    }

    #[test]
    fn a_newly_remembered_host_key_is_logged_even_when_the_login_then_fails() {
        for login_fails in [false, true] {
            let (_dir, conn) = setup(1);
            let connect = |on_remembered: &mut dyn FnMut(RememberedKey)| -> Result<Box<dyn Uploader>, ConnectError> {
                on_remembered(RememberedKey {
                    host: "sftp.example.com".to_string(),
                    port: 22,
                    fingerprint: "SHA256:first".to_string(),
                });
                if login_fails {
                    return Err(ConnectError::Failed("вход не выполнен".to_string()));
                }
                Ok(Box::new(Fake { sent: vec![], fail_on: None }))
            };
            let report = upload_pending(&conn, connect, &mut |_| {}, &|| false).unwrap();
            assert_eq!((report.uploaded, report.host_key), (usize::from(!login_fails), None));
            let remembered =
                ("remembered host key of sftp.example.com:22: SHA256:first".to_string(), "info".to_string());
            assert!(events(&conn).contains(&remembered), "{:?}", events(&conn));
        }
    }

    fn events(conn: &Connection) -> Vec<(String, String)> {
        let mut query = conn.prepare("SELECT message, level FROM events ORDER BY id").unwrap();
        query.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap().map(Result::unwrap).collect()
    }

    #[test]
    fn stopping_leaves_the_rest_untouched_and_an_empty_queue_never_connects() {
        let (_dir, conn) = setup(2);
        let report =
            upload_pending(&conn, |_| Ok(Box::new(Fake { sent: vec![], fail_on: None })), &mut |_| {}, &|| true)
                .unwrap();
        assert!(report.stopped && report.uploaded == 0);
        assert!(statuses(&conn).iter().all(|(status, error)| status == "pending" && error.is_none()));

        conn.execute("UPDATE files SET status = 'uploaded'", []).unwrap();
        let empty = upload_pending(&conn, |_| panic!("must not connect"), &mut |_| {}, &|| false).unwrap();
        assert_eq!(empty.total, 0);
    }

    #[test]
    fn the_queue_lists_every_uploadable_file_and_uploaded_ones_are_not_sent_again() {
        let (_dir, conn) = setup(3);
        conn.execute("UPDATE files SET status = 'uploaded' WHERE filename = 'p0.jpg'", []).unwrap();
        conn.execute("UPDATE files SET status = 'submitted' WHERE filename = 'p1.jpg'", []).unwrap();
        let queue = state::queue_files(&conn).unwrap();
        assert_eq!(
            queue.iter().map(|file| file.status.as_str()).collect::<Vec<_>>(),
            ["uploaded", "submitted", "pending"]
        );
        let report =
            upload_pending(&conn, |_| Ok(Box::new(Fake { sent: vec![], fail_on: None })), &mut |_| {}, &|| false)
                .unwrap();
        assert_eq!((report.total, report.uploaded), (1, 1));
    }
}
