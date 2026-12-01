//! The remembered SFTP server keys: a small JSON file, one SHA-256 fingerprint per host and port. The key of a
//! server seen for the first time is stored without asking, unless a key is pinned for it. A key other than the
//! expected one (stored, or else pinned) is stored only when the user accepts it.
//!
//! Adobe's key is pinned: known in advance. A stored entry takes precedence, so a rotated key the user has
//! accepted keeps working.
//!
//! Anything that cannot be read as such a file is an error, never an empty list: the app then connects
//! nowhere and leaves the file for the user to look at.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use serde::{Deserialize, Serialize};

/// The name of the file in the app's data folder.
pub const FILE_NAME: &str = "sftp_hosts.json";

/// Adobe Stock's server and its RSA key, as `ssh-keyscan` showed it on 2026-12-01 from two networks (Adobe's own
/// published value was not found). After a rotation users are asked to accept the new key until this is updated.
const PINNED_ENTRY: &str = "sftp.contributor.adobestock.com:22";
const PINNED_FINGERPRINT: &str = "SHA256:He3/iar+1trnBj2W47D2vfNZTYIMOdkXylfaKnrnOQc";

const PREFIX: &str = "SHA256:";
const SHA256_BYTES: usize = 32;

/// The key a server presented in the handshake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostKey {
    /// The OpenSSH name of the key type (`ssh-ed25519`, ...).
    pub key_type: &'static str,
    /// As [`fingerprint`] writes it.
    pub fingerprint: String,
}

/// A server's key is not the expected one: what the user is asked to accept before the app logs in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyPrompt {
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub fingerprint: String,
    /// The fingerprint remembered earlier, or the pinned one when nothing is stored yet.
    pub previous_fingerprint: String,
}

/// The key of a server seen for the first time, which has just been stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RememberedKey {
    pub host: String,
    pub port: u16,
    pub fingerprint: String,
}

/// How a server's key relates to the remembered one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// The same key as before.
    Known,
    /// There was none for this host and port; this one is now stored.
    Remembered(RememberedKey),
    /// Another key is stored or pinned; the file is left as it is.
    Changed(HostKeyPrompt),
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct TrustFile {
    /// `host:port` (host as [`canonical_host`] writes it) to fingerprint.
    hosts: BTreeMap<String, String>,
}

/// A SHA-256 digest of a host key the way OpenSSH shows it: `SHA256:<base64 without padding>`.
pub fn fingerprint(digest: &[u8]) -> String {
    format!("{PREFIX}{}", STANDARD_NO_PAD.encode(digest))
}

fn is_fingerprint(text: &str) -> bool {
    text.strip_prefix(PREFIX)
        .and_then(|encoded| STANDARD_NO_PAD.decode(encoded).ok())
        .is_some_and(|digest| digest.len() == SHA256_BYTES)
}

/// One spelling for all the ways to write the same server name: DNS ignores case and a trailing dot.
fn canonical_host(host: &str) -> String {
    host.trim_start().trim_end_matches(|c: char| c == '.' || c.is_whitespace()).to_lowercase()
}

fn entry_name(host: &str, port: u16) -> String {
    format!("{}:{port}", canonical_host(host))
}

fn load(file: &Path) -> Result<TrustFile, String> {
    let text = match fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(TrustFile::default()),
        Err(error) => return Err(format!("не читается файл ключей SFTP-серверов {}: {error}", file.display())),
    };
    let damaged = |reason: &str| {
        format!(
            "повреждён файл ключей SFTP-серверов {}: {reason}. Исправьте или удалите его вручную: \
             приложение его не перезаписывает",
            file.display()
        )
    };
    let trusted: TrustFile = serde_json::from_str(&text).map_err(|error| damaged(&error.to_string()))?;
    // lookups use the canonical name: an entry written otherwise would be passed over and replaced by a new one
    let canonical = |name: &String| {
        let host = name.rsplit_once(':').map_or(name.as_str(), |(host, _)| host);
        host == canonical_host(host)
    };
    if !trusted.hosts.keys().all(canonical) {
        return Err(damaged("имя сервера должно быть записано строчными буквами, без пробелов и точки в конце"));
    }
    if !trusted.hosts.values().all(|value| is_fingerprint(value)) {
        return Err(damaged("неверный отпечаток"));
    }
    Ok(trusted)
}

/// Compares the server's key with the remembered one. When there is none for this host and port, stores it,
/// unless another key is pinned for them.
///
/// # Errors
/// The file exists but cannot be read or is damaged (it is then left as it is), or a first key cannot be stored.
pub fn check_or_remember(file: &Path, host: &str, port: u16, key: &HostKey) -> Result<Verdict, String> {
    // a known server needs nothing writable
    match load_shared(file)?.hosts.remove(&entry_name(host, port)) {
        Some(previous) => Ok(compare(previous, host, port, key)),
        None => remember_if_absent(file, host, port, key),
    }
}

/// Looks again under the lock: an entry stored since the first look is compared with, never overwritten.
fn remember_if_absent(file: &Path, host: &str, port: u16, key: &HostKey) -> Result<Verdict, String> {
    validate(host, port, &key.fingerprint)?;
    let _lock = lock(file).map_err(|error| not_saved(file, &error))?;
    let mut trusted = load(file)?;
    if let Some(previous) = trusted.hosts.remove(&entry_name(host, port)) {
        return Ok(compare(previous, host, port, key));
    }
    if let Some(pinned) = pinned_fingerprint(host, port).filter(|pinned| *pinned != key.fingerprint) {
        return Ok(compare(pinned.to_string(), host, port, key));
    }
    trusted.hosts.insert(entry_name(host, port), key.fingerprint.clone());
    write(file, &trusted).map_err(|error| not_saved(file, &error))?;
    Ok(Verdict::Remembered(RememberedKey { host: host.to_string(), port, fingerprint: key.fingerprint.clone() }))
}

fn pinned_fingerprint(host: &str, port: u16) -> Option<&'static str> {
    (entry_name(host, port) == PINNED_ENTRY).then_some(PINNED_FINGERPRINT)
}

fn compare(previous: String, host: &str, port: u16, key: &HostKey) -> Verdict {
    if previous == key.fingerprint {
        return Verdict::Known;
    }
    Verdict::Changed(HostKeyPrompt {
        host: host.to_string(),
        port,
        key_type: key.key_type.to_string(),
        fingerprint: key.fingerprint.clone(),
        previous_fingerprint: previous,
    })
}

/// Stores the fingerprint the user accepted for this host and port; other entries stay.
///
/// # Errors
/// The arguments are not a host, port and fingerprint; the existing file cannot be read or is damaged (it is
/// then left as it is); or writing fails.
pub fn trust(file: &Path, host: &str, port: u16, fingerprint: &str) -> Result<(), String> {
    validate(host, port, fingerprint)?;
    let _lock = lock(file).map_err(|error| not_saved(file, &error))?;
    let mut trusted = load(file)?;
    trusted.hosts.insert(entry_name(host, port), fingerprint.to_string());
    write(file, &trusted).map_err(|error| not_saved(file, &error))
}

fn validate(host: &str, port: u16, fingerprint: &str) -> Result<(), String> {
    if canonical_host(host).is_empty() || port == 0 {
        return Err("не указан сервер или порт".to_string());
    }
    if !is_fingerprint(fingerprint) {
        return Err("неверный отпечаток ключа сервера".to_string());
    }
    Ok(())
}

fn not_saved(file: &Path, error: &std::io::Error) -> String {
    format!("не удалось сохранить ключ сервера в {}: {error}", file.display())
}

fn folder(file: &Path) -> &Path {
    file.parent().filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(Path::new("."))
}

// The lock is on a file next to the trust file, because the trust file itself is replaced on save. A caller that
// holds one of these locks must not take another: it would wait for itself.

fn lock_path(file: &Path) -> PathBuf {
    file.with_extension("lock")
}

fn open_lock(file: &Path) -> std::io::Result<File> {
    fs::create_dir_all(folder(file))?;
    // `write`, not `append`: Windows cannot lock an append-only handle
    File::options().write(true).create(true).truncate(false).open(lock_path(file))
}

/// The exclusive lock, held until dropped: two saves (of this process or another) cannot lose each other's entry.
fn lock(file: &Path) -> std::io::Result<File> {
    let lock = open_lock(file)?;
    lock.lock()?;
    Ok(lock)
}

/// [`load`] under a shared lock, because Windows can refuse to replace a file that is being read. Where the lock
/// cannot be had the file is still read: saving needs the same lock, so nothing replaces it there.
fn load_shared(file: &Path) -> Result<TrustFile, String> {
    let _lock = open_lock(file).or_else(|_| File::open(lock_path(file))).ok().filter(|lock| lock.lock_shared().is_ok());
    load(file)
}

/// Writes through a temporary file next to the target, so a crash never leaves half a file.
fn write(file: &Path, trusted: &TrustFile) -> std::io::Result<()> {
    let mut temporary = tempfile::NamedTempFile::new_in(folder(file))?;
    temporary.write_all(serde_json::to_string_pretty(trusted)?.as_bytes())?;
    temporary.as_file().sync_all()?;
    temporary.persist(file)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn key(byte: u8) -> HostKey {
        HostKey { key_type: "ssh-ed25519", fingerprint: fingerprint(&[byte; SHA256_BYTES]) }
    }

    fn temp_file() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("data").join(FILE_NAME);
        (dir, file)
    }

    #[test]
    fn fingerprints_look_like_openssh_ones() {
        use sha2::{Digest, Sha256};
        assert_eq!(fingerprint(&Sha256::digest(b"")), "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU");
    }

    fn changed(file: &Path, host: &str, port: u16, key: &HostKey) -> HostKeyPrompt {
        match check_or_remember(file, host, port, key).unwrap() {
            Verdict::Changed(prompt) => prompt,
            other => panic!("expected a changed key, got {other:?}"),
        }
    }

    const ADOBE: &str = "sftp.contributor.adobestock.com";

    fn adobe_key() -> HostKey {
        HostKey { key_type: "ssh-rsa", fingerprint: PINNED_FINGERPRINT.to_string() }
    }

    /// Ways to write [`ADOBE`] that reach the same server.
    const ADOBE_SPELLINGS: [&str; 5] = [
        ADOBE,
        "SFTP.Contributor.AdobeStock.COM",
        "sftp.contributor.adobestock.com.",
        " \tsftp.contributor.adobestock.com\n",
        " Sftp.contributor.adobestock.com . ",
    ];

    #[test]
    fn the_pinned_key_is_remembered_like_any_first_key() {
        assert!(is_fingerprint(PINNED_FINGERPRINT));
        for host in ADOBE_SPELLINGS {
            let (_dir, file) = temp_file();
            let remembered = RememberedKey { host: host.into(), port: 22, fingerprint: PINNED_FINGERPRINT.into() };
            assert_eq!(check_or_remember(&file, host, 22, &adobe_key()).unwrap(), Verdict::Remembered(remembered));
            assert_eq!(check_or_remember(&file, ADOBE, 22, &adobe_key()).unwrap(), Verdict::Known);
        }
    }

    #[test]
    fn another_key_for_the_pinned_server_is_refused_and_not_stored() {
        let (_dir, file) = temp_file();
        trust(&file, "example.com", 22, &key(1).fingerprint).unwrap();
        let saved = fs::read(&file).unwrap();
        for host in ADOBE_SPELLINGS {
            let prompt = changed(&file, host, 22, &key(2));
            assert_eq!(prompt.previous_fingerprint, PINNED_FINGERPRINT, "{host:?}");
            assert_eq!(prompt.fingerprint, key(2).fingerprint);
            assert_eq!(prompt.host, host);
        }
        assert_eq!(fs::read(&file).unwrap(), saved);
    }

    #[test]
    fn an_accepted_key_takes_precedence_over_the_pin() {
        for accepted_as in ADOBE_SPELLINGS {
            let (_dir, file) = temp_file();
            trust(&file, accepted_as, 22, &key(2).fingerprint).unwrap();
            for host in ADOBE_SPELLINGS {
                assert_eq!(check_or_remember(&file, host, 22, &key(2)).unwrap(), Verdict::Known, "{host:?}");
            }
            // the pinned key is now the changed one
            assert_eq!(changed(&file, ADOBE, 22, &adobe_key()).previous_fingerprint, key(2).fingerprint);
        }
    }

    #[test]
    fn only_that_host_and_port_are_pinned() {
        let (_dir, file) = temp_file();
        for (host, port) in [(ADOBE, 2222), ("contributor.adobestock.com", 22), ("example.com", 22)] {
            let verdict = check_or_remember(&file, host, port, &key(2)).unwrap();
            assert!(matches!(verdict, Verdict::Remembered(_)), "{host}:{port}: {verdict:?}");
        }
    }

    #[test]
    fn a_damaged_file_is_not_replaced_by_the_pinned_key() {
        let (_dir, file) = temp_file();
        fs::create_dir_all(folder(&file)).unwrap();
        fs::write(&file, "not json").unwrap();
        for host_key in [adobe_key(), key(2)] {
            assert!(check_or_remember(&file, ADOBE, 22, &host_key).unwrap_err().contains("повреждён"));
        }
        assert_eq!(fs::read_to_string(&file).unwrap(), "not json");
    }

    #[test]
    fn a_first_key_is_stored_without_asking_and_known_from_then_on() {
        let (_dir, file) = temp_file();
        let remembered = RememberedKey { host: "Example.com".into(), port: 22, fingerprint: key(1).fingerprint };
        assert_eq!(check_or_remember(&file, "Example.com", 22, &key(1)).unwrap(), Verdict::Remembered(remembered));
        assert_eq!(check_or_remember(&file, "example.COM", 22, &key(1)).unwrap(), Verdict::Known);
    }

    #[test]
    fn a_changed_key_shows_both_fingerprints_until_it_is_accepted() {
        let (_dir, file) = temp_file();
        trust(&file, "example.com", 22, &key(1).fingerprint).unwrap();
        let saved = fs::read(&file).unwrap();

        let prompt = changed(&file, "example.com", 22, &key(2));
        assert_eq!(prompt.previous_fingerprint, key(1).fingerprint);
        assert_eq!(prompt.fingerprint, key(2).fingerprint);
        assert_eq!(fs::read(&file).unwrap(), saved, "looking at a changed key must not accept it");

        trust(&file, "example.com", 22, &key(2).fingerprint).unwrap();
        assert_eq!(check_or_remember(&file, "example.com", 22, &key(2)).unwrap(), Verdict::Known);
        changed(&file, "example.com", 22, &key(1));
    }

    #[test]
    fn another_host_or_port_is_new_and_old_entries_stay() {
        let (_dir, file) = temp_file();
        trust(&file, "example.com", 22, &key(1).fingerprint).unwrap();
        for (host, port) in [("example.com", 2222), ("other.example.com", 22)] {
            let verdict = check_or_remember(&file, host, port, &key(2)).unwrap();
            assert!(matches!(verdict, Verdict::Remembered(_)), "{host}:{port}: {verdict:?}");
        }
        assert_eq!(check_or_remember(&file, "example.com", 22, &key(1)).unwrap(), Verdict::Known);
        assert_eq!(load(&file).unwrap().hosts.len(), 3);
    }

    #[test]
    fn an_entry_that_appeared_after_the_first_look_is_not_overwritten() {
        let (_dir, file) = temp_file();
        trust(&file, "example.com", 22, &key(1).fingerprint).unwrap();
        let saved = fs::read(&file).unwrap();

        // what a first connection does once its look found nothing
        let verdict = remember_if_absent(&file, "example.com", 22, &key(2)).unwrap();
        assert!(matches!(&verdict, Verdict::Changed(prompt) if prompt.previous_fingerprint == key(1).fingerprint));
        assert_eq!(remember_if_absent(&file, "example.com", 22, &key(1)).unwrap(), Verdict::Known);
        assert_eq!(fs::read(&file).unwrap(), saved);
    }

    #[test]
    fn simultaneous_first_connections_neither_replace_nor_lose_entries() {
        let (_dir, file) = temp_file();
        let verdicts: Vec<Verdict> = std::thread::scope(|scope| {
            let threads: Vec<_> = (1..=8_u8)
                .map(|n| {
                    let file = &file;
                    scope.spawn(move || {
                        check_or_remember(file, "own.example.com", u16::from(n), &key(n)).unwrap();
                        check_or_remember(file, "shared.example.com", 22, &key(n)).unwrap()
                    })
                })
                .collect();
            threads.into_iter().map(|thread| thread.join().unwrap()).collect()
        });
        assert_eq!(verdicts.iter().filter(|verdict| matches!(verdict, Verdict::Remembered(_))).count(), 1);
        assert_eq!(verdicts.iter().filter(|verdict| matches!(verdict, Verdict::Changed(_))).count(), 7);
        assert_eq!(load(&file).unwrap().hosts.len(), 9);
    }

    #[test]
    fn a_first_key_that_cannot_be_stored_is_an_error() {
        let (_dir, file) = temp_file();
        // a folder where the lock file belongs: the trust file reads as absent, but nothing can be saved
        fs::create_dir_all(lock_path(&file)).unwrap();
        assert!(check_or_remember(&file, "example.com", 22, &key(1)).unwrap_err().contains("не удалось сохранить"));
        assert!(!file.exists());
    }

    #[test]
    fn a_damaged_file_stops_everything_and_is_never_overwritten() {
        let (_dir, file) = temp_file();
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        for damaged in [
            "",
            "{\"hosts\": {",
            "[]",
            "{}",
            r#"{"hosts": {"example.com:22": "SHA256:short"}}"#,
            r#"{"hosts": {}, "extra": 1}"#,
        ] {
            fs::write(&file, damaged).unwrap();
            let error = check_or_remember(&file, "example.com", 22, &key(1)).unwrap_err();
            assert!(error.contains("повреждён"), "{damaged}: {error}");
            assert!(trust(&file, "example.com", 22, &key(1).fingerprint).is_err(), "{damaged}");
            assert_eq!(fs::read_to_string(&file).unwrap(), damaged);
        }
    }

    #[test]
    fn a_name_written_otherwise_is_refused_not_passed_over() {
        let (_dir, file) = temp_file();
        fs::create_dir_all(folder(&file)).unwrap();
        for name in ["SFTP.Example.com", "sftp.example.com.", " sftp.example.com", "sftp.example.com "] {
            let edited = format!(r#"{{"hosts": {{"{name}:22": "{}"}}}}"#, key(1).fingerprint);
            fs::write(&file, &edited).unwrap();
            for host in ["sftp.example.com", name] {
                let error = check_or_remember(&file, host, 22, &key(2)).unwrap_err();
                assert!(error.contains("строчными"), "{name:?}: {error}");
                assert!(trust(&file, host, 22, &key(2).fingerprint).is_err());
            }
            assert_eq!(fs::read_to_string(&file).unwrap(), edited);
        }
    }

    #[test]
    fn reading_waits_for_a_save_in_progress() {
        let (_dir, file) = temp_file();
        trust(&file, "example.com", 22, &key(1).fingerprint).unwrap();
        let saving = lock(&file).unwrap();
        std::thread::scope(|scope| {
            let (sender, receiver) = std::sync::mpsc::channel();
            let file = &file;
            scope.spawn(move || sender.send(check_or_remember(file, "example.com", 22, &key(1))).unwrap());
            assert!(receiver.recv_timeout(Duration::from_millis(100)).is_err());
            drop(saving);
            assert_eq!(receiver.recv_timeout(Duration::from_secs(10)).unwrap(), Ok(Verdict::Known));
        });
    }

    #[test]
    fn an_unreadable_file_is_an_error_not_an_empty_list() {
        let (_dir, file) = temp_file();
        fs::create_dir_all(&file).unwrap();
        assert!(check_or_remember(&file, "example.com", 22, &key(1)).unwrap_err().contains("не читается"));
        assert!(trust(&file, "example.com", 22, &key(1).fingerprint).is_err());
    }

    #[test]
    fn only_a_well_formed_fingerprint_is_stored() {
        let (_dir, file) = temp_file();
        let good = key(1).fingerprint;
        let padded = format!("{good}=");
        let md5 = good.replace("SHA256:", "MD5:");
        for bad in ["", "SHA256:", "SHA256:abc", padded.as_str(), md5.as_str(), &good[PREFIX.len()..]] {
            assert!(trust(&file, "example.com", 22, bad).is_err(), "{bad}");
        }
        assert!(trust(&file, " ", 22, &good).is_err());
        assert!(trust(&file, " . ", 22, &good).is_err());
        assert!(trust(&file, "example.com", 0, &good).is_err());
        assert!(!file.exists());
    }

    #[test]
    fn the_prompt_is_serialized_the_way_the_window_reads_it() {
        let prompt = HostKeyPrompt {
            host: "h".into(),
            port: 22,
            key_type: "ssh-rsa".into(),
            fingerprint: "SHA256:new".into(),
            previous_fingerprint: "SHA256:old".into(),
        };
        assert_eq!(
            serde_json::to_value(prompt).unwrap(),
            serde_json::json!({
                "host": "h", "port": 22, "keyType": "ssh-rsa",
                "fingerprint": "SHA256:new", "previousFingerprint": "SHA256:old"
            })
        );
    }
}
