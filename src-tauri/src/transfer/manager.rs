use crate::models::{
    FileEntry, HostProtocol, ResolvedConnectConfig, TransferDirection, TransferProgressEvent,
    TransferStatus,
};
use crate::session::auth_prompts::AuthPromptContext;
use crate::session::ssh_client::SshClientHandler;
use crate::storage::hosts::HostStore;
use crate::transfer::ftp::connect_ftp_backend;
use crate::transfer::sftp::SftpDriver;
use crate::transfer::sftp_edit::{RemoteText, RemoteTextEncoding, RemoteTextError};
use crate::transfer::RemoteFileOps;
use anyhow::{Context, Result};
use dashmap::mapref::entry::Entry;
use dashmap::DashMap;
use russh::client::Handle;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::ipc::Channel;
use tokio::sync::{Mutex, Semaphore};
use uuid::Uuid;

const MAX_CONCURRENT_TRANSFERS_PER_CONN: usize = 3;

pub struct FileManager {
    connections: DashMap<String, Arc<Box<dyn RemoteFileOps>>>,
    semaphores: DashMap<String, Arc<Semaphore>>,
    cancellations: Arc<DashMap<String, Arc<AtomicBool>>>,
    text_save: Mutex<()>,
}

impl FileManager {
    pub fn new() -> Self {
        Self {
            connections: DashMap::new(),
            semaphores: DashMap::new(),
            cancellations: Arc::new(DashMap::new()),
            text_save: Mutex::new(()),
        }
    }

    pub async fn connect_from_config(
        &self,
        cfg: &ResolvedConnectConfig,
        host_store: Arc<HostStore>,
        auth_prompts: &AuthPromptContext,
    ) -> Result<(String, String)> {
        let driver: Box<dyn RemoteFileOps> = match cfg.protocol {
            HostProtocol::Ssh => {
                Box::new(SftpDriver::connect_from_config(cfg, host_store, auth_prompts).await?)
            }
            HostProtocol::Ftp | HostProtocol::Ftps => connect_ftp_backend(cfg).await?,
        };
        let home = driver.home_dir().await.unwrap_or_else(|_| "/".to_string());
        let id = Uuid::new_v4().to_string();
        self.connections.insert(id.clone(), Arc::new(driver));
        Ok((id, home))
    }

    pub async fn connect_from_ssh_handle(
        &self,
        handle: Arc<Handle<SshClientHandler>>,
    ) -> Result<(String, String)> {
        let driver: Box<dyn RemoteFileOps> = Box::new(SftpDriver::from_ssh_handle(handle).await?);
        let home = driver.home_dir().await.unwrap_or_else(|_| "/".to_string());
        let id = Uuid::new_v4().to_string();
        self.connections.insert(id.clone(), Arc::new(driver));
        Ok((id, home))
    }

    pub fn disconnect(&self, conn_id: &str) {
        self.connections.remove(conn_id);
        self.semaphores.remove(conn_id);
    }

    fn get_conn(&self, conn_id: &str) -> Result<Arc<Box<dyn RemoteFileOps>>> {
        self.connections
            .get(conn_id)
            .map(|r| r.clone())
            .context("Remote file connection not found")
    }

    pub async fn list_dir(&self, conn_id: &str, path: &str) -> Result<Vec<FileEntry>> {
        self.get_conn(conn_id)?.list_dir(path).await
    }

    pub async fn mkdir(&self, conn_id: &str, path: &str) -> Result<()> {
        self.get_conn(conn_id)?.mkdir(path).await
    }

    pub async fn rename(&self, conn_id: &str, old_path: &str, new_path: &str) -> Result<()> {
        self.get_conn(conn_id)?.rename(old_path, new_path).await
    }

    pub async fn delete(&self, conn_id: &str, path: &str, is_dir: bool) -> Result<()> {
        self.get_conn(conn_id)?.delete(path, is_dir).await
    }

    pub async fn chmod(&self, conn_id: &str, path: &str, mode: u32) -> Result<()> {
        self.get_conn(conn_id)?.chmod(path, mode).await
    }

    pub async fn read_text(
        &self,
        conn_id: &str,
        path: &str,
    ) -> Result<RemoteText, RemoteTextError> {
        self.get_conn(conn_id)
            .map_err(|_| RemoteTextError::Disconnected)?
            .read_text(path)
            .await
    }

    pub async fn save_text(
        &self,
        conn_id: &str,
        path: &str,
        revision: &str,
        text: &str,
        encoding: Option<RemoteTextEncoding>,
    ) -> Result<RemoteText, RemoteTextError> {
        let _save = self.text_save.lock().await;
        self.get_conn(conn_id)
            .map_err(|_| RemoteTextError::Disconnected)?
            .save_text(path, revision, text, encoding)
            .await
    }

    pub fn start_transfer(
        &self,
        conn_id: &str,
        task_id: String,
        direction: TransferDirection,
        local_path: String,
        remote_path: String,
        on_progress: Channel<TransferProgressEvent>,
    ) -> Result<()> {
        let conn = self.get_conn(conn_id)?;
        let sem = self
            .semaphores
            .entry(conn_id.to_string())
            .or_insert_with(|| Arc::new(Semaphore::new(MAX_CONCURRENT_TRANSFERS_PER_CONN)))
            .clone();
        let cancel = Arc::new(AtomicBool::new(false));
        match self.cancellations.entry(task_id.clone()) {
            Entry::Vacant(entry) => entry.insert(cancel.clone()),
            Entry::Occupied(_) => anyhow::bail!("Transfer task is already active"),
        };

        let cancellations = Arc::clone(&self.cancellations);
        let tid = task_id.clone();

        tauri::async_runtime::spawn(async move {
            let permit = loop {
                if cancel.load(Ordering::Relaxed) {
                    cancellations.remove(&tid);
                    let _ = on_progress.send(TransferProgressEvent {
                        task_id: tid,
                        bytes_transferred: 0,
                        total_bytes: 0,
                        speed_bytes_per_sec: 0,
                        status: TransferStatus::Cancelled,
                        error: Some("Transfer cancelled".to_string()),
                    });
                    return;
                }
                match tokio::time::timeout(
                    std::time::Duration::from_millis(150),
                    sem.clone().acquire_owned(),
                )
                .await
                {
                    Ok(Ok(p)) => break p,
                    Ok(Err(_)) => {
                        cancellations.remove(&tid);
                        return;
                    }
                    Err(_) => continue,
                }
            };

            let res = match direction {
                TransferDirection::Upload => {
                    conn.upload(
                        Path::new(&local_path),
                        &remote_path,
                        cancel.clone(),
                        &tid,
                        &on_progress,
                    )
                    .await
                }
                TransferDirection::Download => {
                    conn.download(
                        &remote_path,
                        Path::new(&local_path),
                        cancel.clone(),
                        &tid,
                        &on_progress,
                    )
                    .await
                }
            };

            drop(permit);
            cancellations.remove(&tid);

            if let Err(err) = res {
                let status = if cancel.load(Ordering::Relaxed) {
                    TransferStatus::Cancelled
                } else {
                    TransferStatus::Failed
                };
                let _ = on_progress.send(TransferProgressEvent {
                    task_id: tid,
                    bytes_transferred: 0,
                    total_bytes: 0,
                    speed_bytes_per_sec: 0,
                    status,
                    error: Some(err.to_string()),
                });
            }
        });

        Ok(())
    }

    pub fn cancel_transfer(&self, task_id: &str) {
        if let Some(flag) = self.cancellations.get(task_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
}
