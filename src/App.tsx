import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { CommandPalette } from "./components/CommandPalette";
import { ComposeBroadcastBar } from "./components/ComposeBroadcastBar";
import { DesktopLaunchLink, DesktopLaunchReview, useDesktopLaunches } from "./components/DesktopLaunchReview";
import type { ConnectionGuideDraft } from "./components/ConnectionGuide";
import { HostOverview } from "./components/HostOverview";
import { HostModal } from "./components/HostModal";
import { HostSidebar } from "./components/HostSidebar";
import { KeyboardInteractivePrompt } from "./components/KeyboardInteractivePrompt";
import { ProjectWorkspaces } from "./components/ProjectWorkspaces";
import type { SessionToolView } from "./components/SessionTools";
import { SidebarDivider, useSidebarWidth } from "./components/SidebarDivider";
import { WorkspaceTerminalSurface } from "./components/SplitPaneContainer";
import { StartupGate } from "./components/StartupRecovery";
import { TitleBar } from "./components/TitleBar";
import { UpdateModal } from "./components/UpdateModal";
import { WorkspaceFileSurface } from "./components/WorkspaceFileSurface";
import type { WorkspaceHostRef } from "./lib/projectWorkspace";
import { IS_MAC } from "./lib/platform";
import { useAiStore } from "./stores/aiStore";
import { useAppearanceStore } from "./stores/appearanceStore";
import { useHostStore } from "./stores/hostStore";
import { useSettingsStore } from "./stores/settingsStore";
import { useUpdateStore } from "./stores/updateStore";
import { useWorkspaceStore } from "./stores/workspaceStore";
import type { AuthType, HostEntry, HostProtocol } from "./types";

const ConnectionGuide = lazy(() => import("./components/ConnectionGuide").then(({ ConnectionGuide }) => ({ default: ConnectionGuide })));
const AppearanceSettings = lazy(() => import("./components/AppearanceSettings").then(({ AppearanceSettings }) => ({ default: AppearanceSettings })));
const SplitLayoutsPanel = lazy(() => import("./components/SplitLayoutsPanel").then(({ SplitLayoutsPanel }) => ({ default: SplitLayoutsPanel })));
const QuickCommandsBar = lazy(() => import("./components/QuickCommandsBar").then(({ QuickCommandsBar }) => ({ default: QuickCommandsBar })));
const ProfileImport = lazy(() => import("./components/ProfileImport").then(({ ProfileImport }) => ({ default: ProfileImport })));
const SessionTools = lazy(() => import("./components/SessionTools").then(({ SessionTools }) => ({ default: SessionTools })));
const LinuxCommandTips = lazy(() => import("./components/LinuxCommandTips").then(({ LinuxCommandTips }) => ({ default: LinuxCommandTips })));
const AiOpsDrawer = lazy(() => import("./components/AiOpsDrawer").then(({ AiOpsDrawer }) => ({ default: AiOpsDrawer })));

export function App() {
  return <StartupGate><Workbench /></StartupGate>;
}

function Workbench() {
  const { refreshSystemTheme } = useSettingsStore();
  const aiOpen = useAiStore((state) => state.open);
  const { hosts, loading: hostsLoading, fetchHosts } = useHostStore();
  const wallpaper = useAppearanceStore((state) => state.wallpaper);
  const {
    tabs,
    activeTabId,
    sftpSplitRatio,
    setSftpSplitRatio,
    syncTerminalThemeWithApp,
    openLocalTab,
    openHostTab,
    setActiveTab,
    splitPane,
    closePane,
    closeTab,
    toggleBroadcast,
  } = useWorkspaceStore();
  const activeTab = tabs.find((tab) => tab.id === activeTabId);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [modalState, setModalState] = useState<{
    open: boolean;
    mode: "host" | "quick";
    editingHost: HostEntry | null;
    defaultFolderId?: string | null;
    defaultProtocol?: HostProtocol;
    initialProfile?: WorkspaceHostRef;
    initialAuthType?: AuthType;
  }>({
    open: false,
    mode: "host",
    editingHost: null,
    defaultFolderId: null,
    defaultProtocol: "ssh",
  });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const [workspacesOpen, setWorkspacesOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [layoutsOpen, setLayoutsOpen] = useState(false);
  const [commandTipsQuery, setCommandTipsQuery] = useState<string | null>(null);
  const [sessionToolView, setSessionToolView] = useState<SessionToolView | null>(null);
  const panelOpen = appearanceOpen || importOpen || layoutsOpen || commandTipsQuery !== null || sessionToolView !== null;
  const [launchLinkToCopy, setLaunchLinkToCopy] = useState<string>();
  const { pendingProfileId, dismissLaunch } = useDesktopLaunches();
  const reviewLaunch = Boolean(pendingProfileId && !hostsLoading && !modalState.open &&
    !paletteOpen && !workspacesOpen && !guideOpen && !panelOpen && !launchLinkToCopy);
  const launchHost = hosts.find((host) => host.id === pendingProfileId && host.protocol === "ssh");

  const workspaceAreaRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const sidebar = useSidebarWidth(frameRef);

  useEffect(() => {
    void fetchHosts();
  }, [fetchHosts]);

  // Silent background update check against https://update.equno.com/latest.json
  useEffect(() => {
    const initialTimer = window.setTimeout(() => {
      void useUpdateStore.getState().checkForUpdate(false);
    }, 3000);
    const periodic = window.setInterval(() => {
      void useUpdateStore.getState().checkForUpdate(false);
    }, 6 * 60 * 60 * 1000);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(periodic);
    };
  }, []);

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: light)");
    const onThemeChange = () => {
      const prev = useSettingsStore.getState().resolvedTheme;
      refreshSystemTheme();
      const next = useSettingsStore.getState().resolvedTheme;
      if (next !== prev) {
        syncTerminalThemeWithApp(next);
      }
    };
    media?.addEventListener?.("change", onThemeChange);

    return () => media?.removeEventListener?.("change", onThemeChange);
  }, [refreshSystemTheme, syncTerminalThemeWithApp]);

  // Suppress default browser "Reload" context menu on non-editable app chrome
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest("input, textarea, [contenteditable='true'], .xterm")) {
        return;
      }
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  // Platform-safe shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (workspacesOpen || guideOpen || modalState.open || panelOpen || reviewLaunch || launchLinkToCopy) return;
      const key = e.key.toLowerCase();
      const settingsShortcut = key === "," && !e.shiftKey && !e.altKey &&
        (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
      if (settingsShortcut) {
        e.preventDefault();
        setPaletteOpen(false);
        setAppearanceOpen(true);
        return;
      }

      const aiShortcut = key === "j" && !e.shiftKey && !e.altKey &&
        (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
      if (aiShortcut) {
        e.preventDefault();
        const ai = useAiStore.getState();
        ai.setOpen(!ai.open);
        return;
      }

      // Split Down on Windows/Linux: Ctrl+Alt+D
      if (!IS_MAC && e.ctrlKey && e.altKey && !e.shiftKey && key === "d") {
        const activeTab = tabs.find((tab) => tab.id === activeTabId);
        if (activeTab?.activePaneId && activeTab.viewMode !== "files") {
          e.preventDefault();
          splitPane(activeTab.id, activeTab.activePaneId, "vertical");
        }
        return;
      }

      const mod = IS_MAC ? e.metaKey && !e.ctrlKey && !e.altKey : e.ctrlKey && e.shiftKey && !e.altKey;
      if (!mod) return;

      if (key === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (key === "t") {
        e.preventDefault();
        openLocalTab();
      } else if (key === "i" && (!IS_MAC || e.shiftKey)) {
        e.preventDefault();
        toggleBroadcast();
      } else if (key === "d") {
        const activeTab = tabs.find((tab) => tab.id === activeTabId);
        if (activeTab?.activePaneId && activeTab.viewMode !== "files") {
          e.preventDefault();
          splitPane(
            activeTab.id,
            activeTab.activePaneId,
            IS_MAC && e.shiftKey ? "vertical" : "horizontal"
          );
        }
      } else if (key === "w") {
        const activeTab = tabs.find((tab) => tab.id === activeTabId);
        if (activeTab) {
          e.preventDefault();
          if (activeTab.activePaneId && activeTab.viewMode !== "files") {
            void closePane(activeTab.id, activeTab.activePaneId);
          } else {
            void closeTab(activeTab.id);
          }
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tabs, activeTabId, openLocalTab, splitPane, closePane, closeTab, toggleBroadcast, workspacesOpen, guideOpen, modalState.open, panelOpen, reviewLaunch, launchLinkToCopy]);

  const editHost = (host: HostEntry) => setModalState({
    open: true, mode: "host", editingHost: host,
    defaultFolderId: host.folderId ?? null, defaultProtocol: host.protocol,
  });
  const addHost = (folderId?: string | null, defaultProtocol: HostProtocol = "ssh") => setModalState({
    open: true, mode: "host", editingHost: null, defaultFolderId: folderId ?? null, defaultProtocol,
  });
  const quickConnect = () => setModalState({ open: true, mode: "quick", editingHost: null });

  const configureGuidedHost = (draft: ConnectionGuideDraft) => {
    setGuideOpen(false);
    setModalState({
      open: true, mode: "host", editingHost: null, defaultProtocol: "ssh",
      initialProfile: {
        label: draft.label || draft.host, host: draft.host, port: draft.port,
        username: draft.username ?? "", proxyJump: draft.proxyJump,
      },
      initialAuthType: draft.intent === "gateway" ? "interactive" : "password",
    });
  };

  const startSftpDividerDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const container = workspaceAreaRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const onMove = (ev: MouseEvent) => {
      const nextRatio = (ev.clientX - rect.left) / rect.width;
      setSftpSplitRatio(nextRatio);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <div
      style={{
        backgroundColor: "var(--nt-bg-app)",
        color: "var(--nt-text-1)",
      }}
      className="h-screen w-screen flex flex-col overflow-hidden"
    >
      <TitleBar
        sidebarOpen={sidebarOpen}
        search={<CommandPalette open={paletteOpen} onOpen={() => setPaletteOpen(true)} onClose={closePalette}
          onOpenQuickConnect={quickConnect} onAddHost={() => addHost()}
          onOpenSettings={() => setAppearanceOpen(true)} onOpenImport={() => setImportOpen(true)}
          onOpenCommandTips={(query = "") => setCommandTipsQuery(query)} />}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        onOpenQuickConnect={quickConnect}
        onOpenWorkspaces={() => setWorkspacesOpen(true)}
        onShowHosts={() => setActiveTab(null)}
        onOpenSettings={() => setAppearanceOpen(true)}
        onOpenLayouts={() => setLayoutsOpen(true)}
        onOpenSessionTools={setSessionToolView}
        onOpenImport={() => setImportOpen(true)}
        onOpenCommandTips={() => setCommandTipsQuery("")}
      />

      <div ref={frameRef} className="flex-1 min-h-0 flex overflow-hidden">
        {sidebarOpen && <>
          <HostSidebar
            width={sidebar.width}
            onAddHost={addHost}
            onEditHost={editHost}
            onOpenQuickConnect={quickConnect}
            onShowHosts={() => setActiveTab(null)}
            onOpenWorkspaces={() => setWorkspacesOpen(true)}
            onOpenGuide={() => setGuideOpen(true)}
            onCopyLaunchLink={async (host) => {
              const link = `qeush://open?profile=${host.id}`;
              try {
                if (navigator.clipboard) {
                  await navigator.clipboard.writeText(link);
                  return true;
                }
              } catch {
                // WebView clipboard permissions vary by desktop platform.
              }
              setLaunchLinkToCopy(link);
              return false;
            }}
          />
          <SidebarDivider {...sidebar} />
        </>}

        {/* Main Workspace */}
        <main className="flex-1 min-w-0 h-full flex flex-col overflow-hidden workspace-canvas"
          data-wallpaper={wallpaper ? "" : undefined}
          style={wallpaper ? {
            backgroundImage: `url("${wallpaper.dataUrl}")`, backgroundPosition: "center", backgroundSize: "cover",
            "--nt-wallpaper-shade": 1 - wallpaper.strength / 100,
          } as React.CSSProperties : undefined}>
          <div
            ref={workspaceAreaRef}
            className="flex-1 min-h-0 relative overflow-hidden"
          >
            {activeTabId === null && (
              <div className="absolute inset-0">
                <HostOverview
                  onAddHost={() => addHost()}
                  onImportHosts={() => setImportOpen(true)}
                  onOpenGuide={() => setGuideOpen(true)}
                  onOpenWorkspaces={() => setWorkspacesOpen(true)}
                  onConnectHost={openHostTab}
                  onEditHost={editHost}
                />
              </div>
            )}

            <WorkspaceFileSurface activeTab={activeTab} onResize={startSftpDividerDrag} />
            <WorkspaceTerminalSurface tabs={tabs} activeTabId={activeTabId} sftpSplitRatio={sftpSplitRatio} />
          </div>

          {activeTabId !== null && <ComposeBroadcastBar />}
          {activeTabId !== null && <Suspense fallback={null}><QuickCommandsBar /></Suspense>}
        </main>
      </div>

      {workspacesOpen && (
        <ProjectWorkspaces visible={!modalState.open} onClose={() => setWorkspacesOpen(false)}
          onAddProfile={(profile) => setModalState({ open: true, mode: "host", editingHost: null, defaultProtocol: "ssh", initialProfile: profile })} />
      )}

      <HostModal
        openModal={modalState.open}
        mode={modalState.mode}
        editingHost={modalState.editingHost}
        defaultFolderId={modalState.defaultFolderId}
        defaultProtocol={modalState.defaultProtocol}
        initialProfile={modalState.initialProfile}
        initialAuthType={modalState.initialAuthType}
        onClose={() => setModalState((s) => ({ ...s, open: false }))}
      />

      <Suspense fallback={null}>
        {guideOpen && <ConnectionGuide onClose={() => setGuideOpen(false)} onConfigure={configureGuidedHost}
          onOpenLibrary={() => { setGuideOpen(false); setWorkspacesOpen(true); }} />}
        {appearanceOpen && <AppearanceSettings onClose={() => setAppearanceOpen(false)} />}
        {importOpen && <ProfileImport onClose={() => setImportOpen(false)} />}
        {layoutsOpen && <SplitLayoutsPanel onClose={() => setLayoutsOpen(false)} />}
        {sessionToolView && <SessionTools initialView={sessionToolView} onClose={() => setSessionToolView(null)} />}
        {commandTipsQuery !== null && <LinuxCommandTips initialSearch={commandTipsQuery} onClose={() => setCommandTipsQuery(null)} />}
        {aiOpen && <AiOpsDrawer />}
      </Suspense>

      {reviewLaunch && <DesktopLaunchReview host={launchHost} onDismiss={dismissLaunch}
        onConnect={(host) => { dismissLaunch(); openHostTab(host, "terminal"); }} />}
      {launchLinkToCopy && <DesktopLaunchLink link={launchLinkToCopy} onClose={() => setLaunchLinkToCopy(undefined)} />}

      <KeyboardInteractivePrompt />
      <UpdateModal />
    </div>
  );
}

export default App;
