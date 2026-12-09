use crate::commands::AppState;
use crate::session::manager::SessionManager;
use crate::storage::hosts::HostStore;
use crate::storage::vault::VaultStartupError;
use crate::transfer::manager::FileManager;
use serde::Serialize;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RecoveryReason {
    DataDirectory,
    VaultKey,
    Storage,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum StartupStatus {
    Ready,
    Recovery {
        reason: RecoveryReason,
        #[serde(rename = "dataDirectory", skip_serializing_if = "Option::is_none")]
        data_directory: Option<String>,
    },
}

#[derive(Default)]
pub struct StartupState(Mutex<Option<StartupStatus>>);

impl StartupState {
    fn check(
        &self,
        retry: bool,
        initialize: impl FnOnce() -> StartupStatus,
    ) -> Result<StartupStatus, &'static str> {
        let mut current = self.0.lock().map_err(|_| "Startup state unavailable")?;
        if let Some(status) = current.as_ref() {
            if !retry || *status == StartupStatus::Ready {
                return Ok(status.clone());
            }
        }
        let status = initialize();
        *current = Some(status.clone());
        Ok(status)
    }
}

fn recovery_reason(error: &anyhow::Error) -> RecoveryReason {
    if error.downcast_ref::<VaultStartupError>().is_some() {
        RecoveryReason::VaultKey
    } else {
        RecoveryReason::Storage
    }
}

fn open_storage<R: Runtime>(app: &AppHandle<R>) -> StartupStatus {
    let Ok(path) = app.path().app_data_dir() else {
        return StartupStatus::Recovery {
            reason: RecoveryReason::DataDirectory,
            data_directory: None,
        };
    };
    let host_store = match HostStore::open(&path) {
        Ok(store) => store,
        Err(error) => {
            return StartupStatus::Recovery {
                reason: recovery_reason(&error),
                data_directory: Some(path.to_string_lossy().into_owned()),
            };
        }
    };
    app.manage(AppState {
        host_store: Arc::new(host_store),
        session_manager: Arc::new(SessionManager::new()),
        file_manager: Arc::new(FileManager::new()),
        ssh_auth_prompts: Default::default(),
    });
    StartupStatus::Ready
}

pub fn initialize<R: Runtime>(app: &AppHandle<R>) {
    let _ = app
        .state::<StartupState>()
        .check(false, || open_storage(app));
}

async fn check_from_window(
    app: AppHandle,
    window: WebviewWindow,
    retry: bool,
) -> Result<StartupStatus, &'static str> {
    if window.label() != "main" {
        return Err("Startup recovery is only available in the main window");
    }
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<StartupState>()
            .check(retry, || open_storage(&app))
    })
    .await
    .map_err(|_| "Startup check could not be completed")?
}

#[tauri::command]
pub async fn get_startup_status(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<StartupStatus, &'static str> {
    check_from_window(app, window, false).await
}

#[tauri::command]
pub async fn retry_startup(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<StartupStatus, &'static str> {
    check_from_window(app, window, true).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Barrier;

    #[test]
    fn concurrent_retries_only_open_storage_once_after_recovery() {
        let state = StartupState::default();
        state
            .check(false, || StartupStatus::Recovery {
                reason: RecoveryReason::Storage,
                data_directory: None,
            })
            .unwrap();
        let attempts = AtomicUsize::new(0);
        let barrier = Barrier::new(3);
        std::thread::scope(|scope| {
            for _ in 0..3 {
                scope.spawn(|| {
                    barrier.wait();
                    assert_eq!(
                        state
                            .check(true, || {
                                attempts.fetch_add(1, Ordering::Relaxed);
                                StartupStatus::Ready
                            })
                            .unwrap(),
                        StartupStatus::Ready
                    );
                });
            }
        });
        assert_eq!(attempts.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn keeps_recovery_visible_until_an_explicit_retry_opens_storage() {
        let state = StartupState::default();
        let recovery = StartupStatus::Recovery {
            reason: RecoveryReason::VaultKey,
            data_directory: Some("private fixture path".to_string()),
        };

        assert_eq!(state.check(false, || recovery.clone()).unwrap(), recovery);
        assert_eq!(
            state
                .check(false, || panic!("A status check must not retry"))
                .unwrap(),
            recovery
        );
        assert_eq!(state.check(true, || recovery.clone()).unwrap(), recovery);
        assert_eq!(
            state.check(true, || StartupStatus::Ready).unwrap(),
            StartupStatus::Ready
        );
        assert_eq!(
            state
                .check(true, || panic!("Ready state must not reopen storage"))
                .unwrap(),
            StartupStatus::Ready
        );
    }

    #[test]
    fn serializes_only_sanitized_status_and_path() {
        let state = StartupStatus::Recovery {
            reason: RecoveryReason::VaultKey,
            data_directory: Some("/fixture/HopSlate".to_string()),
        };
        assert_eq!(
            serde_json::to_value(state).unwrap(),
            serde_json::json!({
                "status": "recovery",
                "reason": "vaultKey",
                "dataDirectory": "/fixture/HopSlate",
            })
        );
        assert_eq!(
            serde_json::to_value(StartupStatus::Recovery {
                reason: RecoveryReason::DataDirectory,
                data_directory: None,
            })
            .unwrap(),
            serde_json::json!({ "status": "recovery", "reason": "dataDirectory" })
        );
        assert_eq!(
            recovery_reason(&anyhow::anyhow!("fixture detail")),
            RecoveryReason::Storage
        );
        assert_eq!(
            recovery_reason(&anyhow::Error::new(VaultStartupError::MissingKey)),
            RecoveryReason::VaultKey
        );
    }
}
