use anyhow::{bail, ensure, Context, Result};
use rustls::crypto::aws_lc_rs::cipher_suite::TLS13_AES_128_GCM_SHA256;
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

pub const UPDATE_MANIFEST_URL: &str = "https://update.qeuno.com/latest.json";
const MAX_MANIFEST_BYTES: usize = 256 * 1024;
const MAX_DOWNLOAD_BYTES: u64 = 512 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlatformAsset {
    url: String,
    #[serde(default)]
    sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateManifest {
    version: String,
    #[serde(default)]
    pub_date: Option<String>,
    #[serde(default)]
    mandatory: bool,
    #[serde(default)]
    notes: String,
    #[serde(default)]
    notes_en: Option<String>,
    #[serde(default)]
    homepage: Option<String>,
    #[serde(default)]
    platforms: HashMap<String, PlatformAsset>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub pub_date: Option<String>,
    pub mandatory: bool,
    pub notes: String,
    pub notes_en: Option<String>,
    pub download_url: Option<String>,
    pub sha256: Option<String>,
    pub homepage: Option<String>,
    pub platform_key: String,
    pub manifest_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
    pub stage: String,
}

fn current_platform_key() -> &'static str {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        "macos-aarch64"
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        "macos-x86_64"
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        "windows-x86_64"
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        "windows-aarch64"
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        "linux-x86_64"
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        "linux-aarch64"
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
    )))]
    {
        "unknown"
    }
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64, String)> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let (core, pre) = match trimmed.split_once('-') {
        Some((c, p)) => (c, p.to_string()),
        None => (trimmed, String::new()),
    };
    let core = core.split('+').next().unwrap_or(core);
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch, pre))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let (Some(cur), Some(lat)) = (parse_semver(current), parse_semver(latest)) else {
        return false;
    };
    match (lat.0, lat.1, lat.2).cmp(&(cur.0, cur.1, cur.2)) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => {
            // Release version (empty pre-release) is newer than pre-release of the same core version.
            !cur.3.is_empty() && lat.3.is_empty()
        }
    }
}

struct ParsedHttpsUrl {
    host: String,
    port: u16,
    path_and_query: String,
}

fn parse_https_url(url: &str) -> Result<ParsedHttpsUrl> {
    let trimmed = url.trim();
    let rest = trimmed
        .strip_prefix("https://")
        .context("Only HTTPS URLs are permitted for updates")?;
    ensure!(
        !rest.contains('\r') && !rest.contains('\n') && !rest.contains(' '),
        "Invalid characters in update URL"
    );
    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], rest[idx..].to_string()),
        None => (rest, "/".to_string()),
    };
    ensure!(!authority.is_empty(), "Update URL is missing host");
    ensure!(
        !authority.contains('@'),
        "Userinfo is not allowed in update URL"
    );
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => (
            h.to_string(),
            p.parse::<u16>().context("Invalid port in update URL")?,
        ),
        _ => (authority.to_string(), 443),
    };
    ensure!(!host.is_empty(), "Empty host in update URL");
    Ok(ParsedHttpsUrl {
        host,
        port,
        path_and_query,
    })
}

fn build_tls_connector() -> Result<TlsConnector> {
    let mut root_store = RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .context("Failed to initialize TLS protocol versions")?
    .with_root_certificates(root_store)
    .with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(config)))
}

struct HttpResponseHead {
    status: u16,
    headers: HashMap<String, String>,
    initial_body: Vec<u8>,
}

async fn connect_and_request(
    url: &str,
) -> Result<(
    tokio_rustls::client::TlsStream<TcpStream>,
    HttpResponseHead,
)> {
    let parsed = parse_https_url(url)?;
    let connector = build_tls_connector()?;
    let tcp = TcpStream::connect((parsed.host.as_str(), parsed.port))
        .await
        .with_context(|| format!("Failed to connect to {}", parsed.host))?;
    let _ = tcp.set_nodelay(true);
    let server_name = ServerName::try_from(parsed.host.clone())
        .map_err(|_| anyhow::anyhow!("Invalid TLS hostname: {}", parsed.host))?;
    let mut stream = connector
        .connect(server_name, tcp)
        .await
        .with_context(|| format!("TLS handshake failed for {}", parsed.host))?;

    let host_header = if parsed.port == 443 {
        parsed.host.clone()
    } else {
        format!("{}:{}", parsed.host, parsed.port)
    };
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: Qeush/{}\r\nAccept: */*\r\nConnection: close\r\n\r\n",
        parsed.path_and_query,
        host_header,
        env!("CARGO_PKG_VERSION"),
    );
    stream.write_all(req.as_bytes()).await?;
    stream.flush().await?;

    let mut header_buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end = loop {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            bail!("Connection closed before HTTP response headers completed");
        }
        header_buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = header_buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        ensure!(header_buf.len() <= 32 * 1024, "HTTP response headers too large");
    };

    let head_str = std::str::from_utf8(&header_buf[..header_end])
        .context("Invalid UTF-8 in HTTP response headers")?;
    let mut lines = head_str.split("\r\n");
    let status_line = lines.next().context("Missing HTTP status line")?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .context("Invalid HTTP status code")?;

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let initial_body = header_buf[header_end + 4..].to_vec();
    Ok((
        stream,
        HttpResponseHead {
            status,
            headers,
            initial_body,
        },
    ))
}

fn resolve_redirect(current_url: &str, location: &str) -> Result<String> {
    if location.starts_with("https://") {
        return Ok(location.to_string());
    }
    if location.starts_with('/') {
        let parsed = parse_https_url(current_url)?;
        if parsed.port == 443 {
            return Ok(format!("https://{}{}", parsed.host, location));
        }
        return Ok(format!("https://{}:{}{}", parsed.host, parsed.port, location));
    }
    bail!("Unsupported redirect URL (HTTPS required): {location}");
}

async fn open_following_redirects(
    initial_url: &str,
) -> Result<(
    tokio_rustls::client::TlsStream<TcpStream>,
    HttpResponseHead,
    String,
)> {
    let mut current = initial_url.to_string();
    for _ in 0..=MAX_REDIRECTS {
        let (stream, head) = connect_and_request(&current).await?;
        if matches!(head.status, 301 | 302 | 303 | 307 | 308) {
            let loc = head
                .headers
                .get("location")
                .context("Redirect missing Location header")?;
            current = resolve_redirect(&current, loc)?;
            continue;
        }
        return Ok((stream, head, current));
    }
    bail!("Too many redirects while fetching update");
}

fn decode_chunked(raw: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        let crlf = raw[i..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .context("Malformed chunked encoding")?;
        let size_str = std::str::from_utf8(&raw[i..i + crlf])?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let size = usize::from_str_radix(size_str, 16).context("Invalid chunk size")?;
        i += crlf + 2;
        if size == 0 {
            break;
        }
        ensure!(i + size <= raw.len(), "Truncated chunked body");
        out.extend_from_slice(&raw[i..i + size]);
        i += size + 2;
    }
    Ok(out)
}

async fn fetch_json_bytes(url: &str) -> Result<Vec<u8>> {
    tokio::time::timeout(REQUEST_TIMEOUT, async {
        let (mut stream, head, _) = open_following_redirects(url).await?;
        ensure!(
            (200..300).contains(&head.status),
            "Update server returned HTTP {}",
            head.status
        );
        let mut body = head.initial_body;
        let mut buf = [0u8; 8192];
        loop {
            let n = stream.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&buf[..n]);
            ensure!(
                body.len() <= MAX_MANIFEST_BYTES,
                "Update manifest exceeds size limit"
            );
        }
        let is_chunked = head
            .headers
            .get("transfer-encoding")
            .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
        if is_chunked {
            decode_chunked(&body)
        } else {
            Ok(body)
        }
    })
    .await
    .context("Timed out checking update.qeuno.com")?
}

#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub async fn check_for_update() -> Result<UpdateCheckResult, String> {
    async {
        let raw = fetch_json_bytes(UPDATE_MANIFEST_URL).await?;
        let manifest: UpdateManifest =
            serde_json::from_slice(&raw).context("Invalid update manifest JSON")?;
        let current = env!("CARGO_PKG_VERSION").to_string();
        let latest = manifest.version.trim().trim_start_matches(['v', 'V']).to_string();
        let has_update = is_newer_version(&current, &latest);
        let platform_key = current_platform_key().to_string();
        let asset = manifest.platforms.get(&platform_key);
        let download_url = asset
            .map(|a| a.url.trim().to_string())
            .filter(|u| u.starts_with("https://"));
        let sha256 = asset
            .and_then(|a| a.sha256.clone())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()));

        Ok::<UpdateCheckResult, anyhow::Error>(UpdateCheckResult {
            has_update,
            current_version: current,
            latest_version: latest,
            pub_date: manifest.pub_date,
            mandatory: manifest.mandatory,
            notes: manifest.notes,
            notes_en: manifest.notes_en,
            download_url,
            sha256,
            homepage: manifest.homepage.filter(|h| h.starts_with("https://")),
            platform_key,
            manifest_url: UPDATE_MANIFEST_URL.to_string(),
        })
    }
    .await
    .map_err(|e| format!("{e:#}"))
}

fn safe_filename_from_url(url: &str) -> String {
    let path_part = url.split('?').next().unwrap_or(url);
    let candidate = path_part.rsplit('/').next().unwrap_or("HopSlate-update");
    let clean: String = candidate
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if clean.is_empty() || clean.starts_with('.') {
        #[cfg(target_os = "macos")]
        return "Qeush-update.dmg".to_string();
        #[cfg(target_os = "windows")]
        return "Qeush-update-setup.exe".to_string();
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        return "Qeush-update.AppImage".to_string();
    }
    clean
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn launch_file(path: &PathBuf) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(path)
            .spawn()
            .context("Failed to open macOS installer")?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", ""])
            .arg(path)
            .spawn()
            .context("Failed to launch Windows installer")?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(path)
            .spawn()
            .context("Failed to open Linux update package")?;
    }
    Ok(())
}

#[tauri::command]
pub async fn download_and_launch_update(
    url: String,
    expected_sha256: Option<String>,
    on_progress: Channel<UpdateDownloadProgress>,
) -> Result<String, String> {
    async {
        parse_https_url(&url)?;
        let _ = on_progress.send(UpdateDownloadProgress {
            downloaded_bytes: 0,
            total_bytes: None,
            percent: Some(0),
            stage: "connecting".to_string(),
        });

        let saved_path = tokio::time::timeout(DOWNLOAD_TIMEOUT, async {
            let (mut stream, head, final_url) = open_following_redirects(&url).await?;
            ensure!(
                (200..300).contains(&head.status),
                "Download server returned HTTP {}",
                head.status
            );
            let total_bytes = head
                .headers
                .get("content-length")
                .and_then(|v| v.parse::<u64>().ok());
            if let Some(total) = total_bytes {
                ensure!(total <= MAX_DOWNLOAD_BYTES, "Installer exceeds maximum size");
            }
            let is_chunked = head
                .headers
                .get("transfer-encoding")
                .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
            ensure!(
                !is_chunked,
                "Chunked installer download is not supported; serve static files with Content-Length"
            );

            let base_dir = dirs::download_dir().unwrap_or_else(std::env::temp_dir);
            let filename = safe_filename_from_url(&final_url);
            let target_path = base_dir.join(&filename);
            let temp_path = base_dir.join(format!("{filename}.part"));

            let mut file = tokio::fs::File::create(&temp_path)
                .await
                .context("Unable to create installer file")?;
            let hash_alg = TLS13_AES_128_GCM_SHA256
                .tls13()
                .expect("TLS13 SHA-256 suite")
                .common
                .hash_provider;
            let mut hasher = hash_alg.start();
            let mut downloaded: u64 = 0;

            let write_chunk = |chunk: &[u8],
                               downloaded: &mut u64,
                               hasher: &mut Box<dyn rustls::crypto::hash::Context>|
             -> Result<()> {
                *downloaded += chunk.len() as u64;
                ensure!(
                    *downloaded <= MAX_DOWNLOAD_BYTES,
                    "Installer exceeded size limit"
                );
                hasher.update(chunk);
                Ok(())
            };

            if !head.initial_body.is_empty() {
                write_chunk(&head.initial_body, &mut downloaded, &mut hasher)?;
                file.write_all(&head.initial_body).await?;
            }

            let mut buf = vec![0u8; 32768];
            let mut last_emit = std::time::Instant::now();
            loop {
                let n = stream.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                write_chunk(&buf[..n], &mut downloaded, &mut hasher)?;
                file.write_all(&buf[..n]).await?;
                if last_emit.elapsed() >= Duration::from_millis(120) {
                    last_emit = std::time::Instant::now();
                    let percent = total_bytes.and_then(|t| {
                        if t > 0 {
                            Some(((downloaded.saturating_mul(100)) / t).min(100) as u8)
                        } else {
                            None
                        }
                    });
                    let _ = on_progress.send(UpdateDownloadProgress {
                        downloaded_bytes: downloaded,
                        total_bytes,
                        percent,
                        stage: "downloading".to_string(),
                    });
                }
            }
            file.flush().await?;
            drop(file);

            if let Some(expected) = expected_sha256
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let _ = on_progress.send(UpdateDownloadProgress {
                    downloaded_bytes: downloaded,
                    total_bytes,
                    percent: Some(100),
                    stage: "verifying".to_string(),
                });
                let digest = hasher.finish();
                let actual = hex_encode(digest.as_ref());
                if !actual.eq_ignore_ascii_case(expected) {
                    let _ = tokio::fs::remove_file(&temp_path).await;
                    bail!("SHA-256 verification failed for downloaded update");
                }
            }

            tokio::fs::rename(&temp_path, &target_path)
                .await
                .context("Failed to finalize downloaded installer")?;

            let _ = on_progress.send(UpdateDownloadProgress {
                downloaded_bytes: downloaded,
                total_bytes,
                percent: Some(100),
                stage: "launching".to_string(),
            });

            launch_file(&target_path)?;
            Ok::<PathBuf, anyhow::Error>(target_path)
        })
        .await
        .context("Timed out downloading update")??;

        Ok::<String, anyhow::Error>(saved_path.to_string_lossy().to_string())
    }
    .await
    .map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_releases_and_prereleases() {
        assert!(is_newer_version("1.0.0", "1.0.1"));
        assert!(is_newer_version("1.0.0", "v1.1.0"));
        assert!(is_newer_version("1.0.0", "2.0.0"));
        assert!(is_newer_version("1.0.0-beta.1", "1.0.0"));
        assert!(!is_newer_version("1.0.0", "1.0.0"));
        assert!(!is_newer_version("1.2.0", "1.1.9"));
        assert!(!is_newer_version("1.0.0", "1.0.0-rc.1"));
    }

    #[test]
    fn rejects_non_https_update_urls() {
        assert!(parse_https_url("https://update.equno.com/latest.json").is_ok());
        assert!(parse_https_url("http://update.equno.com/latest.json").is_err());
        assert!(parse_https_url("file:///etc/passwd").is_err());
    }
}
