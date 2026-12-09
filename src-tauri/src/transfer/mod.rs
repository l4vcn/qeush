pub mod ftp;
pub mod manager;
pub mod sftp;
pub(crate) mod sftp_edit;

use crate::models::{FileEntry, TransferProgressEvent, TransferStatus};
use self::sftp_edit::{RemoteText, RemoteTextEncoding, RemoteTextError};
use anyhow::{Context, Result};
use async_trait::async_trait;
use chrono::{DateTime, Utc};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::{Instant, SystemTime};
use tauri::ipc::Channel;
use tokio::fs::{File, OpenOptions};
use uuid::Uuid;

#[async_trait]
pub trait RemoteFileOps: Send + Sync {
    async fn home_dir(&self) -> Result<String>;
    async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>>;
    async fn mkdir(&self, path: &str) -> Result<()>;
    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()>;
    async fn delete(&self, path: &str, is_dir: bool) -> Result<()>;
    async fn chmod(&self, _path: &str, _mode: u32) -> Result<()> {
        anyhow::bail!("Changing permissions (chmod) is only supported over SFTP")
    }
    async fn read_text(&self, _path: &str) -> Result<RemoteText, RemoteTextError> {
        Err(RemoteTextError::Unavailable)
    }
    async fn save_text(
        &self,
        _path: &str,
        _revision: &str,
        _text: &str,
        _encoding: Option<RemoteTextEncoding>,
    ) -> Result<RemoteText, RemoteTextError> {
        Err(RemoteTextError::Unavailable)
    }
    async fn upload(
        &self,
        local_path: &Path,
        remote_path: &str,
        cancel: Arc<AtomicBool>,
        task_id: &str,
        on_progress: &Channel<TransferProgressEvent>,
    ) -> Result<()>;
    async fn download(
        &self,
        remote_path: &str,
        local_path: &Path,
        cancel: Arc<AtomicBool>,
        task_id: &str,
        on_progress: &Channel<TransferProgressEvent>,
    ) -> Result<()>;
}

pub fn sort_file_entries(entries: &mut [FileEntry]) {
    entries.sort_by_cached_key(|entry| (!entry.is_dir, entry.name.to_lowercase()));
}

pub fn format_system_time(st: SystemTime) -> Option<String> {
    let dt: DateTime<Utc> = st.into();
    Some(dt.format("%Y-%m-%d %H:%M").to_string())
}

pub fn format_unix_timestamp(secs: u32) -> Option<String> {
    DateTime::<Utc>::from_timestamp(secs as i64, 0)
        .map(|dt| dt.format("%Y-%m-%d %H:%M").to_string())
}

pub fn join_remote_path(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", dir.trim_end_matches('/'), name)
    }
}

pub(super) async fn create_staged_local_file(final_path: &Path) -> Result<(PathBuf, File)> {
    let parent = final_path
        .parent()
        .context("Invalid destination file path")?;
    tokio::fs::create_dir_all(parent).await?;
    let path = parent.join(format!(".nexusterm-part-{}", Uuid::new_v4()));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .await
        .context("Failed to create staged local file")?;
    Ok((path, file))
}

pub(super) fn staged_remote_path(final_path: &str, purpose: &str) -> Result<String> {
    let (parent, name) = final_path.rsplit_once('/').unwrap_or(("", final_path));
    anyhow::ensure!(
        !matches!(name, "" | "." | ".."),
        "Invalid destination file path"
    );
    let staging_name = format!(".nexusterm-{purpose}-{}", Uuid::new_v4());
    Ok(if final_path.contains('/') {
        join_remote_path(parent, &staging_name)
    } else {
        staging_name
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_staging_uses_same_directory_and_independent_short_names() {
        let final_path = format!("/folder/{}", "a".repeat(255));
        let first = staged_remote_path(&final_path, "part").unwrap();
        let second = staged_remote_path(&final_path, "part").unwrap();
        assert!(first.starts_with("/folder/.nexusterm-part-"));
        assert!(first.len() < final_path.len());
        assert_ne!(first, second);
        assert!(staged_remote_path("relative.txt", "part")
            .unwrap()
            .starts_with(".nexusterm-"));
        assert!(staged_remote_path("/folder/", "part").is_err());
    }
}

pub struct ProgressTracker<'a> {
    task_id: &'a str,
    total_bytes: u64,
    start: Instant,
    last_emit: Instant,
    channel: &'a Channel<TransferProgressEvent>,
}

impl<'a> ProgressTracker<'a> {
    pub fn new(
        task_id: &'a str,
        total_bytes: u64,
        channel: &'a Channel<TransferProgressEvent>,
    ) -> Self {
        let now = Instant::now();
        let _ = channel.send(TransferProgressEvent {
            task_id: task_id.to_string(),
            bytes_transferred: 0,
            total_bytes,
            speed_bytes_per_sec: 0,
            status: TransferStatus::Running,
            error: None,
        });
        Self {
            task_id,
            total_bytes,
            start: now,
            last_emit: now,
            channel,
        }
    }

    pub fn update(&mut self, bytes_transferred: u64) {
        if self.last_emit.elapsed().as_millis() >= 80 {
            let elapsed_secs = self.start.elapsed().as_secs_f64().max(0.001);
            let speed = (bytes_transferred as f64 / elapsed_secs) as u64;
            let _ = self.channel.send(TransferProgressEvent {
                task_id: self.task_id.to_string(),
                bytes_transferred,
                total_bytes: self.total_bytes,
                speed_bytes_per_sec: speed,
                status: TransferStatus::Running,
                error: None,
            });
            self.last_emit = Instant::now();
        }
    }

    pub fn finish(&self, bytes_transferred: u64) {
        let elapsed_secs = self.start.elapsed().as_secs_f64().max(0.001);
        let speed = (bytes_transferred as f64 / elapsed_secs) as u64;
        let _ = self.channel.send(TransferProgressEvent {
            task_id: self.task_id.to_string(),
            bytes_transferred,
            total_bytes: self.total_bytes.max(bytes_transferred),
            speed_bytes_per_sec: speed,
            status: TransferStatus::Completed,
            error: None,
        });
    }
}
