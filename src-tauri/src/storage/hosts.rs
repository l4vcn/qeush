use crate::models::{
    AuthType, FolderEntry, HostEntry, HostProtocol, ResolvedConnectConfig, SaveHostPayload,
    MAX_SSH_JUMPS,
};
use crate::ssh_preferences::SshPreferences;
use crate::storage::ssh_config::{default_ssh_user, normalize_proxy_jump, parse_jump_route};
use crate::storage::vault::VaultCrypto;
use anyhow::{ensure, Context, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::Mutex;
use uuid::Uuid;

// These columns are present before the supported folder and jump migrations.
const BASE_HOST_COLUMNS: &[&str] = &[
    "id",
    "label",
    "group_name",
    "protocol",
    "host",
    "port",
    "username",
    "auth_type",
    "encrypted_password",
    "private_key_path",
    "encrypted_passphrase",
    "ftps_implicit",
    "default_remote_dir",
    "color_tag",
    "last_connected_at",
    "created_at",
    "updated_at",
];

pub(super) fn read_host_columns(conn: &Connection) -> Result<Option<HashSet<String>>> {
    let kind: Option<String> = conn
        .query_row(
            "SELECT type FROM pragma_table_list('hosts') WHERE schema = 'main'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let Some(kind) = kind else {
        return Ok(None);
    };
    ensure!(kind == "table", "Unsupported hosts.db schema");

    let mut statement = conn.prepare("PRAGMA table_info(hosts)")?;
    let names = statement.query_map([], |row| row.get::<_, String>(1))?;
    let columns = names.collect::<rusqlite::Result<HashSet<_>>>()?;
    ensure!(
        BASE_HOST_COLUMNS.iter().all(|name| columns.contains(*name)),
        "Unsupported hosts.db schema"
    );
    Ok(Some(columns))
}

pub struct HostStore {
    conn: Mutex<Connection>,
    vault: VaultCrypto,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum FileProfileStatus {
    Ready,
    Existing,
    Conflict,
}

pub(crate) fn plan_file_profiles(
    candidates: &[SaveHostPayload],
    current: &[HostEntry],
) -> Vec<FileProfileStatus> {
    let mut existing: HashMap<String, Vec<&HostEntry>> = HashMap::new();
    for host in current
        .iter()
        .filter(|host| host.protocol == HostProtocol::Ssh)
    {
        existing
            .entry(host.label.to_ascii_lowercase())
            .or_default()
            .push(host);
    }
    let matching = |candidate: &SaveHostPayload,
                    host: &String,
                    port: u16,
                    user: &String,
                    jump: &Option<String>| {
        candidate.host.eq_ignore_ascii_case(host)
            && candidate.port == port
            && candidate.username == *user
            && candidate.proxy_jump == *jump
    };
    let mut seen: HashMap<String, &SaveHostPayload> = HashMap::new();
    let mut blocked: HashSet<_> = existing
        .iter()
        .filter(|(_, matches)| matches.len() > 1)
        .map(|(alias, _)| alias.clone())
        .collect();
    let mut dependents: HashMap<String, Vec<String>> = HashMap::new();
    let mut statuses = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let alias = candidate.label.to_ascii_lowercase();
        let mut status = FileProfileStatus::Ready;
        if let Some(hosts) = existing.get(&alias) {
            if matches!(hosts.as_slice(), [host] if matching(candidate, &host.host, host.port, &host.username, &host.proxy_jump))
            {
                status = FileProfileStatus::Existing;
            } else {
                blocked.insert(alias.clone());
            }
        }
        if let Some(first) = seen.get(&alias) {
            if matching(
                candidate,
                &first.host,
                first.port,
                &first.username,
                &first.proxy_jump,
            ) {
                status = FileProfileStatus::Existing;
            } else {
                blocked.insert(alias.clone());
            }
        } else {
            seen.insert(alias.clone(), candidate);
        }
        if let Some(route) = &candidate.proxy_jump {
            match parse_jump_route(route) {
                Ok(hops) => {
                    for hop in hops {
                        dependents
                            .entry(hop.host.to_ascii_lowercase())
                            .or_default()
                            .push(alias.clone());
                    }
                }
                Err(_) => {
                    blocked.insert(alias.clone());
                }
            }
        }
        statuses.push((alias, status));
    }
    let mut queue: VecDeque<_> = blocked.iter().cloned().collect();
    while let Some(alias) = queue.pop_front() {
        if let Some(routes) = dependents.remove(&alias) {
            for dependent in routes {
                if blocked.insert(dependent.clone()) {
                    queue.push_back(dependent);
                }
            }
        }
    }
    statuses
        .into_iter()
        .map(|(alias, status)| {
            if blocked.contains(&alias) {
                FileProfileStatus::Conflict
            } else {
                status
            }
        })
        .collect()
}

impl HostStore {
    pub fn open(app_data_dir: &Path) -> Result<Self> {
        let vault = VaultCrypto::load_or_create(app_data_dir)?;
        let db_path = app_data_dir.join("hosts.db");
        let mut conn = Connection::open(&db_path).context("Failed to open hosts.db")?;

        let migration = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        migration
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS folders (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                parent_id TEXT,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS trusted_host_keys (
                host_port TEXT PRIMARY KEY,
                algorithm TEXT NOT NULL,
                fingerprint TEXT NOT NULL,
                trusted_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS ssh_preferences (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                keepalive_seconds INTEGER NOT NULL,
                connect_timeout_seconds INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS hosts (
                id TEXT PRIMARY KEY,
                label TEXT NOT NULL,
                group_name TEXT NOT NULL DEFAULT 'Default',
                folder_id TEXT,
                protocol TEXT NOT NULL DEFAULT 'ssh',
                host TEXT NOT NULL,
                port INTEGER NOT NULL DEFAULT 22,
                username TEXT NOT NULL DEFAULT 'root',
                auth_type TEXT NOT NULL DEFAULT 'password',
                encrypted_password BLOB,
                private_key_path TEXT,
                encrypted_passphrase BLOB,
                ftps_implicit INTEGER NOT NULL DEFAULT 0,
                default_remote_dir TEXT,
                proxy_jump TEXT,
                color_tag TEXT NOT NULL DEFAULT '#38bdf8',
                last_connected_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );",
            )
            .context("Failed to initialize hosts schema")?;

        let columns = read_host_columns(&migration)?.context("Missing hosts table")?;
        if !columns.contains("folder_id") {
            migration.execute("ALTER TABLE hosts ADD COLUMN folder_id TEXT", [])?;
        }
        if !columns.contains("proxy_jump") {
            migration.execute("ALTER TABLE hosts ADD COLUMN proxy_jump TEXT", [])?;
        }
        migration.commit()?;

        Ok(Self {
            conn: Mutex::new(conn),
            vault,
        })
    }

    pub fn ssh_preferences(&self) -> Result<SshPreferences> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        let preferences = conn
            .query_row(
                "SELECT keepalive_seconds, connect_timeout_seconds FROM ssh_preferences WHERE id = 1",
                [],
                |row| {
                    Ok(SshPreferences {
                        keepalive_seconds: row.get(0)?,
                        connect_timeout_seconds: row.get(1)?,
                    })
                },
            )
            .optional()
            .context("Failed to read SSH preferences")?;
        Ok(preferences
            .and_then(|preferences| preferences.validate().ok())
            .unwrap_or_default())
    }

    pub fn save_ssh_preferences(&self, preferences: SshPreferences) -> Result<SshPreferences> {
        let preferences = preferences.validate()?;
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        conn.execute(
            "INSERT INTO ssh_preferences (id, keepalive_seconds, connect_timeout_seconds)
             VALUES (1, ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET
               keepalive_seconds = excluded.keepalive_seconds,
               connect_timeout_seconds = excluded.connect_timeout_seconds",
            params![
                preferences.keepalive_seconds,
                preferences.connect_timeout_seconds
            ],
        )
        .context("Failed to save SSH preferences")?;
        Ok(preferences)
    }

    pub fn list_folders(&self) -> Result<Vec<FolderEntry>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        let mut stmt = conn.prepare(
            "SELECT id, name, parent_id
             FROM folders
             ORDER BY sort_order ASC, name ASC",
        )?;

        let rows = stmt.query_map([], |row| {
            Ok(FolderEntry {
                id: row.get(0)?,
                name: row.get(1)?,
                parent_id: row.get(2)?,
            })
        })?;

        let mut list = Vec::new();
        for item in rows {
            list.push(item?);
        }
        Ok(list)
    }

    pub fn create_folder(&self, name: String, parent_id: Option<String>) -> Result<FolderEntry> {
        let trimmed = name.trim().to_string();
        if trimmed.is_empty() {
            anyhow::bail!("Folder name cannot be empty");
        }
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().to_rfc3339();
        let parent = parent_id.filter(|s| !s.trim().is_empty());

        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        conn.execute(
            "INSERT INTO folders (id, name, parent_id, sort_order, created_at)
             VALUES (?1, ?2, ?3, 0, ?4)",
            params![&id, &trimmed, &parent, &now],
        )?;

        Ok(FolderEntry {
            id,
            name: trimmed,
            parent_id: parent,
        })
    }

    pub fn rename_folder(&self, id: &str, new_name: String) -> Result<()> {
        let trimmed = new_name.trim().to_string();
        if trimmed.is_empty() {
            anyhow::bail!("Folder name cannot be empty");
        }
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        conn.execute(
            "UPDATE folders SET name = ?1 WHERE id = ?2",
            params![&trimmed, id],
        )?;
        conn.execute(
            "UPDATE hosts SET group_name = ?1 WHERE folder_id = ?2",
            params![&trimmed, id],
        )?;
        Ok(())
    }

    pub fn delete_folder(&self, id: &str) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        let parent_id: Option<String> = conn
            .query_row(
                "SELECT parent_id FROM folders WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .ok()
            .flatten();

        // Re-parent child folders so nothing gets orphaned
        conn.execute(
            "UPDATE folders SET parent_id = ?1 WHERE parent_id = ?2",
            params![&parent_id, id],
        )?;
        // Move hosts inside deleted folder back to root (Default) rather than losing them
        conn.execute(
            "UPDATE hosts SET folder_id = ?1, group_name = 'Default' WHERE folder_id = ?2",
            params![&parent_id, id],
        )?;
        conn.execute("DELETE FROM folders WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn move_host_to_folder(&self, host_id: &str, folder_id: Option<String>) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        let target_folder = folder_id.filter(|s| !s.trim().is_empty());
        let group_name = if let Some(ref fid) = target_folder {
            conn.query_row(
                "SELECT name FROM folders WHERE id = ?1",
                params![fid],
                |row| row.get::<_, String>(0),
            )
            .unwrap_or_else(|_| "Default".to_string())
        } else {
            "Default".to_string()
        };

        conn.execute(
            "UPDATE hosts SET folder_id = ?1, group_name = ?2 WHERE id = ?3",
            params![&target_folder, &group_name, host_id],
        )?;
        Ok(())
    }

    pub fn list_hosts(&self) -> Result<Vec<HostEntry>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        Self::list_hosts_from(&conn)
    }

    fn list_hosts_from(conn: &Connection) -> Result<Vec<HostEntry>> {
        let mut stmt = conn.prepare(
            "SELECT id, label, group_name, folder_id, protocol, host, port, username, auth_type,
                    encrypted_password IS NOT NULL, private_key_path,
                    encrypted_passphrase IS NOT NULL, ftps_implicit, default_remote_dir,
                    color_tag, last_connected_at, proxy_jump
             FROM hosts
             ORDER BY group_name ASC, label ASC",
        )?;

        let rows = stmt.query_map([], |row| {
            let protocol_str: String = row.get(4)?;
            let auth_str: String = row.get(8)?;
            let port_i64: i64 = row.get(6)?;
            let implicit_i64: i64 = row.get(12)?;
            Ok(HostEntry {
                id: row.get(0)?,
                label: row.get(1)?,
                group: row.get(2)?,
                folder_id: row.get(3)?,
                protocol: HostProtocol::from_str(&protocol_str),
                host: row.get(5)?,
                port: port_i64 as u16,
                username: row.get(7)?,
                auth_type: AuthType::from_str(&auth_str),
                has_password: row.get(9)?,
                private_key_path: row.get(10)?,
                has_passphrase: row.get(11)?,
                ftps_implicit: implicit_i64 != 0,
                default_remote_dir: row.get(13)?,
                color_tag: row.get(14)?,
                last_connected_at: row.get(15)?,
                proxy_jump: row.get(16)?,
            })
        })?;

        let mut list = Vec::new();
        for item in rows {
            list.push(item?);
        }
        Ok(list)
    }

    pub fn save_host(&self, payload: SaveHostPayload) -> Result<HostEntry> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        self.save_host_to(&conn, payload)
    }

    fn save_host_to(&self, conn: &Connection, payload: SaveHostPayload) -> Result<HostEntry> {
        let now = Utc::now().to_rfc3339();
        let id = payload
            .id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let (prev_pwd, prev_passphrase, last_connected, created_at, previous_jump) = conn
            .query_row(
                "SELECT encrypted_password, encrypted_passphrase, last_connected_at, created_at, proxy_jump FROM hosts WHERE id = ?1",
                params![&id],
                |row| {
                    Ok((
                        row.get::<_, Option<Vec<u8>>>(0)?,
                        row.get::<_, Option<Vec<u8>>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .optional()?
            .unwrap_or((None, None, None, None, None));

        let enc_password = if payload.clear_password.unwrap_or(false) {
            None
        } else if let Some(pwd) = payload
            .password
            .as_ref()
            .filter(|_| payload.auth_type != AuthType::Interactive)
        {
            if pwd.is_empty() {
                prev_pwd
            } else {
                Some(self.vault.encrypt(pwd)?)
            }
        } else {
            prev_pwd
        };

        let enc_passphrase = if payload.clear_passphrase.unwrap_or(false) {
            None
        } else if let Some(pp) = payload
            .passphrase
            .as_ref()
            .filter(|_| payload.auth_type != AuthType::Interactive)
        {
            if pp.is_empty() {
                prev_passphrase
            } else {
                Some(self.vault.encrypt(pp)?)
            }
        } else {
            prev_passphrase
        };

        let folder_id = payload.folder_id.clone().filter(|s| !s.trim().is_empty());
        let group_name = if let Some(ref fid) = folder_id {
            conn.query_row(
                "SELECT name FROM folders WHERE id = ?1",
                params![fid],
                |row| row.get::<_, String>(0),
            )
            .unwrap_or_else(|_| {
                if payload.group.trim().is_empty() {
                    "Default".to_string()
                } else {
                    payload.group.trim().to_string()
                }
            })
        } else if payload.group.trim().is_empty() {
            "Default".to_string()
        } else {
            payload.group.trim().to_string()
        };

        let label = if payload.label.trim().is_empty() {
            payload.host.trim().to_string()
        } else {
            payload.label.trim().to_string()
        };

        let private_key_path = payload
            .private_key_path
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let default_remote_dir = payload
            .default_remote_dir
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        let ftps_implicit = payload.ftps_implicit.unwrap_or(false);
        let proxy_jump = if payload.protocol == HostProtocol::Ssh {
            normalize_proxy_jump(payload.proxy_jump.or(previous_jump))?
        } else {
            None
        };

        conn.execute(
            "INSERT INTO hosts (
                id, label, group_name, folder_id, protocol, host, port, username, auth_type,
                encrypted_password, private_key_path, encrypted_passphrase,
                ftps_implicit, default_remote_dir, color_tag, last_connected_at,
                created_at, updated_at, proxy_jump
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
             ON CONFLICT(id) DO UPDATE SET
                label = excluded.label,
                group_name = excluded.group_name,
                folder_id = excluded.folder_id,
                protocol = excluded.protocol,
                host = excluded.host,
                port = excluded.port,
                username = excluded.username,
                auth_type = excluded.auth_type,
                encrypted_password = excluded.encrypted_password,
                private_key_path = excluded.private_key_path,
                encrypted_passphrase = excluded.encrypted_passphrase,
                ftps_implicit = excluded.ftps_implicit,
                default_remote_dir = excluded.default_remote_dir,
                proxy_jump = excluded.proxy_jump,
                color_tag = excluded.color_tag,
                updated_at = excluded.updated_at",
            params![
                &id,
                &label,
                &group_name,
                &folder_id,
                payload.protocol.as_str(),
                payload.host.trim(),
                payload.port as i64,
                payload.username.trim(),
                payload.auth_type.as_str(),
                &enc_password,
                &private_key_path,
                &enc_passphrase,
                if ftps_implicit { 1i64 } else { 0i64 },
                &default_remote_dir,
                &payload.color_tag,
                &last_connected,
                created_at.as_deref().unwrap_or(&now),
                &now,
                &proxy_jump
            ],
        )?;

        Ok(HostEntry {
            id,
            label,
            group: group_name,
            folder_id,
            protocol: payload.protocol,
            host: payload.host.trim().to_string(),
            port: payload.port,
            username: payload.username.trim().to_string(),
            auth_type: payload.auth_type,
            has_password: enc_password.is_some(),
            private_key_path,
            has_passphrase: enc_passphrase.is_some(),
            ftps_implicit,
            default_remote_dir,
            proxy_jump,
            color_tag: payload.color_tag,
            last_connected_at: last_connected,
        })
    }

    pub fn delete_host(&self, id: &str) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        conn.execute("DELETE FROM hosts WHERE id = ?1", params![id])?;
        Ok(())
    }

    pub fn duplicate_host(&self, id: &str) -> Result<HostEntry> {
        let now = Utc::now().to_rfc3339();
        let new_id = Uuid::new_v4().to_string();
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;

        let row_data = conn.query_row(
            "SELECT label, group_name, folder_id, protocol, host, port, username, auth_type,
                    encrypted_password, private_key_path, encrypted_passphrase,
                    ftps_implicit, default_remote_dir, color_tag, proxy_jump
             FROM hosts WHERE id = ?1",
            params![id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, Option<Vec<u8>>>(8)?,
                    row.get::<_, Option<String>>(9)?,
                    row.get::<_, Option<Vec<u8>>>(10)?,
                    row.get::<_, i64>(11)?,
                    row.get::<_, Option<String>>(12)?,
                    row.get::<_, String>(13)?,
                    row.get::<_, Option<String>>(14)?,
                ))
            },
        )?;

        let (
            orig_label,
            group_name,
            folder_id,
            proto_str,
            host,
            port_i64,
            username,
            auth_str,
            enc_pwd,
            private_key_path,
            enc_pass,
            ftps_imp,
            default_remote_dir,
            color_tag,
            proxy_jump,
        ) = row_data;

        let new_label = format!("{orig_label} (Copy)");

        conn.execute(
            "INSERT INTO hosts (
                id, label, group_name, folder_id, protocol, host, port, username, auth_type,
                encrypted_password, private_key_path, encrypted_passphrase,
                ftps_implicit, default_remote_dir, color_tag, last_connected_at,
                created_at, updated_at, proxy_jump
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, NULL, ?16, ?17, ?18)",
            params![
                &new_id,
                &new_label,
                &group_name,
                &folder_id,
                &proto_str,
                &host,
                port_i64,
                &username,
                &auth_str,
                &enc_pwd,
                &private_key_path,
                &enc_pass,
                ftps_imp,
                &default_remote_dir,
                &color_tag,
                &now,
                &now,
                &proxy_jump,
            ],
        )?;

        Ok(HostEntry {
            id: new_id,
            label: new_label,
            group: group_name,
            folder_id,
            protocol: HostProtocol::from_str(&proto_str),
            host,
            port: port_i64 as u16,
            username,
            auth_type: AuthType::from_str(&auth_str),
            has_password: enc_pwd.is_some(),
            private_key_path,
            has_passphrase: enc_pass.is_some(),
            ftps_implicit: ftps_imp != 0,
            default_remote_dir,
            proxy_jump,
            color_tag,
            last_connected_at: None,
        })
    }

    pub fn check_host_key(&self, host_port: &str) -> Result<Option<String>> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        Ok(trusted_fingerprint(&conn, host_port)?)
    }

    pub fn trust_host_key(
        &self,
        host_port: &str,
        algorithm: &str,
        fingerprint: &str,
    ) -> Result<()> {
        let now = Utc::now().to_rfc3339();
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        // Lock concurrent writers before reading the pin so enrollment is atomic across app instances.
        let transaction = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(previous) = trusted_fingerprint(&transaction, host_port)? {
            anyhow::ensure!(
                previous == fingerprint,
                "Host key already pinned for {host_port} ({previous}). Reset the trusted key explicitly before replacing it."
            );
        } else {
            transaction.execute(
                "INSERT INTO trusted_host_keys (host_port, algorithm, fingerprint, trusted_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![host_port, algorithm, fingerprint, now],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn remove_trusted_host_key(&self, host_port: &str) -> Result<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        conn.execute(
            "DELETE FROM trusted_host_keys WHERE host_port = ?1",
            params![host_port],
        )?;
        Ok(())
    }

    pub fn touch_last_connected(&self, id: &str) -> Result<()> {
        let now = Utc::now().to_rfc3339();
        let conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        conn.execute(
            "UPDATE hosts SET last_connected_at = ?1 WHERE id = ?2",
            params![now, id],
        )?;
        Ok(())
    }

    pub fn resolve_connect_config(&self, id: &str) -> Result<ResolvedConnectConfig> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        let snapshot = conn.transaction()?;
        let (mut config, proxy_jump) = self.read_connect_config(&snapshot, id)?;
        if let Some(route) = proxy_jump.filter(|_| config.protocol == HostProtocol::Ssh) {
            let mut visited = HashSet::from([(config.host.to_ascii_lowercase(), config.port)]);
            self.append_jump_hosts(&snapshot, &route, &mut config.jump_hosts, &mut visited)?;
        }
        snapshot.commit()?;
        Ok(config)
    }

    fn read_connect_config(
        &self,
        conn: &Connection,
        id: &str,
    ) -> Result<(ResolvedConnectConfig, Option<String>)> {
        let row = conn
            .query_row(
                "SELECT protocol, host, port, username, auth_type,
                        encrypted_password, private_key_path, encrypted_passphrase,
                        ftps_implicit, default_remote_dir, proxy_jump
                 FROM hosts WHERE id = ?1",
                params![id],
                |row| {
                    let protocol_str: String = row.get(0)?;
                    let host: String = row.get(1)?;
                    let port: i64 = row.get(2)?;
                    let username: String = row.get(3)?;
                    let auth_str: String = row.get(4)?;
                    let enc_pwd: Option<Vec<u8>> = row.get(5)?;
                    let private_key_path: Option<String> = row.get(6)?;
                    let enc_pp: Option<Vec<u8>> = row.get(7)?;
                    let ftps_implicit: i64 = row.get(8)?;
                    let default_remote_dir: Option<String> = row.get(9)?;
                    let proxy_jump: Option<String> = row.get(10)?;
                    Ok((
                        protocol_str,
                        host,
                        port,
                        username,
                        auth_str,
                        enc_pwd,
                        private_key_path,
                        enc_pp,
                        ftps_implicit,
                        default_remote_dir,
                        proxy_jump,
                    ))
                },
            )
            .context("Host not found")?;

        let auth_type = AuthType::from_str(&row.4);
        let decrypt = |value: Option<Vec<u8>>| {
            value
                .filter(|_| auth_type != AuthType::Interactive)
                .map(|blob| self.vault.decrypt(&blob))
                .transpose()
        };

        Ok((
            ResolvedConnectConfig {
                protocol: HostProtocol::from_str(&row.0),
                host: row.1,
                port: row.2 as u16,
                username: row.3,
                auth_type,
                password: decrypt(row.5)?,
                private_key_path: row.6,
                passphrase: decrypt(row.7)?,
                ftps_implicit: row.8 != 0,
                default_remote_dir: row.9,
                jump_hosts: Vec::new(),
            },
            row.10,
        ))
    }

    fn append_jump_hosts(
        &self,
        conn: &Connection,
        route: &str,
        hops: &mut Vec<ResolvedConnectConfig>,
        visited: &mut HashSet<(String, u16)>,
    ) -> Result<()> {
        for target in parse_jump_route(route)? {
            let ids = {
                let mut stmt = conn.prepare_cached(
                    "SELECT id FROM hosts WHERE protocol = 'ssh' AND label = ?1 COLLATE NOCASE LIMIT 2",
                )?;
                let rows = stmt.query_map([target.host], |row| row.get::<_, String>(0))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            anyhow::ensure!(ids.len() < 2, "Ambiguous SSH jump alias {}", target.host);

            let (mut hop, nested_route) = if let Some(id) = ids.first() {
                self.read_connect_config(conn, id)?
            } else {
                (
                    ResolvedConnectConfig {
                        protocol: HostProtocol::Ssh,
                        host: target.host.to_string(),
                        port: 22,
                        username: default_ssh_user(),
                        auth_type: AuthType::Agent,
                        password: None,
                        private_key_path: None,
                        passphrase: None,
                        ftps_implicit: false,
                        default_remote_dir: None,
                        jump_hosts: Vec::new(),
                    },
                    None,
                )
            };

            let port = target.port.unwrap_or(hop.port);
            let username = target.username.unwrap_or(&hop.username);
            if port != hop.port || username != hop.username {
                // A qualified alias can change the identity or verification endpoint.
                hop.auth_type = AuthType::Agent;
                hop.password = None;
                hop.private_key_path = None;
                hop.passphrase = None;
            }
            hop.port = port;
            hop.username = username.to_string();

            anyhow::ensure!(
                visited.len() <= MAX_SSH_JUMPS,
                "SSH route exceeds {MAX_SSH_JUMPS} jump hosts"
            );
            anyhow::ensure!(
                visited.insert((hop.host.to_ascii_lowercase(), hop.port)),
                "Repeated SSH endpoint {}:{} in jump route",
                hop.host,
                hop.port
            );
            // A preceding explicit hop determines how subsequent aliases are reached.
            if let Some(nested) = nested_route.filter(|_| hops.is_empty()) {
                self.append_jump_hosts(conn, &nested, hops, visited)?;
            }
            hops.push(hop);
        }
        Ok(())
    }

    pub(crate) fn import_file_profiles(
        &self,
        candidates: Vec<SaveHostPayload>,
        previewed: &[FileProfileStatus],
    ) -> Result<usize> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let statuses = plan_file_profiles(&candidates, &Self::list_hosts_from(&tx)?);
        anyhow::ensure!(
            statuses == previewed,
            "Saved hosts changed. Preview the files again before importing."
        );
        let mut imported = 0;
        for (candidate, status) in candidates.into_iter().zip(statuses) {
            if status == FileProfileStatus::Ready {
                self.save_host_to(&tx, candidate)?;
                imported += 1;
            }
        }
        tx.commit()?;
        Ok(imported)
    }

    pub fn import_ssh_profiles(&self, candidates: Vec<SaveHostPayload>) -> Result<Vec<HostEntry>> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("DB mutex poisoned"))?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut existing = Self::list_hosts_from(&tx)?;
        let mut imported = Vec::new();
        for item in candidates {
            let duplicate = existing.iter_mut().find(|profile| {
                profile.protocol == HostProtocol::Ssh
                    && profile.label.eq_ignore_ascii_case(&item.label)
                    && profile.host.eq_ignore_ascii_case(&item.host)
                    && profile.username == item.username
                    && profile.port == item.port
            });
            if let Some(profile) = duplicate {
                // Add the route to an older imported profile while preserving its credentials.
                if profile.group == "SSH Config"
                    && profile.proxy_jump.is_none()
                    && item.proxy_jump.is_some()
                {
                    tx.execute(
                        "UPDATE hosts SET proxy_jump = ?1, updated_at = ?2 WHERE id = ?3",
                        params![&item.proxy_jump, Utc::now().to_rfc3339(), &profile.id],
                    )?;
                    profile.proxy_jump = item.proxy_jump;
                    imported.push(profile.clone());
                }
            } else {
                let stored = self.save_host_to(&tx, item)?;
                existing.push(stored.clone());
                imported.push(stored);
            }
        }
        tx.commit()?;
        Ok(imported)
    }
}

fn trusted_fingerprint(conn: &Connection, host_port: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row(
        "SELECT fingerprint FROM trusted_host_keys WHERE host_port = ?1",
        params![host_port],
        |row| row.get(0),
    )
    .optional()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_unsupported_schema_without_committing_new_tables() {
        let dir = std::env::temp_dir().join(format!("hopslate-schema-{}", Uuid::new_v4()));
        VaultCrypto::load_or_create(&dir).unwrap();
        let db_path = dir.join("hosts.db");
        let db = Connection::open(&db_path).unwrap();
        db.execute_batch("CREATE TABLE hosts (id TEXT PRIMARY KEY)")
            .unwrap();
        drop(db);
        let before = std::fs::read(&db_path).unwrap();

        assert!(HostStore::open(&dir).is_err());
        assert_eq!(std::fs::read(db_path).unwrap(), before);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reopens_restored_database_with_original_vault_and_user_settings() {
        use crate::storage::vault::VaultStartupError;
        use std::fs;

        let dir = std::env::temp_dir().join(format!("hopslate-reopen-{}", Uuid::new_v4()));
        let store = HostStore::open(&dir).unwrap();
        let folder = store
            .create_folder("Example servers".to_owned(), None)
            .unwrap();
        let host = store
            .save_host(SaveHostPayload {
                id: None,
                label: "example-vps".to_owned(),
                group: folder.name.clone(),
                folder_id: Some(folder.id.clone()),
                protocol: HostProtocol::Ssh,
                host: "host.example.test".to_owned(),
                port: 2222,
                username: "example".to_owned(),
                auth_type: AuthType::Password,
                password: Some("synthetic credential for upgrade test".to_owned()),
                clear_password: None,
                private_key_path: None,
                passphrase: None,
                clear_passphrase: None,
                ftps_implicit: None,
                default_remote_dir: Some("/home/example".to_owned()),
                proxy_jump: Some("example@gateway.example.test:2223".to_owned()),
                color_tag: "#38bdf8".to_owned(),
            })
            .unwrap();
        let fingerprint = "SHA256:test-fingerprint";
        store
            .trust_host_key("host.example.test:2222", "ssh-ed25519", fingerprint)
            .unwrap();
        let preferences = SshPreferences {
            keepalive_seconds: 30,
            connect_timeout_seconds: 60,
        };
        store.save_ssh_preferences(preferences).unwrap();
        drop(store);

        let key = dir.join("vault.key");
        let backup = dir.join("vault.key.test-backup");
        fs::rename(&key, &backup).unwrap();
        let error = HostStore::open(&dir).err().unwrap();
        assert_eq!(error.downcast_ref(), Some(&VaultStartupError::MissingKey));
        assert!(!key.exists());
        fs::rename(backup, key).unwrap();

        let recovered = HostStore::open(&dir).unwrap();
        let hosts = recovered.list_hosts().unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].id, host.id);
        assert_eq!(hosts[0].folder_id, Some(folder.id));
        assert_eq!(
            hosts[0].proxy_jump.as_deref(),
            Some("example@gateway.example.test:2223")
        );
        assert_eq!(
            recovered
                .check_host_key("host.example.test:2222")
                .unwrap()
                .as_deref(),
            Some(fingerprint)
        );
        assert_eq!(recovered.ssh_preferences().unwrap(), preferences);
        let configuration = recovered.resolve_connect_config(&host.id).unwrap();
        assert_eq!(
            configuration.password.as_deref(),
            Some("synthetic credential for upgrade test")
        );
        assert_eq!(
            configuration.default_remote_dir.as_deref(),
            Some("/home/example")
        );
        assert_eq!(configuration.jump_hosts[0].host, "gateway.example.test");
        drop(recovered);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ssh_preferences_persist_without_accepting_unsupported_intervals() {
        let dir = std::env::temp_dir().join(format!("hopslate-ssh-preferences-{}", Uuid::new_v4()));
        let store = HostStore::open(&dir).unwrap();
        assert_eq!(store.ssh_preferences().unwrap(), SshPreferences::default());

        let preferences = SshPreferences {
            keepalive_seconds: 60,
            connect_timeout_seconds: 30,
        };
        assert_eq!(
            store.save_ssh_preferences(preferences).unwrap(),
            preferences
        );
        let updated = SshPreferences {
            keepalive_seconds: 10,
            ..preferences
        };
        assert_eq!(store.save_ssh_preferences(updated).unwrap(), updated);
        assert!(store
            .save_ssh_preferences(SshPreferences {
                connect_timeout_seconds: 0,
                ..updated
            })
            .is_err());
        drop(store);

        let reopened = HostStore::open(&dir).unwrap();
        assert_eq!(reopened.ssh_preferences().unwrap(), updated);
        drop(reopened);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn host_store_crud_and_secret_resolution() {
        let dir =
            std::env::temp_dir().join(format!("nexusterm_host_test_{}", uuid::Uuid::new_v4()));
        let store = HostStore::open(&dir).unwrap();

        let folder = store.create_folder("Production".to_string(), None).unwrap();
        assert_eq!(store.list_folders().unwrap().len(), 1);

        let saved = store
            .save_host(SaveHostPayload {
                id: None,
                label: "Prod Box".to_string(),
                group: "Production".to_string(),
                folder_id: Some(folder.id.clone()),
                protocol: HostProtocol::Ssh,
                host: "10.0.0.5".to_string(),
                port: 2222,
                username: "deploy".to_string(),
                auth_type: AuthType::Password,
                password: Some("my-pwd-123".to_string()),
                clear_password: None,
                private_key_path: None,
                passphrase: None,
                clear_passphrase: None,
                ftps_implicit: Some(false),
                default_remote_dir: Some("/var/www".to_string()),
                proxy_jump: None,
                color_tag: "#38bdf8".to_string(),
            })
            .unwrap();

        assert!(saved.has_password);
        assert_eq!(saved.folder_id.as_deref(), Some(folder.id.as_str()));

        store
            .rename_folder(&folder.id, "Prod-EU".to_string())
            .unwrap();
        let list = store.list_hosts().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].group, "Prod-EU");

        let resolved = store.resolve_connect_config(&saved.id).unwrap();
        assert_eq!(resolved.password.as_deref(), Some("my-pwd-123"));

        store.delete_folder(&folder.id).unwrap();
        let list_after_del = store.list_hosts().unwrap();
        assert_eq!(list_after_del.len(), 1);
        assert!(list_after_del[0].folder_id.is_none());

        store.delete_host(&saved.id).unwrap();
        assert!(store.list_hosts().unwrap().is_empty());

        // Verify host key trust store (TOFU + mismatch detection)
        assert!(store.check_host_key("10.0.0.5:2222").unwrap().is_none());
        store
            .trust_host_key("10.0.0.5:2222", "ssh-ed25519", "SHA256:abc")
            .unwrap();
        assert_eq!(
            store.check_host_key("10.0.0.5:2222").unwrap().as_deref(),
            Some("SHA256:abc")
        );
        assert!(store
            .trust_host_key("10.0.0.5:2222", "ssh-ed25519", "SHA256:abc")
            .is_ok());
        // Must refuse silent replacement of an already-pinned host key
        assert!(store
            .trust_host_key("10.0.0.5:2222", "ssh-ed25519", "SHA256:evil")
            .is_err());
        store.remove_trusted_host_key("10.0.0.5:2222").unwrap();
        assert!(store
            .trust_host_key("10.0.0.5:2222", "ssh-ed25519", "SHA256:new")
            .is_ok());

        store
            .conn
            .lock()
            .unwrap()
            .execute("DROP TABLE trusted_host_keys", [])
            .unwrap();
        assert!(store.check_host_key("10.0.0.5:2222").is_err());
        assert!(store
            .trust_host_key("10.0.0.5:2222", "ssh-ed25519", "SHA256:new")
            .is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_enrollment_preserves_the_first_pin() {
        use std::sync::{Arc, Barrier};

        let dir = std::env::temp_dir().join(format!("nexusterm_pin_test_{}", Uuid::new_v4()));
        let store = HostStore::open(&dir).unwrap();
        let ready = Arc::new(Barrier::new(2));
        let attempts = ["SHA256:first", "SHA256:second"]
            .map(|fingerprint| (HostStore::open(&dir).unwrap(), fingerprint));
        let workers = attempts.map(|(store, fingerprint)| {
            let ready = Arc::clone(&ready);
            std::thread::spawn(move || {
                ready.wait();
                let result =
                    store.trust_host_key("host.example.test:22", "ssh-ed25519", fingerprint);
                (fingerprint, result.is_ok())
            })
        });

        let results = workers.map(|worker| worker.join().unwrap());
        let saved = store
            .check_host_key("host.example.test:22")
            .unwrap()
            .unwrap();
        assert_eq!(results.iter().filter(|(_, accepted)| *accepted).count(), 1);
        for (fingerprint, accepted) in results {
            assert_eq!(accepted, fingerprint == saved);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn routes_imported_profiles_and_upgrades_old_profiles_without_replacing_secrets() {
        let dir = std::env::temp_dir().join(format!("hopslate-route-{}", Uuid::new_v4()));
        let store = HostStore::open(&dir).unwrap();
        let example = |alias: &str, host: &str, proxy_jump: Option<&str>| SaveHostPayload {
            id: None,
            label: alias.to_string(),
            group: "SSH Config".to_string(),
            folder_id: None,
            protocol: HostProtocol::Ssh,
            host: host.to_string(),
            port: 22,
            username: "operator".to_string(),
            auth_type: AuthType::Password,
            password: Some("original secret".to_string()),
            clear_password: None,
            private_key_path: None,
            passphrase: None,
            clear_passphrase: None,
            ftps_implicit: None,
            default_remote_dir: None,
            proxy_jump: proxy_jump.map(str::to_string),
            color_tag: "#38bdf8".to_string(),
        };
        let destination = store
            .save_host(example("app", "app.internal.test", None))
            .unwrap();
        store
            .conn
            .lock()
            .unwrap()
            .execute("ALTER TABLE hosts DROP COLUMN proxy_jump", [])
            .unwrap();
        drop(store);

        let store = HostStore::open(&dir).unwrap();
        assert!(store.list_hosts().unwrap()[0].proxy_jump.is_none());
        let mut upgraded = example(
            "app",
            "app.internal.test",
            Some("bastion,second@outside.example.test:2222"),
        );
        upgraded.password = Some("different secret".to_string());
        let first_import = store
            .import_ssh_profiles(vec![
                upgraded.clone(),
                example(
                    "bastion",
                    "bastion.internal.test",
                    Some("root@[2001:db8::5]:2200"),
                ),
            ])
            .unwrap();
        assert_eq!(first_import.len(), 2);
        assert_eq!(first_import[0].id, destination.id);
        assert!(store
            .import_ssh_profiles(vec![upgraded])
            .unwrap()
            .is_empty());
        let resolved = store.resolve_connect_config(&destination.id).unwrap();
        assert_eq!(resolved.password.as_deref(), Some("original secret"));
        assert_eq!(resolved.jump_hosts.len(), 3);
        assert_eq!(resolved.jump_hosts[0].host, "2001:db8::5");
        assert_eq!(
            resolved.jump_hosts[1].password.as_deref(),
            Some("original secret")
        );
        assert_eq!(resolved.jump_hosts[2].port, 2222);
        let copy = store.duplicate_host(&destination.id).unwrap();
        assert_eq!(copy.proxy_jump, first_import[0].proxy_jump);
        assert_eq!(
            store
                .resolve_connect_config(&copy.id)
                .unwrap()
                .jump_hosts
                .len(),
            3
        );

        let looped = store
            .save_host(example("loop", "loop.example.test", Some("loop")))
            .unwrap();
        assert!(store
            .resolve_connect_config(&looped.id)
            .unwrap_err()
            .to_string()
            .contains("Repeated"));
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
