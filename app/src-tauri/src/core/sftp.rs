//! SFTP upload to Adobe Stock, over `ssh2`.
//!
//! The server's host key is compared with the accepted one ([`host_keys`]) before the password is sent.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::Path;
use std::time::Duration;

use ssh2::{HashType, HostKeyType, Session, Sftp};

use super::host_keys::{self, HostKey, HostKeyPrompt};

const NETWORK_TIMEOUT: Duration = Duration::from_secs(30);
const CHUNK_BYTES: usize = 64 * 1024;

/// Where and as whom to log in.
pub struct Login<'a> {
    pub host: &'a str,
    pub port: u16,
    pub user: &'a str,
    pub password: &'a str,
}

/// Puts one file on the server. A trait so the batch logic can be tested without a server.
pub trait Uploader {
    /// Sends `local` as `remote` (a name in the account root); `on_bytes` gets the total sent so far.
    fn put(&mut self, local: &Path, remote: &str, on_bytes: &mut dyn FnMut(u64)) -> Result<(), String>;
}

pub struct SftpUploader {
    sftp: Sftp,
    _session: Session,
}

/// Why there is no logged-in connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectError {
    /// The server's key is new or has changed; the password was not sent.
    HostKey(HostKeyPrompt),
    /// The failed step and its reason.
    Failed(String),
}

/// What happens on a connection after the handshake, so that the order of the two can be tested without a server.
trait Handshaken {
    fn server_key(&self) -> Option<HostKey>;
    fn password_login(&self, user: &str, password: &str) -> Result<(), String>;
}

impl Handshaken for Session {
    fn server_key(&self) -> Option<HostKey> {
        let (_, kind) = self.host_key()?;
        let digest = self.host_key_hash(HashType::Sha256)?;
        Some(HostKey { key_type: key_type_name(kind), fingerprint: host_keys::fingerprint(digest) })
    }

    fn password_login(&self, user: &str, password: &str) -> Result<(), String> {
        self.userauth_password(user, password).map_err(|error| error.to_string())
    }
}

fn key_type_name(kind: HostKeyType) -> &'static str {
    match kind {
        HostKeyType::Rsa => "ssh-rsa",
        HostKeyType::Dss => "ssh-dss",
        HostKeyType::Ecdsa256 => "ecdsa-sha2-nistp256",
        HostKeyType::Ecdsa384 => "ecdsa-sha2-nistp384",
        HostKeyType::Ecdsa521 => "ecdsa-sha2-nistp521",
        HostKeyType::Ed25519 => "ssh-ed25519",
        HostKeyType::Unknown => "unknown",
    }
}

/// Sends the password only once the server's key is the accepted one.
fn verify_then_log_in(session: &impl Handshaken, login: &Login, trust_file: &Path) -> Result<(), ConnectError> {
    let key =
        session.server_key().ok_or_else(|| ConnectError::Failed("не удалось получить ключ сервера".to_string()))?;
    if let Some(prompt) = host_keys::check(trust_file, login.host, login.port, &key).map_err(ConnectError::Failed)? {
        return Err(ConnectError::HostKey(prompt));
    }
    session
        .password_login(login.user, login.password)
        .map_err(|error| ConnectError::Failed(format!("вход не выполнен: {error}")))
}

/// Opens an SSH connection, verifies the server against `trust_file` and logs in.
///
/// # Errors
/// [`ConnectError::HostKey`] for a key the user has not accepted, otherwise the step that failed.
pub fn log_in(login: &Login, trust_file: &Path, timeout: Duration) -> Result<Session, ConnectError> {
    let failed = ConnectError::Failed;
    let address = (login.host, login.port)
        .to_socket_addrs()
        .map_err(|error| failed(format!("не удалось найти сервер: {error}")))?
        .next()
        .ok_or_else(|| failed("не удалось найти сервер".to_string()))?;
    let tcp =
        TcpStream::connect_timeout(&address, timeout).map_err(|error| failed(format!("нет соединения: {error}")))?;
    let mut session = Session::new().map_err(|error| failed(format!("SSH: {error}")))?;
    session.set_timeout(u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX));
    session.set_tcp_stream(tcp);
    session.handshake().map_err(|error| failed(format!("SSH рукопожатие: {error}")))?;
    verify_then_log_in(&session, login, trust_file)?;
    Ok(session)
}

/// [`log_in`] and an SFTP channel for uploading.
///
/// # Errors
/// As [`log_in`], and when the server refuses the SFTP subsystem.
pub fn connect(login: &Login, trust_file: &Path) -> Result<SftpUploader, ConnectError> {
    let session = log_in(login, trust_file, NETWORK_TIMEOUT)?;
    let sftp =
        session.sftp().map_err(|error| ConnectError::Failed(format!("не удалось открыть SFTP-сессию: {error}")))?;
    Ok(SftpUploader { sftp, _session: session })
}

impl Uploader for SftpUploader {
    fn put(&mut self, local: &Path, remote: &str, on_bytes: &mut dyn FnMut(u64)) -> Result<(), String> {
        let mut source = std::fs::File::open(local).map_err(|error| error.to_string())?;
        let mut target = self.sftp.create(Path::new(remote)).map_err(|error| error.to_string())?;
        let mut buffer = vec![0_u8; CHUNK_BYTES];
        let mut sent = 0_u64;
        loop {
            let read = source.read(&mut buffer).map_err(|error| error.to_string())?;
            if read == 0 {
                break;
            }
            target.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
            sent += read as u64;
            on_bytes(sent);
        }
        target.flush().map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    const LOGIN: Login<'static> = Login { host: "sftp.example.com", port: 22, user: "u", password: "secret" };

    /// A handshaken connection that counts how often the password was sent.
    struct Fake {
        key: Option<HostKey>,
        logins: Cell<usize>,
    }

    impl Handshaken for Fake {
        fn server_key(&self) -> Option<HostKey> {
            self.key.clone()
        }

        fn password_login(&self, _user: &str, _password: &str) -> Result<(), String> {
            self.logins.set(self.logins.get() + 1);
            Ok(())
        }
    }

    fn server(byte: u8) -> Fake {
        let key = HostKey { key_type: "ssh-rsa", fingerprint: host_keys::fingerprint(&[byte; 32]) };
        Fake { key: Some(key), logins: Cell::new(0) }
    }

    fn trusting(byte: u8) -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(host_keys::FILE_NAME);
        host_keys::trust(&file, LOGIN.host, LOGIN.port, &host_keys::fingerprint(&[byte; 32])).unwrap();
        (dir, file)
    }

    #[test]
    fn a_known_key_lets_the_password_through() {
        let (_dir, file) = trusting(1);
        let session = server(1);
        assert_eq!(verify_then_log_in(&session, &LOGIN, &file), Ok(()));
        assert_eq!(session.logins.get(), 1);
    }

    #[test]
    fn an_unknown_or_changed_key_never_gets_the_password() {
        let dir = tempfile::tempdir().unwrap();
        let unknown = server(1);
        let outcome = verify_then_log_in(&unknown, &LOGIN, &dir.path().join(host_keys::FILE_NAME));
        assert!(
            matches!(&outcome, Err(ConnectError::HostKey(prompt)) if prompt.previous_fingerprint.is_none()),
            "{outcome:?}"
        );
        assert_eq!(unknown.logins.get(), 0);

        let (_trusted_dir, file) = trusting(1);
        let changed = server(2);
        let outcome = verify_then_log_in(&changed, &LOGIN, &file);
        assert!(
            matches!(&outcome, Err(ConnectError::HostKey(prompt)) if prompt.previous_fingerprint.is_some()),
            "{outcome:?}"
        );
        assert_eq!(changed.logins.get(), 0);
    }

    #[test]
    fn a_damaged_trust_file_or_a_missing_key_fails_closed() {
        let (_dir, file) = trusting(1);
        let keyless = Fake { key: None, logins: Cell::new(0) };
        assert!(matches!(verify_then_log_in(&keyless, &LOGIN, &file), Err(ConnectError::Failed(_))));
        assert_eq!(keyless.logins.get(), 0);

        std::fs::write(&file, "not json").unwrap();
        let session = server(1);
        assert!(matches!(verify_then_log_in(&session, &LOGIN, &file), Err(ConnectError::Failed(_))));
        assert_eq!(session.logins.get(), 0);
    }
}
