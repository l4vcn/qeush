pub mod auth_prompts;
pub mod local_pty;
pub mod manager;
pub mod ssh_client;
pub mod tmux;
pub mod zmodem;

use crate::models::SessionEvent;
use std::sync::Arc;
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

pub enum SessionControl {
    Input(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    ZmodemSend(Vec<String>),
    ZmodemReceive(String),
    ZmodemCancel,
}

pub struct SessionHandle {
    pub control_tx: mpsc::Sender<SessionControl>,
    pub shutdown_tx: oneshot::Sender<()>,
    pub ssh: Option<SshSession>,
}

#[derive(Clone)]
pub struct SshSession {
    pub handle: Arc<russh::client::Handle<ssh_client::SshClientHandler>>,
    pub host_id: Option<String>,
    pub default_remote_dir: Option<String>,
    host: String,
    port: u16,
    username: String,
    disconnect_note: ssh_client::DisconnectNote,
}

pub struct SessionOutput {
    channel: Channel<SessionEvent>,
    batch: Vec<u8>,
    flush_at: Option<Instant>,
    last_flush: Instant,
}

impl SessionOutput {
    pub fn new(channel: Channel<SessionEvent>) -> Self {
        let now = Instant::now();
        Self {
            channel,
            batch: Vec::with_capacity(16384),
            flush_at: None,
            last_flush: now.checked_sub(Duration::from_secs(1)).unwrap_or(now),
        }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        // Leading-edge flush: interactive keystroke echoes arrive in small chunks after
        // an idle gap and are dispatched immediately (0ms delay), while continuous bursts
        // coalesce within a tight 4ms window to keep high-volume logs fast.
        if self.batch.is_empty()
            && bytes.len() <= 2048
            && self.last_flush.elapsed() >= Duration::from_millis(4)
        {
            self.last_flush = Instant::now();
            let _ = self.channel.send(SessionEvent::Data {
                bytes: bytes.to_vec(),
            });
            return;
        }
        self.flush_at
            .get_or_insert_with(|| Instant::now() + Duration::from_millis(4));
        self.batch.extend_from_slice(bytes);
        if self.batch.len() >= 65536 {
            self.flush();
        }
    }

    pub async fn flush_due(&self) {
        match self.flush_at {
            Some(deadline) => tokio::time::sleep_until(deadline).await,
            None => std::future::pending().await,
        }
    }

    pub fn flush(&mut self) {
        self.flush_at = None;
        if !self.batch.is_empty() {
            self.last_flush = Instant::now();
            let _ = self.channel.send(SessionEvent::Data {
                bytes: std::mem::take(&mut self.batch),
            });
        }
    }

    pub fn status(&self, state: &str, message: String) {
        self.send_status(state, message, None);
    }

    pub fn transport_error(&self, message: String, retryable: bool) {
        self.send_status("error", message, retryable.then_some(true));
    }

    pub fn emit(&self, event: SessionEvent) {
        let _ = self.channel.send(event);
    }

    pub fn channel_clone(&self) -> Channel<SessionEvent> {
        self.channel.clone()
    }

    fn send_status(&self, state: &str, message: String, retryable: Option<bool>) {
        let _ = self.channel.send(SessionEvent::Status {
            state: state.to_string(),
            message: Some(message),
            retryable,
        });
    }
}
