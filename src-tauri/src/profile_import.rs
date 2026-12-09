use crate::commands::AppState;
use crate::models::{AuthType, HostProtocol, SaveHostPayload};
use crate::storage::hosts::{plan_file_profiles, FileProfileStatus};
use crate::storage::ssh_config::{default_ssh_user, parse_selected_ssh_config};
use anyhow::{bail, ensure, Context, Result};
use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::io::Read;
use std::net::{IpAddr, Ipv6Addr};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

const MAX_FILES: usize = 32;
const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_PROFILES: usize = 1024;
const PREVIEW_LIFETIME: Duration = Duration::from_secs(300);
const PUTTY_SESSIONS: &str = r"HKEY_CURRENT_USER\Software\SimonTatham\PuTTY\Sessions\";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum ProfileFormat {
    OpenSsh,
    Putty,
    Xshell,
    CloudAws,
    CloudDigitalOcean,
    CloudAzure,
}

impl ProfileFormat {
    fn group(self) -> &'static str {
        match self {
            Self::OpenSsh => "OpenSSH",
            Self::Putty => "PuTTY",
            Self::Xshell => "Xshell",
            Self::CloudAws => "AWS",
            Self::CloudDigitalOcean => "DigitalOcean",
            Self::CloudAzure => "Azure",
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfilePreview {
    token: Option<String>,
    hosts: Vec<ProfileRow>,
    files: Vec<FileReport>,
    omitted: usize,
    ready: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProfileRow {
    label: String,
    host: String,
    port: u16,
    username: String,
    proxy_jump: Option<String>,
    format: ProfileFormat,
    status: FileProfileStatus,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FileReport {
    file_name: String,
    reason: FileIssue,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum FileIssue {
    Unreadable,
    Unsupported,
    XshellArchive,
    UnsafeConfig,
}

#[derive(Serialize)]
pub(crate) struct ProfileImportResult {
    imported: usize,
    skipped: usize,
}

struct PendingPreview {
    token: Uuid,
    candidates: Vec<SaveHostPayload>,
    statuses: Vec<FileProfileStatus>,
    omitted: usize,
    created_at: Instant,
}

#[derive(Default)]
pub(crate) struct ProfileImportState(Mutex<Option<PendingPreview>>);

#[tauri::command]
pub(crate) async fn preview_profile_import(
    window: WebviewWindow,
) -> Result<Option<ProfilePreview>, String> {
    if window.label() != "main" {
        return Err("Host imports are available in the main window only".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<ProfilePreview>> {
        let Some(paths) = app.dialog().file().blocking_pick_files() else {
            return Ok(None);
        };
        ensure!(
            paths.len() <= MAX_FILES,
            "Select up to {MAX_FILES} files at a time"
        );
        let mut candidates = Vec::new();
        let mut formats = Vec::new();
        let mut files = Vec::new();
        let mut omitted = 0;

        for selected in paths {
            let path = selected
                .into_path()
                .context("Expected a local session file")?;
            match parse_source(&path) {
                Ok((profiles, skipped, format)) => {
                    ensure!(
                        candidates.len() + profiles.len() <= MAX_PROFILES,
                        "Imports are limited to {MAX_PROFILES} profiles"
                    );
                    omitted += skipped;
                    if profiles.is_empty() && skipped == 0 {
                        files.push(report_file(&path, FileIssue::Unsupported));
                        omitted += 1;
                    }
                    formats.extend(std::iter::repeat_n(format, profiles.len()));
                    candidates.extend(profiles);
                }
                Err(reason) => {
                    files.push(report_file(&path, reason));
                    omitted += 1;
                }
            }
        }

        let statuses = plan_file_profiles(
            &candidates,
            &app.state::<AppState>().host_store.list_hosts()?,
        );
        let ready = statuses
            .iter()
            .filter(|status| **status == FileProfileStatus::Ready)
            .count();
        let hosts = candidates
            .iter()
            .zip(&statuses)
            .zip(formats)
            .map(|((candidate, status), format)| ProfileRow {
                label: candidate.label.clone(),
                host: candidate.host.clone(),
                port: candidate.port,
                username: candidate.username.clone(),
                proxy_jump: candidate.proxy_jump.clone(),
                format,
                status: *status,
            })
            .collect();
        let state = app.state::<ProfileImportState>();
        let mut staged = state
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("Import preview unavailable"))?;
        let token = (ready > 0).then(Uuid::new_v4);
        *staged = token.map(|token| PendingPreview {
            token,
            candidates,
            statuses,
            omitted,
            created_at: Instant::now(),
        });
        Ok(Some(ProfilePreview {
            token: token.map(|id| id.to_string()),
            hosts,
            files,
            omitted,
            ready,
        }))
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub(crate) async fn confirm_profile_import(
    window: WebviewWindow,
    state: State<'_, AppState>,
    preview_state: State<'_, ProfileImportState>,
    token: String,
) -> Result<ProfileImportResult, String> {
    if window.label() != "main" {
        return Err("Host imports are available in the main window only".into());
    }
    let token = Uuid::parse_str(&token).map_err(|_| "Invalid import preview")?;
    let preview = {
        let mut pending = preview_state
            .0
            .lock()
            .map_err(|_| "Import preview unavailable")?;
        let Some(preview) = pending.as_ref() else {
            return Err("Preview the import again".into());
        };
        if preview.token != token {
            return Err("Preview the import again".into());
        }
        if preview.created_at.elapsed() > PREVIEW_LIFETIME {
            *pending = None;
            return Err("Import preview expired. Select the files again.".into());
        }
        pending.take().expect("validated preview")
    };
    let store = state.host_store.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<ProfileImportResult> {
        let total = preview.candidates.len() + preview.omitted;
        let imported = store.import_file_profiles(preview.candidates, &preview.statuses)?;
        Ok(ProfileImportResult {
            imported,
            skipped: total - imported,
        })
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())
}

fn report_file(path: &Path, reason: FileIssue) -> FileReport {
    FileReport {
        file_name: path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default(),
        reason,
    }
}

fn parse_source(
    path: &Path,
) -> std::result::Result<(Vec<SaveHostPayload>, usize, ProfileFormat), FileIssue> {
    let extension = path
        .extension()
        .and_then(|part| part.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if extension == "xts" {
        return Err(FileIssue::XshellArchive);
    }
    let mut profiles;
    let mut omitted;
    let format;
    match extension.as_str() {
        "reg" => {
            let contents = read_text(path).map_err(|_| FileIssue::Unreadable)?;
            (profiles, omitted) = putty_profiles(&contents).map_err(|_| FileIssue::Unsupported)?;
            format = ProfileFormat::Putty;
        }
        "xsh" => {
            let contents = read_text(path).map_err(|_| FileIssue::Unreadable)?;
            format = ProfileFormat::Xshell;
            let title = path
                .file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or("Xshell");
            let parsed = xshell_profile(title, &contents).ok_or(FileIssue::Unsupported)?;
            profiles = vec![parsed];
            omitted = 0;
        }
        "json" => {
            let contents = read_text(path).map_err(|_| FileIssue::Unreadable)?;
            (profiles, omitted, format) =
                cloud_profiles(&contents).map_err(|_| FileIssue::Unsupported)?;
        }
        _ => {
            (profiles, omitted) =
                parse_selected_ssh_config(path).map_err(|_| FileIssue::UnsafeConfig)?;
            format = ProfileFormat::OpenSsh;
        }
    }
    let parsed = profiles.len();
    profiles.retain_mut(|profile| {
        let Some(host) = clean_host(&profile.host) else {
            return false;
        };
        if !valid_field(&profile.label, 128) || !valid_field(&profile.username, 128) {
            return false;
        }
        profile.host = host;
        profile.group = format.group().to_owned();
        true
    });
    omitted += parsed - profiles.len();
    Ok((profiles, omitted, format))
}

fn read_text(path: &Path) -> Result<String> {
    let metadata = path.metadata()?;
    ensure!(
        metadata.is_file() && metadata.len() <= MAX_FILE_BYTES,
        "Session file is not a small regular file"
    );
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    File::open(path)?
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_FILE_BYTES,
        "Session file exceeded its size limit"
    );
    decode_text(&bytes)
}

fn decode_text(bytes: &[u8]) -> Result<String> {
    if let Some(data) = bytes
        .strip_prefix(&[0xff, 0xfe])
        .or_else(|| bytes.strip_prefix(&[0xfe, 0xff]))
    {
        ensure!(data.len() % 2 == 0, "Incomplete UTF-16 code unit");
        let little_endian = bytes[0] == 0xff;
        let units = data
            .chunks_exact(2)
            .map(|pair| {
                let pair = [pair[0], pair[1]];
                if little_endian {
                    u16::from_le_bytes(pair)
                } else {
                    u16::from_be_bytes(pair)
                }
            })
            .collect::<Vec<_>>();
        return Ok(String::from_utf16(&units)?);
    }
    Ok(std::str::from_utf8(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes))?.to_owned())
}

fn valid_field(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= max && !value.chars().any(char::is_control)
}

fn clean_host(input: &str) -> Option<String> {
    let host = input.trim();
    let address = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    if !valid_field(address, 255) || address.starts_with(['-', '.']) {
        return None;
    }
    if address.contains(':') {
        let (ipv6, zone) = address
            .split_once('%')
            .map_or((address, None), |(ip, zone)| (ip, Some(zone)));
        if ipv6.parse::<Ipv6Addr>().is_err()
            || zone.is_some_and(|z| {
                z.is_empty()
                    || z.chars()
                        .any(|ch| !ch.is_ascii_alphanumeric() && !matches!(ch, '_' | '-' | '.'))
            })
        {
            return None;
        }
    } else if address
        .chars()
        .any(|ch| !ch.is_alphanumeric() && !matches!(ch, '.' | '-' | '_'))
    {
        return None;
    }
    Some(address.to_owned())
}

fn connection_profile(
    label: String,
    raw_host: &str,
    port: u16,
    username: &str,
    format: ProfileFormat,
) -> Option<SaveHostPayload> {
    let (embedded_username, raw_host) = raw_host
        .rsplit_once('@')
        .map_or((None, raw_host), |(user, host)| (Some(user), host));
    if embedded_username.is_some_and(|user| !username.is_empty() && user != username) {
        return None;
    }
    let username = if !username.is_empty() {
        username.to_owned()
    } else {
        embedded_username.map_or_else(default_ssh_user, str::to_owned)
    };
    let host = clean_host(raw_host)?;
    if !valid_field(&label, 128) || !valid_field(&username, 128) || port == 0 {
        return None;
    }
    Some(SaveHostPayload {
        id: None,
        label,
        group: format.group().to_owned(),
        folder_id: None,
        protocol: HostProtocol::Ssh,
        host,
        port,
        username,
        auth_type: AuthType::Agent,
        password: None,
        clear_password: None,
        private_key_path: None,
        passphrase: None,
        clear_passphrase: None,
        ftps_implicit: None,
        default_remote_dir: None,
        proxy_jump: None,
        color_tag: "#38bdf8".to_owned(),
    })
}

fn cloud_profiles(contents: &str) -> Result<(Vec<SaveHostPayload>, usize, ProfileFormat)> {
    let inventory: Value = serde_json::from_str(contents)?;
    if let Some(reservations) = inventory["Reservations"].as_array() {
        let instances = reservations
            .iter()
            .filter_map(|reservation| reservation["Instances"].as_array())
            .flatten();
        return cloud_entries(ProfileFormat::CloudAws, instances, aws_profile);
    }

    let entries = inventory
        .as_array()
        .context("Expected a cloud VM inventory")?;
    if entries.iter().any(is_azure_vm) {
        cloud_entries(ProfileFormat::CloudAzure, entries.iter(), azure_profile)
    } else if entries.iter().any(is_droplet) {
        cloud_entries(
            ProfileFormat::CloudDigitalOcean,
            entries.iter(),
            digitalocean_profile,
        )
    } else {
        bail!("Unknown cloud VM inventory");
    }
}

fn cloud_entries<'a>(
    format: ProfileFormat,
    entries: impl Iterator<Item = &'a Value>,
    convert: fn(&Value) -> Option<SaveHostPayload>,
) -> Result<(Vec<SaveHostPayload>, usize, ProfileFormat)> {
    let mut profiles = Vec::new();
    let mut omitted = 0;
    for entry in entries {
        ensure!(
            profiles.len() + omitted < MAX_PROFILES,
            "Too many cloud VMs"
        );
        if let Some(profile) = convert(entry) {
            profiles.push(profile);
        } else {
            omitted += 1;
        }
    }
    Ok((profiles, omitted, format))
}

fn cloud_ip(address: &str) -> Option<IpAddr> {
    let ip: IpAddr = address.trim().parse().ok()?;
    if ip.is_unspecified() || ip.is_loopback() || ip.is_multicast() {
        return None;
    }
    match ip {
        IpAddr::V4(ip) if ip.is_link_local() || ip.is_broadcast() => None,
        IpAddr::V6(ip) if ip.is_unicast_link_local() => None,
        _ => Some(ip),
    }
}

fn is_windows(os: &Value) -> bool {
    os.as_str()
        .is_some_and(|name| name.eq_ignore_ascii_case("windows"))
}

fn aws_profile(instance: &Value) -> Option<SaveHostPayload> {
    let id = instance["InstanceId"].as_str()?;
    if is_windows(&instance["Platform"])
        || matches!(
            instance["State"]["Name"].as_str(),
            Some("terminated" | "shutting-down")
        )
    {
        return None;
    }
    let label = instance["Tags"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|tag| tag["Key"] == "Name")
        .filter_map(|tag| tag["Value"].as_str())
        .find(|name| valid_field(name, 128))
        .unwrap_or(id);
    let address = ["PublicIpAddress", "PrivateIpAddress", "Ipv6Address"]
        .into_iter()
        .filter_map(|key| instance[key].as_str())
        .find_map(cloud_ip)?;
    connection_profile(
        label.to_owned(),
        &address.to_string(),
        22,
        "ec2-user",
        ProfileFormat::CloudAws,
    )
}

fn is_droplet(entry: &Value) -> bool {
    entry["id"].is_u64() && entry.get("networks").is_some()
}

fn digitalocean_profile(droplet: &Value) -> Option<SaveHostPayload> {
    if !is_droplet(droplet) || is_windows(&droplet["image"]["distribution"]) {
        return None;
    }
    let networks = &droplet["networks"];
    let address = ["public", "private"].into_iter().find_map(|kind| {
        ["v4", "v6"]
            .into_iter()
            .filter_map(|key| networks[key].as_array())
            .flatten()
            .filter(|network| network["type"] == kind)
            .filter_map(|network| network["ip_address"].as_str())
            .find_map(cloud_ip)
    })?;
    let label = droplet["name"].as_str()?;
    connection_profile(
        label.to_owned(),
        &address.to_string(),
        22,
        "root",
        ProfileFormat::CloudDigitalOcean,
    )
}

fn is_azure_vm(entry: &Value) -> bool {
    match entry["type"].as_str() {
        Some(kind) => kind.eq_ignore_ascii_case("Microsoft.Compute/virtualMachines"),
        None => entry.get("publicIps").is_some() || entry.get("privateIps").is_some(),
    }
}

fn azure_profile(vm: &Value) -> Option<SaveHostPayload> {
    if !is_azure_vm(vm) || is_windows(&vm["storageProfile"]["osDisk"]["osType"]) {
        return None;
    }
    let address = ["publicIps", "privateIps"]
        .into_iter()
        .filter_map(|key| vm[key].as_str())
        .flat_map(|addresses| addresses.split(','))
        .find_map(cloud_ip)?;
    let label = vm["name"].as_str()?;
    let username = vm["osProfile"]["adminUsername"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("azureuser");
    if username.starts_with('-')
        || !username
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
    {
        return None;
    }
    connection_profile(
        label.to_owned(),
        &address.to_string(),
        22,
        username,
        ProfileFormat::CloudAzure,
    )
}

fn decode_putty_name(name: &str) -> String {
    let mut source = name.as_bytes().iter().copied();
    let mut bytes = Vec::with_capacity(name.len());
    while let Some(byte) = source.next() {
        if byte == b'%' {
            let high = source.next().and_then(|part| char::from(part).to_digit(16));
            let low = source.next().and_then(|part| char::from(part).to_digit(16));
            match (high, low) {
                (Some(high), Some(low)) => bytes.push((high * 16 + low) as u8),
                _ => return name.to_owned(),
            }
        } else {
            bytes.push(byte);
        }
    }
    String::from_utf8(bytes).unwrap_or_else(|_| name.to_owned())
}

fn registry_string(value: &str) -> Option<String> {
    let value = value.strip_prefix('"')?.strip_suffix('"')?;
    let mut output = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => match chars.next()? {
                escaped @ ('\\' | '"') => output.push(escaped),
                _ => return None,
            },
            '"' => return None,
            other => output.push(other),
        }
    }
    Some(output)
}

fn registry_dword(value: &str) -> Option<u32> {
    let value = value.strip_prefix("dword:")?;
    u32::from_str_radix(value, 16).ok()
}

#[derive(Default)]
struct PuttySession {
    label: String,
    host: Option<String>,
    port: Option<u16>,
    username: Option<String>,
    protocol: Option<String>,
    unsafe_proxy: bool,
    bad_port: bool,
}

impl PuttySession {
    fn profile(self) -> Option<SaveHostPayload> {
        if self.unsafe_proxy
            || self.bad_port
            || !self
                .protocol
                .as_deref()
                .unwrap_or("ssh")
                .eq_ignore_ascii_case("ssh")
        {
            return None;
        }
        connection_profile(
            self.label,
            self.host.as_deref()?,
            self.port.unwrap_or(22),
            self.username.as_deref().unwrap_or(""),
            ProfileFormat::Putty,
        )
    }
}

fn putty_profiles(contents: &str) -> Result<(Vec<SaveHostPayload>, usize)> {
    let mut lines = contents.lines();
    let header = lines
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim();
    ensure!(
        matches!(header, "Windows Registry Editor Version 5.00" | "REGEDIT4"),
        "Not a registry export"
    );
    let mut sessions = Vec::new();
    let mut session: Option<PuttySession> = None;

    for line in lines {
        let line = line.trim();
        if line.starts_with('[') {
            if let Some(finished) = session.take() {
                sessions.push(finished);
            }
            let Some(key) = line.strip_prefix('[').and_then(|s| s.strip_suffix(']')) else {
                continue;
            };
            if key
                .get(..PUTTY_SESSIONS.len())
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(PUTTY_SESSIONS))
            {
                let name = &key[PUTTY_SESSIONS.len()..];
                if !name.contains('\\') && !name.is_empty() {
                    session = Some(PuttySession {
                        label: decode_putty_name(name),
                        ..PuttySession::default()
                    });
                }
            }
            continue;
        }
        let Some(ref mut entry) = session else {
            continue;
        };
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = value.trim();
        match key.trim().to_ascii_lowercase().as_str() {
            "\"hostname\"" => entry.host = registry_string(value),
            "\"username\"" => entry.username = registry_string(value),
            "\"protocol\"" => entry.protocol = registry_string(value),
            "\"portnumber\"" => {
                entry.port = registry_dword(value)
                    .and_then(|port| u16::try_from(port).ok())
                    .filter(|port| *port != 0);
                entry.bad_port = entry.port.is_none();
            }
            "\"proxymethod\"" => entry.unsafe_proxy |= registry_dword(value) != Some(0),
            _ => {}
        }
    }
    if let Some(finished) = session {
        sessions.push(finished);
    }
    if sessions.is_empty() {
        bail!("No PuTTY session entries");
    }
    ensure!(sessions.len() <= MAX_PROFILES, "Too many PuTTY sessions");
    let total = sessions.len();
    let profiles: Vec<_> = sessions
        .into_iter()
        .filter_map(PuttySession::profile)
        .collect();
    let omitted = total - profiles.len();
    Ok((profiles, omitted))
}

fn xshell_profile(label: &str, contents: &str) -> Option<SaveHostPayload> {
    let mut section = String::new();
    let mut host = None;
    let mut protocol = None;
    let mut username = "";
    let mut port = 22;
    for line in contents.lines().map(str::trim) {
        if let Some(name) = line
            .strip_prefix('[')
            .and_then(|value| value.strip_suffix(']'))
        {
            section = name.to_ascii_lowercase();
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = value.trim();
        match (section.as_str(), key.trim().to_ascii_lowercase().as_str()) {
            ("connection", "host") => host = Some(value),
            ("connection", "port") => port = value.parse().ok()?,
            ("connection", "protocol") => protocol = Some(value),
            ("connection:authentication", "username") => username = value,
            _ => {}
        }
    }
    if !protocol.is_some_and(|protocol| {
        protocol.eq_ignore_ascii_case("ssh") || protocol.eq_ignore_ascii_case("ssh2")
    }) {
        return None;
    }
    connection_profile(
        label.to_owned(),
        host?,
        port,
        username,
        ProfileFormat::Xshell,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::hosts::HostStore;
    use std::fs;

    const PUTTY_FIXTURE: &str = r#"Windows Registry Editor Version 5.00

[HKEY_CURRENT_USER\Software\SimonTatham\PuTTY\Sessions\Office%20Lab]
"HostName"="lab.example.test"
"Protocol"="ssh"
"PortNumber"=dword:000008ae
"UserName"="operator"
"PublicKeyFile"="C:\\private.ppk"
"RemoteCommand"="secret-command"

[HKEY_CURRENT_USER\Software\SimonTatham\PuTTY\Sessions\Web]
"Protocol"="telnet"
"HostName"="legacy.example.test"

[HKEY_CURRENT_USER\Software\SimonTatham\PuTTY\Sessions\Proxy]
"Protocol"="ssh"
"HostName"="gateway.example.test"
"ProxyMethod"=dword:00000005
"ProxyTelnetCommand"="not-executed"

[HKEY_CURRENT_USER\Software\SimonTatham\PuTTY\SshHostKeys]
"rsa2@22:lab.example.test"="omitted"
"#;

    #[test]
    fn imports_utf16_putty_ssh_sessions_without_keys_or_proxy_commands() {
        let bytes = [0xff, 0xfe]
            .into_iter()
            .chain(PUTTY_FIXTURE.encode_utf16().flat_map(u16::to_le_bytes))
            .collect::<Vec<_>>();
        let text = decode_text(&bytes).unwrap();
        let (profiles, omitted) = putty_profiles(&text).unwrap();
        assert_eq!(omitted, 2);
        let [profile] = profiles.as_slice() else {
            panic!("Expected one direct SSH profile")
        };
        assert_eq!(
            (
                &*profile.label,
                &*profile.host,
                profile.port,
                &*profile.username
            ),
            ("Office Lab", "lab.example.test", 2222, "operator")
        );
        assert_eq!(profile.auth_type, AuthType::Agent);
        assert!(
            profile.private_key_path.is_none()
                && profile.password.is_none()
                && profile.proxy_jump.is_none()
        );
        assert!(putty_profiles("not a registry export").is_err());
    }

    #[test]
    fn reads_xshell_login_fields_only() {
        let text = "[CONNECTION]\nHost=[2001:db8::8]\nProtocol=SSH\nPort=2200\n[CONNECTION:AUTHENTICATION]\nUserName=student\nPassword=omitted\n";
        let mut bytes = vec![0xfe, 0xff];
        bytes.extend(text.encode_utf16().flat_map(u16::to_be_bytes));
        let profile = xshell_profile("Test host", &decode_text(&bytes).unwrap()).unwrap();
        assert_eq!(
            (&*profile.host, profile.port, &*profile.username),
            ("2001:db8::8", 2200, "student")
        );
        assert!(profile.password.is_none());
        assert!(
            xshell_profile("legacy", &text.replace("Protocol=SSH", "Protocol=TELNET")).is_none()
        );
    }

    #[test]
    fn reads_aws_cli_file_and_preserves_existing_profile() {
        let directory = std::env::temp_dir().join(format!("hopslate-aws-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("inventory.JSON");
        fs::write(
            &path,
            r#"{"Reservations":[
                {"Instances":[
                    {"InstanceId":"i-111","Tags":[{"Key":"Name","Value":"Web"}],
                     "PublicIpAddress":"192.0.2.10","PrivateIpAddress":"10.0.0.10",
                     "KeyName":"no-local-key"},
                    {"InstanceId":"i-222","Platform":"windows","PublicIpAddress":"192.0.2.20"}
                ]},
                {"Instances":[
                    {"InstanceId":"i-333","PublicIpAddress":"not-an-ip","PrivateIpAddress":"10.0.0.30"},
                    {"InstanceId":"i-444","State":{"Name":"terminated"},"PrivateIpAddress":"10.0.0.40"}
                ]}
            ]}"#,
        )
        .unwrap();

        let Ok((profiles, omitted, format)) = parse_source(&path) else {
            panic!("Expected an AWS CLI inventory");
        };
        assert_eq!(format, ProfileFormat::CloudAws);
        assert_eq!(serde_json::to_value(format).unwrap(), "cloudAws");
        assert_eq!(omitted, 2);
        assert_eq!(profiles.len(), 2);
        assert_eq!(
            (
                &*profiles[0].label,
                &*profiles[0].host,
                &*profiles[0].username
            ),
            ("Web", "192.0.2.10", "ec2-user")
        );
        assert_eq!(
            (&*profiles[1].label, &*profiles[1].host),
            ("i-333", "10.0.0.30")
        );
        assert_eq!(profiles[0].group, "AWS");
        assert_eq!(profiles[0].auth_type, AuthType::Agent);
        assert_eq!(profiles[0].port, 22);

        let store = HostStore::open(&directory).unwrap();
        let mut existing = profiles[0].clone();
        existing.auth_type = AuthType::Password;
        existing.password = Some("already configured".to_owned());
        let existing = store.save_host(existing).unwrap();
        let statuses = plan_file_profiles(&profiles, &store.list_hosts().unwrap());
        assert_eq!(
            statuses,
            [FileProfileStatus::Existing, FileProfileStatus::Ready]
        );
        assert_eq!(store.import_file_profiles(profiles, &statuses).unwrap(), 1);
        assert!(store
            .list_hosts()
            .unwrap()
            .iter()
            .any(|host| host.id == existing.id && host.has_password));
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn reads_digitalocean_cli_networks_with_ipv6_public_priority() {
        let contents = r#"[
            {"id":1,"name":"public","networks":{
                "v4":[{"type":"private","ip_address":"10.0.0.4"}],
                "v6":[{"type":"public","ip_address":"2001:db8::4"}]
            }},
            {"id":2,"name":"private","networks":{
                "v4":[{"type":"public","ip_address":"127.0.0.1"},{"type":"private","ip_address":"10.0.0.5"}]
            }},
            {"id":3,"name":"missing","networks":null}
        ]"#;
        let (profiles, omitted, format) = cloud_profiles(contents).unwrap();
        assert_eq!(format, ProfileFormat::CloudDigitalOcean);
        assert_eq!(serde_json::to_value(format).unwrap(), "cloudDigitalOcean");
        assert_eq!(omitted, 1);
        assert_eq!(profiles.len(), 2);
        assert_eq!(
            (&*profiles[0].host, &*profiles[0].username),
            ("2001:db8::4", "root")
        );
        assert_eq!(profiles[1].host, "10.0.0.5");
    }

    #[test]
    fn reads_azure_cli_addresses_and_admin_without_key_or_password() {
        let contents = r#"[
            {"name":"web","type":"Microsoft.Compute/virtualMachines",
             "publicIps":"invalid, 192.0.2.30, 192.0.2.31","privateIps":"10.2.0.10",
             "osProfile":{"adminUsername":"site-ops","adminPassword":"discarded",
                          "linuxConfiguration":{"ssh":{"publicKeys":[{"keyData":"discarded"}]}}}},
            {"name":"internal","type":"Microsoft.Compute/virtualMachines",
             "publicIps":"","privateIps":"10.2.0.20,10.2.0.21",
             "storageProfile":{"osDisk":{"osType":"Linux"}}},
            {"name":"windows","type":"Microsoft.Compute/virtualMachines","publicIps":"192.0.2.32",
             "storageProfile":{"osDisk":{"osType":"Windows"}}},
            {"name":"invalid","type":"Microsoft.Compute/virtualMachines","publicIps":"user@192.0.2.33"},
            {"name":"external","type":"Microsoft.Network/publicIPAddresses","publicIps":"192.0.2.34"}
        ]"#;
        let (profiles, omitted, format) = cloud_profiles(contents).unwrap();
        assert_eq!(format, ProfileFormat::CloudAzure);
        assert_eq!(serde_json::to_value(format).unwrap(), "cloudAzure");
        assert_eq!(omitted, 3);
        assert_eq!(profiles.len(), 2);
        assert_eq!(
            (&*profiles[0].host, &*profiles[0].username),
            ("192.0.2.30", "site-ops")
        );
        assert_eq!(
            (&*profiles[1].host, &*profiles[1].username),
            ("10.2.0.20", "azureuser")
        );
        assert!(profiles.iter().all(|profile| profile.password.is_none()
            && profile.private_key_path.is_none()
            && profile.passphrase.is_none()
            && profile.proxy_jump.is_none()));
        assert!(cloud_profiles(r#"[{"name":"arbitrary","host":"example.test"}]"#).is_err());
    }

    #[test]
    fn selected_ssh_config_reads_local_includes_without_private_key_paths() {
        let directory = std::env::temp_dir().join(format!("hopslate-import-{}", Uuid::new_v4()));
        fs::create_dir_all(directory.join("more")).unwrap();
        let main = directory.join("config");
        fs::write(&main, "Include more/*\nHost app\n  HostName app.example.test\n  ProxyJump gate\n  IdentityFile ~/.ssh/id_private\nHost scripted\n  ProxyCommand arbitrary\n").unwrap();
        fs::write(
            directory.join("more/jump"),
            "Host gate\n  HostName gate.example.test\n",
        )
        .unwrap();
        let (profiles, skipped) = parse_selected_ssh_config(&main).unwrap();
        assert_eq!(skipped, 1);
        assert_eq!(profiles.len(), 2);
        assert_eq!(profiles[1].proxy_jump.as_deref(), Some("gate"));
        assert!(profiles
            .iter()
            .all(|profile| profile.private_key_path.is_none()));
        fs::write(
            &main,
            "Include ../outside\nHost app\n  HostName app.example.test\n",
        )
        .unwrap();
        assert!(parse_selected_ssh_config(&main).is_err());
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn conflicts_block_dependent_routes_and_preserve_saved_credentials() {
        let directory =
            std::env::temp_dir().join(format!("hopslate-import-store-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let store = HostStore::open(&directory).unwrap();
        let base = |label: &str, host: &str| {
            connection_profile(label.to_owned(), host, 22, "ops", ProfileFormat::OpenSsh).unwrap()
        };
        let mut existing = base("gateway", "saved.example.test");
        existing.auth_type = AuthType::Password;
        existing.password = Some("local fixture".to_owned());
        let existing = store.save_host(existing).unwrap();
        let mut dependent = base("app", "app.example.test");
        dependent.proxy_jump = Some("gateway".to_owned());
        let profiles = vec![
            base("GATEWAY", "changed.example.test"),
            dependent,
            base("new", "new.example.test"),
        ];
        let statuses = plan_file_profiles(&profiles, &store.list_hosts().unwrap());
        assert_eq!(
            statuses,
            vec![
                FileProfileStatus::Conflict,
                FileProfileStatus::Conflict,
                FileProfileStatus::Ready
            ]
        );
        assert_eq!(
            store
                .import_file_profiles(profiles.clone(), &statuses)
                .unwrap(),
            1
        );
        assert!(store.import_file_profiles(profiles, &statuses).is_err());
        assert!(
            store
                .list_hosts()
                .unwrap()
                .iter()
                .find(|host| host.id == existing.id)
                .unwrap()
                .has_password
        );
        drop(store);
        fs::remove_dir_all(directory).unwrap();
    }
}
