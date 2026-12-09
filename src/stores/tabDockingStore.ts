import { create } from "zustand";
import type { DockSide } from "./workspaceStore";

export interface TabDockTarget {
  tabId: string;
  paneId?: string;
  side: DockSide;
}

interface TabDockingState {
  sourceTabId: string | null;
  sourcePaneId: string | null;
  target: TabDockTarget | null;
  start: (sourceTabId: string) => void;
  startPane: (sourceTabId: string, sourcePaneId: string) => void;
  preview: (target: TabDockTarget | null) => void;
  clear: () => void;
}

export const useTabDockingStore = create<TabDockingState>((set, get) => ({
  sourceTabId: null,
  sourcePaneId: null,
  target: null,
  start: (sourceTabId) => set({ sourceTabId, sourcePaneId: null, target: null }),
  startPane: (sourceTabId, sourcePaneId) => set({ sourceTabId, sourcePaneId, target: null }),
  preview: (target) => {
    const current = get().target;
    if (current?.tabId === target?.tabId && current?.paneId === target?.paneId && current?.side === target?.side) return;
    set({ target });
  },
  clear: () => set({ sourceTabId: null, sourcePaneId: null, target: null }),
}));
