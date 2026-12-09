import { invoke } from "@tauri-apps/api/core";

export const SSH_PREFERENCE_INTERVALS = [10, 15, 30, 60] as const;
export type SshIntervalSeconds = (typeof SSH_PREFERENCE_INTERVALS)[number];

export interface SshPreferences {
  keepaliveSeconds: SshIntervalSeconds;
  connectTimeoutSeconds: SshIntervalSeconds;
}

export const DEFAULT_SSH_PREFERENCES: SshPreferences = {
  keepaliveSeconds: 15,
  connectTimeoutSeconds: 15,
};

export const getSshPreferences = () => invoke<SshPreferences>("get_ssh_preferences");

export const saveSshPreferences = (preferences: SshPreferences) =>
  invoke<SshPreferences>("save_ssh_preferences", { preferences });
