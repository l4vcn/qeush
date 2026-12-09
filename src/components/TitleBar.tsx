import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Activity, ArrowDownToLine, BookOpen, Bot, Columns2, Copy, Ellipsis, FileText, FolderOpen, History, Layers3, Maximize,
  Minimize, Minus, Network, PanelLeft, Plus, Radio, RefreshCw, Rows2, Settings2, Sparkles, Square, Terminal, X, Zap,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { IS_MAC, IS_WINDOWS, SHORTCUTS } from "../lib/platform";
import { openTerminalLog } from "../lib/terminalLogs";
import { useAiStore } from "../stores/aiStore";
import { useHostStore } from "../stores/hostStore";
import { useSettingsStore, useT } from "../stores/settingsStore";
import { shouldShowUpdateBadge, useUpdateStore } from "../stores/updateStore";
import { useTabDockingStore, type TabDockTarget } from "../stores/tabDockingStore";
import { getActiveTerminalPane, isDockableSshTab, useWorkspaceStore, type DockSide } from "../stores/workspaceStore";
import type { WorkspaceTab } from "../types";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import type { SessionToolView } from "./SessionTools";

interface TitleBarProps {
  sidebarOpen: boolean;
  search: ReactNode;
  onToggleSidebar: () => void;
  onOpenQuickConnect: () => void;
  onOpenWorkspaces: () => void;
  onShowHosts: () => void;
  onOpenSettings: () => void;
  onOpenLayouts: () => void;
  onOpenSessionTools: (view: SessionToolView) => void;
  onOpenImport: () => void;
  onOpenCommandTips: () => void;
}

const ICON_BUTTON = "chrome-icon";
const MENU_BUTTON = "chrome-menu-action";
const FULLSCREEN_SHORTCUT = IS_MAC ? "⌃⌘F" : "F11";
const DOCK_KEYS: Array<[string, DockSide]> = [["ArrowLeft", "left"], ["ArrowRight", "right"], ["ArrowUp", "top"], ["ArrowDown", "bottom"]];

interface TabPointerDrag {
  pointerId: number;
  startX: number;
  startY: number;
  sourceTabId: string;
  originalTabId: string | null;
  previewTabId?: string;
}

function dockTargetAt(event: PointerEvent, sourceTabId: string): TabDockTarget | null {
  const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-dock-tab]");
  const tabId = hit?.dataset.dockTab;
  const { tabs } = useWorkspaceStore.getState();
  if (!hit || !tabId || tabId === sourceTabId || !isDockableSshTab(tabs.find((tab) => tab.id === tabId))) return null;
  const paneId = hit.dataset.dockPane;
  if (!paneId) return { tabId, side: "right" };

  const rect = hit.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  const horizontal: [DockSide, number] = x < 0.5 ? ["left", x] : ["right", 1 - x];
  const vertical: [DockSide, number] = y < 0.5 ? ["top", y] : ["bottom", 1 - y];
  return { tabId, paneId, side: horizontal[1] <= vertical[1] ? horizontal[0] : vertical[0] };
}

function useNativeFullscreen() {
  const [fullscreen, setFullscreen] = useState(false);
  const [failure, setFailure] = useState(false);
  const busy = useRef(false);

  async function toggle() {
    if (busy.current) return;
    busy.current = true;
    setFailure(false);
    try {
      const nativeWindow = getCurrentWindow();
      const next = !await nativeWindow.isFullscreen();
      await nativeWindow.setFullscreen(next);
      setFullscreen(next);
    } catch {
      setFailure(true);
    } finally {
      busy.current = false;
    }
  }

  useEffect(() => {
    let live = true;
    let frame = 0;
    let request = 0;
    let unlisten: (() => void) | undefined;
    const refresh = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (busy.current) return;
        const current = ++request;
        void getCurrentWindow().isFullscreen().then((value) => {
          if (live && current === request && !busy.current) setFullscreen(value);
        }).catch(() => {});
      });
    };
    const onKey = (event: KeyboardEvent) => {
      const nativeMac = IS_MAC && event.ctrlKey && event.metaKey && !event.altKey &&
        !event.shiftKey && event.key.toLowerCase() === "f";
      const functionKey = event.key === "F11" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      if ((!nativeMac && !functionKey) || event.defaultPrevented) return;
      event.preventDefault();
      if (!event.repeat) void toggle();
    };
    refresh();
    window.addEventListener("resize", refresh);
    window.addEventListener("keydown", onKey, true);
    void getCurrentWindow().onResized(refresh).then((dispose) => {
      if (live) unlisten = dispose;
      else dispose();
    }).catch(() => {});
    return () => {
      live = false;
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", refresh);
      window.removeEventListener("keydown", onKey, true);
      unlisten?.();
    };
  }, []);

  return { fullscreen, failure, toggle };
}

export function TitleBar(props: TitleBarProps) {
  const t = useT();
  const labels = t.chrome;
  const locale = useSettingsStore((state) => state.resolvedLocale);
  const setLocale = useSettingsStore((state) => state.setLocale);
  const { tabs, activeTabId, broadcastEnabled, setActiveTab, closeTab, openLocalTab,
    openHostTab, openQuickConnectTab, splitPane, setTabViewMode, toggleBroadcast, setComposeBarOpen, dockSshTab } = useWorkspaceStore();
  const updateStatus = useUpdateStore((state) => state.status);
  const updateInfo = useUpdateStore((state) => state.info);
  const skippedVersion = useUpdateStore((state) => state.skippedVersion);
  const openUpdateModal = useUpdateStore((state) => state.openModal);
  const checkForUpdate = useUpdateStore((state) => state.checkForUpdate);
  const aiOpen = useAiStore((state) => state.open);
  const setAiOpen = useAiStore((state) => state.setOpen);
  const showUpdateBadge = shouldShowUpdateBadge({
    status: updateStatus,
    info: updateInfo,
    skippedVersion,
  });
  const dockTarget = useTabDockingStore((state) => state.target);
  const pendingDock = useRef<TabPointerDrag | null>(null);
  const ignoreDockClick = useRef<string | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [tabCtxMenu, setTabCtxMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const menuRoot = useRef<HTMLDivElement>(null);
  const { fullscreen, failure, toggle } = useNativeFullscreen();
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const showTerminal = Boolean(activeTab?.splitTree && activeTab.viewMode !== "files");
  const activePaneId = activeTab?.activePaneId;
  const activePane = getActiveTerminalPane(activeTab);
  const tmuxAvailable = activePane?.protocol === "ssh" && Boolean(activePane.sessionId);
  function dockFromKeyboard(event: ReactKeyboardEvent<HTMLButtonElement>, source: WorkspaceTab) {
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || !activeTabId) return;
    const direction = DOCK_KEYS.find(([key]) => key === event.key)?.[1];
    if (!direction || !dockSshTab(source.id, activeTabId, direction)) return;
    event.preventDefault();
    event.stopPropagation();
  }

  function startDockPointer(event: ReactPointerEvent<HTMLButtonElement>, tab: WorkspaceTab) {
    if (!event.isPrimary || event.button !== 0 || !isDockableSshTab(tab)) return;
    pendingDock.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      sourceTabId: tab.id,
      originalTabId: activeTabId,
    };
  }

  useEffect(() => {
    const finish = (restoreTab: boolean) => {
      const drag = pendingDock.current;
      pendingDock.current = null;
      const docking = useTabDockingStore.getState();
      if (docking.sourceTabId) docking.clear();
      const workspace = useWorkspaceStore.getState();
      if (restoreTab && drag?.previewTabId === workspace.activeTabId &&
        (drag.originalTabId === null || workspace.tabs.some((tab) => tab.id === drag.originalTabId))) {
        workspace.setActiveTab(drag.originalTabId);
      }
    };
    const cancel = () => finish(true);
    const move = (event: PointerEvent) => {
      const expected = pendingDock.current;
      if (!expected || expected.pointerId !== event.pointerId) return;
      if (event.pointerType === "mouse" && !(event.buttons & 1)) {
        cancel();
        return;
      }
      const docking = useTabDockingStore.getState();
      const workspace = useWorkspaceStore.getState();
      if (!isDockableSshTab(workspace.tabs.find((tab) => tab.id === expected.sourceTabId))) {
        cancel();
        return;
      }
      if (!docking.sourceTabId) {
        if (Math.hypot(event.clientX - expected.startX, event.clientY - expected.startY) < 6) return;
        docking.start(expected.sourceTabId);
      }
      event.preventDefault();
      const hit = dockTargetAt(event, expected.sourceTabId);
      if (hit && !hit.paneId && hit.tabId !== workspace.activeTabId) {
        expected.previewTabId = hit.tabId;
        workspace.setActiveTab(hit.tabId);
      }
      docking.preview(hit);
    };
    const up = (event: PointerEvent) => {
      const expected = pendingDock.current;
      if (!expected || expected.pointerId !== event.pointerId) return;
      const docking = useTabDockingStore.getState();
      let didDock = false;
      if (docking.sourceTabId) {
        ignoreDockClick.current = expected.sourceTabId;
        window.setTimeout(() => { ignoreDockClick.current = null; }, 0);
        const hit = dockTargetAt(event, expected.sourceTabId);
        if (hit) didDock = useWorkspaceStore.getState().dockSshTab(expected.sourceTabId, hit.tabId, hit.side, hit.paneId);
      }
      finish(!didDock);
    };
    const cancelWithEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !useTabDockingStore.getState().sourceTabId) return;
      event.stopPropagation();
      cancel();
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("keydown", cancelWithEscape, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("keydown", cancelWithEscape, true);
      window.removeEventListener("blur", cancel);
      finish(false);
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onOutside = (event: PointerEvent | FocusEvent) => {
      if (event.target instanceof Node && !menuRoot.current?.contains(event.target)) setMenuOpen(false);
    };
    window.addEventListener("pointerdown", onOutside);
    window.addEventListener("focusin", onOutside);
    menuRoot.current?.querySelector<HTMLButtonElement>("[data-menu-action]")?.focus();
    return () => {
      window.removeEventListener("pointerdown", onOutside);
      window.removeEventListener("focusin", onOutside);
    };
  }, [menuOpen]);

  function choose(action: () => void) {
    setMenuOpen(false);
    more.current?.focus();
    action();
  }

  function handleDrag(event: MouseEvent<HTMLElement>) {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    if (event.target.closest("button, input, select, a, [data-no-drag]")) return;
    const nativeWindow = getCurrentWindow();
    const action = event.detail === 2 ? nativeWindow.toggleMaximize() : nativeWindow.startDragging();
    void action.catch(() => {});
  }

  const fullLabel = fullscreen ? labels.exitFullscreen : labels.fullscreen;
  const FullIcon = fullscreen ? Minimize : Maximize;

  return (
    <div className="workbench-chrome relative z-30 shrink-0">
      <header className="workbench-titlebar" style={{ paddingLeft: IS_MAC && !fullscreen ? 78 : undefined }} onMouseDown={handleDrag}>
        <div className="flex min-w-0 items-center gap-1">
          <button type="button" className="chrome-brand" onClick={props.onShowHosts}
            title={t.desktopNav.hosts} aria-label={t.desktopNav.hosts} aria-current={activeTabId === null ? "page" : undefined}>
            <span className="chrome-brand-icon !bg-gradient-to-br !from-indigo-500 !via-sky-500 !to-emerald-400 !text-white">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M5.5 7.5L11.5 12L5.5 16.5" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
                <rect x="13" y="14.6" width="6.5" height="2.6" rx="1.3" fill="currentColor" opacity="0.92" />
              </svg>
            </span>
            <span>Qeush</span>
          </button>
          <button type="button" onClick={props.onToggleSidebar} className={ICON_BUTTON}
            title={props.sidebarOpen ? t.titleBar.toggleSidebarHide : t.titleBar.toggleSidebarShow}
            aria-label={props.sidebarOpen ? t.titleBar.toggleSidebarHide : t.titleBar.toggleSidebarShow}
            aria-pressed={props.sidebarOpen}><PanelLeft size={16} /></button>
        </div>

        {props.search}

        <div className="flex min-w-0 items-center justify-end gap-1">
          {showUpdateBadge && updateInfo && (
            <button
              type="button"
              data-no-drag
              onClick={openUpdateModal}
              title={locale === "zh" ? `发现新版本 v${updateInfo.latestVersion}，点击查看更新内容` : `Update v${updateInfo.latestVersion} available`}
              className="mr-1 inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--nt-sky-border)] bg-[var(--nt-sky-bg)] px-2.5 text-[11px] font-semibold text-[var(--nt-sky-text)] transition hover:brightness-110 cursor-pointer"
            >
              <span className="size-1.5 rounded-full bg-emerald-400 animate-pulse" aria-hidden="true" />
              <Sparkles size={12} aria-hidden="true" />
              <span className="truncate max-w-[116px]">
                {locale === "zh" ? `v${updateInfo.latestVersion} 更新` : `v${updateInfo.latestVersion}`}
              </span>
            </button>
          )}
          <button
            type="button"
            data-no-drag
            onClick={() => setAiOpen(!aiOpen)}
            aria-pressed={aiOpen}
            title={locale === "zh" ? `AI 运维助手 (${IS_MAC ? "⌘J" : "Ctrl+J"})` : `AI Ops Assistant (${IS_MAC ? "⌘J" : "Ctrl+J"})`}
            className={`mr-0.5 inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-semibold transition cursor-pointer ${
              aiOpen
                ? "border-[var(--nt-sky-border)] bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]"
                : "border-[var(--nt-border)] bg-[var(--nt-bg-input)] text-[var(--nt-text-2)] hover:border-[var(--nt-sky-border)] hover:text-[var(--nt-text-1)]"
            }`}
          >
            <Bot size={13} aria-hidden="true" />
            <span>AI</span>
          </button>
          <div className="titlebar-language" role="group" aria-label={t.titleBar.language}>
            <button type="button" lang="zh" aria-pressed={locale === "zh"} onClick={() => setLocale("zh")}>中文</button>
            <button type="button" lang="en" aria-label="English" aria-pressed={locale === "en"} onClick={() => setLocale("en")}>EN</button>
          </div>
          <button type="button" className={ICON_BUTTON} onClick={props.onOpenSettings}
            aria-label={t.appearanceSettings.title} title={t.appearanceSettings.title}><Settings2 size={17} /></button>
          <div ref={menuRoot} className="relative" onKeyDown={(event) => {
            if (event.key === "Escape" && menuOpen) {
              event.stopPropagation();
              choose(() => {});
            }
          }}>
            <button ref={more} type="button" className={ICON_BUTTON} onClick={() => setMenuOpen((value) => !value)}
              aria-label={labels.more} title={labels.more} aria-expanded={menuOpen}><Ellipsis size={19} /></button>
            {menuOpen && (
              <div className="chrome-popover absolute right-0 mt-2 w-56">
                <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(props.onOpenQuickConnect)}><Zap size={15} />{t.titleBar.quickConnect}</button>
                <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(openLocalTab)}><Terminal size={15} />{t.sidebar.localTerminal}</button>
                <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(props.onOpenImport)}><ArrowDownToLine size={15} />{labels.import}</button>
                <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(props.onOpenWorkspaces)}><Layers3 size={15} />{t.projectWorkspace.title}</button>
                {showTerminal && (
                  <div className="chrome-menu-section">
                    {activeTab && activePaneId && <button data-menu-action type="button" className={MENU_BUTTON}
                      onClick={() => choose(() => openTerminalLog(activeTab.id, activePaneId))}><FileText size={15} />{t.terminalLogs.title}</button>}
                    <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(props.onOpenLayouts)}><Columns2 size={15} />{labels.layouts}</button>
                    {activeTab?.kind === "ssh" && <>
                      <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(() => props.onOpenSessionTools("forward"))}><Network size={15} />{labels.forward}</button>
                      <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(() => props.onOpenSessionTools("metrics"))}><Activity size={15} />{labels.metrics}</button>
                    </>}
                    {tmuxAvailable && <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(() => props.onOpenSessionTools("tmux"))}>
                      <History size={15} />{t.tmuxSessions.title}
                    </button>}
                  </div>
                )}
                <div className="chrome-menu-section">
                  <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(props.onOpenCommandTips)}><BookOpen size={15} />{labels.commandTips}</button>
                  <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(() => void checkForUpdate(true))}>
                    <RefreshCw size={15} />{locale === "zh" ? "检查更新" : "Check for Updates"}
                  </button>
                  <button data-menu-action type="button" className={MENU_BUTTON} onClick={() => choose(() => void toggle())}><FullIcon size={15} />{fullLabel}<kbd>{FULLSCREEN_SHORTCUT}</kbd></button>
                </div>
              </div>
            )}
          </div>
          {IS_WINDOWS && (
            <div data-no-drag className="ml-1.5 flex items-center gap-0.5 border-l border-[var(--nt-border-subtle)] pl-1.5">
              <button
                type="button"
                onClick={() => void getCurrentWindow().minimize().catch(() => {})}
                aria-label={locale === "zh" ? "最小化" : "Minimize"}
                title={locale === "zh" ? "最小化" : "Minimize"}
                className="grid size-7 place-items-center rounded-md text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] cursor-pointer"
              >
                <Minus size={14} />
              </button>
              <button
                type="button"
                onClick={() => void getCurrentWindow().toggleMaximize().catch(() => {})}
                aria-label={locale === "zh" ? "最大化 / 还原" : "Maximize / Restore"}
                title={locale === "zh" ? "最大化 / 还原" : "Maximize / Restore"}
                className="grid size-7 place-items-center rounded-md text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] cursor-pointer"
              >
                <Square size={12} />
              </button>
              <button
                type="button"
                onClick={() => void getCurrentWindow().close().catch(() => {})}
                aria-label={locale === "zh" ? "关闭窗口" : "Close"}
                title={locale === "zh" ? "关闭窗口" : "Close"}
                className="grid size-7 place-items-center rounded-md text-[var(--nt-text-2)] hover:bg-rose-500 hover:text-white cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>
          )}
        </div>
      </header>
      {failure && <div className="px-4 pb-1 text-[11px] text-[var(--nt-rose-text)]" role="status">{labels.fullscreenFailed}</div>}

      {!!tabs.length && (
        <div
          className="workbench-tabstrip"
          onMouseDown={handleDrag}
          onContextMenu={(e) => {
            if ((e.target as HTMLElement).closest(".workbench-tab")) return;
            e.preventDefault();
            e.stopPropagation();
            const isZh = locale === "zh";
            setTabCtxMenu({
              x: e.clientX,
              y: e.clientY,
              items: [
                {
                  id: "strip-new-local",
                  label: t.sidebar.localTerminal,
                  icon: <Terminal size={13} />,
                  shortcut: SHORTCUTS.local,
                  onClick: openLocalTab,
                },
                {
                  id: "strip-quick-connect",
                  label: t.titleBar.quickConnect,
                  icon: <Zap size={13} />,
                  onClick: props.onOpenQuickConnect,
                },
                { id: "strip-div", divider: true },
                {
                  id: "strip-close-all",
                  label: isZh ? "关闭全部标签" : "Close All Tabs",
                  icon: <X size={13} />,
                  danger: true,
                  disabled: tabs.length === 0,
                  onClick: () => {
                    for (const item of [...tabs]) void closeTab(item.id);
                  },
                },
              ],
            });
          }}
        >
          <div aria-label={labels.tabs} data-no-drag className="no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5">
            {tabs.map((tab) => {
              const draggable = isDockableSshTab(tab);
              const openTabContextMenu = (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                const idx = tabs.findIndex((item) => item.id === tab.id);
                const isZh = locale === "zh";
                const pane = getActiveTerminalPane(tab);
                const canSplit = Boolean(tab.splitTree && tab.viewMode !== "files" && pane);
                const items: ContextMenuItem[] = [
                  {
                    id: "duplicate-session",
                    label: isZh ? "复制会话 (新标签)" : "Duplicate Session",
                    icon: <Copy size={13} />,
                    onClick: () => {
                      if (tab.kind === "local") {
                        openLocalTab();
                      } else if (tab.quickConfig) {
                        openQuickConnectTab(tab.quickConfig);
                      } else if (tab.hostId) {
                        const host = useHostStore.getState().hosts.find((h) => h.id === tab.hostId);
                        if (host) openHostTab(host, tab.viewMode);
                      }
                    },
                  },
                ];

                if (canSplit && pane) {
                  items.push(
                    {
                      id: "split-right",
                      label: isZh ? "向右分屏" : "Split Right",
                      icon: <Columns2 size={13} />,
                      onClick: () => {
                        setActiveTab(tab.id);
                        splitPane(tab.id, pane.paneId, "horizontal");
                      },
                    },
                    {
                      id: "split-down",
                      label: isZh ? "向下分屏" : "Split Down",
                      icon: <Rows2 size={13} />,
                      onClick: () => {
                        setActiveTab(tab.id);
                        splitPane(tab.id, pane.paneId, "vertical");
                      },
                    }
                  );
                }

                if (tab.kind === "ssh" && tab.splitTree) {
                  items.push(
                    { id: "div-view", divider: true },
                    {
                      id: "view-terminal",
                      label: t.titleBar.termOnly,
                      icon: <Terminal size={13} />,
                      disabled: tab.viewMode === "terminal",
                      onClick: () => {
                        setActiveTab(tab.id);
                        setTabViewMode(tab.id, "terminal");
                      },
                    },
                    {
                      id: "view-split",
                      label: t.workspaceUI.terminalAndFiles,
                      icon: <Columns2 size={13} />,
                      disabled: tab.viewMode === "split",
                      onClick: () => {
                        setActiveTab(tab.id);
                        setTabViewMode(tab.id, "split");
                      },
                    },
                    {
                      id: "view-files",
                      label: t.titleBar.filesOnly,
                      icon: <FolderOpen size={13} />,
                      disabled: tab.viewMode === "files",
                      onClick: () => {
                        setActiveTab(tab.id);
                        setTabViewMode(tab.id, "files");
                      },
                    },
                    {
                      id: "open-forward",
                      label: isZh ? "端口转发 / SOCKS5 代理" : "Port Forwarding / SOCKS5",
                      icon: <Network size={13} />,
                      onClick: () => {
                        setActiveTab(tab.id);
                        props.onOpenSessionTools("forward");
                      },
                    }
                  );
                }

                items.push(
                  { id: "div-close", divider: true },
                  {
                    id: "close-this",
                    label: isZh ? "关闭当前标签" : "Close Tab",
                    icon: <X size={13} />,
                    onClick: () => void closeTab(tab.id),
                  },
                  {
                    id: "close-others",
                    label: isZh ? "关闭其他标签" : "Close Other Tabs",
                    disabled: tabs.length <= 1,
                    onClick: () => {
                      for (const other of [...tabs]) {
                        if (other.id !== tab.id) void closeTab(other.id);
                      }
                    },
                  },
                  {
                    id: "close-right",
                    label: isZh ? "关闭右侧标签" : "Close Tabs to the Right",
                    disabled: idx < 0 || idx >= tabs.length - 1,
                    onClick: () => {
                      for (const rightTab of [...tabs.slice(idx + 1)]) {
                        void closeTab(rightTab.id);
                      }
                    },
                  },
                  {
                    id: "close-all",
                    label: isZh ? "关闭全部标签" : "Close All Tabs",
                    danger: true,
                    onClick: () => {
                      for (const item of [...tabs]) void closeTab(item.id);
                    },
                  },
                  { id: "div-tab", divider: true },
                  {
                    id: "new-local",
                    label: t.sidebar.localTerminal,
                    icon: <Terminal size={13} />,
                    shortcut: SHORTCUTS.local,
                    onClick: openLocalTab,
                  },
                  {
                    id: "quick-connect",
                    label: t.titleBar.quickConnect,
                    icon: <Zap size={13} />,
                    onClick: props.onOpenQuickConnect,
                  }
                );

                setTabCtxMenu({ x: e.clientX, y: e.clientY, items });
              };
              return (
                <div key={tab.id} className={`workbench-tab ${dockTarget?.tabId === tab.id && !dockTarget.paneId ? "!border-[var(--nt-sky-text)] !bg-[var(--nt-sky-bg)]" : ""}`}
                  data-active={tab.id === activeTabId || undefined} data-dock-tab={tab.id}
                  data-dock-target={dockTarget?.tabId === tab.id && !dockTarget.paneId || undefined}
                  onContextMenu={openTabContextMenu}>
                  <button type="button" onClick={() => { if (ignoreDockClick.current !== tab.id) setActiveTab(tab.id); }}
                    aria-current={tab.id === activeTabId ? "page" : undefined}
                    title={draggable ? `${tab.title} · ${t.tabDocking.hint}` : tab.title}
                    onPointerDown={(event) => startDockPointer(event, tab)} onKeyDown={(event) => dockFromKeyboard(event, tab)}
                    className={`flex h-7 min-w-0 flex-1 items-center gap-2 px-2.5 text-xs font-medium ${draggable ? "touch-none cursor-grab active:cursor-grabbing" : "cursor-pointer"}`}>
                    <span className="size-1.5 shrink-0 rounded-full" style={{ background: tab.colorTag || "#38bdf8" }} />
                    <span className="truncate">{tab.title}</span>
                  </button>
                  <button type="button" onClick={() => void closeTab(tab.id)} aria-label={`${t.titleBar.closeTab} ${tab.title}`}
                    title={t.titleBar.closeTab} className="mr-0.5 grid size-5 shrink-0 place-items-center rounded opacity-60 hover:bg-[var(--nt-bg-hover)] hover:opacity-100 cursor-pointer"><X size={12} /></button>
                </div>
              );
            })}
            <button type="button" onClick={openLocalTab} title={`${t.sidebar.localTerminal} (${SHORTCUTS.local})`}
              aria-label={t.sidebar.localTerminal} className={ICON_BUTTON}><Plus size={14} /></button>
          </div>
          {(showTerminal || broadcastEnabled) && (
            <button type="button" className="workbench-sync-toggle" aria-label={t.titleBar.syncInput}
              aria-pressed={broadcastEnabled} title={broadcastEnabled ? t.workspaceUI.stopBroadcast : t.titleBar.syncInputTooltip}
              onClick={() => {
                toggleBroadcast();
                if (broadcastEnabled) setComposeBarOpen(false);
              }}>
              <Radio size={15} aria-hidden="true" />
              <span>{broadcastEnabled ? labels.syncActive : t.titleBar.syncInput}</span>
            </button>
          )}
          {activeTab?.kind === "ssh" && !!activeTab.splitTree && <div className="workbench-view-switch" role="group" aria-label={labels.sessionView}>
            {([
              ["terminal", t.titleBar.termOnly, Terminal],
              ["split", t.workspaceUI.terminalAndFiles, Columns2],
              ["files", t.titleBar.filesOnly, FolderOpen],
            ] as const).map(([id, label, Icon]) => (
              <button key={id} type="button" aria-label={label} title={label} aria-pressed={activeTab.viewMode === id}
                onClick={() => setTabViewMode(activeTab.id, id)} className={ICON_BUTTON}><Icon size={14} /></button>
            ))}
          </div>}
        </div>
      )}
      {tabCtxMenu && (
        <ContextMenu
          x={tabCtxMenu.x}
          y={tabCtxMenu.y}
          items={tabCtxMenu.items}
          onClose={() => setTabCtxMenu(null)}
        />
      )}
    </div>
  );
}
