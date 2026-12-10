use crate::models::{HostProtocol, QuickConnectConfig, ResolvedConnectConfig, SessionEvent};
use crate::session::auth_prompts::AuthPromptContext;
use crate::session::local_pty::spawn_local_pty;
use crate::session::ssh_client::{spawn_ssh_session, spawn_tmux_session};
use crate::session::tmux::TmuxSessionId;
use crate::session::{SessionControl, SessionHandle, SshSession};
use crate::storage::hosts::HostStore;
use anyhow::{bail, Context, Result};
use dashmap::DashMap;
use std::sync::Arc;
use tauri::async_runtime::JoinHandle;
use tauri::ipc::Channel;
use tokio::sync::watch;
use uuid::Uuid;

pub struct SessionManager {
    sessions: Arc<DashMap<String, ManagedSession>>,
}

struct ManagedSession {
    handle: SessionHandle,
    // Removing the session drops the sender, ending tools even if they hold an SSH handle.
    tool_lifetime: watch::Sender<()>,
}

impl SessionManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(DashMap::new()),
        }
    }

    pub fn create_local_session(
        &self,
        cols: u32,
        rows: u32,
        cwd: Option<String>,
        on_event: Channel<SessionEvent>,
    ) -> Result<String> {
        let (handle, worker) = spawn_local_pty(cols, rows, cwd, on_event)?;
        Ok(self.register(handle, worker))
    }

    pub async fn create_ssh_session(
        &self,
        cfg: ResolvedConnectConfig,
        host_id: Option<&str>,
        host_store: Arc<HostStore>,
        cols: u32,
        rows: u32,
        on_event: Channel<SessionEvent>,
        auth_prompts: &AuthPromptContext,
    ) -> Result<String> {
        let (handle, worker) =
            spawn_ssh_session(cfg, host_id, host_store, cols, rows, on_event, auth_prompts).await?;
        Ok(self.register(handle, worker))
    }

    pub(super) async fn create_tmux_session(
        &self,
        source_session_id: &str,
        tmux_id: TmuxSessionId,
        cols: u32,
        rows: u32,
        on_event: Channel<SessionEvent>,
    ) -> Result<String> {
        let (ssh, lifetime) = self
            .lease_ssh_session(source_session_id)
            .context("The selected SSH session has closed")?;
        if lifetime.has_changed().is_err() {
            bail!("The selected SSH session has closed");
        }
        let (handle, worker) = spawn_tmux_session(ssh, tmux_id, cols, rows, on_event).await?;
        Ok(self.register(handle, worker))
    }

    fn register(&self, handle: SessionHandle, worker: JoinHandle<()>) -> String {
        let id = Uuid::new_v4().to_string();
        let (tool_lifetime, _) = watch::channel(());
        self.sessions.insert(
            id.clone(),
            ManagedSession {
                handle,
                tool_lifetime,
            },
        );
        let sessions = Arc::downgrade(&self.sessions);
        let worker_id = id.clone();
        tauri::async_runtime::spawn(async move {
            let _ = worker.await;
            if let Some(sessions) = sessions.upgrade() {
                sessions.remove(&worker_id);
            }
        });
        id
    }

    pub fn get_ssh_session(
        &self,
        session_id: &str,
        host_id: Option<&str>,
        quick: Option<&QuickConnectConfig>,
    ) -> Option<SshSession> {
        let session = self.sessions.get(session_id)?;
        let ssh = session.handle.ssh.as_ref()?;
        let same_target = match (host_id, quick) {
            (Some(id), _) => ssh.host_id.as_deref() == Some(id),
            (None, Some(config)) => {
                ssh.host_id.is_none()
                    && config.protocol == HostProtocol::Ssh
                    && ssh.host == config.host
                    && ssh.port == config.port
                    && ssh.username == config.username
            }
            (None, None) => true,
        };
        (same_target && !session.handle.control_tx.is_closed() && !ssh.handle.is_closed())
            .then(|| ssh.clone())
    }

    pub fn lease_ssh_session(&self, session_id: &str) -> Option<(SshSession, watch::Receiver<()>)> {
        let session = self.sessions.get(session_id)?;
        let ssh = session.handle.ssh.as_ref()?;
        (!session.handle.control_tx.is_closed() && !ssh.handle.is_closed())
            .then(|| (ssh.clone(), session.tool_lifetime.subscribe()))
    }

    pub async fn write(&self, session_id: &str, data: Vec<u8>) -> Result<()> {
        let tx = self
            .sessions
            .get(session_id)
            .map(|s| s.handle.control_tx.clone())
            .context("Session not found")?;
        tx.send(SessionControl::Input(data))
            .await
            .context("Failed to write to session")?;
        Ok(())
    }

    pub async fn broadcast_write(&self, session_ids: Vec<String>, data: Vec<u8>) -> Result<usize> {
        let mut senders = Vec::with_capacity(session_ids.len());
        for sid in session_ids {
            if let Some(entry) = self.sessions.get(&sid) {
                senders.push(entry.handle.control_tx.clone());
            }
        }
        let mut sent = 0usize;
        for tx in senders {
            if tx.send(SessionControl::Input(data.clone())).await.is_ok() {
                sent += 1;
            }
        }
        Ok(sent)
    }

    pub async fn resize(&self, session_id: &str, cols: u32, rows: u32) -> Result<()> {
        let tx = self
            .sessions
            .get(session_id)
            .map(|s| s.handle.control_tx.clone())
            .context("Session not found")?;
        tx.send(SessionControl::Resize { cols, rows })
            .await
            .context("Failed to resize session")?;
        Ok(())
    }

    pub async fn close(&self, session_id: &str) -> Result<()> {
        if let Some((_, session)) = self.sessions.remove(session_id) {
            let _ = session.handle.shutdown_tx.send(());
        }
        Ok(())
    }

    pub async fn zmodem_send_files(&self, session_id: &str, paths: Vec<String>) -> Result<()> {
        let tx = self
            .sessions
            .get(session_id)
            .map(|s| s.handle.control_tx.clone())
            .context("Session not found")?;
        tx.send(SessionControl::ZmodemSend(paths))
            .await
            .context("Failed to start ZMODEM upload")?;
        Ok(())
    }

    pub async fn zmodem_receive_dir(&self, session_id: &str, save_dir: String) -> Result<()> {
        let tx = self
            .sessions
            .get(session_id)
            .map(|s| s.handle.control_tx.clone())
            .context("Session not found")?;
        tx.send(SessionControl::ZmodemReceive(save_dir))
            .await
            .context("Failed to start ZMODEM download")?;
        Ok(())
    }

    pub async fn zmodem_cancel(&self, session_id: &str) -> Result<()> {
        let tx = self
            .sessions
            .get(session_id)
            .map(|s| s.handle.control_tx.clone())
            .context("Session not found")?;
        tx.send(SessionControl::ZmodemCancel)
            .await
            .context("Failed to cancel ZMODEM transfer")?;
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::time::Duration;
    use tauri::ipc::InvokeResponseBody;

    #[test]
    fn shell_exit_delivers_tail_output_and_removes_session() {
        tauri::async_runtime::block_on(async {
            let manager = SessionManager::new();
            let (event_tx, mut events) = tokio::sync::mpsc::unbounded_channel();
            let channel = Channel::new(move |response| {
                if let InvokeResponseBody::Json(json) = response {
                    let event: serde_json::Value = serde_json::from_str(&json).unwrap();
                    let _ = event_tx.send(event);
                }
                Ok(())
            });
            let id = manager.create_local_session(80, 24, None, channel).unwrap();
            let mut tool_lifetime = manager.sessions.get(&id).unwrap().tool_lifetime.subscribe();
            manager
                .write(&id, b"printf 'tail-%s\\n' 'output'; exit\n".to_vec())
                .await
                .unwrap();

            tokio::time::timeout(Duration::from_secs(5), async {
                let mut output = Vec::new();
                loop {
                    let event = events.recv().await.expect("shell should report its exit");
                    match event["type"].as_str() {
                        Some("data") => {
                            let bytes: Vec<u8> =
                                serde_json::from_value(event["bytes"].clone()).unwrap();
                            output.extend(bytes);
                        }
                        Some("status") if event["state"] == "closed" => {
                            assert!(String::from_utf8_lossy(&output).contains("tail-output"));
                            break;
                        }
                        _ => {}
                    }
                }
                assert!(tool_lifetime.changed().await.is_err());
                assert!(!manager.sessions.contains_key(&id));
            })
            .await
            .expect("exited shell should close and unregister");
        });
    }
}
