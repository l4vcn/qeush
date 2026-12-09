import { Channel } from "@tauri-apps/api/core";
import { create } from "zustand";
import { api, localFileName } from "../lib/ipc";
import type { TransferDirection, TransferProgressEvent, TransferTask } from "../types";

type TransferOutcome = "completed" | "failed" | "cancelled";

function isSettled(status: TransferTask["status"]): status is TransferOutcome {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function isTransferActive(status: TransferTask["status"]): boolean {
  return !isSettled(status);
}

interface TransferState {
  tasks: TransferTask[];
  enqueueTransfer: (params: {
    connId: string;
    tabId: string;
    direction: TransferDirection;
    localPath: string;
    remotePath: string;
    onSettled?: (outcome: TransferOutcome) => void;
  }) => Promise<void>;
  cancelTask: (taskId: string) => Promise<void>;
  clearCompleted: (tabId: string) => void;
}

const startRequests = new Map<string, Promise<void>>();

export const useTransferStore = create<TransferState>((set, get) => ({
  tasks: [],

  enqueueTransfer: async ({
    connId,
    tabId,
    direction,
    localPath,
    remotePath,
    onSettled,
  }) => {
    const taskId = crypto.randomUUID();
    const fileName = (direction === "upload" ? localFileName(localPath) : remotePath.split("/").pop()) || "file";

    const newTask: TransferTask = {
      id: taskId,
      connId,
      tabId,
      fileName,
      direction,
      localPath,
      remotePath,
      bytesTransferred: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      status: "queued",
      createdAt: Date.now(),
    };

    let settled = false;
    const settle = (outcome: TransferOutcome) => {
      if (settled) return;
      settled = true;
      onSettled?.(outcome);
    };
    const channel = new Channel<TransferProgressEvent>((ev) => {
      if (ev.taskId !== taskId || settled) return;
      set((state) => ({
        tasks: state.tasks.map((t) =>
          t.id === ev.taskId
            ? {
                ...t,
                bytesTransferred: ev.bytesTransferred || t.bytesTransferred,
                totalBytes: ev.totalBytes || t.totalBytes,
                speedBytesPerSec: ev.speedBytesPerSec,
                status: t.status === "cancelling" && !isSettled(ev.status)
                  ? "cancelling"
                  : ev.status,
                error: ev.error,
              }
            : t
        ),
      }));
      if (isSettled(ev.status)) settle(ev.status);
    });

    set((state) => ({ tasks: [newTask, ...state.tasks] }));
    try {
      const start = api.startTransfer(
        { connId, taskId, direction, localPath, remotePath },
        channel
      );
      startRequests.set(taskId, start);
      await start;
    } catch (err) {
      if (settled) return;
      set((state) => ({
        tasks: state.tasks.map((t) =>
          t.id === taskId ? { ...t, status: "failed", error: String(err) } : t
        ),
      }));
      settle("failed");
    } finally {
      startRequests.delete(taskId);
    }
  },

  cancelTask: async (taskId) => {
    const task = get().tasks.find((item) => item.id === taskId);
    if (!task || (task.status !== "queued" && task.status !== "running")) return;
    const previousStatus = task.status;
    set((state) => ({
      tasks: state.tasks.map((t) =>
        t.id === taskId ? { ...t, status: "cancelling" } : t
      ),
    }));
    try {
      await startRequests.get(taskId);
      if (get().tasks.some((item) => item.id === taskId && item.status === "cancelling")) {
        await api.cancelTransfer(taskId);
      }
    } catch (err) {
      set((state) => ({
        tasks: state.tasks.map((item) =>
          item.id === taskId && item.status === "cancelling"
            ? { ...item, status: previousStatus, error: String(err) }
            : item
        ),
      }));
    }
  },

  clearCompleted: (tabId) => {
    set((state) => ({
      tasks: state.tasks.filter((task) => task.tabId !== tabId || isTransferActive(task.status)),
    }));
  },
}));
