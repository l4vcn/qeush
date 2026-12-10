use crate::models::{
    AuthType, HostKeyChallenge, HostProtocol, ResolvedConnectConfig, SessionEvent, SshRouteStage,
    MAX_SSH_JUMPS,
};
use crate::session::auth_prompts::{AuthPrompt, AuthPromptContext, AuthQuestion, MAX_PROMPTS};
use crate::session::{SessionControl, SessionHandle, SessionOutput, SshSession};
use crate::ssh_preferences::SshPreferences;
use crate::storage::hosts::HostStore;
use anyhow::{Context, Result};
use russh::client::{AuthResult, KeyboardInteractiveAuthResponse};
use russh::keys::agent::client::AgentClient;
use russh::keys::ssh_key::{Error as SshKeyError, Fingerprint};
use russh::keys::{
    check_known_hosts, load_secret_key, Certificate, HashAlg, PrivateKeyWithHashAlg,
    PublicKeyOrCertificate,
};
use russh::{client, ChannelMsg, MethodKind};
use std::fmt;
use std::future::Future;
use std::io;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{async_runtime::JoinHandle, ipc::Channel};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{lookup_host, TcpStream};
use tokio::sync::{mpsc, oneshot};

const AUTH_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_INTERACTIVE_ROUNDS: usize = 8;
const SSH_KEEPALIVE_MISSES: usize = 4;

#[derive(Clone)]
pub(super) struct TransportDisconnect {
    message: String,
    retryable: bool,
}

pub(super) type DisconnectNote = Arc<Mutex<Option<TransportDisconnect>>>;

#[derive(Debug)]
pub(crate) struct TransientSshConnect(String);

impl fmt::Display for TransientSshConnect {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for TransientSshConnect {}

fn is_transient_network_error(error: &io::Error) -> bool {
    use io::ErrorKind::*;
    matches!(
        error.kind(),
        ConnectionRefused
            | ConnectionReset
            | ConnectionAborted
            | NotConnected
            | BrokenPipe
            | HostUnreachable
            | NetworkUnreachable
            | NetworkDown
            | TimedOut
            | UnexpectedEof
    )
}

fn retryable_ssh_transport_error(error: &anyhow::Error) -> bool {
    match error.downcast_ref::<russh::Error>() {
        Some(
            russh::Error::Disconnect
            | russh::Error::HUP
            | russh::Error::ConnectionTimeout
            | russh::Error::KeepaliveTimeout
            | russh::Error::InactivityTimeout,
        ) => true,
        Some(russh::Error::IO(error)) => is_transient_network_error(error),
        Some(_) => false,
        None => error
            .downcast_ref::<io::Error>()
            .is_some_and(is_transient_network_error),
    }
}

pub struct SshClientHandler {
    host: String,
    pin_host_port: String,
    port: u16,
    host_store: Arc<HostStore>,
    challenge: Arc<Mutex<Option<HostKeyChallenge>>>,
    hop: usize,
    total: usize,
    host_key_progress: Option<(Channel<SessionEvent>, SessionEvent)>,
    disconnect_note: Option<DisconnectNote>,
    // The tunneled connection (including an SFTP session) keeps its parent SSH session alive.
    _previous_hop: Option<Arc<client::Handle<Self>>>,
}

impl client::Handler for SshClientHandler {
    type Error = anyhow::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        if let Some((events, event)) = self.host_key_progress.take() {
            let _ = events.send(event);
        }
        let (alg, fp, raw_key) = match server_public_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => (
                key.algorithm().to_string(),
                key.fingerprint(HashAlg::Sha256).to_string(),
                Some(key),
            ),
            PublicKeyOrCertificate::Certificate(cert) => {
                let signer = validate_host_certificate(cert, &self.host)
                    .context("SSH host certificate verification failed")?;
                (
                    format!("{} CA", cert.signature_key().algorithm()),
                    signer.to_string(),
                    None,
                )
            }
        };

        let host_port = &self.pin_host_port;

        // 1. Check local SQLite trusted_host_keys first
        if let Some(saved_fp) = self
            .host_store
            .check_host_key(host_port)
            .with_context(|| format!("Failed to read trusted SSH host key for {host_port}"))?
        {
            if saved_fp == fp {
                return Ok(true);
            }
            if let Ok(mut lock) = self.challenge.lock() {
                *lock = Some(HostKeyChallenge {
                    status: "mismatch".to_string(),
                    host_port: host_port.clone(),
                    algorithm: alg,
                    fingerprint: fp,
                    expected_fingerprint: Some(saved_fp),
                    hop: Some(self.hop),
                    total: Some(self.total),
                });
            }
            return Ok(false);
        }

        // 2. Check OpenSSH ~/.ssh/known_hosts
        if let Some(pk) = raw_key {
            match check_known_hosts(&self.host, self.port, pk) {
                Ok(true) => {
                    self.host_store
                        .trust_host_key(host_port, &alg, &fp)
                        .with_context(|| {
                            format!("Failed to save trusted SSH host key for {host_port}")
                        })?;
                    return Ok(true);
                }
                Err(russh::keys::Error::KeyChanged { .. }) => {
                    if let Ok(mut lock) = self.challenge.lock() {
                        *lock = Some(HostKeyChallenge {
                            status: "mismatch".to_string(),
                            host_port: host_port.clone(),
                            algorithm: alg,
                            fingerprint: fp,
                            expected_fingerprint: Some("~/.ssh/known_hosts entry".to_string()),
                            hop: Some(self.hop),
                            total: Some(self.total),
                        });
                    }
                    return Ok(false);
                }
                Ok(false) | Err(russh::keys::Error::NoHomeDir) => {}
                Err(err) => return Err(err).context("Failed to read OpenSSH known_hosts"),
            }
        }

        // 3. Unknown host key -> prompt user before sending any authentication credentials
        if let Ok(mut lock) = self.challenge.lock() {
            *lock = Some(HostKeyChallenge {
                status: "unknown".to_string(),
                host_port: host_port.clone(),
                algorithm: alg,
                fingerprint: fp,
                expected_fingerprint: None,
                hop: Some(self.hop),
                total: Some(self.total),
            });
        }
        Ok(false)
    }

    async fn disconnected(&mut self, reason: client::DisconnectReason<Self::Error>) -> Result<()> {
        if let Some(note) = &self.disconnect_note {
            let (details, retryable) = match &reason {
                client::DisconnectReason::ReceivedDisconnect(info) => {
                    let message: String = info
                        .message
                        .chars()
                        .filter(|character| !character.is_control())
                        .take(160)
                        .collect();
                    let details = if message.trim().is_empty() {
                        format!("Server disconnected ({:?})", info.reason_code)
                    } else {
                        format!("Server disconnected ({:?}): {message}", info.reason_code)
                    };
                    let retryable = matches!(
                        info.reason_code,
                        russh::Disconnect::ConnectionLost
                            | russh::Disconnect::ByApplication
                            | russh::Disconnect::ServiceNotAvailable
                    );
                    (details, retryable)
                }
                client::DisconnectReason::Error(error) => {
                    let details = match error.downcast_ref::<russh::Error>() {
                        Some(russh::Error::KeepaliveTimeout) => {
                            "SSH keepalive timed out waiting for the server".to_owned()
                        }
                        _ => "SSH transport was interrupted".to_owned(),
                    };
                    (details, retryable_ssh_transport_error(error))
                }
            };
            if let Ok(mut state) = note.lock() {
                state.get_or_insert_with(|| TransportDisconnect {
                    message: format!("SSH hop {}/{}: {details}", self.hop, self.total),
                    retryable,
                });
            }
        }
        match reason {
            client::DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            client::DisconnectReason::Error(error) => Err(error),
        }
    }
}

fn validate_host_certificate(cert: &Certificate, host: &str) -> Result<Fingerprint, SshKeyError> {
    if !cert.cert_type().is_host()
        || !cert.critical_options().is_empty()
        || !cert
            .valid_principals()
            .iter()
            .any(|principal| matches_host_principal(principal, host))
    {
        return Err(SshKeyError::CertificateValidation);
    }

    // Verify the certificate signature and validity period before comparing the signer
    // with the saved fingerprint for this endpoint or showing it for first-use approval.
    let signer = cert.signature_key().fingerprint(HashAlg::Sha256);
    cert.validate([&signer])?;
    Ok(signer)
}

fn matches_host_principal(principal: &str, host: &str) -> bool {
    if let (Ok(principal), Ok(host)) = (principal.parse::<IpAddr>(), host.parse::<IpAddr>()) {
        return principal == host;
    }

    let pattern = principal.trim_end_matches('.').as_bytes();
    let host = host.trim_end_matches('.').as_bytes();
    let mut pattern_index = 0;
    let mut host_index = 0;
    let mut last_wildcard = None;

    while let Some(&host_byte) = host.get(host_index) {
        match pattern.get(pattern_index) {
            Some(b'*') => {
                pattern_index += 1;
                last_wildcard = Some((pattern_index, host_index));
            }
            Some(&byte) if byte == b'?' || byte.eq_ignore_ascii_case(&host_byte) => {
                pattern_index += 1;
                host_index += 1;
            }
            _ => {
                let Some((after_wildcard, matched_end)) = last_wildcard else {
                    return false;
                };
                pattern_index = after_wildcard;
                host_index = matched_end + 1;
                last_wildcard = Some((after_wildcard, host_index));
            }
        }
    }

    pattern[pattern_index..].iter().all(|byte| *byte == b'*')
}

#[cfg(test)]
mod host_certificate_tests {
    use super::*;
    use russh::keys::ssh_key::{
        certificate::{Builder, CertType},
        private::Ed25519Keypair,
    };
    use russh::keys::PrivateKey;

    #[test]
    fn validates_certificate_identity_and_lifetime() {
        let ca = PrivateKey::from(Ed25519Keypair::from_seed(&[1; 32]));
        let host_key = PrivateKey::from(Ed25519Keypair::from_seed(&[2; 32]));
        let build_cert = |valid_until, add_critical_option| {
            let mut builder = Builder::new(
                vec![3; 32],
                host_key.public_key().key_data().clone(),
                0,
                valid_until,
            )
            .unwrap();
            builder.cert_type(CertType::Host).unwrap();
            builder.valid_principal("*.example.test").unwrap();
            if add_critical_option {
                builder.critical_option("test@example.test", "").unwrap();
            }
            builder.sign(&ca).unwrap()
        };
        let cert = build_cert(u64::MAX, false);

        assert_eq!(
            validate_host_certificate(&cert, "Terminal.example.test.").unwrap(),
            ca.public_key().fingerprint(HashAlg::Sha256)
        );
        assert!(validate_host_certificate(&cert, "terminal.other.test").is_err());
        assert!(validate_host_certificate(&build_cert(1, false), "terminal.example.test").is_err());
        assert!(
            validate_host_certificate(&build_cert(u64::MAX, true), "terminal.example.test")
                .is_err()
        );
    }
}

#[cfg(test)]
mod route_tests {
    use super::*;
    use crate::session::tmux::{collect_sessions, TmuxSessionId, LIST_SESSIONS};
    use crate::transfer::{sftp::SftpDriver, RemoteFileOps};
    use russh::keys::{ssh_key::private::Ed25519Keypair, PrivateKey};
    use russh::{server, ChannelOpenFailure};
    use russh_sftp::protocol::{File, Name, SftpString, StatusCode};
    use serde_json::Value;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tauri::ipc::InvokeResponseBody;
    use tokio::io::{copy_bidirectional, duplex, DuplexStream};

    const TARGET: &str = "hopslate-target.fixture.invalid";
    const JUMP: &str = "hopslate-jump.fixture.invalid";
    const PASSWORD: &str = "local-route-fixture";

    struct FixtureServer {
        username: &'static str,
        next: Option<DuplexStream>,
        sftp: Option<russh::Channel<server::Msg>>,
        auth_attempts: Arc<AtomicUsize>,
        terminal: Option<russh::ChannelId>,
        shell_ready: Option<oneshot::Sender<(server::Handle, russh::ChannelId)>>,
    }

    impl server::Handler for FixtureServer {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            user: &str,
            password: &str,
        ) -> Result<server::Auth, Self::Error> {
            self.auth_attempts.fetch_add(1, Ordering::Relaxed);
            Ok(if user == self.username && password == PASSWORD {
                server::Auth::Accept
            } else {
                server::Auth::reject()
            })
        }

        async fn channel_open_direct_tcpip(
            &mut self,
            channel: russh::Channel<server::Msg>,
            host: &str,
            port: u32,
            _origin_host: &str,
            _origin_port: u32,
            reply: server::ChannelOpenHandle,
            _session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            if host == TARGET && port == 22 {
                if let Some(mut destination) = self.next.take() {
                    reply.accept().await;
                    tokio::spawn(async move {
                        let mut incoming = channel.into_stream();
                        let _ = copy_bidirectional(&mut incoming, &mut destination).await;
                    });
                    return Ok(());
                }
            }
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            Ok(())
        }

        async fn channel_open_session(
            &mut self,
            channel: russh::Channel<server::Msg>,
            reply: server::ChannelOpenHandle,
            _session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            self.sftp = Some(channel);
            reply.accept().await;
            Ok(())
        }

        async fn subsystem_request(
            &mut self,
            channel: russh::ChannelId,
            name: &str,
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            if name == "sftp" {
                if let Some(stream) = self.sftp.take() {
                    session.channel_success(channel)?;
                    russh_sftp::server::run(stream.into_stream(), FixtureSftp).await;
                    return Ok(());
                }
            }
            session.channel_failure(channel)
        }

        async fn pty_request(
            &mut self,
            channel: russh::ChannelId,
            term: &str,
            cols: u32,
            rows: u32,
            _: u32,
            _: u32,
            _: &[(russh::Pty, u32)],
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            if (term, cols, rows) != ("xterm-256color", 80, 24) {
                return session.channel_failure(channel);
            }
            self.terminal = Some(channel);
            session.channel_success(channel)
        }

        async fn shell_request(
            &mut self,
            channel: russh::ChannelId,
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            if let Some(ready) = self.shell_ready.take() {
                session.channel_success(channel)?;
                let _ = ready.send((session.handle(), channel));
                Ok(())
            } else {
                session.channel_failure(channel)
            }
        }

        async fn exec_request(
            &mut self,
            channel: russh::ChannelId,
            command: &[u8],
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            let payload = match (command, self.terminal == Some(channel)) {
                (command, false) if command == LIST_SESSIONS.as_bytes() => {
                    b"$12\tExisting task\n".as_slice()
                }
                (b"exec tmux attach-session -t '$12'", true) => b"session contents".as_slice(),
                _ => return session.channel_failure(channel),
            };
            session.channel_success(channel)?;
            session.data(channel, payload)?;
            session.exit_status_request(channel, 0)?;
            session.eof(channel)?;
            session.close(channel)
        }
    }

    struct FixtureSftp;

    impl russh_sftp::server::Handler for FixtureSftp {
        type Error = StatusCode;

        fn unimplemented(&self) -> StatusCode {
            StatusCode::OpUnsupported
        }

        async fn realpath(&mut self, id: u32, _path: SftpString) -> Result<Name, StatusCode> {
            Ok(Name {
                id,
                files: vec![File::dummy("/fixture/home")],
            })
        }
    }

    fn fixture_endpoint(host: &str, username: &str) -> ResolvedConnectConfig {
        ResolvedConnectConfig {
            protocol: HostProtocol::Ssh,
            host: host.to_owned(),
            port: 22,
            username: username.to_owned(),
            auth_type: AuthType::Password,
            password: Some(PASSWORD.to_owned()),
            private_key_path: None,
            passphrase: None,
            ftps_implicit: false,
            default_remote_dir: None,
            jump_hosts: Vec::new(),
        }
    }

    async fn run_fixture_routes(target_matches_pin: bool) {
        let jump_key = PrivateKey::from(Ed25519Keypair::from_seed(&[5; 32]));
        let target_key = PrivateKey::from(Ed25519Keypair::from_seed(&[6; 32]));
        let dir = std::env::temp_dir().join(format!("hopslate-route-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(HostStore::open(&dir).unwrap());
        let target_pin = if target_matches_pin {
            &target_key
        } else {
            &jump_key
        };
        for (host, key) in [(JUMP, &jump_key), (TARGET, target_pin)] {
            store
                .trust_host_key(
                    &format!("{host}:22"),
                    "ssh-ed25519",
                    &key.public_key().fingerprint(HashAlg::Sha256).to_string(),
                )
                .unwrap();
        }

        let mut cfg = fixture_endpoint(TARGET, "target-user");
        cfg.jump_hosts.push(fixture_endpoint(JUMP, "jump-user"));
        validate_ssh_route(&cfg).unwrap();
        let (client, jump) = duplex(65536);
        let (relay, target) = duplex(65536);
        let target_attempts = Arc::new(AtomicUsize::new(0));
        let jump_attempts = Arc::new(AtomicUsize::new(0));

        let mut servers = Vec::new();
        for (stream, key, handler) in [
            (
                jump,
                jump_key,
                FixtureServer {
                    username: "jump-user",
                    next: Some(relay),
                    sftp: None,
                    auth_attempts: jump_attempts.clone(),
                    terminal: None,
                    shell_ready: None,
                },
            ),
            (
                target,
                target_key,
                FixtureServer {
                    username: "target-user",
                    next: None,
                    sftp: None,
                    auth_attempts: target_attempts.clone(),
                    terminal: None,
                    shell_ready: None,
                },
            ),
        ] {
            let config = Arc::new(server::Config {
                keys: vec![key],
                auth_rejection_time: Duration::ZERO,
                ..Default::default()
            });
            servers.push(tokio::spawn(async move {
                if let Ok(session) = server::run_stream(config, stream, handler).await {
                    let _ = session.await;
                }
            }));
        }

        let events = Arc::new(Mutex::new(Vec::<Value>::new()));
        let collected = events.clone();
        let channel = Channel::new(move |event| {
            if let InvokeResponseBody::Json(payload) = event {
                collected
                    .lock()
                    .unwrap()
                    .push(serde_json::from_str(&payload).unwrap());
            }
            Ok(())
        });
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            connect_ssh_on_stream(
                &cfg,
                store.clone(),
                SshPreferences {
                    keepalive_seconds: 30,
                    connect_timeout_seconds: 60,
                },
                Some(&channel),
                None,
                None,
                client,
            ),
        )
        .await
        .expect("in-memory SSH route should finish");

        assert_eq!(jump_attempts.load(Ordering::Relaxed), 1);
        assert_eq!(
            target_attempts.load(Ordering::Relaxed),
            usize::from(target_matches_pin)
        );
        if target_matches_pin {
            let handle = result.unwrap();
            let home = tokio::time::timeout(Duration::from_secs(2), async move {
                let sftp = SftpDriver::from_ssh_handle(handle).await?;
                sftp.home_dir().await
            })
            .await
            .unwrap()
            .unwrap();
            assert_eq!(home, "/fixture/home");
        } else {
            let error = result
                .err()
                .expect("mismatched target key must stop the route")
                .to_string();
            let challenge: HostKeyChallenge =
                serde_json::from_str(error.strip_prefix("HOST_KEY_CHALLENGE:").unwrap()).unwrap();
            assert_eq!(challenge.status, "mismatch");
            assert_eq!(challenge.host_port, format!("{TARGET}:22"));
            assert_eq!((challenge.hop, challenge.total), (Some(2), Some(2)));
        }

        let events = events.lock().unwrap();
        let stages: Vec<_> = events
            .iter()
            .map(|event| {
                assert_eq!(event["type"], "sshRoute");
                (
                    event["hop"].as_u64().unwrap(),
                    event["stage"].as_str().unwrap(),
                )
            })
            .collect();
        let mut expected = vec![
            (1, "handshake"),
            (1, "hostKey"),
            (1, "authentication"),
            (1, "authenticated"),
            (2, "tunnel"),
            (2, "handshake"),
            (2, "hostKey"),
        ];
        if target_matches_pin {
            expected.extend([(2, "authentication"), (2, "authenticated")]);
        }
        assert_eq!(stages, expected);
        drop(events);
        for server in servers {
            let _ = tokio::time::timeout(Duration::from_secs(1), server).await;
        }
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn opens_the_target_through_an_authenticated_jump() {
        run_fixture_routes(true).await;
    }

    #[tokio::test]
    async fn stops_before_authenticating_if_the_target_key_does_not_match() {
        run_fixture_routes(false).await;
    }

    #[tokio::test]
    async fn lists_and_attaches_tmux_on_separate_channels_of_one_ssh_connection() {
        let key = PrivateKey::from(Ed25519Keypair::from_seed(&[8; 32]));
        let directory =
            std::env::temp_dir().join(format!("hopslate-tmux-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(HostStore::open(&directory).unwrap());
        store
            .trust_host_key(
                &format!("{TARGET}:22"),
                "ssh-ed25519",
                &key.public_key().fingerprint(HashAlg::Sha256).to_string(),
            )
            .unwrap();
        let (client, remote) = duplex(65536);
        let auth_attempts = Arc::new(AtomicUsize::new(0));
        let fixture = FixtureServer {
            username: "fixture-user",
            next: None,
            sftp: None,
            auth_attempts: auth_attempts.clone(),
            terminal: None,
            shell_ready: None,
        };
        let server = tokio::spawn(async move {
            let config = Arc::new(server::Config {
                keys: vec![key],
                auth_rejection_time: Duration::ZERO,
                ..Default::default()
            });
            if let Ok(running) = server::run_stream(config, remote, fixture).await {
                let _ = running.await;
            }
        });
        let endpoint = fixture_endpoint(TARGET, "fixture-user");
        let handle = connect_ssh_on_stream(
            &endpoint,
            store.clone(),
            SshPreferences::default(),
            None,
            None,
            None,
            client,
        )
        .await
        .unwrap();
        let (_lease, lifetime) = tokio::sync::watch::channel(());
        let listed = collect_sessions(&handle, lifetime).await.unwrap();
        let listed = serde_json::to_value(listed).unwrap();
        assert_eq!(
            listed,
            serde_json::json!([{"id":"$12","name":"Existing task"}])
        );

        let (event_tx, mut events) = mpsc::unbounded_channel();
        let output = Channel::new(move |response| {
            if let InvokeResponseBody::Json(json) = response {
                let event: Value = serde_json::from_str(&json).unwrap();
                let _ = event_tx.send(event);
            }
            Ok(())
        });
        let ssh = SshSession {
            handle,
            host_id: Some("fixture".to_owned()),
            default_remote_dir: None,
            host: endpoint.host,
            port: endpoint.port,
            username: endpoint.username,
            disconnect_note: DisconnectNote::default(),
        };
        let target = TmuxSessionId::parse(listed[0]["id"].as_str().unwrap()).unwrap();
        let (session, worker) = spawn_tmux_session(ssh, target, 80, 24, output)
            .await
            .unwrap();
        let (received, detached) = tokio::time::timeout(Duration::from_secs(5), async {
            let mut bytes = Vec::new();
            let mut detached = None;
            while let Some(event) = events.recv().await {
                if event["type"] == "data" {
                    bytes
                        .extend(serde_json::from_value::<Vec<u8>>(event["bytes"].clone()).unwrap());
                } else if event["state"] == "closed" {
                    detached = Some(event);
                }
            }
            (bytes, detached)
        })
        .await
        .expect("the tmux channel should exit");
        assert_eq!(received, b"session contents");
        assert!(detached.unwrap().get("retryable").is_none());
        assert_eq!(auth_attempts.load(Ordering::Relaxed), 1);
        assert_eq!(
            session.ssh.as_ref().unwrap().host_id.as_deref(),
            Some("fixture")
        );
        worker.await.unwrap();
        drop(session);
        let _ = tokio::time::timeout(Duration::from_secs(1), server).await;
        drop(store);
        let _ = std::fs::remove_dir_all(directory);
    }

    enum FixtureShutdown {
        ShellExit,
        ClientClose,
        ConnectionLoss,
        ServerDisconnect,
    }

    async fn terminal_shutdown_status(shutdown: FixtureShutdown) -> Value {
        let key = PrivateKey::from(Ed25519Keypair::from_seed(&[9; 32]));
        let directory =
            std::env::temp_dir().join(format!("hopslate-retry-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(HostStore::open(&directory).unwrap());
        store
            .trust_host_key(
                &format!("{TARGET}:22"),
                "ssh-ed25519",
                &key.public_key().fingerprint(HashAlg::Sha256).to_string(),
            )
            .unwrap();
        let (client, mut client_relay) = duplex(65536);
        let (mut server_relay, remote) = duplex(65536);
        let relay = tokio::spawn(async move {
            let _ = copy_bidirectional(&mut client_relay, &mut server_relay).await;
        });
        let (ready_tx, ready_rx) = oneshot::channel();
        let fixture = FixtureServer {
            username: "fixture-user",
            next: None,
            sftp: None,
            auth_attempts: Arc::default(),
            terminal: None,
            shell_ready: Some(ready_tx),
        };
        let server = tokio::spawn(async move {
            let config = Arc::new(server::Config {
                keys: vec![key],
                auth_rejection_time: Duration::ZERO,
                ..Default::default()
            });
            if let Ok(session) = server::run_stream(config, remote, fixture).await {
                let _ = session.await;
            }
        });
        let endpoint = fixture_endpoint(TARGET, "fixture-user");
        let disconnect_note = DisconnectNote::default();
        let handle = connect_ssh_on_stream(
            &endpoint,
            store.clone(),
            SshPreferences::default(),
            None,
            None,
            Some(&disconnect_note),
            client,
        )
        .await
        .unwrap();
        let channel = handle.channel_open_session().await.unwrap();
        let (events_tx, mut events) = mpsc::unbounded_channel();
        let output = SessionOutput::new(Channel::new(move |response| {
            if let InvokeResponseBody::Json(json) = response {
                let _ = events_tx.send(serde_json::from_str::<Value>(&json).unwrap());
            }
            Ok(())
        }));
        let ssh = SshSession {
            handle,
            host_id: None,
            default_remote_dir: None,
            host: endpoint.host,
            port: endpoint.port,
            username: endpoint.username,
            disconnect_note,
        };
        let (session, worker) = start_remote_terminal(channel, ssh, 80, 24, output, None)
            .await
            .unwrap();
        let (peer, id) = ready_rx.await.unwrap();
        assert_eq!(events.recv().await.unwrap()["state"], "connected");
        match shutdown {
            FixtureShutdown::ShellExit => {
                peer.exit_status_request(id, 0).await.unwrap();
                peer.eof(id).await.unwrap();
                peer.close(id).await.unwrap();
            }
            FixtureShutdown::ClientClose => {
                session.shutdown_tx.send(()).unwrap();
            }
            FixtureShutdown::ConnectionLoss => relay.abort(),
            FixtureShutdown::ServerDisconnect => {
                peer.disconnect(
                    russh::Disconnect::ByApplication,
                    "Restarting".into(),
                    "".into(),
                )
                .await
                .unwrap();
            }
        }
        let status = tokio::time::timeout(Duration::from_secs(5), events.recv())
            .await
            .expect("the established terminal should stop")
            .unwrap();
        worker.await.unwrap();
        drop(peer);
        drop(session.ssh);
        relay.abort();
        let _ = tokio::time::timeout(Duration::from_secs(1), server).await;
        drop(store);
        let _ = std::fs::remove_dir_all(directory);
        status
    }

    #[tokio::test]
    async fn marks_connection_loss_and_server_disconnect_as_retryable() {
        for reason in [
            FixtureShutdown::ConnectionLoss,
            FixtureShutdown::ServerDisconnect,
        ] {
            let status = terminal_shutdown_status(reason).await;
            assert_eq!(status["state"], "error");
            assert_eq!(status["retryable"], true, "{status}");
        }
    }

    #[tokio::test]
    async fn shell_exit_and_user_close_do_not_request_retry() {
        for reason in [FixtureShutdown::ShellExit, FixtureShutdown::ClientClose] {
            let status = terminal_shutdown_status(reason).await;
            assert_eq!(status["state"], "closed");
            assert!(status.get("retryable").is_none(), "{status}");
        }
    }

    #[tokio::test]
    async fn retries_only_known_failures_during_initial_network_connection() {
        let endpoint = fixture_endpoint(TARGET, "fixture-user");
        let step = RouteStep {
            endpoint: &endpoint,
            hop: 1,
            total: 1,
            network_timeout: Duration::from_millis(10),
            events: None,
            auth_prompts: None,
            disconnect_note: None,
        };
        let tcp = step
            .run_initial_network(SshRouteStage::Tcp, "TCP connection", async {
                Err::<(), _>(io::Error::from(io::ErrorKind::ConnectionRefused))
            })
            .await
            .unwrap_err();
        assert!(tcp.is::<TransientSshConnect>());
        let deadline = step
            .run_initial_network(
                SshRouteStage::Dns,
                "DNS resolution",
                std::future::pending::<io::Result<()>>(),
            )
            .await
            .unwrap_err();
        assert!(deadline.is::<TransientSshConnect>());
        let no_address = step
            .run_initial_network(SshRouteStage::Dns, "DNS resolution", async {
                Err::<(), _>(io::Error::from(io::ErrorKind::NotFound))
            })
            .await
            .unwrap_err();
        assert!(!no_address.is::<TransientSshConnect>());
        let auth = step
            .run(
                SshRouteStage::Authentication,
                "SSH authentication",
                step.network_timeout,
                async { Err::<(), _>(io::Error::from(io::ErrorKind::TimedOut)) },
            )
            .await
            .unwrap_err();
        assert!(!auth.is::<TransientSshConnect>());
    }

    #[derive(Default)]
    struct InteractiveServer {
        requires_password: bool,
        password_accepted: bool,
        round: usize,
    }

    impl server::Handler for InteractiveServer {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            user: &str,
            password: &str,
        ) -> Result<server::Auth, Self::Error> {
            if self.requires_password && user == "fixture-user" && password == PASSWORD {
                self.password_accepted = true;
                Ok(server::Auth::Reject {
                    proceed_with_methods: Some(russh::MethodSet::from(
                        [MethodKind::KeyboardInteractive].as_slice(),
                    )),
                    partial_success: true,
                })
            } else {
                Ok(server::Auth::reject())
            }
        }

        async fn auth_keyboard_interactive<'a>(
            &'a mut self,
            user: &str,
            _submethods: &str,
            response: Option<server::Response<'a>>,
        ) -> Result<server::Auth, Self::Error> {
            use std::borrow::Cow;
            if user != "fixture-user" || (self.requires_password && !self.password_accepted) {
                return Ok(server::Auth::reject());
            }
            let valid = |mut response: server::Response<'_>, expected: &[u8]| {
                response
                    .next()
                    .is_some_and(|answer| answer.as_ref() == expected)
                    && response.next().is_none()
            };
            match (self.round, response) {
                (0, None) => {
                    self.round = 1;
                    Ok(server::Auth::Partial {
                        name: "Fixture first round".into(),
                        instructions: "Local in-memory authentication fixture".into(),
                        prompts: Cow::Owned(vec![("Visible code".into(), true)]),
                    })
                }
                (1, Some(response)) => {
                    if !valid(response, b"visible-fixture") {
                        return Ok(server::Auth::reject());
                    }
                    self.round = 2;
                    Ok(server::Auth::Partial {
                        name: "Fixture second round".into(),
                        instructions: "Local in-memory authentication fixture".into(),
                        prompts: Cow::Owned(vec![("Private code".into(), false)]),
                    })
                }
                (2, Some(response)) => Ok(if valid(response, b"private-fixture") {
                    server::Auth::Accept
                } else {
                    server::Auth::reject()
                }),
                _ => Ok(server::Auth::reject()),
            }
        }
    }

    async fn exercise_interactive_auth(auth_type: AuthType, cancel: bool) {
        let key = PrivateKey::from(Ed25519Keypair::from_seed(&[7; 32]));
        let directory = std::env::temp_dir().join(format!("hopslate-mfa-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(HostStore::open(&directory).unwrap());
        store
            .trust_host_key(
                &format!("{TARGET}:22"),
                "ssh-ed25519",
                &key.public_key().fingerprint(HashAlg::Sha256).to_string(),
            )
            .unwrap();
        let mut endpoint = fixture_endpoint(TARGET, "fixture-user");
        endpoint.auth_type = auth_type;
        let (client, server_stream) = duplex(65536);
        let server = tokio::spawn(async move {
            let config = Arc::new(server::Config {
                keys: vec![key],
                auth_rejection_time: Duration::ZERO,
                ..Default::default()
            });
            let fixture = InteractiveServer {
                requires_password: auth_type == AuthType::Password,
                ..Default::default()
            };
            if let Ok(running) = server::run_stream(config, server_stream, fixture).await {
                let _ = running.await;
            }
        });

        let rounds = Arc::new(AtomicUsize::new(0));
        let count = Arc::clone(&rounds);
        let prompts = AuthPromptContext::mock(move |prompt| {
            assert_eq!(prompt.host, TARGET);
            assert_eq!(prompt.username, "fixture-user");
            assert_eq!((prompt.hop, prompt.total), (1, 1));
            assert_eq!(prompt.prompts.len(), 1);
            if count.fetch_add(1, Ordering::Relaxed) == 0 {
                assert!(prompt.prompts[0].echo);
                if cancel {
                    None
                } else {
                    Some(vec!["visible-fixture".to_owned()])
                }
            } else {
                assert!(!prompt.prompts[0].echo);
                Some(vec!["private-fixture".to_owned()])
            }
        });

        let result = tokio::time::timeout(
            Duration::from_secs(5),
            connect_ssh_on_stream(
                &endpoint,
                store.clone(),
                SshPreferences::default(),
                None,
                Some(&prompts),
                None,
                client,
            ),
        )
        .await
        .expect("in-memory SSH authentication must finish");
        if cancel {
            assert!(result
                .err()
                .expect("cancelled prompt must not authenticate")
                .to_string()
                .contains("cancelled"));
            assert_eq!(rounds.load(Ordering::Relaxed), 1);
        } else {
            drop(result.expect("interactive authentication should complete"));
            assert_eq!(rounds.load(Ordering::Relaxed), 2);
        }
        let _ = tokio::time::timeout(Duration::from_secs(1), server).await;
        drop(store);
        let _ = std::fs::remove_dir_all(directory);
    }

    #[tokio::test]
    async fn authenticates_with_two_interactive_rounds() {
        exercise_interactive_auth(AuthType::Interactive, false).await;
    }

    #[tokio::test]
    async fn follows_partial_password_success_with_interactive_mfa() {
        exercise_interactive_auth(AuthType::Password, false).await;
    }

    #[tokio::test]
    async fn aborts_interactive_auth_on_user_cancellation() {
        exercise_interactive_auth(AuthType::Interactive, true).await;
    }
}

fn expand_tilde(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

/// Establishes and authenticates a shared russh Client Handle usable for both Terminal and SFTP.
pub async fn connect_ssh_handle(
    cfg: &ResolvedConnectConfig,
    host_store: Arc<HostStore>,
    auth_prompts: &AuthPromptContext,
) -> Result<Arc<client::Handle<SshClientHandler>>> {
    connect_ssh_route(cfg, host_store, None, Some(auth_prompts), None).await
}

fn validate_ssh_route(cfg: &ResolvedConnectConfig) -> Result<()> {
    anyhow::ensure!(
        cfg.jump_hosts.len() <= MAX_SSH_JUMPS,
        "SSH route supports up to {MAX_SSH_JUMPS} jump hosts"
    );
    anyhow::ensure!(
        cfg.jump_hosts.iter().all(|hop| hop.jump_hosts.is_empty()),
        "SSH jump hosts must be resolved before connecting"
    );
    for endpoint in cfg.jump_hosts.iter().chain(std::iter::once(cfg)) {
        anyhow::ensure!(
            endpoint.protocol == HostProtocol::Ssh,
            "SSH route requires an SSH profile at every hop"
        );
        anyhow::ensure!(
            !endpoint.host.trim().is_empty()
                && endpoint.port != 0
                && !endpoint.username.trim().is_empty(),
            "SSH route requires a host, port and username at every hop"
        );
    }
    Ok(())
}

struct RouteStep<'a> {
    endpoint: &'a ResolvedConnectConfig,
    hop: usize,
    total: usize,
    network_timeout: Duration,
    events: Option<&'a Channel<SessionEvent>>,
    auth_prompts: Option<&'a AuthPromptContext>,
    disconnect_note: Option<&'a DisconnectNote>,
}

impl RouteStep<'_> {
    fn host(&self) -> &str {
        let host = self.endpoint.host.as_str();
        host.strip_prefix('[')
            .and_then(|inner| inner.strip_suffix(']'))
            .unwrap_or(host)
    }

    fn event(&self, stage: SshRouteStage) -> SessionEvent {
        SessionEvent::SshRoute {
            stage,
            host: self.endpoint.host.clone(),
            port: self.endpoint.port,
            hop: self.hop,
            total: self.total,
        }
    }

    fn report(&self, stage: SshRouteStage) {
        if let Some(events) = self.events {
            let _ = events.send(self.event(stage));
        }
    }

    fn location(&self) -> String {
        let host = self.host();
        let port = self.endpoint.port;
        let endpoint = if host.contains(':') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        };
        format!("SSH hop {}/{} ({endpoint})", self.hop, self.total)
    }

    async fn run<T, E: std::fmt::Display>(
        &self,
        stage: SshRouteStage,
        label: &str,
        deadline: Duration,
        operation: impl Future<Output = Result<T, E>>,
    ) -> Result<T> {
        self.report(stage);
        match tokio::time::timeout(deadline, operation).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(error)) => anyhow::bail!("{}: {label} failed: {error:#}", self.location()),
            Err(_) => anyhow::bail!("{}: {label} timed out", self.location()),
        }
    }

    async fn run_initial_network<T>(
        &self,
        stage: SshRouteStage,
        label: &str,
        operation: impl Future<Output = io::Result<T>>,
    ) -> Result<T> {
        self.report(stage);
        match tokio::time::timeout(self.network_timeout, operation).await {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(error)) if is_transient_network_error(&error) => Err(TransientSshConnect(
                format!("{}: {label} failed: {error}", self.location()),
            )
            .into()),
            Ok(Err(error)) => anyhow::bail!("{}: {label} failed: {error}", self.location()),
            Err(_) => {
                Err(TransientSshConnect(format!("{}: {label} timed out", self.location())).into())
            }
        }
    }

    async fn open_tunnel(
        &self,
        previous: &client::Handle<SshClientHandler>,
    ) -> Result<russh::ChannelStream<client::Msg>> {
        self.run(
            SshRouteStage::Tunnel,
            "Connection from the previous SSH hop",
            self.network_timeout,
            previous.channel_open_direct_tcpip(
                self.host(),
                u32::from(self.endpoint.port),
                "127.0.0.1",
                0,
            ),
        )
        .await
        .map(russh::Channel::into_stream)
    }

    async fn connect<R>(
        &self,
        config: Arc<client::Config>,
        stream: R,
        store: Arc<HostStore>,
        previous: Option<Arc<client::Handle<SshClientHandler>>>,
    ) -> Result<Arc<client::Handle<SshClientHandler>>>
    where
        R: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let challenge = Arc::new(Mutex::new(None));
        let handler = SshClientHandler {
            host: self.host().to_owned(),
            pin_host_port: format!("{}:{}", self.endpoint.host, self.endpoint.port),
            port: self.endpoint.port,
            host_store: store,
            challenge: Arc::clone(&challenge),
            hop: self.hop,
            total: self.total,
            host_key_progress: self
                .events
                .map(|events| (events.clone(), self.event(SshRouteStage::HostKey))),
            disconnect_note: self.disconnect_note.cloned(),
            _previous_hop: previous,
        };
        let result = self
            .run(
                SshRouteStage::Handshake,
                "SSH handshake and host verification",
                self.network_timeout,
                client::connect_stream(config, stream, handler),
            )
            .await;
        let mut handle = match result {
            Ok(handle) => handle,
            Err(error) => {
                if let Ok(challenge) = challenge.lock() {
                    if let Some(challenge) = challenge.as_ref() {
                        if let Ok(json) = serde_json::to_string(challenge) {
                            anyhow::bail!("HOST_KEY_CHALLENGE:{json}");
                        }
                    }
                }
                return Err(error);
            }
        };
        self.run(
            SshRouteStage::Authentication,
            "SSH authentication",
            AUTH_TIMEOUT,
            authenticate(&mut handle, self),
        )
        .await?;
        self.report(SshRouteStage::Authenticated);
        Ok(Arc::new(handle))
    }
}

async fn connect_ssh_route(
    cfg: &ResolvedConnectConfig,
    host_store: Arc<HostStore>,
    events: Option<&Channel<SessionEvent>>,
    auth_prompts: Option<&AuthPromptContext>,
    disconnect_note: Option<&DisconnectNote>,
) -> Result<Arc<client::Handle<SshClientHandler>>> {
    validate_ssh_route(cfg)?;
    let preferences = host_store.ssh_preferences()?;
    let total = cfg.jump_hosts.len() + 1;
    let first = cfg.jump_hosts.first().unwrap_or(cfg);
    let step = RouteStep {
        endpoint: first,
        hop: 1,
        total,
        network_timeout: preferences.network_timeout(),
        events,
        auth_prompts,
        disconnect_note,
    };
    let addresses = step
        .run_initial_network(SshRouteStage::Dns, "DNS resolution", async {
            let addresses: Vec<_> = lookup_host((step.host(), first.port)).await?.collect();
            if addresses.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    "Host lookup returned no addresses",
                ));
            }
            Ok(addresses)
        })
        .await?;
    let stream = step
        .run_initial_network(
            SshRouteStage::Tcp,
            "TCP connection",
            TcpStream::connect(addresses.as_slice()),
        )
        .await?;
    // Disable Nagle's algorithm so interactive SSH keystrokes are transmitted immediately.
    let _ = stream.set_nodelay(true);
    connect_ssh_on_stream(
        cfg,
        host_store,
        preferences,
        events,
        auth_prompts,
        disconnect_note,
        stream,
    )
    .await
}

async fn connect_ssh_on_stream<R>(
    cfg: &ResolvedConnectConfig,
    host_store: Arc<HostStore>,
    preferences: SshPreferences,
    events: Option<&Channel<SessionEvent>>,
    auth_prompts: Option<&AuthPromptContext>,
    disconnect_note: Option<&DisconnectNote>,
    stream: R,
) -> Result<Arc<client::Handle<SshClientHandler>>>
where
    R: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let config = Arc::new(client::Config {
        // SSH protocol probes keep transport state fresh without sending input to the shell.
        inactivity_timeout: None,
        keepalive_interval: Some(preferences.keepalive_interval()),
        keepalive_max: SSH_KEEPALIVE_MISSES,
        ..Default::default()
    });
    let total = cfg.jump_hosts.len() + 1;
    let mut endpoints = cfg
        .jump_hosts
        .iter()
        .chain(std::iter::once(cfg))
        .enumerate();
    let (_, first) = endpoints
        .next()
        .expect("SSH route always includes the final target");
    let step = RouteStep {
        endpoint: first,
        hop: 1,
        total,
        network_timeout: preferences.network_timeout(),
        events,
        auth_prompts,
        disconnect_note,
    };
    let mut handle = step
        .connect(config.clone(), stream, host_store.clone(), None)
        .await?;

    for (index, endpoint) in endpoints {
        let step = RouteStep {
            endpoint,
            hop: index + 1,
            total,
            network_timeout: preferences.network_timeout(),
            events,
            auth_prompts,
            disconnect_note,
        };
        let stream = step.open_tunnel(&handle).await?;
        handle = step
            .connect(config.clone(), stream, host_store.clone(), Some(handle))
            .await?;
    }
    Ok(handle)
}

async fn authenticate(
    handle: &mut client::Handle<SshClientHandler>,
    step: &RouteStep<'_>,
) -> Result<()> {
    let cfg = step.endpoint;
    let user = cfg.username.as_str();
    let first_factor = match cfg.auth_type {
        AuthType::Password => {
            let pwd = cfg.password.as_deref().unwrap_or("");
            handle
                .authenticate_password(user, pwd)
                .await
                .context("Password authentication failed")?
        }
        AuthType::Key => {
            let key_path = cfg
                .private_key_path
                .as_deref()
                .filter(|s| !s.is_empty())
                .context("Private key path is required")?;
            let expanded = expand_tilde(key_path);
            let key_pair = load_secret_key(&expanded, cfg.passphrase.as_deref())
                .with_context(|| format!("Failed to load private key: {}", expanded.display()))?;
            let rsa_hash = handle
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();
            handle
                .authenticate_publickey(
                    user,
                    PrivateKeyWithHashAlg::new(Arc::new(key_pair), rsa_hash),
                )
                .await
                .context("Public key authentication failed")?
        }
        AuthType::Agent => {
            let mut agent = connect_local_ssh_agent().await?;
            let identities = agent
                .request_identities()
                .await
                .context("Failed to list identities from SSH agent")?;
            let rsa_hash = handle
                .best_supported_rsa_hash()
                .await
                .ok()
                .flatten()
                .flatten();
            let mut accepted = None;
            for identity in identities {
                let pubkey = identity.public_key().into_owned();
                let res = handle
                    .authenticate_publickey_with(user, pubkey, rsa_hash, &mut agent)
                    .await;
                if let Ok(auth_res) = res {
                    if auth_res.success()
                        || matches!(
                            auth_res,
                            AuthResult::Failure {
                                partial_success: true,
                                ..
                            }
                        )
                    {
                        accepted = Some(auth_res);
                        break;
                    }
                }
            }
            accepted.context("SSH authentication rejected by remote server")?
        }
        AuthType::Interactive => return authenticate_interactive(handle, step).await,
    };

    match first_factor {
        AuthResult::Success => Ok(()),
        AuthResult::Failure {
            partial_success: true,
            remaining_methods,
        } if remaining_methods.contains(&MethodKind::KeyboardInteractive) => {
            authenticate_interactive(handle, step).await
        }
        AuthResult::Failure {
            partial_success: true,
            ..
        } => anyhow::bail!(
            "SSH server requires an additional authentication method HopSlate does not support"
        ),
        AuthResult::Failure { .. } => anyhow::bail!("SSH authentication rejected by remote server"),
    }
}

async fn authenticate_interactive(
    handle: &mut client::Handle<SshClientHandler>,
    step: &RouteStep<'_>,
) -> Result<()> {
    let prompts = step
        .auth_prompts
        .context("SSH interactive authentication needs an open HopSlate window")?;
    let mut result = handle
        .authenticate_keyboard_interactive_start(step.endpoint.username.as_str(), None)
        .await
        .context("Could not start interactive SSH authentication")?;
    let mut rounds = 0;
    loop {
        match result {
            KeyboardInteractiveAuthResponse::Success => return Ok(()),
            KeyboardInteractiveAuthResponse::Failure { .. } => {
                anyhow::bail!("Interactive SSH authentication was rejected")
            }
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts: questions,
            } => {
                rounds += 1;
                anyhow::ensure!(
                    rounds <= MAX_INTERACTIVE_ROUNDS,
                    "Too many rounds of interactive SSH authentication"
                );
                anyhow::ensure!(
                    questions.len() <= MAX_PROMPTS,
                    "Too many questions in SSH prompt"
                );
                anyhow::ensure!(
                    name.len() <= 512
                        && instructions.len() <= 4096
                        && questions
                            .iter()
                            .all(|question| question.prompt.len() <= 512),
                    "SSH authentication request is too long"
                );
                let display = |text: String| {
                    text.chars()
                        .filter(|c| !c.is_control() || *c == '\n' || *c == '\t')
                        .collect::<String>()
                };
                let answers = prompts
                    .request(AuthPrompt {
                        host: step.endpoint.host.clone(),
                        port: step.endpoint.port,
                        username: step.endpoint.username.clone(),
                        hop: step.hop,
                        total: step.total,
                        name: display(name),
                        instructions: display(instructions),
                        prompts: questions
                            .into_iter()
                            .map(|question| AuthQuestion {
                                text: display(question.prompt),
                                echo: question.echo,
                            })
                            .collect(),
                    })
                    .await?;
                result = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                    .context("Could not submit SSH authentication answers")?;
            }
        }
    }
}

async fn wait_for_channel_ack(
    channel: &mut russh::Channel<client::Msg>,
    label: &str,
    output: &mut SessionOutput,
) -> Result<()> {
    let deadline = Duration::from_secs(10);
    tokio::time::timeout(deadline, async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Success => return Ok(()),
                ChannelMsg::Failure => anyhow::bail!("Remote server rejected {label} request"),
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    output.push(&data);
                }
                ChannelMsg::OpenFailure(reason) => {
                    anyhow::bail!("Channel open failure during {label}: {reason:?}")
                }
                ChannelMsg::Eof | ChannelMsg::Close => {
                    anyhow::bail!("Channel closed during {label}")
                }
                _ => {}
            }
        }
        anyhow::bail!("Channel ended before {label} acknowledgement")
    })
    .await
    .with_context(|| format!("Timed out waiting for {label} acknowledgement"))?
}

pub async fn spawn_ssh_session(
    cfg: ResolvedConnectConfig,
    host_id: Option<&str>,
    host_store: Arc<HostStore>,
    cols: u32,
    rows: u32,
    on_event: Channel<SessionEvent>,
    auth_prompts: &AuthPromptContext,
) -> Result<(SessionHandle, JoinHandle<()>)> {
    let output = SessionOutput::new(on_event.clone());
    output.status(
        "connecting",
        format!(
            "Connecting to {}@{}:{}...",
            cfg.username, cfg.host, cfg.port
        ),
    );

    let disconnect_note = DisconnectNote::default();
    let handle = connect_ssh_route(
        &cfg,
        host_store,
        Some(&on_event),
        Some(auth_prompts),
        Some(&disconnect_note),
    )
    .await?;

    let total = cfg.jump_hosts.len() + 1;
    let step = RouteStep {
        endpoint: &cfg,
        hop: total,
        total,
        network_timeout: Duration::from_secs(10),
        events: Some(&on_event),
        auth_prompts: None,
        disconnect_note: None,
    };
    let channel = step
        .run(
            SshRouteStage::Terminal,
            "Opening terminal channel",
            step.network_timeout,
            handle.channel_open_session(),
        )
        .await?;
    let ssh = SshSession {
        handle,
        host_id: host_id.map(str::to_owned),
        default_remote_dir: cfg.default_remote_dir,
        host: cfg.host,
        port: cfg.port,
        username: cfg.username,
        disconnect_note,
    };

    start_remote_terminal(channel, ssh, cols, rows, output, None).await
}

pub(super) async fn spawn_tmux_session(
    ssh: SshSession,
    tmux_id: super::tmux::TmuxSessionId,
    cols: u32,
    rows: u32,
    on_event: Channel<SessionEvent>,
) -> Result<(SessionHandle, JoinHandle<()>)> {
    let output = SessionOutput::new(on_event);
    output.status(
        "connecting",
        format!("Opening tmux on {}@{}", ssh.username, ssh.host),
    );
    let channel = tokio::time::timeout(Duration::from_secs(10), ssh.handle.channel_open_session())
        .await
        .context("Timed out opening the tmux terminal channel")?
        .context("Failed to open the tmux terminal channel")?;
    start_remote_terminal(
        channel,
        ssh,
        cols,
        rows,
        output,
        Some(tmux_id.attach_command()),
    )
    .await
}

async fn start_remote_terminal(
    mut channel: russh::Channel<client::Msg>,
    ssh: SshSession,
    cols: u32,
    rows: u32,
    mut output: SessionOutput,
    tmux_command: Option<String>,
) -> Result<(SessionHandle, JoinHandle<()>)> {
    let is_tmux = tmux_command.is_some();
    let started = async {
        channel
            .request_pty(true, "xterm-256color", cols.max(1), rows.max(1), 0, 0, &[])
            .await
            .context("Failed to request PTY")?;
        wait_for_channel_ack(&mut channel, "PTY", &mut output).await?;

        if let Some(command) = tmux_command {
            channel
                .exec(true, command)
                .await
                .context("Failed to request tmux attach")?;
            wait_for_channel_ack(&mut channel, "tmux attach", &mut output).await?;
        } else {
            channel
                .request_shell(true)
                .await
                .context("Failed to start remote shell")?;
            wait_for_channel_ack(&mut channel, "shell", &mut output).await?;
        }
        Ok::<(), anyhow::Error>(())
    };
    let started = tokio::time::timeout(Duration::from_secs(20), started)
        .await
        .context("Timed out starting the remote terminal")
        .and_then(std::convert::identity);
    if let Err(err) = started {
        let _ = tokio::time::timeout(Duration::from_millis(300), channel.close()).await;
        return Err(err);
    }

    output.status("connected", format!("{}@{}", ssh.username, ssh.host));
    let (control_tx, mut control_rx) = mpsc::channel::<SessionControl>(256);
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel();
    let handle_clone = ssh.handle.clone();
    let disconnect_note = ssh.disconnect_note.clone();
    let (mut reader, writer) = channel.split();
    let writer = Arc::new(writer);

    enum TerminalEnd {
        LocalClose,
        RemoteClose,
        TransportClose,
        WriteFailed(anyhow::Error),
    }

    enum ZmodemState {
        Idle,
        AwaitingUser {
            kind: super::zmodem::ZmodemKind,
            buffered: Vec<Vec<u8>>,
        },
        Active {
            tx: Option<mpsc::Sender<Vec<u8>>>,
            cancel: Arc<std::sync::atomic::AtomicBool>,
        },
    }

    let worker = tauri::async_runtime::spawn(async move {
        let mut exit_note: Option<String> = None;
        let mut tmux_failure = None;
        let mut eof_deadline = None;
        let mut detector = super::zmodem::ZmodemDetector::default();
        let mut zmodem_state = ZmodemState::Idle;
        let mut zmodem_task: Option<tauri::async_runtime::JoinHandle<()>> = None;

        let end = {
            let mut writing_active = true;

            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break TerminalEnd::LocalClose,
                    _ = async {
                        match zmodem_task.as_mut() {
                            Some(handle) => {
                                let _ = handle.await;
                            }
                            None => std::future::pending::<()>().await,
                        }
                    } => {
                        zmodem_task = None;
                        zmodem_state = ZmodemState::Idle;
                        detector.reset();
                    }
                    ctrl = control_rx.recv(), if writing_active => {
                        match ctrl {
                            Some(SessionControl::Input(data)) => {
                                match &mut zmodem_state {
                                    ZmodemState::Idle => {
                                        if let Err(error) = writer.data_bytes(data).await.context("Write failed") {
                                            if handle_clone.is_closed() {
                                                writing_active = false;
                                            } else {
                                                break TerminalEnd::WriteFailed(error);
                                            }
                                        }
                                    }
                                    ZmodemState::AwaitingUser { kind, .. } => {
                                        if data.contains(&0x03) {
                                            let kind = *kind;
                                            let _ = writer.data_bytes(super::zmodem::ZMODEM_ABORT_SEQ.to_vec()).await;
                                            output.emit(SessionEvent::ZmodemDone {
                                                kind: kind.as_str().to_string(),
                                                status: "cancelled".to_string(),
                                                message: format!("已取消 {} 传输", kind.as_str()),
                                                file_count: 0,
                                            });
                                            zmodem_state = ZmodemState::Idle;
                                            detector.reset();
                                        }
                                    }
                                    ZmodemState::Active { tx, cancel } => {
                                        if data.contains(&0x03) {
                                            cancel.store(true, std::sync::atomic::Ordering::Relaxed);
                                            let _ = tx.take();
                                        }
                                    }
                                }
                            }
                            Some(SessionControl::Resize { cols, rows }) => {
                                let _ = writer.window_change(cols.max(1), rows.max(1), 0, 0).await;
                            }
                            Some(SessionControl::ZmodemSend(paths)) => {
                                if let ZmodemState::AwaitingUser {
                                    kind: super::zmodem::ZmodemKind::Rz,
                                    buffered,
                                } = std::mem::replace(&mut zmodem_state, ZmodemState::Idle)
                                {
                                    if paths.is_empty() {
                                        let _ = writer.data_bytes(super::zmodem::ZMODEM_ABORT_SEQ.to_vec()).await;
                                        output.emit(SessionEvent::ZmodemDone {
                                            kind: "rz".to_string(),
                                            status: "cancelled".to_string(),
                                            message: "已取消 rz 上传".to_string(),
                                            file_count: 0,
                                        });
                                        detector.reset();
                                    } else {
                                        let (ztx, zrx) = mpsc::channel::<Vec<u8>>(128);
                                        for chunk in buffered {
                                            let _ = ztx.try_send(chunk);
                                        }
                                        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
                                        let task_writer = writer.clone();
                                        let task_cancel = cancel.clone();
                                        let task_events = output.channel_clone();
                                        zmodem_task = Some(tauri::async_runtime::spawn(async move {
                                            super::zmodem::run_zmodem_send(
                                                paths,
                                                task_writer,
                                                zrx,
                                                task_cancel,
                                                task_events,
                                            )
                                            .await;
                                        }));
                                        zmodem_state = ZmodemState::Active {
                                            tx: Some(ztx),
                                            cancel,
                                        };
                                    }
                                }
                            }
                            Some(SessionControl::ZmodemReceive(save_dir)) => {
                                if let ZmodemState::AwaitingUser {
                                    kind: super::zmodem::ZmodemKind::Sz,
                                    buffered,
                                } = std::mem::replace(&mut zmodem_state, ZmodemState::Idle)
                                {
                                    if save_dir.trim().is_empty() {
                                        let _ = writer.data_bytes(super::zmodem::ZMODEM_ABORT_SEQ.to_vec()).await;
                                        output.emit(SessionEvent::ZmodemDone {
                                            kind: "sz".to_string(),
                                            status: "cancelled".to_string(),
                                            message: "已取消 sz 下载".to_string(),
                                            file_count: 0,
                                        });
                                        detector.reset();
                                    } else {
                                        let (ztx, zrx) = mpsc::channel::<Vec<u8>>(128);
                                        for chunk in buffered {
                                            let _ = ztx.try_send(chunk);
                                        }
                                        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
                                        let task_writer = writer.clone();
                                        let task_cancel = cancel.clone();
                                        let task_events = output.channel_clone();
                                        zmodem_task = Some(tauri::async_runtime::spawn(async move {
                                            super::zmodem::run_zmodem_receive(
                                                save_dir,
                                                task_writer,
                                                zrx,
                                                task_cancel,
                                                task_events,
                                            )
                                            .await;
                                        }));
                                        zmodem_state = ZmodemState::Active {
                                            tx: Some(ztx),
                                            cancel,
                                        };
                                    }
                                }
                            }
                            Some(SessionControl::ZmodemCancel) => {
                                match &mut zmodem_state {
                                    ZmodemState::Idle => {}
                                    ZmodemState::AwaitingUser { kind, .. } => {
                                        let kind = *kind;
                                        let _ = writer.data_bytes(super::zmodem::ZMODEM_ABORT_SEQ.to_vec()).await;
                                        output.emit(SessionEvent::ZmodemDone {
                                            kind: kind.as_str().to_string(),
                                            status: "cancelled".to_string(),
                                            message: format!("已取消 {} 传输", kind.as_str()),
                                            file_count: 0,
                                        });
                                        zmodem_state = ZmodemState::Idle;
                                        detector.reset();
                                    }
                                    ZmodemState::Active { tx, cancel } => {
                                        cancel.store(true, std::sync::atomic::Ordering::Relaxed);
                                        let _ = tx.take();
                                    }
                                }
                            }
                            None => break TerminalEnd::LocalClose,
                        }
                    }
                    msg = reader.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { data }) => {
                                match &mut zmodem_state {
                                    ZmodemState::Idle => {
                                        let (prefix, trigger) = detector.scan(&data);
                                        if !prefix.is_empty() {
                                            output.push(&prefix);
                                        }
                                        if let Some((kind, trigger_bytes)) = trigger {
                                            output.flush();
                                            zmodem_state = ZmodemState::AwaitingUser {
                                                kind,
                                                buffered: vec![trigger_bytes],
                                            };
                                            output.emit(SessionEvent::ZmodemOffer {
                                                kind: kind.as_str().to_string(),
                                            });
                                        }
                                    }
                                    ZmodemState::AwaitingUser { buffered, .. } => {
                                        if buffered.len() < 32 {
                                            buffered.push(data.to_vec());
                                        }
                                    }
                                    ZmodemState::Active { tx, .. } => {
                                        if let Some(sender) = tx.as_ref() {
                                            let _ = sender.send(data.to_vec()).await;
                                        }
                                    }
                                }
                            }
                            Some(ChannelMsg::ExtendedData { data, .. }) => {
                                output.push(&data);
                            }
                            Some(ChannelMsg::ExitStatus { exit_status }) => {
                                if is_tmux && exit_status != 0 {
                                    tmux_failure = Some(if exit_status == 127 {
                                        "TMUX_UNAVAILABLE: tmux is unavailable on the remote host".to_owned()
                                    } else {
                                        format!("TMUX_ATTACH_FAILED: tmux exited with status {exit_status}")
                                    });
                                } else if is_tmux {
                                    exit_note = Some("Detached from tmux".to_owned());
                                } else {
                                    exit_note = Some(format!("Remote shell exited (status {exit_status})"));
                                }
                            }
                            Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                                if is_tmux {
                                    tmux_failure = Some(format!("TMUX_ATTACH_FAILED: tmux terminated by signal {signal_name:?}"));
                                } else {
                                    exit_note = Some(format!("Remote shell terminated by signal {signal_name:?}"));
                                }
                            }
                            Some(ChannelMsg::Eof) => {
                                output.flush();
                                eof_deadline.get_or_insert_with(|| {
                                    tokio::time::Instant::now() + Duration::from_secs(2)
                                });
                            }
                            Some(ChannelMsg::Close) => break TerminalEnd::RemoteClose,
                            None => break TerminalEnd::TransportClose,
                            _ => {}
                        }
                    }
                    _ = async {
                        match eof_deadline {
                            Some(deadline) => tokio::time::sleep_until(deadline).await,
                            None => std::future::pending().await,
                        }
                    } => break TerminalEnd::RemoteClose,
                    _ = output.flush_due() => output.flush(),
                }
            }
        };

        if let ZmodemState::Active { tx, cancel } = &mut zmodem_state {
            cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            let _ = tx.take();
        }
        if let Some(task) = zmodem_task.take() {
            let _ = tokio::time::timeout(Duration::from_millis(500), task).await;
        }

        drop(control_rx);
        output.flush();
        let shutdown_requested = !matches!(
            shutdown_rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        if matches!(end, TerminalEnd::LocalClose) || shutdown_requested {
            output.status("closed", "SSH session closed".to_string());
        } else if let Some(note) = tmux_failure {
            output.status("error", note);
        } else if let Some(note) = exit_note {
            output.status("closed", note);
        } else if matches!(end, TerminalEnd::TransportClose) && eof_deadline.is_none() {
            // Russh drops the channel after the transport stops. The handler note
            // may be absent if the socket also errored during its shutdown.
            let note = disconnect_note.lock().ok().and_then(|note| note.clone());
            let (message, retryable) = note.map_or_else(
                || ("SSH transport was interrupted".to_owned(), true),
                |note| (note.message, note.retryable),
            );
            output.transport_error(message, !is_tmux && retryable);
        } else if let TerminalEnd::WriteFailed(err) = end {
            output.status("error", format!("{err:#}"));
        } else {
            output.status("closed", "The remote SSH channel closed".to_string());
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let _ = writer.eof().await;
            let _ = writer.close().await;
        })
        .await;
        drop(handle_clone);
    });

    Ok((
        SessionHandle {
            control_tx,
            shutdown_tx,
            ssh: Some(ssh),
        },
        worker,
    ))
}

async fn connect_local_ssh_agent(
) -> Result<AgentClient<Box<dyn russh::keys::agent::client::AgentStream + Send + Unpin + 'static>>>
{
    #[cfg(unix)]
    {
        let client = AgentClient::connect_env()
            .await
            .context("Failed to connect to local SSH agent (SSH_AUTH_SOCK)")?;
        Ok(client.dynamic())
    }
    #[cfg(windows)]
    {
        let pipe_path = std::env::var("SSH_AUTH_SOCK")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| r"\\.\pipe\openssh-ssh-agent".to_string());

        if let Ok(client) = AgentClient::connect_named_pipe(&pipe_path).await {
            return Ok(client.dynamic());
        }

        let pageant_client = AgentClient::connect_pageant().await.with_context(|| {
            format!("Failed to connect to Windows OpenSSH Agent ({pipe_path}) or Pageant")
        })?;
        Ok(pageant_client.dynamic())
    }
}
