use crate::models::{
    FileEntry, FolderEntry, HostEntry, QuickConnectConfig, ResolvedConnectConfig, SaveHostPayload,
    SessionEvent, TransferDirection, TransferProgressEvent,
};
use crate::session::auth_prompts::{AuthPromptContext, AuthPrompts};
use crate::session::manager::SessionManager;
use crate::session::ssh_client::TransientSshConnect;
use crate::storage::hosts::HostStore;
use crate::storage::ssh_config::parse_ssh_config_hosts;
use crate::transfer::manager::FileManager;
use crate::transfer::{format_system_time, sort_file_entries};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};
use uuid::Uuid;

pub struct AppState {
    pub host_store: Arc<HostStore>,
    pub session_manager: Arc<SessionManager>,
    pub file_manager: Arc<FileManager>,
    pub ssh_auth_prompts: Arc<AuthPrompts>,
}

fn err_str(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn parse_attempt_id(id: Option<&str>) -> Result<Option<Uuid>, String> {
    id.map(Uuid::parse_str)
        .transpose()
        .map_err(|_| "Invalid connection attempt ID".to_owned())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConnectResult {
    pub conn_id: String,
    pub initial_dir: String,
}

#[tauri::command]
pub fn list_folders(state: State<'_, AppState>) -> Result<Vec<FolderEntry>, String> {
    state.host_store.list_folders().map_err(err_str)
}

#[tauri::command]
pub fn create_folder(
    state: State<'_, AppState>,
    name: String,
    parent_id: Option<String>,
) -> Result<FolderEntry, String> {
    state
        .host_store
        .create_folder(name, parent_id)
        .map_err(err_str)
}

#[tauri::command]
pub fn rename_folder(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<(), String> {
    state.host_store.rename_folder(&id, name).map_err(err_str)
}

#[tauri::command]
pub fn delete_folder(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.host_store.delete_folder(&id).map_err(err_str)
}

#[tauri::command]
pub fn move_host_to_folder(
    state: State<'_, AppState>,
    host_id: String,
    folder_id: Option<String>,
) -> Result<(), String> {
    state
        .host_store
        .move_host_to_folder(&host_id, folder_id)
        .map_err(err_str)
}

#[tauri::command]
pub fn list_hosts(state: State<'_, AppState>) -> Result<Vec<HostEntry>, String> {
    state.host_store.list_hosts().map_err(err_str)
}

#[tauri::command]
pub fn save_host(state: State<'_, AppState>, payload: SaveHostPayload) -> Result<HostEntry, String> {
    state.host_store.save_host(payload).map_err(err_str)
}

#[tauri::command]
pub fn delete_host(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.host_store.delete_host(&id).map_err(err_str)
}

#[tauri::command]
pub fn duplicate_host(state: State<'_, AppState>, id: String) -> Result<HostEntry, String> {
    state.host_store.duplicate_host(&id).map_err(err_str)
}

#[tauri::command]
pub fn trust_host_key(
    state: State<'_, AppState>,
    host_port: String,
    algorithm: String,
    fingerprint: String,
) -> Result<(), String> {
    state
        .host_store
        .trust_host_key(&host_port, &algorithm, &fingerprint)
        .map_err(err_str)
}

#[tauri::command]
pub fn remove_trusted_host_key(
    state: State<'_, AppState>,
    host_port: String,
) -> Result<(), String> {
    state
        .host_store
        .remove_trusted_host_key(&host_port)
        .map_err(err_str)
}

#[tauri::command]
pub async fn import_ssh_config(state: State<'_, AppState>) -> Result<Vec<HostEntry>, String> {
    let host_store = state.host_store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let candidates = parse_ssh_config_hosts()?;
        host_store.import_ssh_profiles(candidates)
    })
    .await
    .map_err(err_str)?
    .map_err(err_str)
}

#[tauri::command]
pub async fn connect_local_shell(
    state: State<'_, AppState>,
    cols: u32,
    rows: u32,
    cwd: Option<String>,
    on_event: Channel<SessionEvent>,
) -> Result<String, String> {
    state
        .session_manager
        .create_local_session(cols, rows, cwd, on_event)
        .map_err(err_str)
}

#[tauri::command]
pub async fn connect_ssh(
    state: State<'_, AppState>,
    window: WebviewWindow,
    host_id: Option<String>,
    quick_config: Option<QuickConnectConfig>,
    cols: u32,
    rows: u32,
    on_event: Channel<SessionEvent>,
    auth_attempt_id: Option<String>,
) -> Result<String, String> {
    let cfg: ResolvedConnectConfig = if let Some(ref id) = host_id {
        state
            .host_store
            .resolve_connect_config(id)
            .map_err(err_str)?
    } else if let Some(quick) = quick_config {
        quick.into()
    } else {
        return Err("Either hostId or quickConfig must be provided".to_string());
    };

    let attempt_id = parse_attempt_id(auth_attempt_id.as_deref())?;
    let auth_prompts = AuthPromptContext::for_window(state.ssh_auth_prompts.clone(), window);
    let session_id = auth_prompts
        .run_attempt(
            attempt_id,
            state.session_manager.create_ssh_session(
                cfg, host_id.as_deref(), state.host_store.clone(), cols, rows, on_event, &auth_prompts,
            ),
        )
        .await
        .map_err(|error| {
            if error.is::<TransientSshConnect>() {
                format!("SSH_TRANSIENT_CONNECT:{error}")
            } else {
                err_str(error)
            }
        })?;
    if let Some(id) = host_id {
        let _ = state.host_store.touch_last_connected(&id);
    }
    Ok(session_id)
}

#[tauri::command]
pub fn respond_ssh_auth(
    state: State<'_, AppState>,
    window: WebviewWindow,
    id: String,
    answers: Option<Vec<String>>,
) -> Result<(), String> {
    state.ssh_auth_prompts
        .respond(window.label(), &id, answers)
        .map_err(err_str)
}

#[tauri::command]
pub fn cancel_ssh_attempt(
    state: State<'_, AppState>,
    window: WebviewWindow,
    id: String,
) -> Result<(), String> {
    let id = Uuid::parse_str(&id).map_err(|_| "Invalid connection attempt ID".to_owned())?;
    state.ssh_auth_prompts.cancel_attempt(window.label(), id).map_err(err_str)
}

#[tauri::command]
pub async fn write_session(
    state: State<'_, AppState>,
    session_id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    state
        .session_manager
        .write(&session_id, data)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn broadcast_write_sessions(
    state: State<'_, AppState>,
    session_ids: Vec<String>,
    data: Vec<u8>,
) -> Result<usize, String> {
    state
        .session_manager
        .broadcast_write(session_ids, data)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn zmodem_send_files(
    state: State<'_, AppState>,
    session_id: String,
    paths: Vec<String>,
) -> Result<(), String> {
    state
        .session_manager
        .zmodem_send_files(&session_id, paths)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn zmodem_receive_dir(
    state: State<'_, AppState>,
    session_id: String,
    save_dir: String,
) -> Result<(), String> {
    state
        .session_manager
        .zmodem_receive_dir(&session_id, save_dir)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn zmodem_cancel(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    state
        .session_manager
        .zmodem_cancel(&session_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn resize_session(
    state: State<'_, AppState>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    state
        .session_manager
        .resize(&session_id, cols, rows)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn close_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    state
        .session_manager
        .close(&session_id)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn connect_remote_files(
    state: State<'_, AppState>,
    window: WebviewWindow,
    host_id: Option<String>,
    quick_config: Option<QuickConnectConfig>,
    ssh_session_id: Option<String>,
    auth_attempt_id: Option<String>,
) -> Result<RemoteConnectResult, String> {
    let attempt_id = parse_attempt_id(auth_attempt_id.as_deref())?;
    let auth_prompts = AuthPromptContext::for_window(state.ssh_auth_prompts.clone(), window);
    // Reuse already-authenticated SSH handle if an active terminal session exists
    if let Some(ssh) = ssh_session_id.as_deref().and_then(|sid| {
        state
            .session_manager
            .get_ssh_session(sid, host_id.as_deref(), quick_config.as_ref())
    }) {
        let (conn_id, home_dir) = auth_prompts
            .run_attempt(attempt_id, state.file_manager.connect_from_ssh_handle(ssh.handle))
            .await
            .map_err(err_str)?;
        if let Some(id) = ssh.host_id {
            let _ = state.host_store.touch_last_connected(&id);
        }
        return Ok(RemoteConnectResult {
            conn_id,
            initial_dir: ssh.default_remote_dir.unwrap_or(home_dir),
        });
    }

    let cfg: ResolvedConnectConfig = if let Some(ref id) = host_id {
        state
            .host_store
            .resolve_connect_config(id)
            .map_err(err_str)?
    } else if let Some(quick) = quick_config {
        quick.into()
    } else {
        return Err("Either hostId, quickConfig, or sshSessionId must be provided".to_string());
    };

    let (conn_id, home_dir) = auth_prompts
        .run_attempt(attempt_id, state.file_manager.connect_from_config(&cfg, state.host_store.clone(), &auth_prompts))
        .await
        .map_err(err_str)?;
    if let Some(id) = host_id {
        let _ = state.host_store.touch_last_connected(&id);
    }

    Ok(RemoteConnectResult {
        conn_id,
        initial_dir: cfg.default_remote_dir.unwrap_or(home_dir),
    })
}

#[tauri::command]
pub fn disconnect_remote_files(state: State<'_, AppState>, conn_id: String) {
    state.file_manager.disconnect(&conn_id);
}

#[tauri::command]
pub async fn list_remote_dir(
    state: State<'_, AppState>,
    conn_id: String,
    path: String,
) -> Result<Vec<FileEntry>, String> {
    state
        .file_manager
        .list_dir(&conn_id, &path)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn remote_mkdir(
    state: State<'_, AppState>,
    conn_id: String,
    path: String,
) -> Result<(), String> {
    state
        .file_manager
        .mkdir(&conn_id, &path)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn remote_rename(
    state: State<'_, AppState>,
    conn_id: String,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    state
        .file_manager
        .rename(&conn_id, &old_path, &new_path)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn remote_delete(
    state: State<'_, AppState>,
    conn_id: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    state
        .file_manager
        .delete(&conn_id, &path, is_dir)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn remote_chmod(
    state: State<'_, AppState>,
    conn_id: String,
    path: String,
    mode: u32,
) -> Result<(), String> {
    state
        .file_manager
        .chmod(&conn_id, &path, mode)
        .await
        .map_err(err_str)
}

#[tauri::command]
pub async fn start_transfer(
    state: State<'_, AppState>,
    conn_id: String,
    task_id: String,
    direction: TransferDirection,
    local_path: String,
    remote_path: String,
    on_progress: Channel<TransferProgressEvent>,
) -> Result<(), String> {
    state
        .file_manager
        .start_transfer(
            &conn_id,
            task_id,
            direction,
            local_path,
            remote_path,
            on_progress,
        )
        .map_err(err_str)
}

#[tauri::command]
pub fn cancel_transfer(state: State<'_, AppState>, task_id: String) {
    state.file_manager.cancel_transfer(&task_id);
}

#[tauri::command]
pub fn get_local_home_dir() -> Result<String, String> {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| "Unable to determine local home directory".to_string())
}

#[tauri::command]
pub fn is_local_dir(path: String) -> bool {
    std::fs::symlink_metadata(&path)
        .map(|meta| !meta.file_type().is_symlink() && meta.is_dir())
        .unwrap_or(false)
}

#[tauri::command]
pub fn list_local_drives() -> Vec<String> {
    #[cfg(windows)]
    {
        let mut drives = Vec::new();
        for c in b'A'..=b'Z' {
            let root = format!("{}:\\", c as char);
            if std::path::Path::new(&root).exists() {
                drives.push(root);
            }
        }
        drives
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[tauri::command]
pub fn list_local_dir(path: String) -> Result<Vec<FileEntry>, String> {
    let dir_path = PathBuf::from(&path);
    let read_dir = std::fs::read_dir(&dir_path).map_err(err_str)?;
    let mut entries = Vec::new();

    for entry_res in read_dir {
        let Ok(entry) = entry_res else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        let entry_path = entry.path();
        let meta = std::fs::symlink_metadata(&entry_path).ok();
        let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
        let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let modified = meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(format_system_time);

        #[cfg(unix)]
        let permissions = {
            use std::os::unix::fs::PermissionsExt;
            meta.as_ref()
                .map(|m| format!("{:o}", m.permissions().mode() & 0o777))
        };
        #[cfg(not(unix))]
        let permissions = None;

        entries.push(FileEntry {
            name,
            path: entry_path.to_string_lossy().to_string(),
            is_dir,
            size,
            modified,
            permissions,
        });
    }

    sort_file_entries(&mut entries);
    Ok(entries)
}

#[tauri::command]
pub fn local_mkdir(path: String) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(err_str)
}

#[tauri::command]
pub fn local_rename(old_path: String, new_path: String) -> Result<(), String> {
    std::fs::rename(old_path, new_path).map_err(err_str)
}

#[tauri::command]
pub fn local_delete(path: String, is_dir: bool) -> Result<(), String> {
    if is_dir {
        std::fs::remove_dir_all(path).map_err(err_str)
    } else {
        std::fs::remove_file(path).map_err(err_str)
    }
}
