use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

const MAX_WORKSPACE_BYTES: u64 = 256 * 1024;

#[tauri::command]
pub async fn pick_workspace_file(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = app
            .dialog()
            .file()
            .add_filter("HopSlate workspace", &["json"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        read_workspace_file(&path).map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn read_workspace_file(path: &Path) -> Result<String, String> {
    let metadata = path.metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() > MAX_WORKSPACE_BYTES {
        return Err("Choose a regular workspace JSON file under 256 KiB".into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    File::open(path)
        .and_then(|file| file.take(MAX_WORKSPACE_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_WORKSPACE_BYTES {
        return Err("Workspace file is too large".into());
    }
    let document = String::from_utf8(bytes).map_err(|_| "Workspace file must be UTF-8")?;
    Ok(document.trim_start_matches('\u{feff}').to_owned())
}

#[tauri::command]
pub async fn save_workspace_file(
    app: AppHandle,
    name: String,
    document: String,
) -> Result<bool, String> {
    if document.len() as u64 > MAX_WORKSPACE_BYTES {
        return Err("Workspace file is too large".into());
    }
    let data: serde_json::Value =
        serde_json::from_str(&document).map_err(|error| error.to_string())?;
    if data["format"] != "hopslate.workspace" || data["version"] != 1 {
        return Err("Unsupported HopSlate workspace format or version".into());
    }

    let slug: String = name
        .chars()
        .filter_map(|character| match character {
            'a'..='z' | '0'..='9' | '-' | '_' => Some(character),
            'A'..='Z' => Some(character.to_ascii_lowercase()),
            ' ' => Some('-'),
            _ => None,
        })
        .take(60)
        .collect();
    let slug = slug.trim_matches(['-', '_']);
    let filename = if slug.is_empty() {
        "hopslate-workspace.json".to_owned()
    } else {
        format!("hopslate-{slug}.json")
    };

    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = app
            .dialog()
            .file()
            .add_filter("HopSlate workspace", &["json"])
            .set_file_name(filename)
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = path.into_path().map_err(|error| error.to_string())?;
        write_workspace_file(&path, document.as_bytes())
            .map(|()| true)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn write_workspace_file(destination: &Path, data: &[u8]) -> std::io::Result<()> {
    let staging = destination.with_file_name(format!(".hopslate-{}.tmp", Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&staging)?;
    let result = file.write_all(data).and_then(|_| file.sync_all());
    drop(file);
    let result = result.and_then(|_| fs::rename(&staging, destination));
    if result.is_err() {
        let _ = fs::remove_file(staging);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_export_replaces_the_selected_file_and_import_checks_size() {
        let directory = std::env::temp_dir().join(format!("hopslate-test-{}", Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        let destination = directory.join("workspace.json");
        fs::write(&destination, b"old data").unwrap();
        write_workspace_file(&destination, "\u{feff}{\"version\":1}".as_bytes()).unwrap();
        assert_eq!(
            read_workspace_file(&destination).unwrap(),
            "{\"version\":1}"
        );
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        File::create(&destination)
            .unwrap()
            .set_len(MAX_WORKSPACE_BYTES + 1)
            .unwrap();
        assert!(read_workspace_file(&destination).is_err());
        fs::remove_dir_all(directory).unwrap();
    }
}
