use serde::{Deserialize, Serialize};

pub const MAX_SSH_JUMPS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HostProtocol {
    Ssh,
    Ftp,
    Ftps,
}

impl HostProtocol {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Ssh => "ssh",
            Self::Ftp => "ftp",
            Self::Ftps => "ftps",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s.to_lowercase().as_str() {
            "ftp" => Self::Ftp,
            "ftps" => Self::Ftps,
            _ => Self::Ssh,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthType {
    Password,
    Key,
    Agent,
    Interactive,
}

impl AuthType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::Key => "key",
            Self::Agent => "agent",
            Self::Interactive => "interactive",
        }
    }

    pub fn from_str(s: &str) -> Self {
        match s.to_lowercase().as_str() {
            "key" => Self::Key,
            "agent" => Self::Agent,
            "interactive" => Self::Interactive,
            _ => Self::Password,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyChallenge {
    pub status: String, // "unknown" | "mismatch"
    pub host_port: String,
    pub algorithm: String,
    pub fingerprint: String,
    pub expected_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hop: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderEntry {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostEntry {
    pub id: String,
    pub label: String,
    pub group: String,
    pub folder_id: Option<String>,
    pub protocol: HostProtocol,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: AuthType,
    pub has_password: bool,
    pub private_key_path: Option<String>,
    pub has_passphrase: bool,
    pub ftps_implicit: bool,
    pub default_remote_dir: Option<String>,
    pub proxy_jump: Option<String>,
    pub color_tag: String,
    pub last_connected_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveHostPayload {
    pub id: Option<String>,
    pub label: String,
    pub group: String,
    pub folder_id: Option<String>,
    pub protocol: HostProtocol,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: AuthType,
    pub password: Option<String>,
    pub clear_password: Option<bool>,
    pub private_key_path: Option<String>,
    pub passphrase: Option<String>,
    pub clear_passphrase: Option<bool>,
    pub ftps_implicit: Option<bool>,
    pub default_remote_dir: Option<String>,
    pub proxy_jump: Option<String>,
    pub color_tag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickConnectConfig {
    pub protocol: HostProtocol,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: AuthType,
    pub password: Option<String>,
    pub private_key_path: Option<String>,
    pub passphrase: Option<String>,
    pub ftps_implicit: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct ResolvedConnectConfig {
    pub protocol: HostProtocol,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: AuthType,
    pub password: Option<String>,
    pub private_key_path: Option<String>,
    pub passphrase: Option<String>,
    pub ftps_implicit: bool,
    pub default_remote_dir: Option<String>,
    pub jump_hosts: Vec<ResolvedConnectConfig>,
}

impl From<QuickConnectConfig> for ResolvedConnectConfig {
    fn from(q: QuickConnectConfig) -> Self {
        Self {
            protocol: q.protocol,
            host: q.host,
            port: q.port,
            username: q.username,
            auth_type: q.auth_type,
            password: q.password,
            private_key_path: q.private_key_path,
            passphrase: q.passphrase,
            ftps_implicit: q.ftps_implicit.unwrap_or(false),
            default_remote_dir: None,
            jump_hosts: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SessionEvent {
    Data {
        bytes: Vec<u8>,
    },
    Status {
        state: String,
        message: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        retryable: Option<bool>,
    },
    SshRoute {
        stage: SshRouteStage,
        host: String,
        port: u16,
        hop: usize,
        total: usize,
    },
    ZmodemOffer {
        kind: String,
    },
    ZmodemProgress {
        kind: String,
        #[serde(rename = "fileName")]
        file_name: String,
        #[serde(rename = "bytesTransferred")]
        bytes_transferred: u64,
        #[serde(rename = "totalBytes")]
        total_bytes: u64,
        #[serde(rename = "speedBytesPerSec")]
        speed_bytes_per_sec: u64,
    },
    ZmodemDone {
        kind: String,
        status: String,
        message: String,
        #[serde(rename = "fileCount")]
        file_count: usize,
    },
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SshRouteStage {
    Dns,
    Tcp,
    Tunnel,
    Handshake,
    HostKey,
    Authentication,
    Authenticated,
    Terminal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: Option<String>,
    pub permissions: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferDirection {
    Upload,
    Download,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgressEvent {
    pub task_id: String,
    pub bytes_transferred: u64,
    pub total_bytes: u64,
    pub speed_bytes_per_sec: u64,
    pub status: TransferStatus,
    pub error: Option<String>,
}
