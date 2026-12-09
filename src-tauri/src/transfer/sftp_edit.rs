use crate::transfer::staged_remote_path;
use russh_sftp::client::{error::Error as SftpError, fs::File, SftpSession};
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use rustls::crypto::aws_lc_rs::cipher_suite::TLS13_AES_128_GCM_SHA256;
use serde::{Deserialize, Serialize};
use std::fmt::{Display, Write};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_TEXT: usize = 512 * 1024;
const BOM: &[u8] = b"\xef\xbb\xbf";

#[derive(Debug, Serialize)]
#[serde(tag = "code", rename_all = "camelCase")]
pub enum RemoteTextError {
    Unavailable,
    Disconnected,
    NotRegular,
    NotText,
    TooLarge,
    ReadOnly,
    Permission,
    Conflict,
    Unsupported,
    Metadata,
    CommitUnknown,
    Cleanup { path: String },
    Io { detail: String },
}

impl RemoteTextError {
    fn io(error: impl Display) -> Self {
        Self::Io {
            detail: error
                .to_string()
                .chars()
                .filter(|character| !character.is_control())
                .take(180)
                .collect(),
        }
    }
}

impl From<SftpError> for RemoteTextError {
    fn from(error: SftpError) -> Self {
        if let SftpError::Status(status) = &error {
            if status.status_code == StatusCode::PermissionDenied {
                return Self::Permission;
            }
        }
        Self::io(error)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum LineEndings {
    Lf,
    Crlf,
    Cr,
    Mixed,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTextEncoding {
    line_endings: LineEndings,
    has_bom: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteText {
    text: String,
    revision: String,
    line_endings: LineEndings,
    has_bom: bool,
    read_only: bool,
}

struct Snapshot {
    bytes: Vec<u8>,
    attrs: FileAttributes,
}

impl Snapshot {
    fn revision(&self) -> String {
        // Reuse the SHA-256 provider already shipped for FTPS.
        let suite = TLS13_AES_128_GCM_SHA256.tls13().expect("TLS 1.3 suite");
        let mut digest = suite.common.hash_provider.start();
        for field in observed_metadata(&self.attrs) {
            digest.update(&[u8::from(field.is_some())]);
            digest.update(&field.unwrap_or_default().to_be_bytes());
        }
        digest.update(&self.bytes);
        let digest = digest.finish();
        let mut hex = String::with_capacity(digest.as_ref().len() * 2);
        for byte in digest.as_ref() {
            let _ = write!(hex, "{byte:02x}");
        }
        hex
    }

    fn document(&self) -> Result<RemoteText, RemoteTextError> {
        let text = decode_text(self.bytes.strip_prefix(BOM).unwrap_or(&self.bytes))?;
        let line_endings = line_endings(text.as_bytes());
        Ok(RemoteText {
            text: text.replace("\r\n", "\n").replace('\r', "\n"),
            revision: self.revision(),
            line_endings,
            has_bom: self.bytes.starts_with(BOM),
            read_only: line_endings == LineEndings::Mixed
                || self.attrs.uid.is_none()
                || self.attrs.gid.is_none()
                || self.attrs.permissions.is_none_or(|mode| mode & 0o7000 != 0),
        })
    }

    fn prepare_save(
        &self,
        expected: &str,
        text: &str,
        encoding: Option<RemoteTextEncoding>,
    ) -> Result<(RemoteText, Option<Vec<u8>>), RemoteTextError> {
        let document = self.document()?;
        if document.revision != expected {
            return Err(RemoteTextError::Conflict);
        }
        if document.read_only {
            return Err(RemoteTextError::ReadOnly);
        }
        let encoding = encoding.unwrap_or(RemoteTextEncoding {
            line_endings: document.line_endings,
            has_bom: document.has_bom,
        });
        let bytes = encode_text(text, encoding.line_endings, encoding.has_bom)?;
        Ok((document, (bytes != self.bytes).then_some(bytes)))
    }
}

fn observed_metadata(attrs: &FileAttributes) -> [Option<u64>; 5] {
    [
        attrs.size,
        attrs.mtime.map(u64::from),
        attrs.permissions.map(u64::from),
        attrs.uid.map(u64::from),
        attrs.gid.map(u64::from),
    ]
}

fn line_endings(bytes: &[u8]) -> LineEndings {
    let paired = bytes.windows(2).filter(|pair| *pair == b"\r\n").count();
    let cr = bytes.iter().filter(|&&byte| byte == b'\r').count();
    let lf = bytes.iter().filter(|&&byte| byte == b'\n').count();
    match (paired > 0, cr > paired, lf > paired) {
        (true, false, false) => LineEndings::Crlf,
        (false, true, false) => LineEndings::Cr,
        (false, false, _) => LineEndings::Lf,
        _ => LineEndings::Mixed,
    }
}

fn decode_text(bytes: &[u8]) -> Result<&str, RemoteTextError> {
    let text = std::str::from_utf8(bytes).map_err(|_| RemoteTextError::NotText)?;
    if text
        .chars()
        .any(|character| character.is_control() && !matches!(character, '\t' | '\r' | '\n'))
    {
        return Err(RemoteTextError::NotText);
    }
    Ok(text)
}

fn encode_text(
    text: &str,
    endings: LineEndings,
    has_bom: bool,
) -> Result<Vec<u8>, RemoteTextError> {
    if text.len() > MAX_TEXT {
        return Err(RemoteTextError::TooLarge);
    }
    decode_text(text.as_bytes())?;
    if text.contains('\r') {
        return Err(RemoteTextError::NotText);
    }
    let prefix = if has_bom { BOM } else { b"" };
    let ending = match endings {
        LineEndings::Lf => "\n",
        LineEndings::Crlf => "\r\n",
        LineEndings::Cr => "\r",
        LineEndings::Mixed => return Err(RemoteTextError::ReadOnly),
    };
    let size = prefix.len() + text.len() + (ending.len() - 1) * text.matches('\n').count();
    if size > MAX_TEXT {
        return Err(RemoteTextError::TooLarge);
    }
    let mut bytes = Vec::with_capacity(size);
    bytes.extend_from_slice(prefix);
    let mut lines = text.split('\n');
    if let Some(first) = lines.next() {
        bytes.extend_from_slice(first.as_bytes());
    }
    for line in lines {
        bytes.extend_from_slice(ending.as_bytes());
        bytes.extend_from_slice(line.as_bytes());
    }
    Ok(bytes)
}

fn is_missing(error: &SftpError) -> bool {
    matches!(error, SftpError::Status(status) if status.status_code == StatusCode::NoSuchFile)
}

fn check_regular(attrs: &FileAttributes) -> Result<(), RemoteTextError> {
    if !attrs.is_regular() {
        return Err(RemoteTextError::NotRegular);
    }
    if attrs.size.is_some_and(|size| size > MAX_TEXT as u64) {
        return Err(RemoteTextError::TooLarge);
    }
    Ok(())
}

async fn snapshot(
    sftp: &SftpSession,
    path: &str,
    flags: OpenFlags,
    for_save: bool,
) -> Result<Snapshot, RemoteTextError> {
    // The existing browser turns non-UTF-8 paths into replacement
    // characters. Refuse editing when that may point at a different file.
    if path.is_empty() || path.contains(['\0', '\u{fffd}']) {
        return Err(RemoteTextError::NotRegular);
    }
    let path_error = |error: SftpError| {
        if for_save && is_missing(&error) {
            RemoteTextError::Conflict
        } else {
            error.into()
        }
    };
    let initial = sftp.symlink_metadata(path).await.map_err(path_error)?;
    check_regular(&initial)?;
    let mut file = sftp
        .open_with_flags(path, flags)
        .await
        .map_err(path_error)?;
    let attrs = file.metadata().await?;
    check_regular(&attrs)?;
    if observed_metadata(&attrs) != observed_metadata(&initial) {
        return Err(RemoteTextError::Conflict);
    }
    let mut bytes = Vec::with_capacity(attrs.size.unwrap_or_default() as usize);
    (&mut file)
        .take(MAX_TEXT as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(RemoteTextError::io)?;
    if bytes.len() > MAX_TEXT {
        return Err(RemoteTextError::TooLarge);
    }
    file.close().await.map_err(RemoteTextError::io)?;
    let named = sftp.symlink_metadata(path).await.map_err(path_error)?;
    if observed_metadata(&named) != observed_metadata(&attrs)
        || attrs.size.is_some_and(|size| size != bytes.len() as u64)
    {
        return Err(RemoteTextError::Conflict);
    }
    Ok(Snapshot { bytes, attrs })
}

async fn stage(
    mut file: File,
    source: &Snapshot,
    bytes: &[u8],
) -> Result<FileAttributes, RemoteTextError> {
    let attrs = file.metadata().await?;
    if !attrs.is_regular() || attrs.permissions.is_none_or(|mode| mode & 0o7077 != 0) {
        return Err(RemoteTextError::Metadata);
    }
    file.write_all(bytes).await.map_err(RemoteTextError::io)?;
    file.flush().await.map_err(RemoteTextError::io)?;
    let mut permissions = FileAttributes::empty();
    permissions.permissions = source.attrs.permissions.map(|mode| mode & 0o777);
    if attrs.uid != source.attrs.uid || attrs.gid != source.attrs.gid {
        permissions.uid = source.attrs.uid;
        permissions.gid = source.attrs.gid;
    }
    file.set_metadata(permissions)
        .await
        .map_err(|_| RemoteTextError::Metadata)?;
    let attrs = file.metadata().await?;
    if attrs.permissions != source.attrs.permissions
        || attrs.uid != source.attrs.uid
        || attrs.gid != source.attrs.gid
        || attrs.size != Some(bytes.len() as u64)
    {
        return Err(RemoteTextError::Metadata);
    }
    file.sync_all().await?;
    file.close().await.map_err(RemoteTextError::io)?;
    Ok(attrs)
}

pub(super) async fn read_text(
    sftp: &SftpSession,
    path: &str,
) -> Result<RemoteText, RemoteTextError> {
    snapshot(sftp, path, OpenFlags::READ, false)
        .await?
        .document()
}

pub(super) async fn save_text(
    sftp: &SftpSession,
    path: &str,
    expected: &str,
    text: &str,
    encoding: Option<RemoteTextEncoding>,
) -> Result<RemoteText, RemoteTextError> {
    if text.len() > MAX_TEXT {
        return Err(RemoteTextError::TooLarge);
    }
    let source = snapshot(sftp, path, OpenFlags::READ, true).await?;
    let (document, bytes) = source.prepare_save(expected, text, encoding)?;
    let Some(bytes) = bytes else {
        return Ok(document);
    };
    let temp_path = staged_remote_path(path, "edit").map_err(RemoteTextError::io)?;
    let mut creation = FileAttributes::empty();
    creation.permissions = Some(0o600);
    let file = sftp
        .open_with_flags_and_attributes(
            &temp_path,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            creation,
        )
        .await?;

    let result = async {
        let attrs = stage(file, &source, &bytes).await?;
        // Opening for write without create or truncate lets the server check
        // permission on the file itself. A writable parent is insufficient.
        let latest = snapshot(sftp, path, OpenFlags::READ | OpenFlags::WRITE, true).await?;
        if source.bytes != latest.bytes
            || observed_metadata(&source.attrs) != observed_metadata(&latest.attrs)
        {
            return Err(RemoteTextError::Conflict);
        }
        // SFTP has no conditional rename. Use the atomic extension directly
        // after the final comparison and leave the original in place on failure.
        match sftp.posix_rename(&temp_path, path).await {
            Ok(true) => Snapshot { bytes, attrs }.document(),
            Ok(false) => Err(RemoteTextError::Unsupported),
            Err(error @ SftpError::Status(_)) => Err(error.into()),
            Err(_) => Err(RemoteTextError::CommitUnknown),
        }
    }
    .await;

    if result.is_err() {
        if let Err(error) = sftp.remove_file(&temp_path).await {
            if !is_missing(&error) && !matches!(&result, Err(RemoteTextError::CommitUnknown)) {
                return Err(RemoteTextError::Cleanup { path: temp_path });
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(bytes: &[u8], mode: u32) -> Snapshot {
        Snapshot {
            bytes: bytes.to_vec(),
            attrs: FileAttributes {
                size: Some(bytes.len() as u64),
                permissions: Some(mode),
                uid: Some(10),
                gid: Some(20),
                mtime: Some(123),
                ..FileAttributes::default()
            },
        }
    }

    #[test]
    fn keeps_bom_and_homogeneous_line_endings_without_adding_a_trailing_newline() {
        for (original, ending, encoded) in [
            (
                &b"\xef\xbb\xbfA\r\nB"[..],
                LineEndings::Crlf,
                &b"\xef\xbb\xbfX\r\nY"[..],
            ),
            (&b"A\rB"[..], LineEndings::Cr, &b"X\rY"[..]),
            (&b"A\nB"[..], LineEndings::Lf, &b"X\nY"[..]),
        ] {
            let snapshot = source(original, 0o100644);
            let document = snapshot.document().unwrap();
            assert_eq!(document.text, "A\nB");
            assert_eq!(document.line_endings, ending);
            assert!(!document.read_only);
            assert_eq!(
                encode_text("X\nY", ending, original.starts_with(BOM)).unwrap(),
                encoded
            );
        }
    }

    #[test]
    fn restores_original_bytes_after_removing_all_line_breaks() {
        for saved in [&b"\xef\xbb\xbfA\r\nB\r\n"[..], &b"A\rB\r"[..]] {
            let previous = source(saved, 0o100644);
            let previous_doc = previous.document().unwrap();
            let (_, bytes) = previous
                .prepare_save(&previous_doc.revision, "one line", None)
                .unwrap();
            let current = source(bytes.as_deref().unwrap(), 0o100644);
            let current_doc = current.document().unwrap();
            assert_eq!(current_doc.line_endings, LineEndings::Lf);
            let encoding = RemoteTextEncoding {
                line_endings: previous_doc.line_endings,
                has_bom: previous_doc.has_bom,
            };

            assert!(matches!(
                current.prepare_save(&previous_doc.revision, &previous_doc.text, Some(encoding)),
                Err(RemoteTextError::Conflict)
            ));
            let (_, restored) = current
                .prepare_save(&current_doc.revision, &previous_doc.text, Some(encoding))
                .unwrap();
            assert_eq!(restored.as_deref(), Some(saved));
        }
    }

    #[test]
    fn restores_bom_only_change_without_skipping_the_write() {
        let current = source(b"\xef\xbb\xbfunchanged\n", 0o100644);
        let document = current.document().unwrap();
        let encoding = RemoteTextEncoding {
            line_endings: document.line_endings,
            has_bom: false,
        };
        let (_, bytes) = current
            .prepare_save(&document.revision, &document.text, Some(encoding))
            .unwrap();
        assert_eq!(bytes.as_deref(), Some(&b"unchanged\n"[..]));
    }

    #[test]
    fn rejects_binary_and_large_edits_and_preserves_readonly_metadata() {
        assert!(matches!(
            source(b"foo\0bar", 0o100644).document(),
            Err(RemoteTextError::NotText)
        ));
        assert!(matches!(
            source(b"\xff", 0o100644).document(),
            Err(RemoteTextError::NotText)
        ));
        assert!(matches!(
            encode_text(&"\n".repeat(MAX_TEXT), LineEndings::Crlf, true),
            Err(RemoteTextError::TooLarge)
        ));
        assert!(source(b"A\r\nB\n", 0o100644).document().unwrap().read_only);
        assert!(source(b"A", 0o104644).document().unwrap().read_only);
        assert!(matches!(
            check_regular(&source(b"", 0o120777).attrs),
            Err(RemoteTextError::NotRegular)
        ));
    }

    #[test]
    fn revision_tracks_contents_ownership_and_mode_but_ignores_read_access_time() {
        let initial = source(b"version one", 0o100644);
        let mut read = source(b"version one", 0o100644);
        read.attrs.atime = Some(200);
        assert_eq!(initial.revision(), read.revision());
        read.attrs.gid = Some(30);
        assert_ne!(initial.revision(), read.revision());
        assert_ne!(
            initial.revision(),
            source(b"version one", 0o100600).revision()
        );
        assert_ne!(
            initial.revision(),
            source(b"version two", 0o100644).revision()
        );
    }
}
