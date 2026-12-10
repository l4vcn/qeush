use crate::models::{FileEntry, ResolvedConnectConfig};
use crate::session::auth_prompts::AuthPromptContext;
use crate::session::ssh_client::{connect_ssh_handle, SshClientHandler};
use crate::storage::hosts::HostStore;
use crate::transfer::sftp_edit::{self, RemoteText, RemoteTextEncoding, RemoteTextError};
use crate::transfer::{
    create_staged_local_file, format_unix_timestamp, join_remote_path, sort_file_entries,
    staged_remote_path, ProgressTracker, RemoteFileOps,
};
use anyhow::{Context, Result};
use async_trait::async_trait;
use russh::{client::Handle, ChannelMsg};
use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, FilePermissions, OpenFlags, StatusCode};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub struct SftpDriver {
    _ssh_handle: Arc<Handle<SshClientHandler>>,
    sftp: Arc<SftpSession>,
}

impl SftpDriver {
    pub async fn connect_from_config(
        cfg: &ResolvedConnectConfig,
        host_store: Arc<HostStore>,
        auth_prompts: &AuthPromptContext,
    ) -> Result<Self> {
        let handle = connect_ssh_handle(cfg, host_store, auth_prompts).await?;
        Self::from_ssh_handle(handle).await
    }

    pub async fn from_ssh_handle(handle: Arc<Handle<SshClientHandler>>) -> Result<Self> {
        let sftp = tokio::time::timeout(Duration::from_secs(15), async {
            let mut channel = handle
                .channel_open_session()
                .await
                .context("Failed to open SSH channel for SFTP")?;
            channel
                .request_subsystem(true, "sftp")
                .await
                .context("Failed to request SFTP subsystem")?;

            loop {
                match channel.wait().await {
                    Some(ChannelMsg::Success) => break,
                    Some(ChannelMsg::Failure) => {
                        anyhow::bail!("SSH server rejected the SFTP subsystem")
                    }
                    Some(ChannelMsg::Eof | ChannelMsg::Close) | None => {
                        anyhow::bail!("SSH channel closed before starting SFTP")
                    }
                    _ => {}
                }
            }

            SftpSession::new(channel.into_stream())
                .await
                .context("Failed to initialize SFTP session")
        })
        .await
        .context("Timed out starting SFTP subsystem")??;
        sftp.set_timeout(60);

        Ok(Self {
            _ssh_handle: handle,
            sftp: Arc::new(sftp),
        })
    }

    fn delete_dir_recursive<'a>(
        sftp: &'a SftpSession,
        path: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            let entries = sftp.read_dir(path).await?;
            for entry in entries {
                let child_path = join_remote_path(path, &entry.file_name());
                if entry.file_type().is_dir() {
                    Self::delete_dir_recursive(sftp, &child_path).await?;
                } else {
                    sftp.remove_file(&child_path).await?;
                }
            }
            sftp.remove_dir(path).await?;
            Ok(())
        })
    }

    async fn publish_staged_remote(&self, temp_path: &str, final_path: &str) -> Result<()> {
        if self.sftp.posix_rename(temp_path, final_path).await? {
            return Ok(());
        }
        // Fallback for SFTP v3 servers without posix-rename@openssh.com:
        // Move existing destination to a backup path first so a failed rename restores the original.
        let had_existing = match self.sftp.symlink_metadata(final_path).await {
            Ok(metadata) => {
                anyhow::ensure!(!metadata.is_dir(), "Upload destination is a directory");
                true
            }
            Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => false,
            Err(error) => return Err(error).context("Failed to inspect upload destination"),
        };
        let backup_path = staged_remote_path(final_path, "backup")?;
        if had_existing {
            self.sftp
                .rename(final_path, &backup_path)
                .await
                .context("Failed to backup existing remote file before replace")?;
        }
        if let Err(err) = self.sftp.rename(temp_path, final_path).await {
            if had_existing && self.sftp.rename(&backup_path, final_path).await.is_err() {
                return Err(err).context(format!("Original remote file remains at {backup_path}"));
            }
            return Err(err.into());
        }
        if had_existing {
            let _ = self.sftp.remove_file(&backup_path).await;
        }
        Ok(())
    }
}

#[async_trait]
impl RemoteFileOps for SftpDriver {
    async fn home_dir(&self) -> Result<String> {
        let path = self
            .sftp
            .canonicalize(".")
            .await
            .context("Failed to resolve remote home directory")?;
        Ok(path)
    }

    async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>> {
        let canonical = self
            .sftp
            .canonicalize(path)
            .await
            .unwrap_or_else(|_| path.to_string());
        let dir = self
            .sftp
            .read_dir(&canonical)
            .await
            .context("SFTP read_dir failed")?;
        let mut entries = Vec::new();
        for item in dir {
            let name = item.file_name();
            let attrs = item.metadata();
            let is_dir = item.file_type().is_dir() || attrs.is_dir();
            let size = attrs.size.unwrap_or(0);
            let modified = attrs.mtime.and_then(format_unix_timestamp);
            let permissions = attrs
                .permissions
                .map(|m| FilePermissions::from(m).to_string());

            entries.push(FileEntry {
                path: join_remote_path(&canonical, &name),
                name,
                is_dir,
                size,
                modified,
                permissions,
            });
        }
        sort_file_entries(&mut entries);
        Ok(entries)
    }

    async fn mkdir(&self, path: &str) -> Result<()> {
        self.sftp
            .create_dir(path)
            .await
            .context("SFTP mkdir failed")?;
        Ok(())
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()> {
        self.sftp
            .rename(old_path, new_path)
            .await
            .context("SFTP rename failed")?;
        Ok(())
    }

    async fn delete(&self, path: &str, is_dir: bool) -> Result<()> {
        if is_dir {
            Self::delete_dir_recursive(&self.sftp, path)
                .await
                .context("SFTP recursive delete failed")?;
        } else {
            self.sftp
                .remove_file(path)
                .await
                .context("SFTP remove_file failed")?;
        }
        Ok(())
    }

    async fn chmod(&self, path: &str, mode: u32) -> Result<()> {
        let existing_special = self
            .sftp
            .symlink_metadata(path)
            .await
            .ok()
            .and_then(|meta| meta.permissions)
            .map(|perms| perms & 0o7000)
            .unwrap_or(0);
        let attrs = FileAttributes {
            permissions: Some(existing_special | (mode & 0o0777)),
            ..Default::default()
        };
        self.sftp
            .set_metadata(path, attrs)
            .await
            .context("SFTP chmod failed")?;
        Ok(())
    }

    async fn read_text(&self, path: &str) -> Result<RemoteText, RemoteTextError> {
        sftp_edit::read_text(&self.sftp, path).await
    }

    async fn save_text(
        &self,
        path: &str,
        revision: &str,
        text: &str,
        encoding: Option<RemoteTextEncoding>,
    ) -> Result<RemoteText, RemoteTextError> {
        sftp_edit::save_text(&self.sftp, path, revision, text, encoding).await
    }

    async fn upload(
        &self,
        local_path: &Path,
        remote_path: &str,
        cancel: Arc<AtomicBool>,
        task_id: &str,
        on_progress: &Channel<crate::models::TransferProgressEvent>,
    ) -> Result<()> {
        if cancel.load(Ordering::Relaxed) {
            anyhow::bail!("Transfer cancelled");
        }

        let meta = tokio::fs::metadata(local_path)
            .await
            .context("Failed to read local file metadata")?;
        let total_bytes = meta.len();

        let mut local_file = tokio::fs::File::open(local_path)
            .await
            .context("Failed to open local file")?;

        let temp_remote = staged_remote_path(remote_path, "part")?;
        let mut remote_file = self
            .sftp
            .open_with_flags(
                &temp_remote,
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            )
            .await
            .context("Failed to create staged remote file")?;

        let mut tracker = ProgressTracker::new(task_id, total_bytes, on_progress);
        let mut buf = vec![0u8; 131072];
        let mut transferred: u64 = 0;

        let copy_res: Result<()> = async {
            loop {
                if cancel.load(Ordering::Relaxed) {
                    anyhow::bail!("Transfer cancelled");
                }
                let n = local_file.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                remote_file.write_all(&buf[..n]).await?;
                transferred += n as u64;
                tracker.update(transferred);
            }
            remote_file.flush().await?;
            remote_file.shutdown().await?;
            if transferred != total_bytes {
                anyhow::bail!("Incomplete upload: {transferred}/{total_bytes} bytes");
            }
            anyhow::ensure!(!cancel.load(Ordering::Relaxed), "Transfer cancelled");
            Ok(())
        }
        .await;

        if let Err(err) = copy_res {
            let _ = remote_file.shutdown().await;
            let _ = self.sftp.remove_file(&temp_remote).await;
            return Err(err);
        }

        if let Err(err) = self.publish_staged_remote(&temp_remote, remote_path).await {
            let _ = self.sftp.remove_file(&temp_remote).await;
            return Err(err).context("Failed to finalize uploaded file");
        }

        tracker.finish(transferred);
        Ok(())
    }

    async fn download(
        &self,
        remote_path: &str,
        local_path: &Path,
        cancel: Arc<AtomicBool>,
        task_id: &str,
        on_progress: &Channel<crate::models::TransferProgressEvent>,
    ) -> Result<()> {
        if cancel.load(Ordering::Relaxed) {
            anyhow::bail!("Transfer cancelled");
        }

        let meta = self
            .sftp
            .metadata(remote_path)
            .await
            .context("Failed to stat remote file")?;
        let mut remote_file = self
            .sftp
            .open(remote_path)
            .await
            .context("Failed to open remote file")?;
        let (temp_local, mut local_file) = create_staged_local_file(local_path).await?;

        let mut tracker = ProgressTracker::new(task_id, meta.size.unwrap_or(0), on_progress);
        let mut buf = vec![0u8; 131072];
        let mut transferred: u64 = 0;

        let copy_res: Result<()> = async {
            loop {
                if cancel.load(Ordering::Relaxed) {
                    anyhow::bail!("Transfer cancelled");
                }
                let n = remote_file.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                local_file.write_all(&buf[..n]).await?;
                transferred += n as u64;
                tracker.update(transferred);
            }
            local_file.flush().await?;
            local_file.sync_all().await?;
            // Allow live-growing log files (transferred >= total_bytes), only reject truncated reads.
            if let Some(total_bytes) = meta.size {
                anyhow::ensure!(
                    transferred >= total_bytes,
                    "Incomplete download: {transferred}/{total_bytes} bytes"
                );
            }
            anyhow::ensure!(!cancel.load(Ordering::Relaxed), "Transfer cancelled");
            Ok(())
        }
        .await;

        drop(local_file);
        if let Err(err) = copy_res {
            let _ = tokio::fs::remove_file(&temp_local).await;
            return Err(err);
        }

        let rename_res = match tokio::fs::rename(&temp_local, local_path).await {
            Ok(()) => Ok(()),
            #[allow(unused_variables)]
            Err(first_err) => {
                #[cfg(windows)]
                {
                    if let Ok(mut perms) = tokio::fs::metadata(local_path).await.map(|m| m.permissions()) {
                        perms.set_readonly(false);
                        let _ = tokio::fs::set_permissions(local_path, perms).await;
                    }
                    let _ = tokio::fs::remove_file(local_path).await;
                    tokio::fs::rename(&temp_local, local_path).await
                }
                #[cfg(not(windows))]
                {
                    Err(first_err)
                }
            }
        };
        if let Err(err) = rename_res {
            let _ = tokio::fs::remove_file(&temp_local).await;
            return Err(err).context("Failed to finalize downloaded file");
        }

        tracker.finish(transferred);
        Ok(())
    }
}
