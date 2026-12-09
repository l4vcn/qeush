use crate::commands::AppState;
use crate::session::SshSession;
use anyhow::{bail, ensure, Context, Result};
use russh::client::{Handle, Handler};
use russh::ChannelMsg;
use serde::Serialize;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{State, WebviewWindow};
use tokio::io::{copy_bidirectional, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{watch, Semaphore};
use tokio::task::JoinSet;
use tokio::time::{timeout, Instant};

const MAX_FORWARDS: usize = 16;
const MAX_FORWARD_CONNECTIONS: usize = 16;
const CHANNEL_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_METRICS_BYTES: usize = 4096;

pub struct SessionToolsState {
    forwards: ForwardRegistry,
    socks_proxies: SocksRegistry,
    metric_slots: Semaphore,
}

impl Default for SessionToolsState {
    fn default() -> Self {
        Self {
            forwards: Arc::default(),
            socks_proxies: Arc::default(),
            metric_slots: Semaphore::new(8),
        }
    }
}

type ForwardRegistry = Arc<Mutex<HashMap<String, Arc<ForwardTask>>>>;
type SocksRegistry = Arc<Mutex<HashMap<String, Arc<SocksTask>>>>;

struct SocksTask {
    id: String,
    session_id: String,
    local_port: u16,
    last_error: Mutex<Option<String>>,
    stop: watch::Sender<bool>,
    finished: watch::Receiver<()>,
}

impl SocksTask {
    fn info(&self) -> SocksProxyInfo {
        SocksProxyInfo {
            id: self.id.clone(),
            local_port: self.local_port,
            last_error: self.last_error.lock().ok().and_then(|value| value.clone()),
        }
    }

    fn set_error(&self, error: Option<String>) {
        if let Ok(mut current) = self.last_error.lock() {
            *current = error.map(|message| message.chars().take(300).collect());
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SocksProxyInfo {
    id: String,
    local_port: u16,
    last_error: Option<String>,
}

struct ForwardTask {
    id: String,
    session_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    last_error: Mutex<Option<String>>,
    stop: watch::Sender<bool>,
    finished: watch::Receiver<()>,
}

impl ForwardTask {
    fn info(&self) -> LocalForwardInfo {
        LocalForwardInfo {
            id: self.id.clone(),
            local_port: self.local_port,
            remote_host: self.remote_host.clone(),
            remote_port: self.remote_port,
            last_error: self.last_error.lock().ok().and_then(|value| value.clone()),
        }
    }

    fn set_error(&self, error: Option<String>) {
        if let Ok(mut current) = self.last_error.lock() {
            *current = error.map(|message| message.chars().take(300).collect());
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalForwardInfo {
    id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
    last_error: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerMetrics {
    cpu_total_ticks: u64,
    cpu_idle_ticks: u64,
    memory_total_bytes: u64,
    memory_used_bytes: u64,
    disk_total_bytes: u64,
    disk_used_bytes: u64,
}

fn require_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Session tools are available in the main window".into());
    }
    Ok(())
}

fn live_session(
    state: &AppState,
    session_id: &str,
) -> Result<(SshSession, watch::Receiver<()>), String> {
    state
        .session_manager
        .lease_ssh_session(session_id)
        .filter(|(_, lifetime)| lifetime.has_changed().is_ok())
        .ok_or_else(|| "The selected SSH session has closed".to_owned())
}

fn destination_host(raw: &str) -> Result<String, String> {
    let host = raw.trim();
    let ip = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    if ip.parse::<IpAddr>().is_ok() {
        return Ok(ip.to_owned());
    }
    let name = host.strip_suffix('.').unwrap_or(host);
    if name.is_empty()
        || name.len() > 253
        || !name.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
    {
        return Err("Use a destination hostname or IP address".into());
    }
    Ok(host.to_owned())
}

#[tauri::command]
pub async fn start_local_forward(
    window: WebviewWindow,
    state: State<'_, AppState>,
    tools: State<'_, SessionToolsState>,
    session_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
) -> Result<LocalForwardInfo, String> {
    require_main_window(&window)?;
    let host = destination_host(&remote_host)?;
    if remote_port == 0 {
        return Err("The destination port must be between 1 and 65535".into());
    }
    let (ssh, lifetime) = live_session(&state, &session_id)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, local_port))
        .await
        .map_err(|error| format!("Unable to bind the local port: {error}"))?;
    let local_port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let (stop, stop_rx) = watch::channel(false);
    let (finished, finished_rx) = watch::channel(());
    let forward_id = uuid::Uuid::new_v4().to_string();
    let task = Arc::new(ForwardTask {
        id: forward_id.clone(),
        session_id: session_id.clone(),
        local_port,
        remote_host: host,
        remote_port,
        stop,
        finished: finished_rx,
        last_error: Mutex::default(),
    });
    {
        let mut forwards = tools
            .forwards
            .lock()
            .map_err(|_| "Port forwarding state unavailable")?;
        if forwards.len() >= MAX_FORWARDS {
            return Err("Too many active local forwards".into());
        }
        if lifetime.has_changed().is_err() {
            return Err("The selected SSH session has closed".into());
        }
        forwards.insert(forward_id.clone(), task.clone());
    }

    let info = task.info();
    let forwards = tools.forwards.clone();
    tauri::async_runtime::spawn(async move {
        run_forward(listener, ssh.handle, lifetime, stop_rx, task).await;
        if let Ok(mut registry) = forwards.lock() {
            registry.remove(&forward_id);
        }
        drop(finished);
    });
    Ok(info)
}

#[tauri::command]
pub fn get_local_forward(
    window: WebviewWindow,
    tools: State<'_, SessionToolsState>,
    session_id: String,
) -> Result<Option<LocalForwardInfo>, String> {
    require_main_window(&window)?;
    let forwards = tools
        .forwards
        .lock()
        .map_err(|_| "Port forwarding state unavailable")?;
    Ok(forwards
        .values()
        .find(|task| task.session_id == session_id)
        .map(|task| task.info()))
}

#[tauri::command]
pub fn list_local_forwards(
    window: WebviewWindow,
    tools: State<'_, SessionToolsState>,
    session_id: String,
) -> Result<Vec<LocalForwardInfo>, String> {
    require_main_window(&window)?;
    let forwards = tools
        .forwards
        .lock()
        .map_err(|_| "Port forwarding state unavailable")?;
    let mut items: Vec<LocalForwardInfo> = forwards
        .values()
        .filter(|task| task.session_id == session_id)
        .map(|task| task.info())
        .collect();
    items.sort_by_key(|item| item.local_port);
    Ok(items)
}

#[tauri::command]
pub async fn stop_local_forward(
    window: WebviewWindow,
    tools: State<'_, SessionToolsState>,
    session_id: String,
    forward_id: Option<String>,
) -> Result<(), String> {
    require_main_window(&window)?;
    let task = {
        let forwards = tools
            .forwards
            .lock()
            .map_err(|_| "Port forwarding state unavailable")?;
        if let Some(ref fid) = forward_id {
            forwards.get(fid).cloned()
        } else {
            forwards
                .values()
                .find(|t| t.session_id == session_id)
                .cloned()
        }
    };
    if let Some(task) = task {
        let mut finished = task.finished.clone();
        let _ = task.stop.send(true);
        timeout(Duration::from_secs(2), finished.changed())
            .await
            .map_err(|_| "The local forward is still closing")?
            .ok();
    }
    Ok(())
}

#[tauri::command]
pub async fn start_socks5_proxy(
    window: WebviewWindow,
    state: State<'_, AppState>,
    tools: State<'_, SessionToolsState>,
    session_id: String,
    local_port: u16,
) -> Result<SocksProxyInfo, String> {
    require_main_window(&window)?;
    let (ssh, lifetime) = live_session(&state, &session_id)?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, local_port))
        .await
        .map_err(|error| format!("Unable to bind SOCKS5 local port: {error}"))?;
    let bound_port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let (stop, stop_rx) = watch::channel(false);
    let (finished, finished_rx) = watch::channel(());
    let proxy_id = uuid::Uuid::new_v4().to_string();
    let task = Arc::new(SocksTask {
        id: proxy_id.clone(),
        session_id: session_id.clone(),
        local_port: bound_port,
        last_error: Mutex::default(),
        stop,
        finished: finished_rx,
    });
    {
        let mut proxies = tools
            .socks_proxies
            .lock()
            .map_err(|_| "SOCKS5 proxy state unavailable")?;
        if proxies.len() >= MAX_FORWARDS {
            return Err("Too many active SOCKS5 proxies".into());
        }
        if lifetime.has_changed().is_err() {
            return Err("The selected SSH session has closed".into());
        }
        proxies.insert(proxy_id.clone(), task.clone());
    }

    let info = task.info();
    let proxies = tools.socks_proxies.clone();
    tauri::async_runtime::spawn(async move {
        run_socks5(listener, ssh.handle, lifetime, stop_rx, task).await;
        if let Ok(mut registry) = proxies.lock() {
            registry.remove(&proxy_id);
        }
        drop(finished);
    });
    Ok(info)
}

#[tauri::command]
pub fn list_socks5_proxies(
    window: WebviewWindow,
    tools: State<'_, SessionToolsState>,
    session_id: String,
) -> Result<Vec<SocksProxyInfo>, String> {
    require_main_window(&window)?;
    let proxies = tools
        .socks_proxies
        .lock()
        .map_err(|_| "SOCKS5 proxy state unavailable")?;
    let mut items: Vec<SocksProxyInfo> = proxies
        .values()
        .filter(|task| task.session_id == session_id)
        .map(|task| task.info())
        .collect();
    items.sort_by_key(|item| item.local_port);
    Ok(items)
}

#[tauri::command]
pub async fn stop_socks5_proxy(
    window: WebviewWindow,
    tools: State<'_, SessionToolsState>,
    proxy_id: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    let task = tools
        .socks_proxies
        .lock()
        .map_err(|_| "SOCKS5 proxy state unavailable")?
        .get(&proxy_id)
        .cloned();
    if let Some(task) = task {
        let mut finished = task.finished.clone();
        let _ = task.stop.send(true);
        timeout(Duration::from_secs(2), finished.changed())
            .await
            .map_err(|_| "SOCKS5 proxy is still closing")?
            .ok();
    }
    Ok(())
}

async fn run_socks5<H: Handler + 'static>(
    listener: TcpListener,
    ssh: Arc<Handle<H>>,
    mut lifetime: watch::Receiver<()>,
    mut stop: watch::Receiver<bool>,
    task: Arc<SocksTask>,
) {
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            _ = lifetime.changed() => break,
            _ = clients.join_next(), if !clients.is_empty() => {},
            connection = listener.accept() => {
                let Ok((socket, peer)) = connection else { break };
                if clients.len() < MAX_FORWARD_CONNECTIONS {
                    let ssh = ssh.clone();
                    let task = task.clone();
                    clients.spawn(async move {
                        handle_socks5_client(socket, peer.port(), ssh, task).await;
                    });
                }
            }
        }
    }
    drop(listener);
    clients.shutdown().await;
}

async fn handle_socks5_client<H: Handler, S: AsyncRead + AsyncWrite + Unpin>(
    mut socket: S,
    origin_port: u16,
    ssh: Arc<Handle<H>>,
    task: Arc<SocksTask>,
) {
    let mut header = [0u8; 2];
    if socket.read_exact(&mut header).await.is_err() || header[0] != 0x05 {
        return;
    }
    let nmethods = header[1] as usize;
    let mut methods = vec![0u8; nmethods];
    if socket.read_exact(&mut methods).await.is_err() {
        return;
    }
    if !methods.contains(&0x00) {
        let _ = socket.write_all(&[0x05, 0xFF]).await;
        return;
    }
    if socket.write_all(&[0x05, 0x00]).await.is_err() {
        return;
    }

    let mut req = [0u8; 4];
    if socket.read_exact(&mut req).await.is_err() || req[0] != 0x05 || req[1] != 0x01 {
        let _ = socket
            .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return;
    }

    let target_host = match req[3] {
        0x01 => {
            let mut ip = [0u8; 4];
            if socket.read_exact(&mut ip).await.is_err() {
                return;
            }
            Ipv4Addr::from(ip).to_string()
        }
        0x03 => {
            let mut len = [0u8; 1];
            if socket.read_exact(&mut len).await.is_err() {
                return;
            }
            let mut domain = vec![0u8; len[0] as usize];
            if socket.read_exact(&mut domain).await.is_err() {
                return;
            }
            match String::from_utf8(domain) {
                Ok(s) => s,
                Err(_) => return,
            }
        }
        0x04 => {
            let mut ip = [0u8; 16];
            if socket.read_exact(&mut ip).await.is_err() {
                return;
            }
            Ipv6Addr::from(ip).to_string()
        }
        _ => {
            let _ = socket
                .write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return;
        }
    };

    let mut port_buf = [0u8; 2];
    if socket.read_exact(&mut port_buf).await.is_err() {
        return;
    }
    let target_port = u16::from_be_bytes(port_buf);

    let channel = timeout(
        CHANNEL_TIMEOUT,
        ssh.channel_open_direct_tcpip(
            target_host.as_str(),
            u32::from(target_port),
            "127.0.0.1",
            u32::from(origin_port),
        ),
    )
    .await;

    match channel {
        Ok(Ok(channel)) => {
            task.set_error(None);
            if socket
                .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .is_err()
            {
                return;
            }
            let mut stream = channel.into_stream();
            let _ = copy_bidirectional(&mut socket, &mut stream).await;
        }
        Ok(Err(error)) => {
            task.set_error(Some(format!("SOCKS5 connect {target_host}:{target_port} failed: {error}")));
            let _ = socket
                .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
        }
        Err(_) => {
            task.set_error(Some(format!("SOCKS5 connect {target_host}:{target_port} timed out")));
            let _ = socket
                .write_all(&[0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
        }
    }
}

async fn run_forward<H: Handler + 'static>(
    listener: TcpListener,
    ssh: Arc<Handle<H>>,
    mut lifetime: watch::Receiver<()>,
    mut stop: watch::Receiver<bool>,
    task: Arc<ForwardTask>,
) {
    let mut clients = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            _ = lifetime.changed() => break,
            _ = clients.join_next(), if !clients.is_empty() => {},
            connection = listener.accept() => {
                let Ok((socket, peer)) = connection else { break };
                if clients.len() < MAX_FORWARD_CONNECTIONS {
                    let ssh = ssh.clone();
                    let task = task.clone();
                    clients.spawn(async move { forward_connection(socket, peer.port(), ssh, task).await });
                }
            }
        }
    }
    drop(listener);
    clients.shutdown().await;
}

async fn forward_connection<H: Handler, S: AsyncRead + AsyncWrite + Unpin>(
    mut socket: S,
    origin_port: u16,
    ssh: Arc<Handle<H>>,
    task: Arc<ForwardTask>,
) {
    let channel = timeout(
        CHANNEL_TIMEOUT,
        ssh.channel_open_direct_tcpip(
            task.remote_host.as_str(),
            u32::from(task.remote_port),
            "127.0.0.1",
            u32::from(origin_port),
        ),
    )
    .await;
    match channel {
        Ok(Ok(channel)) => {
            task.set_error(None);
            let mut stream = channel.into_stream();
            let _ = copy_bidirectional(&mut socket, &mut stream).await;
        }
        Ok(Err(error)) => task.set_error(Some(format!(
            "The SSH server could not open the destination: {error}"
        ))),
        Err(_) => task.set_error(Some(
            "The SSH server timed out opening the destination".into(),
        )),
    }
}

// One short, read-only SSH exec. CPU utilization is computed from successive tick counters.
const METRICS_COMMAND: &str = r#"/bin/sh -c '
LC_ALL=C
export LC_ALL
[ -r /proc/stat ] && [ -r /proc/meminfo ] || exit 42
read -r signature user nice system idle iowait irq softirq steal remaining < /proc/stat || exit 42
[ "$signature" = cpu ] || exit 42
printf "CPU %s %s %s %s %s %s %s %s\n" "$user" "$nice" "$system" "$idle" "$iowait" "$irq" "$softirq" "$steal"
total_memory= available_memory=
while read -r key value rest; do
    case "$key" in
        MemTotal:) total_memory=$value ;;
        MemAvailable:) available_memory=$value; break ;;
    esac
done < /proc/meminfo
printf "MEM %s %s\n" "$total_memory" "$available_memory"
df -Pk / | {
    read -r header && read -r filesystem total used rest || exit 43
    printf "DISK %s %s\n" "$total" "$used"
}
'"#;

#[tauri::command]
pub async fn sample_server_metrics(
    window: WebviewWindow,
    state: State<'_, AppState>,
    tools: State<'_, SessionToolsState>,
    session_id: String,
) -> Result<ServerMetrics, String> {
    require_main_window(&window)?;
    let _slot = tools
        .metric_slots
        .try_acquire()
        .map_err(|_| "Too many concurrent server samples")?;
    let (ssh, lifetime) = live_session(&state, &session_id)?;
    collect_metrics(ssh.handle, lifetime)
        .await
        .map_err(|error| format!("{error:#}"))
}

async fn collect_metrics<H: Handler>(
    ssh: Arc<Handle<H>>,
    mut lifetime: watch::Receiver<()>,
) -> Result<ServerMetrics> {
    let deadline = Instant::now() + CHANNEL_TIMEOUT;
    let mut channel = tokio::select! {
        _ = lifetime.changed() => bail!("The selected SSH session has closed"),
        opened = tokio::time::timeout_at(deadline, ssh.channel_open_session()) => {
            opened.context("Opening the metrics channel timed out")??
        }
    };
    let result = tokio::select! {
        _ = lifetime.changed() => Err(anyhow::anyhow!("The selected SSH session has closed")),
        sampled = tokio::time::timeout_at(deadline, async {
            channel.exec(true, METRICS_COMMAND).await.context("Unable to request server metrics")?;
            let mut output = Vec::new();
            let mut total_bytes = 0;
            let mut status = None;
            while let Some(message) = channel.wait().await {
                match message {
                    ChannelMsg::Data { data } => {
                        total_bytes += data.len();
                        ensure!(total_bytes <= MAX_METRICS_BYTES, "Server metrics output exceeded its limit");
                        output.extend_from_slice(&data);
                    }
                    ChannelMsg::ExtendedData { data, .. } => {
                        total_bytes += data.len();
                        ensure!(total_bytes <= MAX_METRICS_BYTES, "Server metrics output exceeded its limit");
                    }
                    ChannelMsg::Failure => bail!("The SSH server does not allow the metrics command"),
                    ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            if status == Some(42) {
                bail!("Metrics require a remote Linux host with /proc available");
            }
            ensure!(status == Some(0), "The remote host could not provide metrics");
            parse_metrics(&output)
        }) => sampled.unwrap_or_else(|_| Err(anyhow::anyhow!("Collecting server metrics timed out"))),
    };
    let _ = timeout(Duration::from_millis(300), channel.close()).await;
    result
}

fn parse_metrics(output: &[u8]) -> Result<ServerMetrics> {
    fn values<const N: usize>(payload: &str) -> Result<[u64; N]> {
        let mut tokens = payload.split_ascii_whitespace();
        let mut values = [0; N];
        for value in &mut values {
            *value = tokens
                .next()
                .context("Incomplete metrics output")?
                .parse()?;
        }
        ensure!(tokens.next().is_none(), "Unexpected metrics output");
        Ok(values)
    }

    let output = std::str::from_utf8(output).context("Invalid metrics output")?;
    let mut cpu = None;
    let mut memory = None;
    let mut disk = None;
    for line in output.lines() {
        if let Some(payload) = line.strip_prefix("CPU ") {
            ensure!(cpu.is_none(), "Duplicate CPU output");
            cpu = Some(values::<8>(payload)?);
        } else if let Some(payload) = line.strip_prefix("MEM ") {
            ensure!(memory.is_none(), "Duplicate memory output");
            memory = Some(values::<2>(payload)?);
        } else if let Some(payload) = line.strip_prefix("DISK ") {
            ensure!(disk.is_none(), "Duplicate disk output");
            disk = Some(values::<2>(payload)?);
        }
    }
    let cpu = cpu.context("CPU metrics missing")?;
    let [memory_total, memory_available] = memory.context("Memory metrics missing")?;
    let [disk_total, disk_used] = disk.context("Root disk metrics missing")?;
    let total_ticks = cpu
        .into_iter()
        .try_fold(0u64, u64::checked_add)
        .context("Invalid CPU counters")?;
    let idle_ticks = cpu[3] + cpu[4];
    ensure!(
        total_ticks > 0 && memory_total > 0 && disk_total > 0,
        "Invalid metrics totals"
    );
    ensure!(
        memory_available <= memory_total && disk_used <= disk_total,
        "Inconsistent metrics"
    );
    let to_bytes = |kib: u64| kib.checked_mul(1024).context("Invalid metrics size");
    Ok(ServerMetrics {
        cpu_total_ticks: total_ticks,
        cpu_idle_ticks: idle_ticks,
        memory_total_bytes: to_bytes(memory_total)?,
        memory_used_bytes: to_bytes(memory_total - memory_available)?,
        disk_total_bytes: to_bytes(disk_total)?,
        disk_used_bytes: to_bytes(disk_used)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::keys::{
        ssh_key::private::Ed25519Keypair, PrivateKey, PublicKey, PublicKeyOrCertificate,
    };
    use russh::{client, server, Channel, ChannelId, ChannelOpenFailure};
    use tokio::io::{copy, duplex, split, AsyncReadExt, AsyncWriteExt};

    const SAMPLE: &[u8] = b"CPU 15 1 5 80 2 0 3 0\nMEM 8000 3000\nDISK 5000 2500\n";

    struct FixturePeer(PublicKey);

    impl client::Handler for FixturePeer {
        type Error = russh::Error;

        async fn check_server_key(
            &mut self,
            offered: &PublicKeyOrCertificate,
        ) -> Result<bool, Self::Error> {
            Ok(matches!(offered, PublicKeyOrCertificate::PublicKey { key, .. } if key == &self.0))
        }
    }

    struct FixtureServer;

    impl server::Handler for FixtureServer {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            username: &str,
            password: &str,
        ) -> Result<server::Auth, Self::Error> {
            Ok(if username == "test" && password == "fixture" {
                server::Auth::Accept
            } else {
                server::Auth::reject()
            })
        }

        async fn channel_open_session(
            &mut self,
            _: Channel<server::Msg>,
            reply: server::ChannelOpenHandle,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn channel_open_direct_tcpip(
            &mut self,
            channel: Channel<server::Msg>,
            host: &str,
            port: u32,
            _: &str,
            origin_port: u32,
            reply: server::ChannelOpenHandle,
            _: &mut server::Session,
        ) -> Result<(), Self::Error> {
            if (host, port, origin_port) != ("service.fixture.invalid", 4321, 8765) {
                reply
                    .reject(ChannelOpenFailure::AdministrativelyProhibited)
                    .await;
                return Ok(());
            }
            reply.accept().await;
            tokio::spawn(async move {
                let (mut input, mut output) = split(channel.into_stream());
                let _ = copy(&mut input, &mut output).await;
                let _ = output.shutdown().await;
            });
            Ok(())
        }

        async fn exec_request(
            &mut self,
            channel: ChannelId,
            command: &[u8],
            session: &mut server::Session,
        ) -> Result<(), Self::Error> {
            if command != METRICS_COMMAND.as_bytes() {
                return session.channel_failure(channel);
            }
            session.channel_success(channel)?;
            session.data(channel, SAMPLE)?;
            session.exit_status_request(channel, 0)?;
            session.eof(channel)?;
            session.close(channel)
        }
    }

    async fn fixture_client() -> Arc<Handle<FixturePeer>> {
        let key = PrivateKey::from(Ed25519Keypair::from_seed(&[31; 32]));
        let peer = FixturePeer(key.public_key().clone());
        let (client_io, server_io) = duplex(65536);
        tokio::spawn(async move {
            let config = Arc::new(server::Config {
                keys: vec![key],
                ..Default::default()
            });
            let _ = server::run_stream(config, server_io, FixtureServer)
                .await
                .unwrap()
                .await;
        });
        let mut client =
            client::connect_stream(Arc::new(client::Config::default()), client_io, peer)
                .await
                .unwrap();
        assert!(client
            .authenticate_password("test", "fixture")
            .await
            .unwrap()
            .success());
        Arc::new(client)
    }

    #[tokio::test]
    async fn metrics_exec_collects_the_fixed_sample_over_an_authenticated_channel() {
        let client = fixture_client().await;
        let (_lifetime, receiver) = watch::channel(());
        let metrics = collect_metrics(client, receiver).await.unwrap();
        assert_eq!(metrics, parse_metrics(SAMPLE).unwrap());
    }

    #[tokio::test]
    async fn local_client_bytes_roundtrip_through_the_selected_ssh_destination() {
        let client = fixture_client().await;
        let (mut local, socket) = duplex(16384);
        let (stop, _) = watch::channel(false);
        let (_finished, finished) = watch::channel(());
        let task = Arc::new(ForwardTask {
            id: "fixture-forward".into(),
            session_id: "fixture-session".into(),
            local_port: 8765,
            remote_host: "service.fixture.invalid".into(),
            remote_port: 4321,
            last_error: Mutex::default(),
            stop,
            finished,
        });
        let worker = tokio::spawn(forward_connection(socket, 8765, client, task.clone()));
        local.write_all(b"fixture tunnel bytes").await.unwrap();
        let mut response = [0; 20];
        timeout(Duration::from_secs(2), local.read_exact(&mut response))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(&response, b"fixture tunnel bytes");
        local.shutdown().await.unwrap();
        timeout(Duration::from_secs(2), worker)
            .await
            .unwrap()
            .unwrap();
        assert!(task.info().last_error.is_none());
    }

    #[test]
    fn validates_forward_destinations_without_shell_interpretation() {
        assert_eq!(destination_host(" [::1] ").unwrap(), "::1");
        assert_eq!(destination_host("db.internal.").unwrap(), "db.internal.");
        for invalid in [
            "",
            "https://db",
            "db:5432",
            "user@db",
            "db\nother",
            "db; other",
            "-db",
            "db..internal",
        ] {
            assert!(destination_host(invalid).is_err(), "accepted {invalid:?}");
        }
    }

    #[test]
    fn parses_read_only_metrics_and_rejects_incomplete_or_impossible_values() {
        let metrics =
            parse_metrics(b"Login banner\nCPU 15 1 5 80 2 0 3 0\nMEM 8000 3000\nDISK 5000 2500\n")
                .unwrap();
        assert_eq!(metrics.cpu_total_ticks, 106);
        assert_eq!(metrics.cpu_idle_ticks, 82);
        assert_eq!(metrics.memory_used_bytes, 5_120_000);
        assert_eq!(metrics.disk_total_bytes, 5_120_000);
        for invalid in [
            "CPU 0 0 0 0 0 0 0 0\nMEM 1 1\nDISK 1 1\n",
            "CPU 1 0 0 0 0 0 0 0\nMEM 1 2\nDISK 1 1\n",
            "CPU 1 0 0 0 0 0 0 0\nMEM 1 1\nDISK 1 2\n",
            "CPU 1 0 0 0 0 0 0 0\nDISK 1 1\n",
            "CPU 18446744073709551615 1 0 0 0 0 0 0\nMEM 1 1\nDISK 1 1\n",
        ] {
            assert!(parse_metrics(invalid.as_bytes()).is_err());
        }
    }
}
