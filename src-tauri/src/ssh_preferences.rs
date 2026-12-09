use crate::commands::AppState;
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::State;

const INTERVALS: [u16; 4] = [10, 15, 30, 60];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshPreferences {
    pub keepalive_seconds: u16,
    pub connect_timeout_seconds: u16,
}

impl Default for SshPreferences {
    fn default() -> Self {
        Self {
            keepalive_seconds: 15,
            connect_timeout_seconds: 15,
        }
    }
}

impl SshPreferences {
    pub fn validate(self) -> Result<Self> {
        ensure!(
            INTERVALS.contains(&self.keepalive_seconds)
                && INTERVALS.contains(&self.connect_timeout_seconds),
            "Choose 10, 15, 30, or 60 seconds for SSH intervals"
        );
        Ok(self)
    }

    pub fn keepalive_interval(self) -> Duration {
        Duration::from_secs(self.keepalive_seconds.into())
    }

    pub fn network_timeout(self) -> Duration {
        Duration::from_secs(self.connect_timeout_seconds.into())
    }
}

#[tauri::command]
pub fn get_ssh_preferences(state: State<'_, AppState>) -> Result<SshPreferences, String> {
    state
        .host_store
        .ssh_preferences()
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn save_ssh_preferences(
    state: State<'_, AppState>,
    preferences: SshPreferences,
) -> Result<SshPreferences, String> {
    state
        .host_store
        .save_ssh_preferences(preferences)
        .map_err(|error| error.to_string())
}
