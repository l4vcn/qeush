use crate::commands::AppState;
use crate::models::SessionEvent;
use anyhow::{bail, ensure, Context, Result};
use russh::client::{Handle, Handler};
use russh::ChannelMsg;
use serde::Serialize;
use std::collections::HashSet;
use std::time::Duration;
use tauri::{ipc::Channel, State, WebviewWindow};
use tokio::sync::watch;
use tokio::time::{timeout, timeout_at, Instant};

pub(super) const LIST_SESSIONS: &str =
    "env LC_ALL=C tmux -u list-sessions -F '#{session_id}\t#{session_name}'";
const LIST_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_LIST_BYTES: usize = 64 * 1024;
const MAX_SESSION_NAME_BYTES: usize = 512;

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct TmuxSession {
    id: String,
    name: String,
}

pub(super) struct TmuxSessionId(u32);

impl TmuxSessionId {
    pub(super) fn parse(id: &str) -> Option<Self> {
        let digits = id.strip_prefix('$')?;
        if digits.is_empty() || digits.len() > 10 || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        digits.parse().ok().map(Self)
    }

    pub(super) fn attach_command(self) -> String {
        format!("exec tmux attach-session -t '${}'", self.0)
    }
}

#[tauri::command]
pub async fn list_tmux_sessions(
    window: WebviewWindow,
    state: State<'_, AppState>,
    session_id: String,
) -> Result<Vec<TmuxSession>, String> {
    require_main_window(&window)?;
    let (session, lifetime) = state
        .session_manager
        .lease_ssh_session(&session_id)
        .ok_or_else(|| "The selected SSH session has closed".to_owned())?;
    collect_sessions(&session.handle, lifetime)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn attach_tmux_session(
    window: WebviewWindow,
    state: State<'_, AppState>,
    source_session_id: String,
    tmux_id: String,
    cols: u32,
    rows: u32,
    on_event: Channel<SessionEvent>,
) -> Result<String, String> {
    require_main_window(&window)?;
    let id = TmuxSessionId::parse(&tmux_id).ok_or_else(|| "Invalid tmux session ID".to_owned())?;
    state
        .session_manager
        .create_tmux_session(&source_session_id, id, cols, rows, on_event)
        .await
        .map_err(|error| format!("{error:#}"))
}

fn require_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("tmux is available in the main window".into());
    }
    Ok(())
}

pub(super) async fn collect_sessions<H: Handler>(
    ssh: &Handle<H>,
    mut lifetime: watch::Receiver<()>,
) -> Result<Vec<TmuxSession>> {
    let deadline = Instant::now() + LIST_TIMEOUT;
    let mut channel = tokio::select! {
        _ = lifetime.changed() => bail!("The selected SSH session has closed"),
        opened = timeout_at(deadline, ssh.channel_open_session()) => {
            opened.context("Opening the tmux list channel timed out")??
        }
    };
    let result = tokio::select! {
        _ = lifetime.changed() => Err(anyhow::anyhow!("The selected SSH session has closed")),
        collected = timeout_at(deadline, async {
            channel.exec(true, LIST_SESSIONS).await.context("Unable to request tmux sessions")?;
            let mut output = Vec::new();
            let mut diagnostics = Vec::new();
            let mut status = None;
            while let Some(message) = channel.wait().await {
                let (buffer, data) = match message {
                    ChannelMsg::Data { data } => (&mut output, data),
                    ChannelMsg::ExtendedData { data, .. } => (&mut diagnostics, data),
                    ChannelMsg::Failure => bail!("The SSH server did not allow the tmux list command"),
                    ChannelMsg::ExitStatus { exit_status } => {
                        status = Some(exit_status);
                        continue;
                    }
                    ChannelMsg::Close => break,
                    _ => continue,
                };
                ensure!(buffer.len() + data.len() <= MAX_LIST_BYTES, "tmux list output exceeded its limit");
                buffer.extend_from_slice(&data);
            }
            list_result(status, &output, &diagnostics)
        }) => collected.context("Listing tmux sessions timed out")?,
    };
    let _ = timeout(Duration::from_millis(300), channel.close()).await;
    result
}

fn list_result(status: Option<u32>, output: &[u8], diagnostics: &[u8]) -> Result<Vec<TmuxSession>> {
    match status {
        Some(0) => parse_sessions(output),
        Some(127) => bail!("TMUX_UNAVAILABLE: tmux is unavailable on the remote host"),
        Some(1)
            if String::from_utf8_lossy(diagnostics).lines().any(|line| {
                line.starts_with("no server running on ")
                    || (line.starts_with("error connecting to ")
                        && line.ends_with("(No such file or directory)"))
            }) =>
        {
            Ok(Vec::new())
        }
        _ => bail!("The remote host could not list tmux sessions"),
    }
}

fn parse_sessions(output: &[u8]) -> Result<Vec<TmuxSession>> {
    let output = std::str::from_utf8(output).context("Invalid tmux session list output")?;
    let mut seen = HashSet::new();
    Ok(output
        .lines()
        .filter_map(|line| {
            let (id, name) = line.split_once('\t')?;
            if TmuxSessionId::parse(id).is_none()
                || name.trim().is_empty()
                || name.len() > MAX_SESSION_NAME_BYTES
                || name.chars().any(char::is_control)
                || !seen.insert(id)
            {
                return None;
            }
            Some(TmuxSession {
                id: id.to_owned(),
                name: name.to_owned(),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_only_well_formed_tmux_list_rows() {
        assert_eq!(
            parse_sessions(
                "SSH banner\n$2\tTask A\n$3\t开发\n$2\t重复\ninvalid\tx\n$4\t\u{1b}x\n".as_bytes()
            )
            .unwrap(),
            vec![
                TmuxSession {
                    id: "$2".into(),
                    name: "Task A".into(),
                },
                TmuxSession {
                    id: "$3".into(),
                    name: "开发".into(),
                },
            ]
        );
    }

    #[test]
    fn attaches_only_by_a_literal_tmux_session_id() {
        assert_eq!(
            TmuxSessionId::parse("$12").unwrap().attach_command(),
            "exec tmux attach-session -t '$12'"
        );
        for invalid in ["12", "$", "$1;echo test", "$1'", "$1\n", "$4294967296"] {
            assert!(TmuxSessionId::parse(invalid).is_none());
        }
    }

    #[test]
    fn distinguishes_no_sessions_from_missing_tmux_or_rejected_exec() {
        assert!(
            list_result(Some(1), b"", b"no server running on /tmp/tmux/default\n")
                .unwrap()
                .is_empty()
        );
        assert!(list_result(Some(127), b"", b"").is_err());
        assert!(list_result(Some(1), b"", b"permission denied").is_err());
    }
}
