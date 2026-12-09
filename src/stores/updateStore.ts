import { Channel, invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

const SKIPPED_VERSION_KEY = "hopslate_skipped_update_version";

export interface UpdateCheckResult {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  pubDate?: string | null;
  mandatory: boolean;
  notes: string;
  notesEn?: string | null;
  downloadUrl?: string | null;
  sha256?: string | null;
  homepage?: string | null;
  platformKey: string;
  manifestUrl: string;
}

export interface UpdateDownloadProgress {
  downloadedBytes: number;
  totalBytes?: number | null;
  percent?: number | null;
  stage: "connecting" | "downloading" | "verifying" | "launching" | string;
}

function loadSkippedVersion(): string | null {
  try {
    return localStorage.getItem(SKIPPED_VERSION_KEY);
  } catch {
    return null;
  }
}

interface UpdateState {
  status: "idle" | "checking" | "available" | "up-to-date" | "error";
  info: UpdateCheckResult | null;
  skippedVersion: string | null;
  modalOpen: boolean;
  downloading: boolean;
  progress: UpdateDownloadProgress | null;
  downloadedPath: string | null;
  errorMessage: string | null;

  openModal: () => void;
  closeModal: () => void;
  checkForUpdate: (manual?: boolean) => Promise<void>;
  skipCurrentUpdate: () => void;
  startDownload: () => Promise<void>;
}

export const useUpdateStore = create<UpdateState>((set, get) => ({
  status: "idle",
  info: null,
  skippedVersion: loadSkippedVersion(),
  modalOpen: false,
  downloading: false,
  progress: null,
  downloadedPath: null,
  errorMessage: null,

  openModal: () => set({ modalOpen: true }),
  closeModal: () => {
    if (get().downloading) return;
    set({ modalOpen: false });
  },

  checkForUpdate: async (manual = false) => {
    if (get().status === "checking" || get().downloading) return;
    set({
      status: "checking",
      errorMessage: null,
      ...(manual ? { modalOpen: true } : {}),
    });
    try {
      const res = await invoke<UpdateCheckResult>("check_for_update");
      if (res.hasUpdate) {
        set({
          status: "available",
          info: res,
          errorMessage: null,
          ...(manual ? { modalOpen: true } : {}),
        });
      } else {
        set({
          status: "up-to-date",
          info: res,
          errorMessage: null,
        });
      }
    } catch (err) {
      if (manual) {
        set({
          status: "error",
          errorMessage: err instanceof Error ? err.message : String(err),
          modalOpen: true,
        });
      } else {
        // Silent background check: keep UI quiet when offline or inside an air-gapped network.
        set({ status: "idle" });
      }
    }
  },

  skipCurrentUpdate: () => {
    const latest = get().info?.latestVersion;
    if (latest) {
      try {
        localStorage.setItem(SKIPPED_VERSION_KEY, latest);
      } catch {
        // ignore
      }
    }
    set({ skippedVersion: latest ?? get().skippedVersion, modalOpen: false });
  },

  startDownload: async () => {
    const info = get().info;
    if (!info?.downloadUrl || get().downloading) return;
    set({
      downloading: true,
      errorMessage: null,
      downloadedPath: null,
      progress: { downloadedBytes: 0, totalBytes: null, percent: 0, stage: "connecting" },
    });
    const channel = new Channel<UpdateDownloadProgress>();
    channel.onmessage = (ev) => {
      set({ progress: ev });
    };
    try {
      const savedPath = await invoke<string>("download_and_launch_update", {
        url: info.downloadUrl,
        expectedSha256: info.sha256 ?? null,
        onProgress: channel,
      });
      set({ downloading: false, downloadedPath: savedPath });
    } catch (err) {
      set({
        downloading: false,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  },
}));

export function shouldShowUpdateBadge(state: Pick<UpdateState, "status" | "info" | "skippedVersion">): boolean {
  if (state.status !== "available" || !state.info?.hasUpdate) return false;
  if (state.info.mandatory) return true;
  return state.skippedVersion !== state.info.latestVersion;
}
