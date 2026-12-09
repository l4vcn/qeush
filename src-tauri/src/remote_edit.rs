use crate::commands::AppState;
use crate::transfer::sftp_edit::{RemoteText, RemoteTextEncoding, RemoteTextError};
use tauri::State;

#[tauri::command]
pub async fn read_remote_text(
    state: State<'_, AppState>,
    conn_id: String,
    path: String,
) -> Result<RemoteText, RemoteTextError> {
    state.file_manager.read_text(&conn_id, &path).await
}

#[tauri::command]
pub async fn save_remote_text(
    state: State<'_, AppState>,
    conn_id: String,
    path: String,
    revision: String,
    text: String,
    encoding: Option<RemoteTextEncoding>,
) -> Result<RemoteText, RemoteTextError> {
    state
        .file_manager
        .save_text(&conn_id, &path, &revision, &text, encoding)
        .await
}
