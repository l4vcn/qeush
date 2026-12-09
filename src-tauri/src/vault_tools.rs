use crate::commands::AppState;
use crate::models::{AuthType, FolderEntry, HostProtocol, SaveHostPayload};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{bail, ensure, Context, Result};
use rand::rngs::OsRng;
use rand::RngCore;
use russh::keys::signature::rand_core as ssh_rand_core;
use russh::keys::ssh_key::{Algorithm, HashAlg, LineEnding, PrivateKey};
use rustls::crypto::aws_lc_rs::cipher_suite::TLS13_AES_128_GCM_SHA256;

struct SshKeyOsRng;

impl ssh_rand_core::TryRng for SshKeyOsRng {
    type Error = std::convert::Infallible;

    fn try_next_u32(&mut self) -> std::result::Result<u32, Self::Error> {
        Ok(OsRng.next_u32())
    }

    fn try_next_u64(&mut self) -> std::result::Result<u64, Self::Error> {
        Ok(OsRng.next_u64())
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> std::result::Result<(), Self::Error> {
        OsRng.fill_bytes(dst);
        Ok(())
    }
}

impl ssh_rand_core::TryCryptoRng for SshKeyOsRng {}
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const BACKUP_ITERATIONS: u32 = 150_000;
const MAX_BACKUP_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedKeypair {
    pub private_key_path: String,
    pub public_key_path: String,
    pub public_key: String,
    pub fingerprint: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupHostRecord {
    label: String,
    group: String,
    folder_id: Option<String>,
    protocol: HostProtocol,
    host: String,
    port: u16,
    username: String,
    auth_type: AuthType,
    password: Option<String>,
    private_key_path: Option<String>,
    passphrase: Option<String>,
    ftps_implicit: bool,
    default_remote_dir: Option<String>,
    proxy_jump: Option<String>,
    color_tag: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupPayload {
    version: u32,
    folders: Vec<FolderEntry>,
    hosts: Vec<BackupHostRecord>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncryptedBackupEnvelope {
    format: String,
    version: u32,
    iterations: u32,
    salt_hex: String,
    nonce_hex: String,
    ciphertext_hex: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupImportSummary {
    pub folders_imported: usize,
    pub hosts_imported: usize,
    pub hosts_skipped: usize,
}

fn require_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Vault tools are available in the main window only".into());
    }
    Ok(())
}

fn derive_backup_key(passphrase: &str, salt: &[u8], iterations: u32) -> [u8; 32] {
    let suite = TLS13_AES_128_GCM_SHA256.tls13().expect("TLS 1.3 suite");
    let hash = suite.common.hash_provider;
    let mut state = [0u8; 32];
    {
        let mut ctx = hash.start();
        ctx.update(b"hopslate-vault-backup-v1:");
        ctx.update(salt);
        ctx.update(passphrase.as_bytes());
        let out = ctx.finish();
        state.copy_from_slice(&out.as_ref()[..32]);
    }
    for round in 0..iterations {
        let mut ctx = hash.start();
        ctx.update(&state);
        ctx.update(salt);
        ctx.update(&round.to_be_bytes());
        let out = ctx.finish();
        state.copy_from_slice(&out.as_ref()[..32]);
    }
    state
}

fn to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn from_hex(hex: &str) -> Result<Vec<u8>> {
    ensure!(hex.len() % 2 == 0, "Invalid hex payload");
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let s = std::str::from_utf8(pair).context("Invalid hex characters")?;
        out.push(u8::from_str_radix(s, 16).context("Invalid hex digit")?);
    }
    Ok(out)
}

fn seal_backup(payload: &BackupPayload, passphrase: &str) -> Result<String> {
    ensure!(
        passphrase.chars().count() >= 6,
        "Master backup passphrase must be at least 6 characters"
    );
    let plaintext = serde_json::to_vec(payload)?;
    let mut salt = [0u8; 16];
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce_bytes);

    let key = derive_backup_key(passphrase, &salt, BACKUP_ITERATIONS);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow::anyhow!("Cipher init failed"))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), plaintext.as_slice())
        .map_err(|_| anyhow::anyhow!("Backup encryption failed"))?;

    let envelope = EncryptedBackupEnvelope {
        format: "hopslate-encrypted-vault".to_string(),
        version: 1,
        iterations: BACKUP_ITERATIONS,
        salt_hex: to_hex(&salt),
        nonce_hex: to_hex(&nonce_bytes),
        ciphertext_hex: to_hex(&ciphertext),
    };
    Ok(serde_json::to_string_pretty(&envelope)?)
}

fn open_backup(raw_json: &str, passphrase: &str) -> Result<BackupPayload> {
    let envelope: EncryptedBackupEnvelope =
        serde_json::from_str(raw_json).context("Invalid backup file format")?;
    ensure!(
        envelope.format == "hopslate-encrypted-vault" && envelope.version == 1,
        "Unsupported backup format or version"
    );
    ensure!(
        (10_000..=1_000_000).contains(&envelope.iterations),
        "Unsupported backup KDF iteration count"
    );
    let salt = from_hex(&envelope.salt_hex)?;
    let nonce_bytes = from_hex(&envelope.nonce_hex)?;
    let ciphertext = from_hex(&envelope.ciphertext_hex)?;
    ensure!(nonce_bytes.len() == 12, "Invalid backup nonce length");

    let key = derive_backup_key(passphrase, &salt, envelope.iterations);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow::anyhow!("Cipher init failed"))?;
    let plaintext = cipher
        .decrypt(Nonce::from_slice(&nonce_bytes), ciphertext.as_slice())
        .map_err(|_| anyhow::anyhow!("Wrong master passphrase or corrupted backup file"))?;
    let payload: BackupPayload =
        serde_json::from_slice(&plaintext).context("Corrupted decrypted backup payload")?;
    Ok(payload)
}

#[tauri::command]
pub async fn generate_ssh_keypair(
    window: WebviewWindow,
    name: String,
    passphrase: Option<String>,
) -> Result<GeneratedKeypair, String> {
    require_main_window(&window)?;
    let trimmed = name.trim().to_string();
    if trimmed.is_empty()
        || trimmed.len() > 64
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        || trimmed.starts_with('.')
    {
        return Err("Key name may only contain letters, digits, '.', '-' and '_'".into());
    }

    tauri::async_runtime::spawn_blocking(move || -> Result<GeneratedKeypair> {
        let home = dirs::home_dir().context("Unable to resolve home directory")?;
        let ssh_dir = home.join(".ssh");
        fs::create_dir_all(&ssh_dir).context("Unable to create ~/.ssh directory")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&ssh_dir, fs::Permissions::from_mode(0o700));
        }

        let priv_path: PathBuf = ssh_dir.join(&trimmed);
        let pub_path: PathBuf = ssh_dir.join(format!("{trimmed}.pub"));
        if priv_path.exists() || pub_path.exists() {
            bail!("Key file '{}' already exists in ~/.ssh", trimmed);
        }

        let mut key = PrivateKey::random(&mut SshKeyOsRng, Algorithm::Ed25519)
            .context("Failed to generate Ed25519 key")?;
        key.set_comment(format!("hopslate-{trimmed}"));
        let public_key = key
            .public_key()
            .to_openssh()
            .context("Failed to format OpenSSH public key")?;
        let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();

        let pem = match passphrase.as_deref().filter(|p| !p.is_empty()) {
            Some(pass) => key
                .encrypt(&mut SshKeyOsRng, pass)
                .context("Failed to encrypt private key")?
                .to_openssh(LineEnding::LF)
                .context("Failed to encode encrypted key")?,
            None => key
                .to_openssh(LineEnding::LF)
                .context("Failed to encode private key")?,
        };

        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&priv_path)
                .context("Failed to write private key")?;
            file.write_all(pem.as_bytes())?;
        }
        #[cfg(not(unix))]
        {
            fs::write(&priv_path, pem.as_bytes()).context("Failed to write private key")?;
        }

        fs::write(&pub_path, format!("{public_key}\n")).context("Failed to write public key")?;

        Ok(GeneratedKeypair {
            private_key_path: priv_path.to_string_lossy().to_string(),
            public_key_path: pub_path.to_string_lossy().to_string(),
            public_key,
            fingerprint,
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn export_encrypted_backup(
    window: WebviewWindow,
    state: State<'_, AppState>,
    passphrase: String,
) -> Result<bool, String> {
    require_main_window(&window)?;
    let store = state.host_store.clone();
    let app = window.app_handle().clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<bool> {
        let folders = store.list_folders()?;
        let entries = store.list_hosts()?;
        let mut hosts = Vec::with_capacity(entries.len());
        for entry in entries {
            let resolved = store.resolve_connect_config(&entry.id).ok();
            hosts.push(BackupHostRecord {
                label: entry.label,
                group: entry.group,
                folder_id: entry.folder_id,
                protocol: entry.protocol,
                host: entry.host,
                port: entry.port,
                username: entry.username,
                auth_type: entry.auth_type,
                password: resolved.as_ref().and_then(|r| r.password.clone()),
                private_key_path: entry.private_key_path,
                passphrase: resolved.as_ref().and_then(|r| r.passphrase.clone()),
                ftps_implicit: entry.ftps_implicit,
                default_remote_dir: entry.default_remote_dir,
                proxy_jump: entry.proxy_jump,
                color_tag: entry.color_tag,
            });
        }
        let sealed = seal_backup(
            &BackupPayload {
                version: 1,
                folders,
                hosts,
            },
            &passphrase,
        )?;

        let Some(target) = app
            .dialog()
            .file()
            .set_file_name("hopslate-vault-backup.json")
            .add_filter("HopSlate Encrypted Backup", &["json"])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = target.into_path().context("Expected a local file path")?;
        fs::write(&path, sealed.as_bytes()).context("Failed to write encrypted backup file")?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn import_encrypted_backup(
    window: WebviewWindow,
    state: State<'_, AppState>,
    passphrase: String,
) -> Result<Option<BackupImportSummary>, String> {
    require_main_window(&window)?;
    let store = state.host_store.clone();
    let app = window.app_handle().clone();

    tauri::async_runtime::spawn_blocking(move || -> Result<Option<BackupImportSummary>> {
        let Some(selected) = app
            .dialog()
            .file()
            .add_filter("HopSlate Encrypted Backup", &["json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = selected.into_path().context("Expected a local file path")?;
        let meta = fs::metadata(&path)?;
        ensure!(meta.len() <= MAX_BACKUP_BYTES, "Backup file is too large");
        let raw = fs::read_to_string(&path).context("Failed to read backup file")?;
        let payload = open_backup(&raw, &passphrase)?;

        let existing_folders = store.list_folders()?;
        let mut folder_id_map: HashMap<String, String> = HashMap::new();
        let mut folders_imported = 0usize;

        for folder in &payload.folders {
            if let Some(found) = existing_folders.iter().find(|f| f.name == folder.name) {
                folder_id_map.insert(folder.id.clone(), found.id.clone());
            } else {
                let mapped_parent = folder
                    .parent_id
                    .as_ref()
                    .and_then(|pid| folder_id_map.get(pid).cloned());
                let created = store.create_folder(folder.name.clone(), mapped_parent)?;
                folder_id_map.insert(folder.id.clone(), created.id);
                folders_imported += 1;
            }
        }

        let existing_hosts = store.list_hosts()?;
        let mut hosts_imported = 0usize;
        let mut hosts_skipped = 0usize;

        for item in payload.hosts {
            let dup = existing_hosts.iter().any(|h| {
                h.host == item.host
                    && h.port == item.port
                    && h.username == item.username
                    && h.protocol == item.protocol
            });
            if dup {
                hosts_skipped += 1;
                continue;
            }
            let mapped_folder = item
                .folder_id
                .as_ref()
                .and_then(|fid| folder_id_map.get(fid).cloned());
            store.save_host(SaveHostPayload {
                id: None,
                label: item.label,
                group: item.group,
                folder_id: mapped_folder,
                protocol: item.protocol,
                host: item.host,
                port: item.port,
                username: item.username,
                auth_type: item.auth_type,
                password: item.password,
                clear_password: None,
                private_key_path: item.private_key_path,
                passphrase: item.passphrase,
                clear_passphrase: None,
                ftps_implicit: Some(item.ftps_implicit),
                default_remote_dir: item.default_remote_dir,
                proxy_jump: item.proxy_jump,
                color_tag: item.color_tag,
            })?;
            hosts_imported += 1;
        }

        Ok(Some(BackupImportSummary {
            folders_imported,
            hosts_imported,
            hosts_skipped,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_backup_roundtrip_and_wrong_passphrase_rejection() {
        let sample = BackupPayload {
            version: 1,
            folders: vec![FolderEntry {
                id: "f1".into(),
                name: "Prod".into(),
                parent_id: None,
            }],
            hosts: vec![BackupHostRecord {
                label: "Web-01".into(),
                group: "Prod".into(),
                folder_id: Some("f1".into()),
                protocol: HostProtocol::Ssh,
                host: "10.0.0.10".into(),
                port: 22,
                username: "ops".into(),
                auth_type: AuthType::Password,
                password: Some("super-secret".into()),
                private_key_path: None,
                passphrase: None,
                ftps_implicit: false,
                default_remote_dir: Some("/srv".into()),
                proxy_jump: None,
                color_tag: "#38bdf8".into(),
            }],
        };

        let sealed = seal_backup(&sample, "correct-horse-battery").unwrap();
        assert!(!sealed.contains("super-secret"));
        let opened = open_backup(&sealed, "correct-horse-battery").unwrap();
        assert_eq!(opened.hosts.len(), 1);
        assert_eq!(opened.hosts[0].password.as_deref(), Some("super-secret"));
        assert!(open_backup(&sealed, "wrong-passphrase").is_err());
    }
}
