import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  CopyPlus,
  Download,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSync,
  Layers3,
  LayoutGrid,
  Link2,
  MoreHorizontal,
  Pencil,
  Plus,
  Radio,
  Route,
  Search,
  Server,
  Star,
  Terminal,
  Trash2,
  Zap,
} from "lucide-react";
import { SHORTCUTS } from "../lib/platform";
import { hostEndpoint, hostFolderPaths, hostSearchTerms, jumpRoute, matchesHostSearch } from "../lib/hostDisplay";
import { useHostStore } from "../stores/hostStore";
import { useT } from "../stores/settingsStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import type { FolderEntry, HostEntry, HostProtocol, PaneSplitNode } from "../types";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";

interface HostSidebarProps {
  width: number;
  onAddHost: (folderId?: string | null, defaultProtocol?: HostProtocol) => void;
  onEditHost: (host: HostEntry) => void;
  onOpenQuickConnect: () => void;
  onShowHosts: () => void;
  onOpenWorkspaces: () => void;
  onOpenGuide: () => void;
  onCopyLaunchLink?: (host: HostEntry) => Promise<boolean>;
}

const PINNED_HOSTS_KEY = "hopslate_pinned_hosts";

function loadPinnedHosts(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PINNED_HOSTS_KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

interface DragState {
  host: HostEntry;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
}

interface ActiveMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

export const HostSidebar: React.FC<HostSidebarProps> = ({
  width,
  onAddHost,
  onEditHost,
  onOpenQuickConnect,
  onShowHosts,
  onOpenWorkspaces,
  onOpenGuide,
  onCopyLaunchLink,
}) => {
  const t = useT();
  const {
    hosts,
    folders,
    searchQuery,
    selectedProtocolFilter,
    setSearchQuery,
    setProtocolFilter,
    deleteHost,
    duplicateHost,
    importSshConfig,
    createFolder,
    renameFolder,
    deleteFolder,
    moveHostToFolder,
  } = useHostStore();
  const {
    tabs,
    activeTabId,
    openHostTab,
    openLocalTab,
    splitActiveTabWithHost,
    openFolderClusterTab,
  } = useWorkspaceStore();

  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [creatingFolderParent, setCreatingFolderParent] = useState<string | null | "none">(
    "none"
  );
  const [newFolderName, setNewFolderName] = useState("");
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renameFolderValue, setRenameFolderValue] = useState("");
  const [dragOverTarget, setDragOverTarget] = useState<string | "root" | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const suppressNextClickRef = useRef(false);
  const [toastNotice, setToastNotice] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ActiveMenuState | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [pinnedHostIds, setPinnedHostIds] = useState(loadPinnedHosts);

  const showToast = (msg: string) => {
    setToastNotice(msg);
    setTimeout(() => {
      setToastNotice((cur) => (cur === msg ? null : cur));
    }, 2600);
  };

  const connectedHostIds = useMemo(() => {
    const ids = new Set<string>();
    const visit = (node?: PaneSplitNode) => {
      if (!node) return;
      if (node.kind === "split") {
        visit(node.first);
        visit(node.second);
      } else if (node.hostId && node.sessionId) {
        ids.add(node.hostId);
      }
    };
    for (const tab of tabs) {
      if (tab.fileConnStatus === "connected" && tab.hostId) ids.add(tab.hostId);
      visit(tab.splitTree);
    }
    return ids;
  }, [tabs]);

  const activeTabHasTerminal = useMemo(() => {
    const active = tabs.find((tab) => tab.id === activeTabId);
    return Boolean(active?.splitTree && active.viewMode !== "files");
  }, [tabs, activeTabId]);

  const folderPaths = useMemo(() => hostFolderPaths(folders), [folders]);
  const searchTerms = useMemo(() => hostSearchTerms(searchQuery), [searchQuery]);
  const filteredHosts = useMemo(() => {
    return hosts.filter((h) => {
      if (selectedProtocolFilter === "ssh" && h.protocol !== "ssh") return false;
      if (
        selectedProtocolFilter === "ftp" &&
        h.protocol !== "ftp" &&
        h.protocol !== "ftps"
      ) {
        return false;
      }
      const folderPath = h.folderId ? folderPaths.get(h.folderId) : undefined;
      return matchesHostSearch(h, folderPath ?? t.sidebar.ungroupedTitle, searchTerms);
    });
  }, [hosts, folderPaths, searchTerms, selectedProtocolFilter, t.sidebar.ungroupedTitle]);

  const pinnedHosts = useMemo(() => {
    const byId = new Map(filteredHosts.map((host) => [host.id, host]));
    return [...new Set(pinnedHostIds)].flatMap((id) => {
      const host = byId.get(id);
      return host ? [host] : [];
    });
  }, [filteredHosts, pinnedHostIds]);

  const togglePinnedHost = (hostId: string) => {
    const next = pinnedHostIds.includes(hostId)
      ? pinnedHostIds.filter((id) => id !== hostId)
      : [...pinnedHostIds, hostId];
    try {
      localStorage.setItem(PINNED_HOSTS_KEY, JSON.stringify(next));
      setPinnedHostIds(next);
    } catch (error) {
      showToast(String(error));
    }
  };

  const rootFolders = useMemo(() => folders.filter((f) => !f.parentId), [folders]);

  const childFoldersMap = useMemo(() => {
    const map = new Map<string, FolderEntry[]>();
    for (const f of folders) {
      if (f.parentId) {
        const list = map.get(f.parentId) ?? [];
        list.push(f);
        map.set(f.parentId, list);
      }
    }
    return map;
  }, [folders]);

  const folderIdsSet = useMemo(() => new Set(folders.map((f) => f.id)), [folders]);

  const rootHosts = useMemo(
    () => filteredHosts.filter((h) => !h.folderId || !folderIdsSet.has(h.folderId)),
    [filteredHosts, folderIdsSet]
  );

  const hostsByFolder = useMemo(() => {
    const map = new Map<string, HostEntry[]>();
    for (const h of filteredHosts) {
      if (h.folderId && folderIdsSet.has(h.folderId)) {
        const list = map.get(h.folderId) ?? [];
        list.push(h);
        map.set(h.folderId, list);
      }
    }
    return map;
  }, [filteredHosts, folderIdsSet]);

  const visibleFolderCounts = useMemo(() => {
    const parentById = new Map(folders.map((folder) => [folder.id, folder.parentId]));
    const counts = new Map<string, number>();
    for (const [folderId, items] of hostsByFolder) {
      const visited = new Set<string>();
      for (let id: string | null | undefined = folderId; id && !visited.has(id); id = parentById.get(id)) {
        visited.add(id);
        counts.set(id, (counts.get(id) ?? 0) + items.length);
      }
    }
    return counts;
  }, [folders, hostsByFolder]);

  const collectFolderHostsRecursive = (folderId: string): HostEntry[] => {
    const direct = hosts.filter((h) => h.folderId === folderId);
    const children = childFoldersMap.get(folderId) ?? [];
    for (const sub of children) {
      direct.push(...collectFolderHostsRecursive(sub.id));
    }
    return direct;
  };

  // Pointer-based drag & drop (works across macOS WKWebView, Windows WebView2, Linux WebKitGTK)
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const current = dragRef.current;
      if (!current) return;

      const dist = Math.hypot(e.clientX - current.startX, e.clientY - current.startY);
      const active = current.active || dist >= 6;
      const next: DragState = {
        ...current,
        x: e.clientX,
        y: e.clientY,
        active,
      };
      dragRef.current = next;
      if (active) {
        suppressNextClickRef.current = true;
        setDragState(next);
        const el = document.elementFromPoint(e.clientX, e.clientY);
        const dropZone = el?.closest("[data-drop-folder]") as HTMLElement | null;
        const target = dropZone?.dataset.dropFolder ?? null;
        setDragOverTarget(target);
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const current = dragRef.current;
      dragRef.current = null;
      setDragState(null);
      setDragOverTarget(null);

      if (!current || !current.active) return;

      setTimeout(() => {
        suppressNextClickRef.current = false;
      }, 50);

      const el = document.elementFromPoint(e.clientX, e.clientY);
      const dropZone = el?.closest("[data-drop-folder]") as HTMLElement | null;
      const target = dropZone?.dataset.dropFolder;
      if (!target) return;

      const nextFolderId = target === "root" ? null : target;
      const currentFolderId = current.host.folderId ?? null;
      if (nextFolderId !== currentFolderId) {
        void moveHostToFolder(current.host.id, nextFolderId);
        if (nextFolderId) {
          setCollapsedFolders((prev) => ({ ...prev, [nextFolderId]: false }));
        }
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [moveHostToFolder]);

  const toggleFolder = (id: string) => {
    setCollapsedFolders((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleImport = async () => {
    try {
      const imported = await importSshConfig();
      showToast(
        imported.length > 0
          ? t.sidebar.importedCount(imported.length)
          : t.sidebar.importedNone
      );
    } catch (err) {
      showToast(String(err));
    }
  };

  const handleDuplicateHost = async (host: HostEntry) => {
    try {
      const cloned = await duplicateHost(host.id);
      showToast(t.sidebar.clonedNotice(cloned.label));
    } catch (err) {
      showToast(String(err));
    }
  };

  const submitCreateFolder = async () => {
    if (creatingFolderParent === "none") return;
    const trimmed = newFolderName.trim();
    if (trimmed) {
      await createFolder(trimmed, creatingFolderParent);
      if (creatingFolderParent) {
        setCollapsedFolders((prev) => ({ ...prev, [creatingFolderParent]: false }));
      }
    }
    setCreatingFolderParent("none");
    setNewFolderName("");
  };

  const submitRenameFolder = async () => {
    if (!renamingFolderId) return;
    const trimmed = renameFolderValue.trim();
    if (trimmed) {
      await renameFolder(renamingFolderId, trimmed);
    }
    setRenamingFolderId(null);
    setRenameFolderValue("");
  };

  const requestSafeDeleteHost = (host: HostEntry) => {
    if (confirmDeleteId === host.id) {
      setConfirmDeleteId(null);
      void deleteHost(host.id).catch((error) => showToast(String(error)));
    } else {
      setConfirmDeleteId(host.id);
      setTimeout(() => {
        setConfirmDeleteId((cur) => (cur === host.id ? null : cur));
      }, 2800);
    }
  };

  // Build context menu items for Root / Empty Sidebar space
  const buildRootMenuItems = (): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [
      {
        id: "new-ssh",
        label: t.chrome.newHost,
        icon: <Plus size={15} />,
        onClick: () => onAddHost(null, "ssh"),
      },
      {
        id: "quick-connect",
        label: t.sidebar.ctxQuickConnect,
        icon: <Zap className="w-3.5 h-3.5 text-indigo-400" />,
        onClick: onOpenQuickConnect,
      },
      { id: "div-1", divider: true },
      {
        id: "new-local",
        label: t.sidebar.ctxNewLocal,
        icon: <Terminal className="w-3.5 h-3.5" />,
        shortcut: SHORTCUTS.local,
        onClick: openLocalTab,
      },
      {
        id: "new-folder",
        label: t.chrome.newFolder,
        icon: <FolderPlus className="w-3.5 h-3.5 text-amber-400" />,
        onClick: () => {
          setCreatingFolderParent(null);
          setNewFolderName("");
        },
      },
      {
        id: "import-ssh",
        label: t.sidebar.ctxImportSsh,
        icon: <Download className="w-3.5 h-3.5" />,
        onClick: () => void handleImport(),
      },
    ];

    if (folders.length > 0) {
      items.push(
        { id: "div-2", divider: true },
        {
          id: "expand-all",
          label: t.sidebar.ctxExpandAll,
          icon: <FolderOpen className="w-3.5 h-3.5" />,
          onClick: () => setCollapsedFolders({}),
        },
        {
          id: "collapse-all",
          label: t.sidebar.ctxCollapseAll,
          icon: <Folder className="w-3.5 h-3.5" />,
          onClick: () => {
            const allCollapsed: Record<string, boolean> = {};
            for (const f of folders) allCollapsed[f.id] = true;
            setCollapsedFolders(allCollapsed);
          },
        }
      );
    }

    return items;
  };

  // Build context menu items for a Folder
  const buildFolderMenuItems = (folder: FolderEntry): ContextMenuItem[] => {
    const groupHosts = collectFolderHostsRecursive(folder.id);
    const sshCount = groupHosts.filter((h) => h.protocol === "ssh").length;

    const items: ContextMenuItem[] = [
      { id: "hdr", header: folder.name },
      {
        id: "add-ssh-here",
        label: t.chrome.newHost,
        icon: <Plus size={15} />,
        onClick: () => {
          setCollapsedFolders((prev) => ({ ...prev, [folder.id]: false }));
          onAddHost(folder.id, "ssh");
        },
      },
      {
        id: "new-subfolder",
        label: t.chrome.newFolder,
        icon: <FolderPlus className="w-3.5 h-3.5 text-amber-400" />,
        onClick: () => {
          setCreatingFolderParent(folder.id);
          setNewFolderName("");
          setCollapsedFolders((prev) => ({ ...prev, [folder.id]: false }));
        },
      },
    ];

    if (groupHosts.length > 0) {
      items.push({ id: "div-cluster", divider: true });
      if (sshCount >= 2) {
        items.push({
          id: "cluster-sync",
          label: `${t.sidebar.ctxClusterSyncOpen} (${sshCount})`,
          icon: <Radio className="w-3.5 h-3.5 text-amber-400" />,
          onClick: () => openFolderClusterTab(folder.name, groupHosts, true),
        });
      }
      items.push({
        id: "open-all-tabs",
        label: `${t.sidebar.ctxOpenAllTabs} (${groupHosts.length})`,
        icon: <Server className="w-3.5 h-3.5 text-sky-400" />,
        onClick: () => {
          for (const h of groupHosts) {
            openHostTab(h);
          }
        },
      });
    }

    items.push(
      { id: "div-manage", divider: true },
      {
        id: "rename-folder",
        label: t.chrome.rename,
        icon: <Pencil className="w-3.5 h-3.5" />,
        onClick: () => {
          setRenamingFolderId(folder.id);
          setRenameFolderValue(folder.name);
        },
      },
      {
        id: "delete-folder",
        label: t.chrome.remove,
        icon: <Trash2 className="w-3.5 h-3.5" />,
        danger: true,
        onClick: () => void deleteFolder(folder.id),
      }
    );

    return items;
  };

  // Build context menu items for a Host
  const buildHostMenuItems = (host: HostEntry): ContextMenuItem[] => {
    const isSsh = host.protocol === "ssh";
    const items: ContextMenuItem[] = [{ id: "hdr", header: host.label }];

    if (isSsh) {
      items.push(
        {
          id: "open-split",
          label: t.sidebar.ctxOpenSplit,
          icon: <Columns2 className="w-3.5 h-3.5 text-sky-400" />,
          onClick: () => openHostTab(host, "split"),
        },
        {
          id: "open-term",
          label: t.sidebar.ctxOpenTermOnly,
          icon: <Terminal className="w-3.5 h-3.5 text-emerald-400" />,
          onClick: () => openHostTab(host, "terminal"),
        },
        {
          id: "open-files",
          label: t.sidebar.ctxOpenFilesOnly,
          icon: <FolderSync className="w-3.5 h-3.5 text-amber-400" />,
          onClick: () => openHostTab(host, "files"),
        }
      );
      if (activeTabHasTerminal) {
        items.push({
          id: "split-current",
          label: t.sidebar.ctxSplitIntoCurrent,
          icon: <Columns2 className="w-3.5 h-3.5 text-indigo-400" />,
          onClick: () => splitActiveTabWithHost(host, "horizontal"),
        });
      }
    } else {
      items.push({
        id: "open-ftp",
        label: t.sidebar.ctxOpenFilesOnly,
        icon: <FolderSync className="w-3.5 h-3.5 text-emerald-400" />,
        onClick: () => openHostTab(host, "files"),
      });
    }

    items.push(
      { id: "div-edit", divider: true },
      {
        id: "pin-host",
        label: pinnedHostIds.includes(host.id) ? t.desktopNav.unpin : t.desktopNav.pin,
        icon: <Star className="w-3.5 h-3.5" />,
        onClick: () => togglePinnedHost(host.id),
      },
      {
        id: "edit-host",
        label: t.sidebar.editHost,
        icon: <Pencil className="w-3.5 h-3.5" />,
        onClick: () => onEditHost(host),
      },
      {
        id: "clone-host",
        label: t.sidebar.ctxDuplicateHost,
        icon: <CopyPlus className="w-3.5 h-3.5 text-sky-400" />,
        onClick: () => void handleDuplicateHost(host),
      },
      {
        id: "copy-addr",
        label: t.sidebar.ctxCopyAddress,
        icon: <Copy className="w-3.5 h-3.5" />,
        onClick: () => {
          const addr =
            host.port === 22
              ? `${host.username}@${host.host}`
              : `${host.username}@${host.host}:${host.port}`;
          void navigator.clipboard?.writeText(addr);
          showToast(t.sidebar.copiedNotice);
        },
      }
    );

    if (isSsh && onCopyLaunchLink) {
      items.push({
        id: "copy-launch-link",
        label: t.desktopNav.copyLaunchLink,
        icon: <Link2 className="w-3.5 h-3.5" />,
        onClick: () => void onCopyLaunchLink(host).then(
          (copied) => { if (copied) showToast(t.desktopNav.launchLinkCopied); },
          (error) => showToast(String(error)),
        ),
      });
    }

    const otherFolders = folders.filter((f) => f.id !== host.folderId);
    if (host.folderId || otherFolders.length > 0) {
      items.push({ id: "div-move", divider: true });
      if (host.folderId) {
        items.push({
          id: "move-root",
          label: t.sidebar.ctxMoveToRoot,
          icon: <FolderInput className="w-3.5 h-3.5" />,
          onClick: () => void moveHostToFolder(host.id, null),
        });
      }
      for (const f of otherFolders.slice(0, 6)) {
        items.push({
          id: `move-${f.id}`,
          label: `${t.sidebar.ctxMoveToFolder} "${f.name}"`,
          icon: <Folder className="w-3.5 h-3.5 text-amber-400" />,
          onClick: () => {
            void moveHostToFolder(host.id, f.id);
            setCollapsedFolders((prev) => ({ ...prev, [f.id]: false }));
          },
        });
      }
    }

    items.push(
      { id: "div-del", divider: true },
      {
        id: "del-host",
        label: t.sidebar.deleteHost,
        icon: <Trash2 className="w-3.5 h-3.5" />,
        danger: true,
        onClick: () => requestSafeDeleteHost(host),
      }
    );

    return items;
  };

  const openMenuAt = (e: React.MouseEvent, items: ContextMenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  };

  const renderHostCard = (host: HostEntry) => {
    const isBeingDragged = dragState?.active && dragState.host.id === host.id;
    const isConnected = connectedHostIds.has(host.id);
    const isConfirmingDelete = confirmDeleteId === host.id;
    const isRouted = Boolean(jumpRoute(host));
    const active = tabs.some((tab) => tab.id === activeTabId && tab.hostId === host.id);

    return (
      <div key={host.id} onContextMenu={(event) => openMenuAt(event, buildHostMenuItems(host))}
        className={`group flex min-h-8 min-w-0 items-center rounded-md hover:bg-[var(--nt-bg-hover)] ${active ? "bg-[var(--nt-sky-bg)]" : ""} ${isBeingDragged ? "opacity-35" : ""}`}>
        <button type="button" title={`${host.label} · ${hostEndpoint(host)}`}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            dragRef.current = {
              host, startX: event.clientX, startY: event.clientY,
              x: event.clientX, y: event.clientY, active: false,
            };
          }}
          onClick={() => {
            if (!suppressNextClickRef.current) openHostTab(host);
          }}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs focus-visible:outline-2 focus-visible:outline-sky-500 cursor-pointer">
          {host.protocol === "ssh"
            ? <Terminal size={13} className="shrink-0" style={{ color: host.colorTag }} />
            : <FolderSync size={13} className="shrink-0" style={{ color: host.colorTag }} />}
          <span className={`min-w-0 flex-1 truncate font-medium ${active ? "text-[var(--nt-sky-text)]" : "text-[var(--nt-text-1)]"}`}>{host.label}</span>
          {isRouted && <Route size={12} className="shrink-0 text-[var(--nt-text-3)]" aria-label={t.desktopNav.routed} />}
          {isConnected && <span className="size-1.5 shrink-0 rounded-full bg-emerald-500"
            role="img" aria-label={t.desktopNav.connected} title={t.desktopNav.connected} />}
        </button>
        {isConfirmingDelete ? (
          <button type="button" onClick={() => requestSafeDeleteHost(host)}
            className="mr-1 rounded-md bg-[var(--nt-rose-bg)] px-1.5 py-1 text-[10px] font-semibold text-[var(--nt-rose-text)] cursor-pointer">
            {t.desktopNav.confirmRemoveHost}
          </button>
        ) : (
          <button type="button" title={t.desktopNav.hostMenu} aria-label={t.desktopNav.hostMenu}
            onClick={(event) => openMenuAt(event, buildHostMenuItems(host))}
            className="mr-1 grid size-6 shrink-0 place-items-center rounded-md text-[var(--nt-text-3)] opacity-55 hover:bg-[var(--nt-bg-subtle)] hover:opacity-100 focus-visible:outline-2 focus-visible:outline-sky-500 cursor-pointer">
            <MoreHorizontal size={14} />
          </button>
        )}
      </div>
    );
  };

  const hasActiveFilter =
    searchQuery.trim().length > 0 || selectedProtocolFilter !== "all";

  const folderMatchesFilter = (folder: FolderEntry): boolean => {
    if (!hasActiveFilter) return true;
    const path = (folderPaths.get(folder.id) ?? folder.name).toLowerCase();
    if (searchTerms.length && selectedProtocolFilter === "all" && searchTerms.every((term) => path.includes(term))) {
      return true;
    }
    if ((hostsByFolder.get(folder.id)?.length ?? 0) > 0) return true;
    const sub = childFoldersMap.get(folder.id) ?? [];
    return sub.some((c) => folderMatchesFilter(c));
  };

  const renderFolderBranch = (folder: FolderEntry, depth = 0) => {
    if (!folderMatchesFilter(folder)) return null;
    const isCollapsed = hasActiveFilter ? false : !!collapsedFolders[folder.id];
    const children = childFoldersMap.get(folder.id) ?? [];
    const items = hostsByFolder.get(folder.id) ?? [];
    const isDragTarget = dragOverTarget === folder.id;
    const isRenaming = renamingFolderId === folder.id;

    return (
      <div
        key={folder.id}
        data-drop-folder={folder.id}
        style={{ paddingLeft: depth > 0 ? 10 : 0 }}
        className={`space-y-1 rounded-xl transition-all ${
          isDragTarget ? "ring-2 ring-sky-400/70 bg-sky-500/[0.08] p-1" : ""
        }`}
      >
        {/* Folder Header Row */}
        <div
          onClick={() => !isRenaming && toggleFolder(folder.id)}
          onContextMenu={(e) => openMenuAt(e, buildFolderMenuItems(folder))}
          style={{
            backgroundColor: isDragTarget
              ? "var(--nt-sky-bg)"
              : "transparent",
          }}
          className="group relative flex items-center justify-between px-2 py-1.5 rounded-xl cursor-pointer hover:bg-[var(--nt-bg-hover)] transition-colors select-none"
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            {isCollapsed ? (
              <ChevronRight
                style={{ color: "var(--nt-text-3)" }}
                className="w-3.5 h-3.5 shrink-0"
              />
            ) : (
              <ChevronDown
                style={{ color: "var(--nt-text-3)" }}
                className="w-3.5 h-3.5 shrink-0"
              />
            )}
            {isCollapsed ? (
              <Folder className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            ) : (
              <FolderOpen className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            )}
            {isRenaming ? (
              <input
                autoFocus
                value={renameFolderValue}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setRenameFolderValue(e.target.value)}
                onBlur={() => void submitRenameFolder()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void submitRenameFolder();
                  if (e.key === "Escape") setRenamingFolderId(null);
                }}
                style={{
                  backgroundColor: "var(--nt-bg-input)",
                  color: "var(--nt-text-1)",
                }}
                className="flex-1 min-w-0 h-6 px-1.5 rounded border border-sky-400/60 text-xs focus:outline-none"
              />
            ) : (
              <span
                style={{ color: "var(--nt-text-1)" }}
                className="text-xs font-semibold truncate"
              >
                {folder.name}
              </span>
            )}
          </div>

          <span
            style={{
              backgroundColor: "var(--nt-bg-subtle)",
              color: "var(--nt-text-3)",
            }}
            className="text-[10px] font-mono px-1.5 py-0.2 rounded-full group-hover:opacity-0 transition-opacity"
          >
            {visibleFolderCounts.get(folder.id) ?? 0}
          </span>

          {/* Folder Quick Buttons */}
          {!isRenaming && (
            <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5 transition-opacity absolute right-1.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setCollapsedFolders((prev) => ({ ...prev, [folder.id]: false }));
                  onAddHost(folder.id, "ssh");
                }}
                title={t.sidebar.addHostInFolder}
                style={{ color: "var(--nt-text-2)" }}
                className="p-1 rounded-md hover:bg-[var(--nt-bg-hover)] cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={(e) => openMenuAt(e, buildFolderMenuItems(folder))}
                title="..."
                style={{ color: "var(--nt-text-2)" }}
                className="p-1 rounded-md hover:bg-[var(--nt-bg-hover)] cursor-pointer"
              >
                <MoreHorizontal className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Folder Contents */}
        {!isCollapsed && (
          <div
            style={{ borderColor: "var(--nt-border)" }}
            className="pl-2.5 border-l ml-3.5 space-y-1.5"
          >
            {creatingFolderParent === folder.id && (
              <div
                style={{
                  backgroundColor: "var(--nt-sky-bg)",
                  borderColor: "var(--nt-sky-border)",
                }}
                className="flex items-center gap-1.5 p-1.5 rounded-xl border"
              >
                <Folder className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <input
                  autoFocus
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void submitCreateFolder();
                    if (e.key === "Escape") setCreatingFolderParent("none");
                  }}
                  placeholder={t.sidebar.folderNamePlaceholder}
                  style={{
                    backgroundColor: "var(--nt-bg-input)",
                    color: "var(--nt-text-1)",
                    borderColor: "var(--nt-border)",
                  }}
                  className="flex-1 min-w-0 h-6 px-2 rounded border text-xs focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => void submitCreateFolder()}
                  className="px-2 py-0.5 rounded bg-sky-500 text-white text-[10px] font-semibold cursor-pointer"
                >
                  OK
                </button>
              </div>
            )}

            {children.map((sub) => renderFolderBranch(sub, depth + 1))}
            {items.map(renderHostCard)}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside id="hopslate-asset-sidebar"
      onContextMenu={(e) => openMenuAt(e, buildRootMenuItems())}
      style={{
        backgroundColor: "var(--nt-bg-sidebar)",
        borderColor: "var(--nt-border)",
        width,
      }}
      className="shrink-0 h-full border-r flex flex-col select-none"
    >
      <nav aria-label={t.desktopNav.label} className="space-y-0.5 border-b border-[var(--nt-border-subtle)] px-2.5 py-2.5">
        {[
          { label: t.desktopNav.hosts, Icon: LayoutGrid, action: onShowHosts, active: activeTabId === null },
          { label: t.projectWorkspace.title, Icon: Layers3, action: onOpenWorkspaces, active: false },
          { label: t.desktopNav.guide, Icon: BookOpen, action: onOpenGuide, active: false },
        ].map(({ label, Icon, action, active }) => (
          <button key={label} type="button" onClick={action} aria-current={active ? "page" : undefined}
            className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-xs font-medium hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500 cursor-pointer ${active ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : "text-[var(--nt-text-2)]"}`}>
            <Icon size={15} className="shrink-0" /> {label}
          </button>
        ))}
      </nav>

      <div className="px-3 pb-2 pt-3">
        <div className="mb-2 flex items-center justify-between px-1">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--nt-text-2)]">
            {t.desktopNav.saved} <span className="tabular-nums text-[11px] font-normal text-[var(--nt-text-3)]">{hosts.length}</span>
          </div>
          <div className="flex items-center gap-0.5">
            <button type="button" title={t.sidebar.createMenuBtn} aria-label={t.sidebar.createMenuBtn}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setContextMenu({ x: rect.right, y: rect.bottom + 4, items: buildRootMenuItems() });
              }}
              className="grid size-6 place-items-center rounded-md text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)] cursor-pointer">
              <Plus size={15} />
            </button>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <label className="relative min-w-0 flex-1">
            <Search size={13} aria-hidden="true" className="absolute left-2 top-1/2 -translate-y-1/2 text-[var(--nt-text-3)]" />
            <input type="search" aria-label={t.sidebar.filterPlaceholder} value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)} placeholder={t.sidebar.filterPlaceholder}
              className="h-8 w-full rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] pl-6 pr-1.5 text-[11px] text-[var(--nt-text-1)] placeholder:text-[var(--nt-text-3)] focus:outline-none focus:border-sky-500" />
          </label>
          <select value={selectedProtocolFilter} aria-label={t.desktopNav.protocol} title={t.desktopNav.protocol}
            onChange={(event) => setProtocolFilter(event.target.value as typeof selectedProtocolFilter)}
            className="h-8 w-[68px] shrink-0 rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-1 text-[11px] text-[var(--nt-text-2)]">
            <option value="all">{t.sidebar.filterAll}</option>
            <option value="ssh">SSH</option>
            <option value="ftp">FTP/S</option>
          </select>
        </div>
        {toastNotice && <p role="status" className="mt-2 break-words text-[11px] text-[var(--nt-sky-text)]">{toastNotice}</p>}
      </div>

      <div data-drop-folder="root"
        className={`min-h-0 flex-1 overflow-y-auto px-2.5 pb-2 transition-colors ${dragOverTarget === "root" ? "bg-[var(--nt-sky-bg)]" : ""}`}>
        {pinnedHosts.length > 0 && (
          <section className="mb-2 border-b border-[var(--nt-border-subtle)] pb-2">
            <h3 className="flex items-center gap-1.5 px-2 py-1.5 text-[11px] font-semibold text-[var(--nt-text-3)]"><Star size={12} /> {t.desktopNav.pinned}</h3>
            {pinnedHosts.map(renderHostCard)}
          </section>
        )}

        {/* Inline Root Folder Creation */}
        {creatingFolderParent === null && (
          <div
            style={{
              backgroundColor: "var(--nt-sky-bg)",
              borderColor: "var(--nt-sky-border)",
            }}
            className="flex items-center gap-1.5 p-2 rounded-xl border"
          >
            <Folder className="w-4 h-4 text-amber-400 shrink-0" />
            <input
              autoFocus
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submitCreateFolder();
                if (e.key === "Escape") setCreatingFolderParent("none");
              }}
              placeholder={t.sidebar.folderNamePlaceholder}
              style={{
                backgroundColor: "var(--nt-bg-input)",
                borderColor: "var(--nt-border)",
                color: "var(--nt-text-1)",
              }}
              className="flex-1 min-w-0 h-7 px-2 rounded-lg border text-xs focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void submitCreateFolder()}
              className="px-2.5 py-1 rounded-lg bg-sky-500 text-white text-[11px] font-semibold cursor-pointer"
            >
              OK
            </button>
          </div>
        )}

        {/* Folders Tree */}
        {rootFolders.length > 0 && (
          <div className="space-y-1 pt-0.5">
            {rootFolders.map((folder) => renderFolderBranch(folder, 0))}
          </div>
        )}

        {/* Ungrouped / Root Hosts */}
        {rootHosts.length > 0 && (
          <div
            data-drop-folder="root"
            className={`space-y-1.5 pt-1 rounded-xl transition-all ${
              dragOverTarget === "root"
                ? "ring-2 ring-sky-400/60 bg-sky-500/[0.07] p-1.5"
                : ""
            }`}
          >
            {rootFolders.length > 0 && (
              <div
                style={{ color: "var(--nt-text-3)" }}
                className="px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
              >
                {t.sidebar.ungroupedTitle}
              </div>
            )}
            {rootHosts.map(renderHostCard)}
          </div>
        )}

        {/* Empty Root Drop Zone when dragging out of folder */}
        {rootHosts.length === 0 && rootFolders.length > 0 && dragState?.active && (
          <div
            data-drop-folder="root"
            style={{
              borderColor:
                dragOverTarget === "root" ? "#38bdf8" : "var(--nt-border-strong)",
              color:
                dragOverTarget === "root"
                  ? "var(--nt-sky-text)"
                  : "var(--nt-text-3)",
            }}
            className="p-3 rounded-xl border border-dashed text-center text-[11px] transition-all"
          >
            {t.sidebar.ungroupedTitle}
          </div>
        )}

        {hosts.length === 0 ? (
          <p className="px-2 py-2.5 text-xs text-[var(--nt-text-3)]">{t.sidebar.emptyTitle}</p>
        ) : hasActiveFilter && filteredHosts.length === 0 && (
          <p className="px-2 py-2.5 text-xs text-[var(--nt-text-3)]">{t.desktopNav.noMatches}</p>
        )}
      </div>

      {/* Floating Drag Ghost */}
      {dragState?.active && (
        <div
          style={{
            left: dragState.x + 12,
            top: dragState.y + 12,
            backgroundColor: "var(--nt-bg-popover)",
            borderColor: "#38bdf8",
            color: "var(--nt-text-1)",
          }}
          className="fixed z-50 pointer-events-none flex items-center gap-2 px-3 py-1.5 rounded-xl border shadow-2xl text-xs font-medium backdrop-blur-md"
        >
          <span
            className="w-2 h-2 rounded-full"
            style={{ backgroundColor: dragState.host.colorTag }}
          />
          <span>{dragState.host.label}</span>
          <span
            style={{ color: "var(--nt-text-3)" }}
            className="text-[10px] font-mono"
          >
            {dragState.host.host}
          </span>
        </div>
      )}

      {/* Custom Native-Style Context Menu */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenu.items}
          onClose={() => setContextMenu(null)}
        />
      )}
    </aside>
  );
};
