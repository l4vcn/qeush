use super::hosts::read_host_columns;
use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use anyhow::{bail, ensure, Context, Result};
use rand::RngCore;
use rusqlite::{Connection, OpenFlags};
use std::fmt::{self, Display};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::time::Duration;

#[derive(Debug, PartialEq, Eq)]
pub enum VaultStartupError {
    MissingKey,
    MalformedKey,
}

impl Display for VaultStartupError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MissingKey => {
                formatter.write_str("vault.key is missing for encrypted credentials")
            }
            Self::MalformedKey => formatter.write_str("Invalid vault.key length"),
        }
    }
}

impl std::error::Error for VaultStartupError {}

fn verify_key_creation_is_safe(db_path: &Path) -> Result<()> {
    match fs::symlink_metadata(db_path) {
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).context("Failed to inspect hosts.db"),
    }

    let mut connection = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .context("Failed to open existing hosts.db for credential verification")?;
    connection.busy_timeout(Duration::from_millis(500))?;
    let read = connection.transaction()?;
    let integrity: String = read.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
    ensure!(integrity == "ok", "Could not verify hosts.db integrity");

    if read_host_columns(&read)?.is_none() {
        let has_objects: bool = read.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE substr(name, 1, 7) != 'sqlite_')",
            [],
            |row| row.get(0),
        )?;
        ensure!(!has_objects, "Unsupported hosts.db schema");
        return Ok(());
    }
    let has_credentials: bool = read.query_row(
        "SELECT EXISTS(SELECT 1 FROM hosts
         WHERE encrypted_password IS NOT NULL OR encrypted_passphrase IS NOT NULL)",
        [],
        |row| row.get(0),
    )?;
    if has_credentials {
        bail!(VaultStartupError::MissingKey);
    }
    Ok(())
}

/// Manages the local 256-bit AES-GCM encryption key stored with strict 0600 permissions at creation.
pub struct VaultCrypto {
    key: [u8; 32],
}

impl VaultCrypto {
    pub fn load_or_create(app_data_dir: &Path) -> Result<Self> {
        fs::create_dir_all(app_data_dir).context("Failed to create app data directory")?;
        let key_path = app_data_dir.join("vault.key");
        let db_path = app_data_dir.join("hosts.db");

        match File::open(&key_path) {
            Ok(file) => {
                let mut bytes = Vec::with_capacity(33);
                file.take(33)
                    .read_to_end(&mut bytes)
                    .context("Failed to read vault.key")?;
                let key = bytes
                    .try_into()
                    .map_err(|_| VaultStartupError::MalformedKey)?;
                return Ok(Self { key });
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error).context("Failed to read vault.key"),
        }

        verify_key_creation_is_safe(&db_path).context("Could not verify safe vault creation")?;
        let mut key = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut key);

        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&key_path)
            .context("Failed to create vault.key")?;
        file.write_all(&key).context("Failed to write vault.key")?;
        file.sync_all().context("Failed to persist vault.key")?;

        Ok(Self { key })
    }

    pub fn encrypt(&self, plaintext: &str) -> Result<Vec<u8>> {
        let cipher = Aes256Gcm::new_from_slice(&self.key)
            .map_err(|e| anyhow::anyhow!("Cipher init failed: {e}"))?;
        let mut nonce_bytes = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ciphertext = cipher
            .encrypt(nonce, plaintext.as_bytes())
            .map_err(|e| anyhow::anyhow!("Encrypt failed: {e}"))?;

        let mut out = Vec::with_capacity(12 + ciphertext.len());
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ciphertext);
        Ok(out)
    }

    pub fn decrypt(&self, blob: &[u8]) -> Result<String> {
        if blob.len() < 12 {
            anyhow::bail!("Encrypted secret blob too short");
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key)
            .map_err(|e| anyhow::anyhow!("Cipher init failed: {e}"))?;
        let nonce = Nonce::from_slice(&blob[..12]);
        let plaintext = cipher
            .decrypt(nonce, &blob[12..])
            .map_err(|e| anyhow::anyhow!("Decrypt failed: {e}"))?;
        String::from_utf8(plaintext).context("Decrypted secret is not valid UTF-8")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::hosts::HostStore;

    fn test_data_dir(label: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("hopslate-vault-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn vault_encrypt_decrypt_roundtrip() {
        let dir =
            std::env::temp_dir().join(format!("nexusterm_vault_test_{}", uuid::Uuid::new_v4()));
        let vault = VaultCrypto::load_or_create(&dir).unwrap();
        let secret = "s3cr3t-ssh-p@ssphrase!";
        let encrypted = vault.encrypt(secret).unwrap();
        assert_ne!(encrypted, secret.as_bytes());
        let decrypted = vault.decrypt(&encrypted).unwrap();
        assert_eq!(decrypted, secret);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_refuses_silent_rekey_when_secrets_exist() {
        let dir =
            std::env::temp_dir().join(format!("nexusterm_rekey_test_{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&dir).unwrap();
        store
            .save_host(crate::models::SaveHostPayload {
                id: None,
                label: "Test".to_string(),
                group: "Default".to_string(),
                folder_id: None,
                protocol: crate::models::HostProtocol::Ssh,
                host: "127.0.0.1".to_string(),
                port: 22,
                username: "root".to_string(),
                auth_type: crate::models::AuthType::Password,
                password: Some("secret".to_string()),
                clear_password: None,
                private_key_path: None,
                passphrase: None,
                clear_passphrase: None,
                ftps_implicit: Some(false),
                default_remote_dir: None,
                proxy_jump: None,
                color_tag: "#38bdf8".to_string(),
            })
            .unwrap();
        drop(store);

        // Simulate missing vault.key while hosts.db has encrypted password
        std::fs::remove_file(dir.join("vault.key")).unwrap();
        let err = VaultCrypto::load_or_create(&dir).err().unwrap();
        assert_eq!(err.downcast_ref(), Some(&VaultStartupError::MissingKey));
        assert!(!dir.join("vault.key").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn vault_does_not_create_a_key_for_corrupt_or_unrecognized_databases() {
        let corrupt = test_data_dir("corrupt");
        let db_path = corrupt.join("hosts.db");
        let bytes = b"not a SQLite database";
        fs::write(&db_path, bytes).unwrap();
        let error = VaultCrypto::load_or_create(&corrupt).err().unwrap();
        assert!(error.downcast_ref::<VaultStartupError>().is_none());
        assert_eq!(fs::read(db_path).unwrap(), bytes);
        assert!(!corrupt.join("vault.key").exists());

        let unrelated = test_data_dir("unrelated");
        let db_path = unrelated.join("hosts.db");
        Connection::open(&db_path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE hosts (encrypted_password BLOB, encrypted_passphrase BLOB)",
            )
            .unwrap();
        let before = fs::read(&db_path).unwrap();
        assert!(HostStore::open(&unrelated).is_err());
        assert_eq!(fs::read(db_path).unwrap(), before);
        assert!(!unrelated.join("vault.key").exists());

        fs::remove_dir_all(corrupt).unwrap();
        fs::remove_dir_all(unrelated).unwrap();
    }

    #[test]
    fn vault_allows_key_creation_for_an_empty_or_credential_free_database() {
        let empty = test_data_dir("empty");
        let db = Connection::open(empty.join("hosts.db")).unwrap();
        db.execute_batch("PRAGMA user_version = 0").unwrap();
        drop(db);
        let store = HostStore::open(&empty).unwrap();
        assert!(store.list_hosts().unwrap().is_empty());

        let dir = test_data_dir("no-credentials");
        let store_without_credentials = HostStore::open(&dir).unwrap();
        let folder = store_without_credentials
            .create_folder("Test folder".to_owned(), None)
            .unwrap();
        drop(store_without_credentials);
        fs::remove_file(dir.join("vault.key")).unwrap();
        let reopened = HostStore::open(&dir).unwrap();
        assert_eq!(reopened.list_folders().unwrap()[0].id, folder.id);
        assert_eq!(fs::metadata(dir.join("vault.key")).unwrap().len(), 32);

        drop(store);
        drop(reopened);
        fs::remove_dir_all(empty).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn vault_does_not_create_a_key_while_the_database_is_locked() {
        let dir = test_data_dir("locked");
        drop(HostStore::open(&dir).unwrap());
        let db = Connection::open(dir.join("hosts.db")).unwrap();
        db.execute_batch("BEGIN EXCLUSIVE").unwrap();
        fs::remove_file(dir.join("vault.key")).unwrap();

        assert!(VaultCrypto::load_or_create(&dir).is_err());
        assert!(!dir.join("vault.key").exists());
        db.execute_batch("ROLLBACK").unwrap();
        drop(db);
        assert!(HostStore::open(&dir).is_ok());

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn malformed_vault_key_is_reported_and_left_in_place() {
        let dir = test_data_dir("invalid-key");
        let key = dir.join("vault.key");
        fs::write(&key, b"truncated").unwrap();
        let error = HostStore::open(&dir).err().unwrap();
        assert_eq!(error.downcast_ref(), Some(&VaultStartupError::MalformedKey));
        assert_eq!(fs::read(key).unwrap(), b"truncated");
        assert!(!dir.join("hosts.db").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
