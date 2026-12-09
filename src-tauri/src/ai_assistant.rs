use anyhow::{bail, ensure, Context, Result};
use rustls::pki_types::ServerName;
use rustls::{ClientConfig, RootCertStore};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

const AI_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatReply {
    pub content: String,
    pub reasoning: Option<String>,
    pub model: String,
}

struct ParsedEndpoint {
    is_https: bool,
    host: String,
    port: u16,
    path: String,
}

fn parse_ai_endpoint(base_url: &str) -> Result<ParsedEndpoint> {
    let trimmed = base_url.trim().trim_end_matches('/');
    let (is_https, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        (false, r)
    } else {
        bail!("API Base URL must start with https:// (or http://localhost for local Ollama)");
    };

    ensure!(
        !rest.contains('\r') && !rest.contains('\n') && !rest.contains(' '),
        "Invalid characters in API Base URL"
    );
    let (authority, base_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    ensure!(!authority.is_empty(), "API Base URL is missing host");
    ensure!(
        !authority.contains('@'),
        "Userinfo is not allowed in API Base URL"
    );

    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => (
            h.to_string(),
            p.parse::<u16>().context("Invalid port in API Base URL")?,
        ),
        _ => (authority.to_string(), if is_https { 443 } else { 80 }),
    };

    if !is_https {
        let lower = host.to_ascii_lowercase();
        let is_loopback = lower == "localhost" || lower == "127.0.0.1" || lower == "::1";
        ensure!(
            is_loopback,
            "Plain HTTP is only allowed for local loopback (localhost / 127.0.0.1). Use HTTPS for remote models."
        );
    }

    let path = if base_path.ends_with("/chat/completions") {
        base_path.to_string()
    } else {
        format!("{base_path}/chat/completions")
    };

    Ok(ParsedEndpoint {
        is_https,
        host,
        port,
        path,
    })
}

fn decode_chunked(raw: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        let crlf = raw[i..]
            .windows(2)
            .position(|w| w == b"\r\n")
            .context("Malformed chunked HTTP response")?;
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
        ensure!(i + size <= raw.len(), "Truncated chunked HTTP response");
        out.extend_from_slice(&raw[i..i + size]);
        i += size + 2;
    }
    Ok(out)
}

async fn send_post_json<S>(
    stream: &mut S,
    endpoint: &ParsedEndpoint,
    api_key: &str,
    body_bytes: &[u8],
) -> Result<(u16, Vec<u8>)>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let default_port = if endpoint.is_https { 443 } else { 80 };
    let host_header = if endpoint.port == default_port {
        endpoint.host.clone()
    } else {
        format!("{}:{}", endpoint.host, endpoint.port)
    };

    let mut req = format!(
        "POST {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: Qeush/{}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        endpoint.path,
        host_header,
        env!("CARGO_PKG_VERSION"),
        body_bytes.len()
    );
    let trimmed_key = api_key.trim();
    if !trimmed_key.is_empty() {
        ensure!(
            !trimmed_key.contains('\r') && !trimmed_key.contains('\n'),
            "Invalid characters in API key"
        );
        req.push_str(&format!("Authorization: Bearer {trimmed_key}\r\n"));
    }
    req.push_str("\r\n");

    stream.write_all(req.as_bytes()).await?;
    stream.write_all(body_bytes).await?;
    stream.flush().await?;

    let mut raw = Vec::with_capacity(8192);
    let mut buf = [0u8; 8192];
    loop {
        let n = stream.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&buf[..n]);
        ensure!(
            raw.len() <= MAX_RESPONSE_BYTES,
            "AI response exceeded size limit"
        );
    }

    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .context("Incomplete HTTP response from AI provider")?;
    let head_str = std::str::from_utf8(&raw[..header_end])?;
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
    let body_raw = &raw[header_end + 4..];
    let is_chunked = headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));
    let body = if is_chunked {
        decode_chunked(body_raw)?
    } else {
        body_raw.to_vec()
    };
    Ok((status, body))
}

#[tauri::command]
pub async fn ai_chat_completion(
    base_url: String,
    api_key: String,
    model: String,
    messages: Vec<AiChatMessage>,
) -> Result<AiChatReply, String> {
    async {
        let model = model.trim().to_string();
        ensure!(!model.is_empty(), "Model name cannot be empty");
        ensure!(!messages.is_empty(), "Messages cannot be empty");

        let endpoint = parse_ai_endpoint(&base_url)?;
        let payload = serde_json::json!({
            "model": model,
            "messages": messages,
            "temperature": 0.2,
            "stream": false
        });
        let body_bytes = serde_json::to_vec(&payload)?;

        let (status, resp_bytes) = tokio::time::timeout(AI_TIMEOUT, async {
            let tcp = TcpStream::connect((endpoint.host.as_str(), endpoint.port))
                .await
                .with_context(|| format!("Unable to connect to {}:{}", endpoint.host, endpoint.port))?;
            let _ = tcp.set_nodelay(true);

            if endpoint.is_https {
                let mut root_store = RootCertStore::empty();
                root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
                let tls_cfg = ClientConfig::builder_with_provider(Arc::new(
                    rustls::crypto::aws_lc_rs::default_provider(),
                ))
                .with_safe_default_protocol_versions()
                .context("Failed to initialize TLS")?
                .with_root_certificates(root_store)
                .with_no_client_auth();
                let connector = TlsConnector::from(Arc::new(tls_cfg));
                let server_name = ServerName::try_from(endpoint.host.clone())
                    .map_err(|_| anyhow::anyhow!("Invalid TLS hostname: {}", endpoint.host))?;
                let mut tls_stream = connector
                    .connect(server_name, tcp)
                    .await
                    .with_context(|| format!("TLS handshake failed for {}", endpoint.host))?;
                send_post_json(&mut tls_stream, &endpoint, &api_key, &body_bytes).await
            } else {
                let mut plain = tcp;
                send_post_json(&mut plain, &endpoint, &api_key, &body_bytes).await
            }
        })
        .await
        .context("AI request timed out")??;

        let json: serde_json::Value = serde_json::from_slice(&resp_bytes).unwrap_or_else(|_| {
            serde_json::json!({
                "error": { "message": String::from_utf8_lossy(&resp_bytes).to_string() }
            })
        });

        if !(200..300).contains(&status) {
            let err_msg = json
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .or_else(|| json.get("message").and_then(|v| v.as_str()))
                .unwrap_or("AI provider returned an error");
            bail!("HTTP {status}: {err_msg}");
        }

        let content = json
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let reasoning = json
            .pointer("/choices/0/message/reasoning_content")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        ensure!(
            !content.is_empty() || reasoning.is_some(),
            "AI provider returned an empty response"
        );

        Ok::<AiChatReply, anyhow::Error>(AiChatReply {
            content,
            reasoning,
            model,
        })
    }
    .await
    .map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_ai_endpoints_and_allows_local_ollama() {
        let ds = parse_ai_endpoint("https://api.deepseek.com/v1").unwrap();
        assert!(ds.is_https);
        assert_eq!(ds.host, "api.deepseek.com");
        assert_eq!(ds.path, "/v1/chat/completions");

        let qwen =
            parse_ai_endpoint("https://dashscope.aliyuncs.com/compatible-mode/v1/").unwrap();
        assert_eq!(qwen.path, "/compatible-mode/v1/chat/completions");

        let ollama = parse_ai_endpoint("http://127.0.0.1:11434/v1").unwrap();
        assert!(!ollama.is_https);
        assert_eq!(ollama.port, 11434);

        assert!(parse_ai_endpoint("http://api.deepseek.com/v1").is_err());
    }
}
