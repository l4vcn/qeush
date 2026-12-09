use crate::models::{FileEntry, HostProtocol, ResolvedConnectConfig, TransferProgressEvent};
use crate::transfer::{
    create_staged_local_file, format_system_time, join_remote_path, sort_file_entries,
    staged_remote_path, ProgressTracker, RemoteFileOps,
};
use anyhow::{Context, Result};
use async_trait::async_trait;
use rustls::ClientConfig;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use suppaftp::list::{ListParser, PosixPexQuery};
use suppaftp::tokio::{
    AsyncFtpStream, AsyncRustlsConnector, AsyncRustlsFtpStream, ImplAsyncFtpStream, TokioTlsStream,
};
use suppaftp::tokio_rustls::TlsConnector;
use suppaftp::types::FileType;
use tauri::ipc::Channel;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

pub struct FtpDriver<T>
where
    T: TokioTlsStream + Send + Sync + 'static,
{
    stream: Mutex<ImplAsyncFtpStream<T>>,
}

fn build_rustls_connector() -> AsyncRustlsConnector {
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = ClientConfig::builder()
        .with_root_certificates(root_store)
        .with_no_client_auth();
    AsyncRustlsConnector::from(TlsConnector::from(Arc::new(config)))
}

pub async fn connect_ftp_backend(cfg: &ResolvedConnectConfig) -> Result<Box<dyn RemoteFileOps>> {
    let host = cfg.host.trim_matches(['[', ']']);
    let addr = (host, cfg.port);
    let user = cfg.username.as_str();
    let pass = cfg.password.as_deref().unwrap_or("");

    match cfg.protocol {
        HostProtocol::Ftp => {
            let mut ftp =
                tokio::time::timeout(Duration::from_secs(15), AsyncFtpStream::connect(addr))
                    .await
                    .context("FTP connection timed out")?
                    .context("Failed to connect to FTP server")?;
            ftp.login(user, pass).await.context("FTP login failed")?;
            ftp.transfer_type(FileType::Binary)
                .await
                .context("Failed to set FTP binary transfer mode")?;
            Ok(Box::new(FtpDriver {
                stream: Mutex::new(ftp),
            }))
        }
        HostProtocol::Ftps => {
            let connector = build_rustls_connector();
            let mut ftps: AsyncRustlsFtpStream = if cfg.ftps_implicit {
                tokio::time::timeout(
                    Duration::from_secs(15),
                    AsyncRustlsFtpStream::connect_secure_implicit(addr, connector, host),
                )
                .await
                .context("FTPS implicit connection timed out")?
                .context("Failed to connect implicit FTPS server")?
            } else {
                let plain = tokio::time::timeout(
                    Duration::from_secs(15),
                    AsyncRustlsFtpStream::connect(addr),
                )
                .await
                .context("FTPS connection timed out")?
                .context("Failed to connect to FTPS server")?;
                plain
                    .into_secure(connector, host)
                    .await
                    .context("Failed to upgrade FTPS TLS connection")?
            };
            ftps.login(user, pass).await.context("FTPS login failed")?;
            ftps.transfer_type(FileType::Binary)
                .await
                .context("Failed to set FTPS binary transfer mode")?;
            Ok(Box::new(FtpDriver {
                stream: Mutex::new(ftps),
            }))
        }
        HostProtocol::Ssh => anyhow::bail!("SSH protocol should use SftpDriver"),
    }
}

fn parse_ftp_line(line: &str, parent_dir: &str) -> Option<FileEntry> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }

    let parsed = ListParser::parse_posix(trimmed)
        .or_else(|_| ListParser::parse_dos(trimmed))
        .or_else(|_| ListParser::parse_mlsd(trimmed))
        .ok()?;

    let name = parsed.name().to_string();
    if name == "." || name == ".." {
        return None;
    }

    let perm_str = format!(
        "{}{}{}{}",
        if parsed.is_directory() { "d" } else { "-" },
        format_who_pex(&parsed, PosixPexQuery::Owner),
        format_who_pex(&parsed, PosixPexQuery::Group),
        format_who_pex(&parsed, PosixPexQuery::Others)
    );

    Some(FileEntry {
        path: join_remote_path(parent_dir, &name),
        name,
        is_dir: parsed.is_directory(),
        size: parsed.size() as u64,
        modified: format_system_time(parsed.modified()),
        permissions: Some(perm_str),
    })
}

fn format_who_pex(file: &suppaftp::list::File, who: PosixPexQuery) -> String {
    format!(
        "{}{}{}",
        if file.can_read(who) { "r" } else { "-" },
        if file.can_write(who) { "w" } else { "-" },
        if file.can_execute(who) { "x" } else { "-" }
    )
}

impl<T> FtpDriver<T>
where
    T: TokioTlsStream + Send + Sync + 'static,
{
    fn delete_dir_recursive<'a>(
        ftp: &'a mut ImplAsyncFtpStream<T>,
        path: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            ftp.cwd(path).await?;
            let canonical = ftp.pwd().await.unwrap_or_else(|_| path.to_string());
            let lines = ftp.list(None).await?;
            let entries: Vec<FileEntry> = lines
                .iter()
                .filter_map(|l| parse_ftp_line(l, &canonical))
                .collect();
            for entry in entries {
                if entry.is_dir {
                    Self::delete_dir_recursive(ftp, &entry.path).await?;
                } else {
                    ftp.rm(&entry.path).await?;
                }
            }
            ftp.cdup().await?;
            ftp.rmdir(&canonical).await?;
            Ok(())
        })
    }
}

#[async_trait]
impl<T> RemoteFileOps for FtpDriver<T>
where
    T: TokioTlsStream + Send + Sync + 'static,
{
    async fn home_dir(&self) -> Result<String> {
        let mut ftp = self.stream.lock().await;
        let pwd = ftp.pwd().await.context("FTP PWD failed")?;
        Ok(pwd)
    }

    async fn list_dir(&self, path: &str) -> Result<Vec<FileEntry>> {
        let mut ftp = self.stream.lock().await;
        ftp.cwd(path)
            .await
            .with_context(|| format!("FTP CWD to {path} failed"))?;
        let canonical = ftp.pwd().await.unwrap_or_else(|_| path.to_string());
        let lines = ftp.list(None).await.context("FTP LIST failed")?;
        let mut entries: Vec<FileEntry> = lines
            .iter()
            .filter_map(|l| parse_ftp_line(l, &canonical))
            .collect();
        sort_file_entries(&mut entries);
        Ok(entries)
    }

    async fn mkdir(&self, path: &str) -> Result<()> {
        let mut ftp = self.stream.lock().await;
        ftp.mkdir(path).await.context("FTP MKD failed")?;
        Ok(())
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()> {
        let mut ftp = self.stream.lock().await;
        ftp.rename(old_path, new_path)
            .await
            .context("FTP RENAME failed")?;
        Ok(())
    }

    async fn delete(&self, path: &str, is_dir: bool) -> Result<()> {
        let mut ftp = self.stream.lock().await;
        if is_dir {
            Self::delete_dir_recursive(&mut ftp, path)
                .await
                .context("FTP recursive RMD failed")?;
        } else {
            ftp.rm(path).await.context("FTP DELE failed")?;
        }
        Ok(())
    }

    async fn upload(
        &self,
        local_path: &Path,
        remote_path: &str,
        cancel: Arc<AtomicBool>,
        task_id: &str,
        on_progress: &Channel<TransferProgressEvent>,
    ) -> Result<()> {
        if cancel.load(Ordering::Relaxed) {
            anyhow::bail!("Transfer cancelled");
        }

        let meta = tokio::fs::metadata(local_path).await?;
        let total_bytes = meta.len();
        let mut local_file = tokio::fs::File::open(local_path).await?;

        let mut ftp = self.stream.lock().await;
        // Re-check cancellation after acquiring the FTP control connection lock
        if cancel.load(Ordering::Relaxed) {
            anyhow::bail!("Transfer cancelled");
        }

        let temp_remote = staged_remote_path(remote_path, "part")?;
        let mut data_stream = ftp
            .put_with_stream(&temp_remote)
            .await
            .context("FTP STOR failed")?;

        let mut tracker = ProgressTracker::new(task_id, total_bytes, on_progress);
        let mut buf = vec![0u8; 65536];
        let mut transferred: u64 = 0;

        loop {
            if cancel.load(Ordering::Relaxed) {
                let _ = ftp.abort(data_stream).await;
                let _ = ftp.rm(&temp_remote).await;
                anyhow::bail!("Transfer cancelled");
            }
            let n = match local_file.read(&mut buf).await {
                Ok(n) => n,
                Err(e) => {
                    let _ = ftp.abort(data_stream).await;
                    let _ = ftp.rm(&temp_remote).await;
                    return Err(e.into());
                }
            };
            if n == 0 {
                break;
            }
            if let Err(e) = data_stream.write_all(&buf[..n]).await {
                let _ = ftp.abort(data_stream).await;
                let _ = ftp.rm(&temp_remote).await;
                return Err(e.into());
            }
            transferred += n as u64;
            tracker.update(transferred);
        }

        if let Err(e) = data_stream.finish().await {
            let _ = ftp.rm(&temp_remote).await;
            return Err(e).context("FTP STOR finish failed");
        }

        if transferred != total_bytes {
            let _ = ftp.rm(&temp_remote).await;
            anyhow::bail!("Incomplete FTP upload: {transferred}/{total_bytes} bytes");
        }

        if cancel.load(Ordering::Relaxed) {
            let _ = ftp.rm(&temp_remote).await;
            anyhow::bail!("Transfer cancelled");
        }

        // On servers that reject overwrite, only move an existing file out of the way.
        if let Err(original_error) = ftp.rename(temp_remote.as_str(), remote_path).await {
            let is_file = match ftp.mlst(Some(remote_path)).await {
                Ok(line) => ListParser::parse_mlsd(&line).is_ok_and(|entry| entry.is_file()),
                Err(_) => ftp.size(remote_path).await.is_ok(),
            };
            if !is_file {
                let _ = ftp.rm(&temp_remote).await;
                return Err(original_error).context("Failed to finalize FTP upload");
            }
            let backup_remote = staged_remote_path(remote_path, "backup")?;
            if let Err(e) = ftp.rename(remote_path, backup_remote.as_str()).await {
                let _ = ftp.rm(&temp_remote).await;
                return Err(e).context("Failed to back up existing FTP file");
            }
            if let Err(e) = ftp.rename(temp_remote.as_str(), remote_path).await {
                let restored = ftp
                    .rename(backup_remote.as_str(), remote_path)
                    .await
                    .is_ok();
                let _ = ftp.rm(&temp_remote).await;
                if !restored {
                    return Err(e).context(format!("Original FTP file remains at {backup_remote}"));
                }
                return Err(e).context("Failed to finalize FTP upload");
            }
            let _ = ftp.rm(&backup_remote).await;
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
        on_progress: &Channel<TransferProgressEvent>,
    ) -> Result<()> {
        if cancel.load(Ordering::Relaxed) {
            anyhow::bail!("Transfer cancelled");
        }

        let mut ftp = self.stream.lock().await;
        // Re-check cancellation after acquiring the FTP control connection lock
        if cancel.load(Ordering::Relaxed) {
            anyhow::bail!("Transfer cancelled");
        }

        let total_bytes = ftp.size(remote_path).await.ok().map(|size| size as u64);
        let mut data_stream = ftp
            .retr_as_stream(remote_path)
            .await
            .context("FTP RETR failed")?;

        let (temp_local, mut local_file) = match create_staged_local_file(local_path).await {
            Ok(staged) => staged,
            Err(e) => {
                let _ = ftp.abort(data_stream).await;
                return Err(e.into());
            }
        };

        let mut tracker = ProgressTracker::new(task_id, total_bytes.unwrap_or(0), on_progress);
        let mut buf = vec![0u8; 65536];
        let mut transferred: u64 = 0;

        loop {
            if cancel.load(Ordering::Relaxed) {
                drop(local_file);
                let _ = tokio::fs::remove_file(&temp_local).await;
                let _ = ftp.abort(data_stream).await;
                anyhow::bail!("Transfer cancelled");
            }
            let n = match data_stream.read(&mut buf).await {
                Ok(n) => n,
                Err(e) => {
                    drop(local_file);
                    let _ = tokio::fs::remove_file(&temp_local).await;
                    let _ = ftp.abort(data_stream).await;
                    return Err(e.into());
                }
            };
            if n == 0 {
                break;
            }
            if let Err(e) = local_file.write_all(&buf[..n]).await {
                drop(local_file);
                let _ = tokio::fs::remove_file(&temp_local).await;
                let _ = ftp.abort(data_stream).await;
                return Err(e.into());
            }
            transferred += n as u64;
            tracker.update(transferred);
        }

        if let Err(e) = data_stream.finish().await {
            drop(local_file);
            let _ = tokio::fs::remove_file(&temp_local).await;
            return Err(e).context("FTP RETR finish failed");
        }

        let prepare_result = async {
            if let Some(total_bytes) = total_bytes {
                anyhow::ensure!(
                    transferred == total_bytes,
                    "Incomplete FTP download: {transferred}/{total_bytes} bytes"
                );
            }
            local_file.flush().await?;
            local_file.sync_all().await?;
            anyhow::ensure!(!cancel.load(Ordering::Relaxed), "Transfer cancelled");
            Ok(())
        }
        .await;
        drop(local_file);
        if let Err(err) = prepare_result {
            let _ = tokio::fs::remove_file(&temp_local).await;
            return Err(err);
        }

        if let Err(e) = tokio::fs::rename(&temp_local, local_path).await {
            let _ = tokio::fs::remove_file(&temp_local).await;
            return Err(e).context("Failed to finalize FTP download");
        }

        tracker.finish(transferred);
        Ok(())
    }
}
