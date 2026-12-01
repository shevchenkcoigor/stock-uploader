//! The SFTP server keys the user has accepted: a small JSON file, one SHA-256 fingerprint per host and port.
//!
//! Anything that cannot be read as such a file is an error, never an empty list: the app then connects
//! nowhere and leaves the file for the user to look at.

use std::collections::BTreeMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use serde::{Deserialize, Serialize};

/// The name of the file in the app's data folder.
pub const FILE_NAME: &str = "sftp_hosts.json";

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

/// What the user is asked to accept before the app logs in to a server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyPrompt {
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub fingerprint: String,
    /// The fingerprint accepted earlier: `None` for a server never seen, otherwise its key has changed.
    pub previous_fingerprint: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct TrustFile {
    /// `host:port` (host in lower case) to fingerprint.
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

fn entry_name(host: &str, port: u16) -> String {
    format!("{}:{port}", host.to_lowercase())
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
    if !trusted.hosts.values().all(|value| is_fingerprint(value)) {
        return Err(damaged("неверный отпечаток"));
    }
    Ok(trusted)
}

/// Compares the server's key with the accepted one: `None` when it is the same, otherwise what to ask the user.
///
/// # Errors
/// The file exists but cannot be read or is damaged.
pub fn check(file: &Path, host: &str, port: u16, key: &HostKey) -> Result<Option<HostKeyPrompt>, String> {
    let previous = load(file)?.hosts.remove(&entry_name(host, port));
    if previous.as_ref() == Some(&key.fingerprint) {
        return Ok(None);
    }
    Ok(Some(HostKeyPrompt {
        host: host.to_string(),
        port,
        key_type: key.key_type.to_string(),
        fingerprint: key.fingerprint.clone(),
        previous_fingerprint: previous,
    }))
}

/// Remembers the fingerprint the user accepted for this host and port; other entries stay.
///
/// # Errors
/// The arguments are not a host, port and fingerprint; the existing file cannot be read or is damaged (it is
/// then left as it is); or writing fails.
pub fn trust(file: &Path, host: &str, port: u16, fingerprint: &str) -> Result<(), String> {
    if host.trim().is_empty() || port == 0 {
        return Err("не указан сервер или порт".to_string());
    }
    if !is_fingerprint(fingerprint) {
        return Err("неверный отпечаток ключа сервера".to_string());
    }
    let mut trusted = load(file)?;
    trusted.hosts.insert(entry_name(host, port), fingerprint.to_string());
    write(file, &trusted).map_err(|error| format!("не удалось сохранить ключ сервера в {}: {error}", file.display()))
}

/// Writes through a temporary file next to the target, so a crash never leaves half a file.
fn write(file: &Path, trusted: &TrustFile) -> std::io::Result<()> {
    let dir = file.parent().filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(Path::new("."));
    fs::create_dir_all(dir)?;
    let mut temporary = tempfile::NamedTempFile::new_in(dir)?;
    temporary.write_all(serde_json::to_string_pretty(trusted)?.as_bytes())?;
    temporary.as_file().sync_all()?;
    temporary.persist(file)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(byte: u8) -> HostKey {
        HostKey { key_type: "ssh-ed25519", fingerprint: fingerprint(&[byte; SHA256_BYTES]) }
    }

    fn temp_file() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("data").join(FILE_NAME);
        (dir, file)
    }

    #[test]
    fn fingerprints_look_like_openssh_ones() {
        use sha2::{Digest, Sha256};
        assert_eq!(fingerprint(&Sha256::digest(b"")), "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU");
    }

    #[test]
    fn an_unknown_key_is_asked_about_and_a_trusted_one_is_not() {
        let (_dir, file) = temp_file();
        let prompt = check(&file, "Example.com", 22, &key(1)).unwrap().unwrap();
        assert_eq!(prompt.previous_fingerprint, None);
        assert_eq!((prompt.host.as_str(), prompt.port, prompt.fingerprint), ("Example.com", 22, key(1).fingerprint));
        assert!(!file.exists(), "looking at a key must not accept it");

        trust(&file, "Example.com", 22, &key(1).fingerprint).unwrap();
        assert_eq!(check(&file, "example.COM", 22, &key(1)).unwrap(), None);
    }

    #[test]
    fn a_changed_key_shows_both_fingerprints_until_it_is_accepted() {
        let (_dir, file) = temp_file();
        trust(&file, "example.com", 22, &key(1).fingerprint).unwrap();

        let prompt = check(&file, "example.com", 22, &key(2)).unwrap().unwrap();
        assert_eq!(prompt.previous_fingerprint, Some(key(1).fingerprint));
        assert_eq!(prompt.fingerprint, key(2).fingerprint);

        trust(&file, "example.com", 22, &key(2).fingerprint).unwrap();
        assert_eq!(check(&file, "example.com", 22, &key(2)).unwrap(), None);
        assert!(check(&file, "example.com", 22, &key(1)).unwrap().is_some());
    }

    #[test]
    fn another_host_or_port_is_unknown_and_old_entries_stay() {
        let (_dir, file) = temp_file();
        trust(&file, "example.com", 22, &key(1).fingerprint).unwrap();
        for (host, port) in [("example.com", 2222), ("other.example.com", 22)] {
            let prompt = check(&file, host, port, &key(1)).unwrap().unwrap();
            assert_eq!(prompt.previous_fingerprint, None, "{host}:{port}");
            trust(&file, host, port, &key(2).fingerprint).unwrap();
        }
        assert_eq!(check(&file, "example.com", 22, &key(1)).unwrap(), None);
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
            let error = check(&file, "example.com", 22, &key(1)).unwrap_err();
            assert!(error.contains("повреждён"), "{damaged}: {error}");
            assert!(trust(&file, "example.com", 22, &key(1).fingerprint).is_err(), "{damaged}");
            assert_eq!(fs::read_to_string(&file).unwrap(), damaged);
        }
    }

    #[test]
    fn an_unreadable_file_is_an_error_not_an_empty_list() {
        let (_dir, file) = temp_file();
        fs::create_dir_all(&file).unwrap();
        assert!(check(&file, "example.com", 22, &key(1)).unwrap_err().contains("не читается"));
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
            previous_fingerprint: None,
        };
        assert_eq!(
            serde_json::to_value(prompt).unwrap(),
            serde_json::json!({
                "host": "h", "port": 22, "keyType": "ssh-rsa",
                "fingerprint": "SHA256:new", "previousFingerprint": null
            })
        );
    }
}
