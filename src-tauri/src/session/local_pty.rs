use crate::models::SessionEvent;
use crate::session::{SessionControl, SessionHandle, SessionOutput};
use anyhow::{Context, Result};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io::{Read, Write};
use std::time::Duration;
use tauri::{async_runtime::JoinHandle, ipc::Channel};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{interval, MissedTickBehavior};

pub fn spawn_local_pty(
    cols: u32,
    rows: u32,
    cwd: Option<String>,
    on_event: Channel<SessionEvent>,
) -> Result<(SessionHandle, JoinHandle<()>)> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(pty_size(cols, rows))
        .context("Failed to open local PTY")?;

    let shell = default_shell();
    let mut cmd = CommandBuilder::new(&shell);
    #[cfg(unix)]
    cmd.arg("-l");

    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    if let Some(dir) = cwd {
        cmd.cwd(dir);
    } else if let Some(home) = dirs::home_dir() {
        cmd.cwd(home);
    }

    let mut reader = pair
        .master
        .try_clone_reader()
        .context("Failed to clone PTY reader")?;
    let mut writer = pair
        .master
        .take_writer()
        .context("Failed to take PTY writer")?;
    let mut child = pair
        .slave
        .spawn_command(cmd)
        .context("Failed to spawn local shell")?;
    drop(pair.slave);

    let (control_tx, mut control_rx) = mpsc::channel::<SessionControl>(256);
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel();
    let (input_tx, mut input_rx) = mpsc::channel::<Vec<u8>>(1);
    let (raw_out_tx, mut raw_out_rx) = mpsc::channel::<Vec<u8>>(256);
    let mut output = SessionOutput::new(on_event);
    output.status("connected", shell);

    // Blocking reader thread for PTY stdout
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if raw_out_tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });

    // A shell can stop reading input while it runs a command.
    std::thread::spawn(move || {
        while let Some(data) = input_rx.blocking_recv() {
            if writer.write_all(&data).is_err() || writer.flush().is_err() {
                break;
            }
        }
    });

    let master = pair.master;
    let worker = tauri::async_runtime::spawn(async move {
        let mut check_child = interval(Duration::from_millis(100));
        check_child.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut pending_input = None;

        let failure = loop {
            tokio::select! {
                _ = &mut shutdown_rx => break None,
                ctrl = control_rx.recv(), if pending_input.is_none() => {
                    match ctrl {
                        Some(SessionControl::Input(data)) => pending_input = Some(data),
                        Some(SessionControl::Resize { cols, rows }) => {
                            let _ = master.resize(pty_size(cols, rows));
                        }
                        Some(
                            SessionControl::ZmodemSend(_)
                            | SessionControl::ZmodemReceive(_)
                            | SessionControl::ZmodemCancel,
                        ) => {}
                        None => break None,
                    }
                }
                permit = input_tx.reserve(), if pending_input.is_some() => {
                    match permit {
                        Ok(permit) => {
                            if let Some(data) = pending_input.take() {
                                permit.send(data);
                            }
                        }
                        Err(_) => break Some("Failed to write to local shell".to_string()),
                    }
                }
                chunk = raw_out_rx.recv() => {
                    match chunk {
                        Some(chunk) => output.push(&chunk),
                        None => break None,
                    }
                }
                _ = check_child.tick() => {
                    match child.try_wait() {
                        Ok(Some(_)) => break None,
                        Ok(None) => {}
                        Err(err) => break Some(format!("Failed to check local shell: {err}")),
                    }
                }
                _ = output.flush_due() => output.flush(),
            }
        };

        drop(control_rx);
        drop(input_tx);
        let cleanup = tauri::async_runtime::spawn_blocking(move || {
            if !matches!(child.try_wait(), Ok(Some(_))) {
                let _ = child.kill();
                let _ = child.wait();
            }
            drop(master);
        });

        // Closing a Windows pseudoconsole requires its output to be drained.
        let drain_output = async {
            while let Some(chunk) = raw_out_rx.recv().await {
                output.push(&chunk);
            }
        };
        #[cfg(unix)]
        let _ = tokio::time::timeout(Duration::from_millis(250), drain_output).await;
        #[cfg(not(unix))]
        drain_output.await;
        let _ = cleanup.await;
        output.flush();
        match failure {
            Some(message) => output.status("error", message),
            None => output.status("closed", "Shell exited".to_string()),
        }
    });

    Ok((
        SessionHandle {
            control_tx,
            shutdown_tx,
            ssh: None,
        },
        worker,
    ))
}

fn pty_size(cols: u32, rows: u32) -> PtySize {
    PtySize {
        rows: rows.clamp(1, i16::MAX as u32) as u16,
        cols: cols.clamp(1, i16::MAX as u32) as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn default_shell() -> String {
    #[cfg(unix)]
    {
        let fallback = if cfg!(target_os = "macos") {
            "/bin/zsh"
        } else {
            "/bin/sh"
        };
        std::env::var("SHELL")
            .ok()
            .filter(|shell| !shell.is_empty())
            .unwrap_or_else(|| fallback.to_string())
    }
    #[cfg(windows)]
    {
        let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
        let ps_path = std::path::PathBuf::from(&system_root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if ps_path.exists() {
            return ps_path.to_string_lossy().to_string();
        }
        std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::SessionControl;

    #[test]
    fn spawn_local_pty_outside_tokio_context_does_not_panic() {
        // Explicitly run on a plain OS thread without entering a thread-local Tokio reactor,
        // reproducing the exact UI-thread condition that previously panicked.
        let join = std::thread::spawn(|| {
            let channel = Channel::new(|_msg| Ok(()));
            let (handle, worker) =
                spawn_local_pty(80, 24, None, channel).expect("local PTY should spawn");
            handle
                .control_tx
                .blocking_send(SessionControl::Resize {
                    cols: 100,
                    rows: 30,
                })
                .expect("resize should succeed");
            handle.shutdown_tx.send(()).expect("close should succeed");
            tauri::async_runtime::block_on(async {
                tokio::time::timeout(Duration::from_secs(5), worker)
                    .await
                    .expect("session should close")
                    .expect("worker should finish");
            });
        });
        join.join().expect("thread must not panic");
    }
}
