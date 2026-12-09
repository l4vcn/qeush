import { create } from "zustand";
import { api } from "../lib/ipc";
import { instantiateWorkspace, type SavedWorkspace } from "../lib/projectWorkspace";
import { arrangeSplitTree, buildBalancedSplitTree, movePaneInTree, type SplitLayoutPreset } from "../lib/splitLayouts";
import { TERMINAL_THEMES } from "../lib/themes";
import { tmuxSessionLabel } from "../lib/tmuxSessions";
import { useClientPreferences } from "./clientPreferences";
import type {
  BroadcastScope,
  HostEntry,
  PaneSplitNode,
  QuickConnectConfig,
  ResolvedAppTheme,
  TerminalThemeId,
  TmuxSession,
  WorkspaceTab,
  WorkspaceViewMode,
} from "../types";

const TERM_THEME_KEY = "nexusterm_term_theme";
const FONT_SIZE_KEY = "nexusterm_font_size";

function loadInitialTermTheme(): TerminalThemeId {
  try {
    const saved = localStorage.getItem(TERM_THEME_KEY) as TerminalThemeId | null;
    if (saved && Object.prototype.hasOwnProperty.call(TERMINAL_THEMES, saved)) return saved;
  } catch {
    // ignore
  }
  const isLight =
    typeof document !== "undefined" && document.documentElement.dataset.theme === "light";
  return isLight ? "github-light" : "tokyo-night";
}

function loadInitialFontSize(): number {
  try {
    const n = Number(localStorage.getItem(FONT_SIZE_KEY));
    if (Number.isInteger(n) && n >= 10 && n <= 22) return n;
  } catch {
    // ignore
  }
  return 13;
}

export interface TerminalPaneDescriptor {
  tabId: string;
  tabTitle: string;
  paneId: string;
  sessionId: string | null;
  title: string;
  subtitle?: string;
  protocol: "local" | "ssh";
}

export type DockSide = "left" | "right" | "top" | "bottom";

function hasConnectedSshPanes(node: PaneSplitNode): boolean {
  if (node.kind === "leaf") return node.protocol === "ssh" && Boolean(node.sessionId);
  return hasConnectedSshPanes(node.first) && hasConnectedSshPanes(node.second);
}

export function isDockableSshTab(tab?: WorkspaceTab): tab is WorkspaceTab & { splitTree: PaneSplitNode } {
  return tab?.kind === "ssh" && tab.viewMode !== "files" && !!tab.splitTree && hasConnectedSshPanes(tab.splitTree);
}

export function collectLeavesFromNode(
  node: PaneSplitNode | undefined,
  tabId: string,
  tabTitle: string
): TerminalPaneDescriptor[] {
  if (!node) return [];
  if (node.kind === "leaf") {
    return [
      {
        tabId,
        tabTitle,
        paneId: node.paneId,
        sessionId: node.sessionId,
        title: node.title,
        subtitle: node.subtitle,
        protocol: node.protocol,
      },
    ];
  }
  return [
    ...collectLeavesFromNode(node.first, tabId, tabTitle),
    ...collectLeavesFromNode(node.second, tabId, tabTitle),
  ];
}

export function collectAllTerminalPanes(tabs: WorkspaceTab[]): TerminalPaneDescriptor[] {
  const result: TerminalPaneDescriptor[] = [];
  for (const tab of tabs) {
    if (tab.splitTree) {
      result.push(...collectLeavesFromNode(tab.splitTree, tab.id, tab.title));
    }
  }
  return result;
}

export function resolveBroadcastTargetPanes(state: {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  broadcastScope: BroadcastScope;
  broadcastSelectedPaneIds: string[] | null;
}): TerminalPaneDescriptor[] {
  const all = collectAllTerminalPanes(state.tabs);
  if (state.broadcastScope === "all-tabs") {
    return all;
  }
  if (state.broadcastScope === "current-tab") {
    return all.filter((p) => p.tabId === state.activeTabId);
  }
  const selected = new Set(state.broadcastSelectedPaneIds);
  return all.filter((p) => selected.has(p.paneId));
}

let lastLocalOpenAt = 0;
const lastHostOpenMap = new Map<string, number>();

type DockedFileTab = WorkspaceTab & { ownerTabId: string };

interface WorkspaceFileTabs {
  tabs: WorkspaceTab[];
  dockedFileTabs: DockedFileTab[];
}

export function getFileSessionTab(state: WorkspaceFileTabs, fileTabId: string) {
  return state.tabs.find((tab) => tab.id === fileTabId) ?? state.dockedFileTabs.find((tab) => tab.id === fileTabId);
}

export function getSelectedFileTabId(ownerTab: WorkspaceTab) {
  return ownerTab.selectedFileTabId ?? ownerTab.id;
}

export function getVisibleFileTabId(ownerTab?: WorkspaceTab) {
  if (!ownerTab || ownerTab.kind === "local" || ownerTab.viewMode === "terminal") return undefined;
  return getSelectedFileTabId(ownerTab);
}

function patchFileTab(state: WorkspaceFileTabs, tabId: string, patch: Partial<WorkspaceTab>): Partial<WorkspaceFileTabs> {
  if (state.tabs.some((tab) => tab.id === tabId)) {
    return { tabs: state.tabs.map((tab) => tab.id === tabId ? { ...tab, ...patch } : tab) };
  }
  return { dockedFileTabs: state.dockedFileTabs.map((tab) => tab.id === tabId ? { ...tab, ...patch } : tab) };
}

interface WorkspaceState extends WorkspaceFileTabs {
  activeTabId: string | null;
  terminalTheme: TerminalThemeId;
  fontSize: number;
  sftpSplitRatio: number;

  // Xshell Multi-Terminal Synchronized Input & Compose Bar
  broadcastEnabled: boolean;
  broadcastScope: BroadcastScope;
  broadcastSelectedPaneIds: string[] | null;
  composeBarOpen: boolean;

  setTerminalTheme: (theme: TerminalThemeId) => void;
  syncTerminalThemeWithApp: (appTheme: ResolvedAppTheme) => void;
  setFontSize: (size: number) => void;
  setSftpSplitRatio: (ratio: number) => void;

  setBroadcastEnabled: (enabled: boolean) => void;
  toggleBroadcast: () => void;
  setBroadcastScope: (scope: BroadcastScope) => void;
  toggleBroadcastPaneSelection: (paneId: string) => void;
  selectBroadcastPanes: (paneIds: string[]) => void;
  setComposeBarOpen: (open: boolean) => void;

  openLocalTab: () => void;
  openHostTab: (host: HostEntry, mode?: WorkspaceViewMode) => void;
  openTmuxTab: (sourceSessionId: string, session: TmuxSession) => boolean;
  splitActiveTabWithHost: (host: HostEntry, direction?: "horizontal" | "vertical") => void;
  openFolderClusterTab: (folderName: string, hosts: HostEntry[], enableSync?: boolean) => void;
  openQuickConnectTab: (cfg: QuickConnectConfig) => void;
  openProjectWorkspace: (workspace: SavedWorkspace, hosts: HostEntry[]) => void;
  setActiveTab: (tabId: string | null) => void;
  closeTab: (tabId: string) => Promise<void>;
  setTabViewMode: (tabId: string, mode: WorkspaceViewMode) => void;
  setActiveFileTab: (ownerTabId: string, fileTabId: string) => void;
  setTabRemoteDirectory: (tabId: string, path: string) => void;
  ensureFileConnection: (tabId: string) => Promise<void>;
  reconnectFileConnection: (tabId: string) => Promise<void>;
  dockSshTab: (sourceTabId: string, targetTabId: string, side: DockSide, targetPaneId?: string) => boolean;
  relocatePane: (tabId: string, sourcePaneId: string, targetPaneId: string, side: DockSide) => boolean;
  undockPaneToTab: (tabId: string, paneId: string) => boolean;

  setPaneSessionId: (paneId: string, sessionId: string | null) => void;
  setActivePane: (tabId: string, paneId: string) => void;
  splitPane: (tabId: string, targetPaneId: string, direction: "horizontal" | "vertical") => void;
  applySplitLayout: (tabId: string, preset: SplitLayoutPreset) => void;
  moveSplitPane: (tabId: string, paneId: string, step: -1 | 1) => void;
  closePane: (tabId: string, paneId: string) => Promise<void>;
  updateSplitRatio: (tabId: string, splitId: string, ratio: number) => void;
}

function findPane(
  node: PaneSplitNode | undefined,
  paneId: string
): Extract<PaneSplitNode, { kind: "leaf" }> | null {
  if (!node) return null;
  if (node.kind === "leaf") return node.paneId === paneId ? node : null;
  return findPane(node.first, paneId) || findPane(node.second, paneId);
}

export function getActiveTerminalPane(tab?: WorkspaceTab) {
  if (!tab || tab.viewMode === "files" || !tab.activePaneId) return null;
  return findPane(tab.splitTree, tab.activePaneId);
}

function isTabSshPane(tab: WorkspaceTab, pane: Extract<PaneSplitNode, { kind: "leaf" }>): boolean {
  if (tab.kind !== "ssh" || pane.protocol !== "ssh") return false;
  if (tab.hostId) return pane.hostId === tab.hostId;
  return tab.quickConfig !== undefined && pane.quickConfig === tab.quickConfig;
}

function findTabSshPane(tab: WorkspaceTab, node?: PaneSplitNode): Extract<PaneSplitNode, { kind: "leaf" }> | undefined {
  if (!node) return undefined;
  if (node.kind === "leaf") return node.sessionId && isTabSshPane(tab, node) ? node : undefined;
  return findTabSshPane(tab, node.first) ?? findTabSshPane(tab, node.second);
}

function firstLeafId(node?: PaneSplitNode): string | undefined {
  if (!node) return undefined;
  if (node.kind === "leaf") return node.paneId;
  return firstLeafId(node.first);
}

function replacePaneSession(
  node: PaneSplitNode,
  paneId: string,
  sessionId: string | null
): PaneSplitNode {
  if (node.kind === "leaf") {
    return node.paneId === paneId ? { ...node, sessionId } : node;
  }
  return {
    ...node,
    first: replacePaneSession(node.first, paneId, sessionId),
    second: replacePaneSession(node.second, paneId, sessionId),
  };
}

function splitNodeById(
  node: PaneSplitNode,
  targetPaneId: string,
  direction: "horizontal" | "vertical",
  addition: PaneSplitNode,
  before = false,
): PaneSplitNode {
  if (node.kind === "leaf") {
    if (node.paneId !== targetPaneId) return node;
    return dividePanes(node, addition, direction, before);
  }
  return {
    ...node,
    first: splitNodeById(node.first, targetPaneId, direction, addition, before),
    second: splitNodeById(node.second, targetPaneId, direction, addition, before),
  };
}

function dividePanes(target: PaneSplitNode, addition: PaneSplitNode, direction: "horizontal" | "vertical", before: boolean): PaneSplitNode {
  return {
    kind: "split",
    splitId: crypto.randomUUID(),
    direction,
    ratio: 0.5,
    first: before ? addition : target,
    second: before ? target : addition,
  };
}

function removePaneFromNode(node: PaneSplitNode, targetPaneId: string): PaneSplitNode | null {
  if (node.kind === "leaf") {
    return node.paneId === targetPaneId ? null : node;
  }
  const nextFirst = removePaneFromNode(node.first, targetPaneId);
  const nextSecond = removePaneFromNode(node.second, targetPaneId);
  if (!nextFirst && !nextSecond) return null;
  if (!nextFirst) return nextSecond;
  if (!nextSecond) return nextFirst;
  return { ...node, first: nextFirst, second: nextSecond };
}

function updateRatioInNode(
  node: PaneSplitNode,
  splitId: string,
  ratio: number
): PaneSplitNode {
  if (node.kind === "leaf") return node;
  if (node.splitId === splitId) {
    return { ...node, ratio: Math.min(0.85, Math.max(0.15, ratio)) };
  }
  return {
    ...node,
    first: updateRatioInNode(node.first, splitId, ratio),
    second: updateRatioInNode(node.second, splitId, ratio),
  };
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  tabs: [],
  dockedFileTabs: [],
  activeTabId: null,
  terminalTheme: loadInitialTermTheme(),
  fontSize: loadInitialFontSize(),
  sftpSplitRatio: 0.56,

  broadcastEnabled: false,
  broadcastScope: "all-tabs",
  broadcastSelectedPaneIds: null,
  composeBarOpen: false,

  setTerminalTheme: (terminalTheme) => {
    try {
      localStorage.setItem(TERM_THEME_KEY, terminalTheme);
    } catch {
      // ignore
    }
    set({ terminalTheme });
  },

  syncTerminalThemeWithApp: (appTheme) => {
    const current = get().terminalTheme;
    const meta = TERMINAL_THEMES[current];
    if (!meta || meta.mode !== appTheme) {
      const next: TerminalThemeId = appTheme === "light" ? "github-light" : "tokyo-night";
      try {
        localStorage.setItem(TERM_THEME_KEY, next);
      } catch {
        // ignore
      }
      set({ terminalTheme: next });
    }
  },

  setFontSize: (size) => {
    const clamped = Math.min(22, Math.max(10, size));
    try {
      localStorage.setItem(FONT_SIZE_KEY, String(clamped));
    } catch {
      // ignore
    }
    set({ fontSize: clamped });
  },

  setSftpSplitRatio: (ratio) => {
    set({ sftpSplitRatio: Math.min(0.75, Math.max(0.28, ratio)) });
  },

  setBroadcastEnabled: (enabled) => {
    if (enabled && !get().tabs.some((tab) => tab.splitTree)) return;
    set(enabled ? { broadcastEnabled: true, composeBarOpen: true } : { broadcastEnabled: false });
  },

  toggleBroadcast: () => {
    get().setBroadcastEnabled(!get().broadcastEnabled);
  },

  setBroadcastScope: (scope) => {
    if (scope === "custom" && get().broadcastSelectedPaneIds === null) {
      const selected = resolveBroadcastTargetPanes(get()).map((pane) => pane.paneId);
      set({ broadcastScope: scope, broadcastSelectedPaneIds: selected });
    } else {
      set({ broadcastScope: scope });
    }
  },

  toggleBroadcastPaneSelection: (paneId) => {
    const cur = resolveBroadcastTargetPanes(get()).map((pane) => pane.paneId);
    const next = cur.includes(paneId)
      ? cur.filter((id) => id !== paneId)
      : [...cur, paneId];
    set({ broadcastScope: "custom", broadcastSelectedPaneIds: next });
  },

  selectBroadcastPanes: (paneIds) => {
    set({ broadcastScope: "custom", broadcastSelectedPaneIds: paneIds });
  },

  setComposeBarOpen: (open) => set({ composeBarOpen: open }),

  openLocalTab: () => {
    const now = Date.now();
    if (now - lastLocalOpenAt < 320) return;
    lastLocalOpenAt = now;

    const tabId = crypto.randomUUID();
    const paneId = crypto.randomUUID();
    const newTab: WorkspaceTab = {
      id: tabId,
      title: "Local Shell",
      kind: "local",
      colorTag: "#a1a1aa",
      viewMode: "terminal",
      activePaneId: paneId,
      splitTree: {
        kind: "leaf",
        paneId,
        sessionId: null,
        title: "Local Shell",
        protocol: "local",
      },
    };
    set((s) => ({ tabs: [...s.tabs, newTab], activeTabId: tabId }));
  },

  openHostTab: (host, requestedMode) => {
    const dedupKey = `${host.id}:${requestedMode ?? "default"}`;
    const now = Date.now();
    const prev = lastHostOpenMap.get(dedupKey) ?? 0;
    if (now - prev < 350) return;
    lastHostOpenMap.set(dedupKey, now);

    const tabId = crypto.randomUUID();
    const isFtp = host.protocol === "ftp" || host.protocol === "ftps";
    const viewMode: WorkspaceViewMode = isFtp ? "files" : requestedMode ?? useClientPreferences.getState().preferences.defaultView;

    if (isFtp) {
      const newTab: WorkspaceTab = {
        id: tabId,
        title: host.label,
        kind: "ftp",
        hostId: host.id,
        colorTag: host.colorTag,
        viewMode: "files",
        fileConnStatus: "idle",
        initialRemoteDir: host.defaultRemoteDir,
      };
      set((s) => ({ tabs: [...s.tabs, newTab], activeTabId: tabId }));
      void get().ensureFileConnection(tabId);
      return;
    }

    const paneId = crypto.randomUUID();
    const endpoint =
      host.port === 22
        ? `${host.username}@${host.host}`
        : `${host.username}@${host.host}:${host.port}`;
    const newTab: WorkspaceTab = {
      id: tabId,
      title: host.label,
      kind: "ssh",
      hostId: host.id,
      colorTag: host.colorTag,
      viewMode,
      activePaneId: paneId,
      fileConnStatus: "idle",
      initialRemoteDir: host.defaultRemoteDir,
      splitTree: {
        kind: "leaf",
        paneId,
        sessionId: null,
        title: host.label,
        subtitle: endpoint,
        protocol: "ssh",
        hostId: host.id,
      },
    };
    set((s) => ({ tabs: [...s.tabs, newTab], activeTabId: tabId }));
    if (viewMode === "files") {
      void get().ensureFileConnection(tabId);
    }
  },

  openTmuxTab: (sourceSessionId, session) => {
    const tabs = get().tabs;
    const descriptor = collectAllTerminalPanes(tabs).find((pane) => pane.protocol === "ssh" && pane.sessionId === sourceSessionId);
    const sourceTab = tabs.find((tab) => tab.id === descriptor?.tabId);
    const source = descriptor && findPane(sourceTab?.splitTree, descriptor.paneId);
    if (!source) return false;

    const id = crypto.randomUUID();
    const paneId = crypto.randomUUID();
    const title = `tmux · ${tmuxSessionLabel(session)}`;
    const tab: WorkspaceTab = {
      id,
      title,
      kind: "ssh",
      hostId: source.hostId,
      quickConfig: source.quickConfig,
      colorTag: sourceTab?.colorTag,
      viewMode: "terminal",
      terminalOpened: true,
      fileConnStatus: "idle",
      activePaneId: paneId,
      splitTree: {
        kind: "leaf",
        paneId,
        sessionId: null,
        title,
        subtitle: source.subtitle ?? source.title,
        protocol: "ssh",
        hostId: source.hostId,
        quickConfig: source.quickConfig,
        tmuxAttachment: { sourceSessionId, tmuxId: session.id },
      },
    };
    set((state) => ({ tabs: [...state.tabs, tab], activeTabId: id }));
    return true;
  },

  splitActiveTabWithHost: (host, direction = "horizontal") => {
    if (host.protocol !== "ssh") {
      get().openHostTab(host, "files");
      return;
    }
    const activeTab = get().tabs.find((t) => t.id === get().activeTabId);
    if (!activeTab || !activeTab.splitTree || activeTab.viewMode === "files") {
      get().openHostTab(host, "terminal");
      return;
    }
    const targetPaneId = activeTab.activePaneId ?? firstLeafId(activeTab.splitTree);
    if (!targetPaneId) {
      get().openHostTab(host, "terminal");
      return;
    }

    const newPaneId = crypto.randomUUID();
    const endpoint =
      host.port === 22
        ? `${host.username}@${host.host}`
        : `${host.username}@${host.host}:${host.port}`;
    const newLeaf: PaneSplitNode = {
      kind: "leaf",
      paneId: newPaneId,
      sessionId: null,
      title: host.label,
      subtitle: endpoint,
      protocol: "ssh",
      hostId: host.id,
    };

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === activeTab.id && t.splitTree
          ? {
              ...t,
              splitTree: splitNodeById(t.splitTree, targetPaneId, direction, newLeaf),
              activePaneId: newPaneId,
            }
          : t
      ),
    }));
  },

  openFolderClusterTab: (folderName, hosts, enableSync = true) => {
    const sshHosts = hosts.filter((h) => h.protocol === "ssh");
    if (sshHosts.length === 0) {
      for (const h of hosts) {
        get().openHostTab(h, "files");
      }
      return;
    }
    if (sshHosts.length === 1) {
      get().openHostTab(sshHosts[0], "terminal");
      return;
    }

    const leaves: Extract<PaneSplitNode, { kind: "leaf" }>[] = sshHosts.map((host) => ({
      kind: "leaf",
      paneId: crypto.randomUUID(),
      sessionId: null,
      title: host.label,
      subtitle:
        host.port === 22
          ? `${host.username}@${host.host}`
          : `${host.username}@${host.host}:${host.port}`,
      protocol: "ssh",
      hostId: host.id,
    }));

    const tabId = crypto.randomUUID();
    const splitTree = buildBalancedSplitTree(leaves);
    const newTab: WorkspaceTab = {
      id: tabId,
      title: `${folderName} (${leaves.length})`,
      kind: "ssh",
      hostId: sshHosts[0].id,
      colorTag: "#a78bfa",
      viewMode: "terminal",
      activePaneId: leaves[0].paneId,
      fileConnStatus: "idle",
      splitTree,
    };

    set((s) => ({
      tabs: [...s.tabs, newTab],
      activeTabId: tabId,
      ...(enableSync
        ? {
            broadcastEnabled: true,
            broadcastScope: "current-tab" as BroadcastScope,
            composeBarOpen: true,
          }
        : {}),
    }));
  },

  openQuickConnectTab: (cfg) => {
    const tabId = crypto.randomUUID();
    const isFtp = cfg.protocol === "ftp" || cfg.protocol === "ftps";
    const endpoint =
      cfg.port === 22
        ? `${cfg.username}@${cfg.host}`
        : `${cfg.username}@${cfg.host}:${cfg.port}`;

    if (isFtp) {
      const newTab: WorkspaceTab = {
        id: tabId,
        title: endpoint,
        kind: "ftp",
        quickConfig: cfg,
        colorTag: "#fbbf24",
        viewMode: "files",
        fileConnStatus: "idle",
      };
      set((s) => ({ tabs: [...s.tabs, newTab], activeTabId: tabId }));
      void get().ensureFileConnection(tabId);
      return;
    }

    const paneId = crypto.randomUUID();
    const viewMode = useClientPreferences.getState().preferences.defaultView;
    const newTab: WorkspaceTab = {
      id: tabId,
      title: cfg.host,
      kind: "ssh",
      quickConfig: cfg,
      colorTag: "#38bdf8",
      viewMode,
      activePaneId: paneId,
      fileConnStatus: "idle",
      splitTree: {
        kind: "leaf",
        paneId,
        sessionId: null,
        title: cfg.host,
        subtitle: endpoint,
        protocol: "ssh",
        quickConfig: cfg,
      },
    };
    set((s) => ({ tabs: [...s.tabs, newTab], activeTabId: tabId }));
    if (viewMode === "files") void get().ensureFileConnection(tabId);
  },

  openProjectWorkspace: (workspace, hosts) => {
    const newTab = instantiateWorkspace(workspace, hosts);
    set((state) => ({
      tabs: [...state.tabs, { ...newTab, terminalOpened: newTab.viewMode !== "files" }],
      activeTabId: newTab.id,
      broadcastEnabled: false,
      composeBarOpen: false,
    }));
    const hasMatchingPane = collectLeavesFromNode(newTab.splitTree, newTab.id, newTab.title)
      .some(({ paneId }) => findPane(newTab.splitTree, paneId)?.hostId === newTab.hostId);
    if (newTab.viewMode === "files" || (newTab.viewMode === "split" && !hasMatchingPane)) {
      void get().ensureFileConnection(newTab.id);
    }
  },

  setActiveTab: (activeTabId) => set({ activeTabId }),

  closeTab: async (tabId) => {
    const { tabs, dockedFileTabs } = get();
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;

    const panes = collectLeavesFromNode(tab.splitTree, tab.id, tab.title);
    const removedPaneIds = new Set(panes.map((pane) => pane.paneId));
    const fileTabs = dockedFileTabs.filter((fileTab) => fileTab.ownerTabId === tabId);

    set((s) => {
      const remaining = s.tabs.filter((t) => t.id !== tabId);
      const nextActive =
        s.activeTabId === tabId
          ? remaining[remaining.length - 1]?.id ?? null
          : s.activeTabId;
      const anyTermLeft = collectAllTerminalPanes(remaining).length > 0;
      return {
        tabs: remaining,
        dockedFileTabs: s.dockedFileTabs.filter((fileTab) => fileTab.ownerTabId !== tabId),
        activeTabId: nextActive,
        broadcastEnabled: anyTermLeft ? s.broadcastEnabled : false,
        composeBarOpen: anyTermLeft ? s.composeBarOpen : false,
        broadcastSelectedPaneIds: s.broadcastSelectedPaneIds?.filter((id) => !removedPaneIds.has(id)) ?? null,
      };
    });

    const cleanups = panes.flatMap(({ sessionId }) => sessionId ? [api.closeSession(sessionId)] : []);
    for (const { fileConnId, fileConnAttemptId } of [tab, ...fileTabs]) {
      if (fileConnId) cleanups.push(api.disconnectRemoteFiles(fileConnId));
      if (fileConnAttemptId) cleanups.push(api.cancelSshAttempt(fileConnAttemptId));
    }
    await Promise.allSettled(cleanups);
  },

  setTabViewMode: (tabId, viewMode) => {
    if (viewMode !== "files" && !get().tabs.find((tab) => tab.id === tabId)?.splitTree) return;
    set((s) => ({
      tabs: s.tabs.map((t) => t.id === tabId
        ? { ...t, viewMode, terminalOpened: !!t.terminalOpened || t.viewMode !== "files" || viewMode !== "files" }
        : t),
    }));
    const state = get();
    const fileTabId = getVisibleFileTabId(state.tabs.find((tab) => tab.id === tabId));
    const fileTab = fileTabId && getFileSessionTab(state, fileTabId);
    if (fileTab && fileTab.fileConnStatus === "idle") {
      void state.ensureFileConnection(fileTab.id);
    }
  },

  setActiveFileTab: (ownerTabId, fileTabId) => {
    const state = get();
    const ownerTab = state.tabs.find((tab) => tab.id === ownerTabId);
    if (!ownerTab || ownerTab.kind !== "ssh") return;
    const fileTab = fileTabId === ownerTabId ? ownerTab :
      state.dockedFileTabs.find((tab) => tab.id === fileTabId && tab.ownerTabId === ownerTabId);
    if (!fileTab) return;
    set((state) => ({ tabs: state.tabs.map((tab) => tab.id === ownerTabId ? {
      ...tab, selectedFileTabId: fileTabId === ownerTabId ? undefined : fileTabId,
    } : tab) }));
    if (ownerTab.viewMode !== "terminal" && fileTab.fileConnStatus === "idle") {
      void state.ensureFileConnection(fileTabId);
    }
  },

  setTabRemoteDirectory: (tabId, currentRemoteDir) => {
    const tab = getFileSessionTab(get(), tabId);
    if (!tab || tab.currentRemoteDir === currentRemoteDir) return;
    set((state) => patchFileTab(state, tabId, { currentRemoteDir }));
  },

  ensureFileConnection: async (tabId) => {
    const state = get();
    const dockedTab = state.dockedFileTabs.find((tab) => tab.id === tabId);
    const tab = dockedTab ?? getFileSessionTab(state, tabId);
    if (!tab || tab.kind === "local") return;
    if (tab.fileConnStatus === "connecting" || tab.fileConnStatus === "connected") {
      return;
    }

    const tree = dockedTab ? state.tabs.find((tab) => tab.id === dockedTab.ownerTabId)?.splitTree : tab.splitTree;
    const sshPane = tab.fileSshPaneId ? findPane(tree, tab.fileSshPaneId) : findTabSshPane(tab, tree);
    const attemptId = crypto.randomUUID();
    set((state) => patchFileTab(state, tabId, {
      fileConnStatus: "connecting",
      fileConnAttemptId: attemptId,
      fileConnError: undefined,
    }));

    try {
      const res = await api.connectRemoteFiles({
        hostId: tab.hostId,
        quickConfig: tab.quickConfig,
        authAttemptId: attemptId,
        sshSessionId: sshPane?.sessionId ?? undefined,
      });

      const currentTab = getFileSessionTab(get(), tabId);
      if (!currentTab || currentTab.fileConnAttemptId !== attemptId) {
        await api.disconnectRemoteFiles(res.connId).catch(() => {});
        return;
      }

      set((state) => patchFileTab(state, tabId, {
        fileConnId: res.connId,
        fileConnStatus: "connected",
        fileConnAttemptId: undefined,
        initialRemoteDir: currentTab.initialRemoteDir || res.initialDir,
      }));
    } catch (err) {
      const currentTab = getFileSessionTab(get(), tabId);
      if (!currentTab || currentTab.fileConnAttemptId !== attemptId) return;
      set((state) => patchFileTab(state, tabId, {
        fileConnStatus: "error", fileConnAttemptId: undefined, fileConnError: String(err),
      }));
    }
  },

  reconnectFileConnection: async (tabId) => {
    const tab = getFileSessionTab(get(), tabId);
    if (!tab || tab.kind === "local" || tab.fileConnStatus === "connecting") return;
    set((state) => patchFileTab(state, tabId, { fileConnId: undefined, fileConnStatus: "idle", fileConnError: undefined }));
    await Promise.allSettled([
      tab.fileConnId ? api.disconnectRemoteFiles(tab.fileConnId) : undefined,
      get().ensureFileConnection(tabId),
    ]);
  },

  dockSshTab: (sourceTabId, targetTabId, side, targetPaneId) => {
    if (sourceTabId === targetTabId) return false;
    const { tabs, dockedFileTabs } = get();
    const source = tabs.find((tab) => tab.id === sourceTabId);
    const target = tabs.find((tab) => tab.id === targetTabId);
    if (!isDockableSshTab(source) || !isDockableSshTab(target)) return false;
    if (targetPaneId && !findPane(target.splitTree, targetPaneId)) return false;

    const direction = side === "left" || side === "right" ? "horizontal" : "vertical";
    const before = side === "left" || side === "top";
    const splitTree = targetPaneId
      ? splitNodeById(target.splitTree, targetPaneId, direction, source.splitTree, before)
      : dividePanes(target.splitTree, source.splitTree, direction, before);
    const activePaneId = source.activePaneId ?? firstLeafId(source.splitTree);
    const showMovedFiles = source.viewMode === "split" && target.viewMode === "terminal";
    const sourceFiles: DockedFileTab = {
      ...source,
      ownerTabId: targetTabId,
      viewMode: "files",
      splitTree: undefined,
      activePaneId: undefined,
      terminalOpened: false,
      selectedFileTabId: undefined,
      fileSshPaneId: source.fileSshPaneId ?? findTabSshPane(source, source.splitTree)?.paneId,
    };

    // File panel IDs are independent of their owner so live and pending SFTP sessions can move intact.
    set({
      tabs: tabs.filter((tab) => tab.id !== sourceTabId).map((tab) => tab.id === targetTabId ? {
        ...tab,
        splitTree,
        activePaneId,
        viewMode: showMovedFiles ? "split" : tab.viewMode,
        selectedFileTabId: showMovedFiles ? getSelectedFileTabId(source) : tab.selectedFileTabId,
        fileSshPaneId: tab.fileSshPaneId ?? findTabSshPane(target, target.splitTree)?.paneId,
      } : tab),
      dockedFileTabs: [
        ...dockedFileTabs.map((tab) => tab.ownerTabId === sourceTabId ? { ...tab, ownerTabId: targetTabId } : tab),
        sourceFiles,
      ],
      activeTabId: targetTabId,
    });
    return true;
  },

  relocatePane: (tabId, sourcePaneId, targetPaneId, side) => {
    if (sourcePaneId === targetPaneId) return false;
    const { tabs } = get();
    const tab = tabs.find((item) => item.id === tabId);
    if (!tab?.splitTree) return false;
    const sourcePane = findPane(tab.splitTree, sourcePaneId);
    if (!sourcePane || !findPane(tab.splitTree, targetPaneId)) return false;
    const withoutSource = removePaneFromNode(tab.splitTree, sourcePaneId);
    if (!withoutSource || !findPane(withoutSource, targetPaneId)) return false;
    const direction = side === "left" || side === "right" ? "horizontal" : "vertical";
    const before = side === "left" || side === "top";
    const nextTree = splitNodeById(withoutSource, targetPaneId, direction, sourcePane, before);
    set({
      tabs: tabs.map((item) =>
        item.id === tabId ? { ...item, splitTree: nextTree, activePaneId: sourcePaneId } : item
      ),
    });
    return true;
  },

  undockPaneToTab: (tabId, paneId) => {
    const { tabs, dockedFileTabs } = get();
    const tab = tabs.find((item) => item.id === tabId);
    if (!tab?.splitTree || tab.splitTree.kind === "leaf") return false;
    const pane = findPane(tab.splitTree, paneId);
    if (!pane) return false;
    const remaining = removePaneFromNode(tab.splitTree, paneId);
    if (!remaining) return false;

    const newTabId = crypto.randomUUID();
    const matchingDockedFile = dockedFileTabs.find(
      (f) => f.ownerTabId === tabId && f.fileSshPaneId === paneId
    );
    const newTab: WorkspaceTab = {
      id: newTabId,
      title: pane.title,
      kind: pane.protocol === "local" ? "local" : "ssh",
      hostId: pane.hostId,
      quickConfig: pane.quickConfig,
      colorTag: matchingDockedFile?.colorTag ?? tab.colorTag ?? "#38bdf8",
      viewMode: "terminal",
      terminalOpened: true,
      activePaneId: pane.paneId,
      fileSshPaneId: pane.protocol === "ssh" ? pane.paneId : undefined,
      fileConnId: matchingDockedFile?.fileConnId,
      fileConnStatus: matchingDockedFile?.fileConnStatus ?? "idle",
      initialRemoteDir: matchingDockedFile?.initialRemoteDir,
      currentRemoteDir: matchingDockedFile?.currentRemoteDir,
      splitTree: pane,
    };

    const nextActiveInOld = tab.activePaneId === paneId ? firstLeafId(remaining) : tab.activePaneId;
    set({
      tabs: [
        ...tabs.map((item) =>
          item.id === tabId
            ? { ...item, splitTree: remaining, activePaneId: nextActiveInOld }
            : item
        ),
        newTab,
      ],
      dockedFileTabs: matchingDockedFile
        ? dockedFileTabs.filter((f) => f.id !== matchingDockedFile.id)
        : dockedFileTabs,
      activeTabId: newTabId,
    });
    return true;
  },

  setPaneSessionId: (paneId, sessionId) => {
    const state = get();
    const tab = state.tabs.find((item) => findPane(item.splitTree, paneId));
    if (!tab) return;
    const pane = findPane(tab.splitTree, paneId);
    if (!pane || pane.sessionId === sessionId) return;
    const tabId = tab.id;

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId && t.splitTree
          ? { ...t, splitTree: replacePaneSession(t.splitTree, paneId, sessionId) }
          : t
      ),
    }));
    const fileTabId = getVisibleFileTabId(tab);
    const fileTab = fileTabId && getFileSessionTab(state, fileTabId);
    if (sessionId && fileTab && fileTab.fileConnStatus === "idle" &&
      (fileTab.fileSshPaneId ? fileTab.fileSshPaneId === paneId : isTabSshPane(fileTab, pane))) {
      void state.ensureFileConnection(fileTab.id);
    }
  },

  setActivePane: (tabId, activePaneId) => {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, activePaneId } : t)),
    }));
  },

  splitPane: (tabId, targetPaneId, direction) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab || !tab.splitTree) return;
    const source = findPane(tab.splitTree, targetPaneId);
    if (!source) return;

    const newPaneId = crypto.randomUUID();
    const newLeaf: PaneSplitNode = {
      kind: "leaf",
      paneId: newPaneId,
      sessionId: null,
      title: source.title,
      subtitle: source.subtitle,
      protocol: source.protocol,
      hostId: source.hostId,
      quickConfig: source.quickConfig,
    };

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId && t.splitTree
          ? {
              ...t,
              splitTree: splitNodeById(t.splitTree, targetPaneId, direction, newLeaf),
              activePaneId: newPaneId,
            }
          : t
      ),
    }));
  },

  closePane: async (tabId, paneId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab || !tab.splitTree) return;

    const target = findPane(tab.splitTree, paneId);
    if (!target) return;

    const updatedTree = removePaneFromNode(tab.splitTree, paneId);
    if (!updatedTree) {
      await get().closeTab(tabId);
      return;
    }

    const nextActive =
      tab.activePaneId === paneId ? firstLeafId(updatedTree) : tab.activePaneId;

    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? { ...t, splitTree: updatedTree, activePaneId: nextActive }
          : t
      ),
      broadcastSelectedPaneIds: s.broadcastSelectedPaneIds?.filter((id) => id !== paneId) ?? null,
    }));

    if (target.sessionId) await api.closeSession(target.sessionId).catch(() => {});
  },

  applySplitLayout: (tabId, preset) => {
    set(({ tabs }) => ({ tabs: tabs.map((tab) => {
      if (tab.id !== tabId || tab.splitTree?.kind !== "split") return tab;
      return { ...tab, splitTree: arrangeSplitTree(tab.splitTree, preset, tab.activePaneId) };
    }) }));
  },

  moveSplitPane: (tabId, paneId, step) => {
    set(({ tabs }) => ({ tabs: tabs.map((tab) => {
      if (tab.id !== tabId || tab.splitTree?.kind !== "split") return tab;
      const splitTree = movePaneInTree(tab.splitTree, paneId, step);
      return splitTree === tab.splitTree ? tab : { ...tab, splitTree };
    }) }));
  },

  updateSplitRatio: (tabId, splitId, ratio) => {
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId && t.splitTree
          ? { ...t, splitTree: updateRatioInNode(t.splitTree, splitId, ratio) }
          : t
      ),
    }));
  },
}));
