import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUp,
  ArrowUpRight,
  Columns2,
  Eye,
  EyeOff,
  File as FileIcon,
  FileCode,
  Folder,
  FolderPlus,
  HardDrive,
  Home,
  Loader2,
  Pencil,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";
import {
  api,
  formatBytes,
  joinLocalPath,
  joinPosix,
  localFileName,
  parentLocalPath,
  parentPosix,
  parseHostKeyChallenge,
} from "../lib/ipc";
import { IS_WINDOWS } from "../lib/platform";
import { useClientPreferences } from "../stores/clientPreferences";
import { useT } from "../stores/settingsStore";
import { isTransferActive, useTransferStore } from "../stores/transferStore";
import { getFileSessionTab, getVisibleFileTabId, useWorkspaceStore } from "../stores/workspaceStore";
import type { FileEntry, HostKeyChallenge, WorkspaceTab } from "../types";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { TransferPopover } from "./TransferPopover";

const RemoteTextEditor = lazy(() => import("./RemoteTextEditor").then((module) => ({ default: module.RemoteTextEditor })));
const filePaneDragType = "application/x-nexusterm-paths";

interface FileBrowserProps {
  tab: WorkspaceTab;
  visible: boolean;
  compact?: boolean;
}

interface PendingCollision {
  direction: "upload" | "download";
  sourcePath: string;
  targetDir: string;
  fileName: string;
  canOverwrite: boolean;
  remainingPaths: string[];
}

interface PendingDelete {
  side: "local" | "remote";
  entries: FileEntry[];
}

function getFileIcon(entry: FileEntry) {
  if (entry.isDir) {
    return <Folder className="w-4 h-4 text-sky-400 shrink-0" />;
  }
  const ext = entry.name.split(".").pop()?.toLowerCase() ?? "";
  if (
    ["ts", "tsx", "js", "rs", "py", "go", "json", "yaml", "yml", "toml", "sh", "conf", "md"].includes(
      ext
    )
  ) {
    return <FileCode className="w-4 h-4 text-emerald-500 shrink-0" />;
  }
  return <FileIcon style={{ color: "var(--nt-text-3)" }} className="w-4 h-4 shrink-0" />;
}

interface PaneProps {
  side: "local" | "remote";
  title: string;
  badge: string;
  currentPath: string;
  localDrives?: string[];
  entries: FileEntry[];
  loading: boolean;
  error: string | null;
  selectedPaths: Set<string>;
  showHidden: boolean;
  filter: string;
  onToggleHidden: () => void;
  onFilterChange: (v: string) => void;
  onNavigate: (path: string) => void;
  onGoHome: () => void;
  onRefresh: () => void;
  onReconnectRemote?: () => void;
  onSelect: (entry: FileEntry, multi: boolean) => void;
  onDoubleClick: (entry: FileEntry) => void;
  onCreateFolder: (name: string) => Promise<void>;
  onRename: (entry: FileEntry, newName: string) => Promise<void>;
  onEditText?: (entry: FileEntry) => void;
  onChmod?: (entry: FileEntry) => void;
  onRequestDelete: (entries: FileEntry[]) => void;
  onTransferSelected: (entries: FileEntry[]) => void;
  onPickUploadFiles?: () => void;
  transferControl?: React.ReactNode;
  onDropFromOtherPane: (draggedPaths: string[]) => void;
}

const FilePane: React.FC<PaneProps> = ({
  side,
  title,
  badge,
  currentPath,
  localDrives,
  entries,
  loading,
  error,
  selectedPaths,
  showHidden,
  filter,
  onToggleHidden,
  onFilterChange,
  onNavigate,
  onGoHome,
  onRefresh,
  onReconnectRemote,
  onSelect,
  onDoubleClick,
  onCreateFolder,
  onRename,
  onEditText,
  onChmod,
  onRequestDelete,
  onTransferSelected,
  onPickUploadFiles,
  transferControl,
  onDropFromOtherPane,
}) => {
  const t = useT();
  const [editingPath, setEditingPath] = useState(false);
  const [pathInput, setPathInput] = useState(currentPath);
  const [creatingDir, setCreatingDir] = useState(false);
  const [newDirName, setNewDirName] = useState("");
  const [renamingEntry, setRenamingEntry] = useState<FileEntry | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null>(null);

  useEffect(() => {
    setPathInput(currentPath);
  }, [currentPath]);

  const visibleEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return entries.filter((e) => {
      if (!showHidden && e.name.startsWith(".")) return false;
      if (q && !e.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [entries, showHidden, filter]);

  const selectedEntries = useMemo(
    () => visibleEntries.filter((e) => selectedPaths.has(e.path)),
    [visibleEntries, selectedPaths]
  );

  const selectedFilesOnly = selectedEntries.filter((e) => !e.isDir);
  const editableSelection = selectedEntries.length === 1 ? selectedFilesOnly[0] : undefined;

  const submitNewFolder = async () => {
    const name = newDirName.trim();
    if (!name) {
      setCreatingDir(false);
      return;
    }
    await onCreateFolder(name);
    setNewDirName("");
    setCreatingDir(false);
  };

  const submitRename = async () => {
    if (!renamingEntry) return;
    const next = renameValue.trim();
    if (next && next !== renamingEntry.name) {
      await onRename(renamingEntry, next);
    }
    setRenamingEntry(null);
    setRenameValue("");
  };

  const openPaneContextMenu = (e: React.MouseEvent, targetEntry?: FileEntry) => {
    e.preventDefault();
    e.stopPropagation();

    const items: ContextMenuItem[] = [];
    if (targetEntry) {
      if (targetEntry.isDir) {
        items.push(
          {
            id: "open-dir",
            label: targetEntry.name,
            icon: <Folder className="w-3.5 h-3.5 text-sky-400" />,
            onClick: () => onNavigate(targetEntry.path),
          },
          {
            id: "transfer-dir",
            label: side === "local" ? t.files.uploadAction : t.files.downloadAction,
            icon:
              side === "local" ? (
                <ArrowUpRight className="w-3.5 h-3.5 text-sky-400" />
              ) : (
                <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-400" />
              ),
            onClick: () => onTransferSelected([targetEntry]),
          }
        );
      } else {
        if (onEditText) {
          items.push({
            id: "edit-text",
            label: t.remoteEdit.action,
            icon: <FileCode className="w-3.5 h-3.5" />,
            onClick: () => onEditText(targetEntry),
          });
        }
        items.push({
          id: "transfer",
          label: side === "local" ? t.files.uploadAction : t.files.downloadAction,
          icon:
            side === "local" ? (
              <ArrowUpRight className="w-3.5 h-3.5 text-sky-400" />
            ) : (
              <ArrowDownLeft className="w-3.5 h-3.5 text-emerald-400" />
            ),
          onClick: () => onTransferSelected([targetEntry]),
        });
      }
      items.push(
        {
          id: "rename",
          label: t.files.renameAction,
          icon: <Pencil className="w-3.5 h-3.5" />,
          onClick: () => {
            setRenamingEntry(targetEntry);
            setRenameValue(targetEntry.name);
          },
        },
        ...(onChmod
          ? [
              {
                id: "chmod",
                label: t.files.colPerms === "权限" ? "权限设置 (chmod)" : "Permissions (chmod)",
                icon: <ShieldCheck className="w-3.5 h-3.5 text-sky-400" />,
                onClick: () => onChmod(targetEntry),
              },
            ]
          : []),
        {
          id: "delete",
          label: t.files.deleteAction,
          icon: <Trash2 className="w-3.5 h-3.5" />,
          danger: true,
          onClick: () => onRequestDelete([targetEntry]),
        },
        { id: "div-1", divider: true }
      );
    }

    items.push(
      {
        id: "mkdir",
        label: t.files.newFolder,
        icon: <FolderPlus className="w-3.5 h-3.5 text-amber-400" />,
        onClick: () => setCreatingDir(true),
      },
      {
        id: "refresh",
        label: t.files.refresh,
        icon: <RefreshCw className="w-3.5 h-3.5" />,
        onClick: onRefresh,
      }
    );

    if (side === "remote" && onPickUploadFiles) {
      items.push({
        id: "upload-pick",
        label: t.files.uploadPicker,
        icon: <Upload className="w-3.5 h-3.5 text-sky-400" />,
        onClick: onPickUploadFiles,
      });
    }

    setCtxMenu({ x: e.clientX, y: e.clientY, items });
  };

  return (
    <div
      data-file-pane={side}
      onContextMenu={(e) => openPaneContextMenu(e)}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(filePaneDragType)) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        const raw = e.dataTransfer.getData(filePaneDragType);
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw) as { side: string; paths: string[] };
          if (parsed.side !== side && parsed.paths.length > 0) {
            onDropFromOtherPane(parsed.paths);
          }
        } catch {
          // ignore
        }
      }}
      style={{ backgroundColor: "var(--nt-bg-pane)" }}
      className={`flex-1 min-w-0 h-full flex flex-col transition-colors select-none ${
        dragOver ? "ring-2 ring-inset ring-sky-400/60" : ""
      }`}
    >
      {/* Pane Header */}
      <div
        style={{
          backgroundColor: "var(--nt-bg-pane-header)",
          borderColor: "var(--nt-border)",
        }}
        className="h-9 px-3 flex items-center justify-between border-b shrink-0"
      >
        <div className="flex items-center gap-2 min-w-0">
          {side === "local" ? (
            <HardDrive style={{ color: "var(--nt-text-2)" }} className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <Server className="w-3.5 h-3.5 text-sky-400 shrink-0" />
          )}
          <span
            style={{ color: "var(--nt-text-1)" }}
            className="text-xs font-semibold truncate"
          >
            {title}
          </span>
          <span
            style={
              side === "local"
                ? {
                    backgroundColor: "var(--nt-bg-subtle)",
                    color: "var(--nt-text-2)",
                  }
                : {
                    backgroundColor: "var(--nt-sky-bg)",
                    color: "var(--nt-sky-text)",
                  }
            }
            className="text-[10px] font-semibold uppercase px-1.5 py-0.2 rounded"
          >
            {badge}
          </span>

          {/* Windows Drive Switcher Pills */}
          {side === "local" && localDrives && localDrives.length > 1 && (
            <div className="flex items-center gap-1 ml-1">
              {localDrives.map((drv) => {
                const active = currentPath.toUpperCase().startsWith(drv.toUpperCase());
                return (
                  <button
                    key={drv}
                    type="button"
                    onClick={() => onNavigate(drv)}
                    style={
                      active
                        ? {
                            backgroundColor: "var(--nt-sky-bg)",
                            color: "var(--nt-sky-text)",
                          }
                        : {
                            backgroundColor: "var(--nt-bg-subtle)",
                            color: "var(--nt-text-3)",
                          }
                    }
                    className="px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold hover:text-[var(--nt-text-1)] cursor-pointer"
                  >
                    {drv.replace("\\", "")}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {onEditText && editableSelection && (
            <button type="button" aria-label={t.remoteEdit.action} title={t.remoteEdit.action}
              onClick={() => onEditText(editableSelection)}
              className="grid size-7 shrink-0 place-items-center rounded-md text-[var(--nt-sky-text)] hover:bg-[var(--nt-sky-bg)] cursor-pointer">
              <FileCode size={14} />
            </button>
          )}
          {selectedFilesOnly.length > 0 && (
            <button
              type="button"
              onClick={() => onTransferSelected(selectedFilesOnly)}
              style={
                side === "local"
                  ? {
                      backgroundColor: "var(--nt-sky-bg)",
                      color: "var(--nt-sky-text)",
                    }
                  : {
                      backgroundColor: "var(--nt-emerald-bg)",
                      color: "var(--nt-emerald-text)",
                    }
              }
              className="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer"
            >
              {side === "local" ? (
                <>
                  <ArrowUpRight className="w-3 h-3" />
                  <span>{t.files.uploadCount(selectedFilesOnly.length)}</span>
                </>
              ) : (
                <>
                  <ArrowDownLeft className="w-3 h-3" />
                  <span>{t.files.downloadCount(selectedFilesOnly.length)}</span>
                </>
              )}
            </button>
          )}
          {transferControl}
        </div>
      </div>

      {/* Navigation & Action Toolbar */}
      <div
        style={{
          backgroundColor: "var(--nt-bg-pane-toolbar)",
          borderColor: "var(--nt-border-subtle)",
        }}
        className="px-2.5 py-1.5 flex items-center gap-1.5 border-b shrink-0"
      >
        <button
          type="button"
          onClick={() =>
            onNavigate(
              side === "local"
                ? parentLocalPath(currentPath)
                : parentPosix(currentPath)
            )
          }
          title={t.files.parentDir}
          style={{ color: "var(--nt-text-2)" }}
          className="p-1.5 rounded-lg hover:text-[var(--nt-text-1)] hover:bg-[var(--nt-bg-hover)] cursor-pointer"
        >
          <ArrowUp className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          onClick={onGoHome}
          title={t.files.homeDir}
          style={{ color: "var(--nt-text-2)" }}
          className="p-1.5 rounded-lg hover:text-[var(--nt-text-1)] hover:bg-[var(--nt-bg-hover)] cursor-pointer"
        >
          <Home className="w-3.5 h-3.5" />
        </button>

        {editingPath ? (
          <input
            autoFocus
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            onBlur={() => setEditingPath(false)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                setEditingPath(false);
                if (pathInput.trim()) onNavigate(pathInput.trim());
              }
              if (e.key === "Escape") {
                setPathInput(currentPath);
                setEditingPath(false);
              }
            }}
            style={{
              backgroundColor: "var(--nt-bg-input)",
              color: "var(--nt-text-1)",
            }}
            className="flex-1 h-7 px-2.5 rounded-lg border border-sky-400/60 text-xs font-mono focus:outline-none"
          />
        ) : (
          <div
            onClick={() => setEditingPath(true)}
            title={t.files.pathTooltip}
            style={{
              backgroundColor: "var(--nt-bg-input)",
              borderColor: "var(--nt-border)",
              color: "var(--nt-text-1)",
            }}
            className="flex-1 h-7 px-2.5 rounded-lg border hover:border-sky-400/50 flex items-center text-xs font-mono truncate cursor-text"
          >
            {currentPath || "/"}
          </div>
        )}

        <input
          type="text"
          value={filter}
          onChange={(e) => onFilterChange(e.target.value)}
          placeholder={t.files.filterPlaceholder}
          style={{
            backgroundColor: "var(--nt-bg-input)",
            borderColor: "var(--nt-border)",
            color: "var(--nt-text-1)",
          }}
          className="w-24 h-7 px-2 rounded-lg border text-[11px] placeholder:text-[var(--nt-text-3)] focus:outline-none focus:!border-sky-400/50"
        />

        <button
          type="button"
          onClick={onToggleHidden}
          title={showHidden ? t.files.hideHidden : t.files.showHidden}
          style={{
            backgroundColor: showHidden ? "var(--nt-bg-subtle)" : "transparent",
            color: showHidden ? "var(--nt-text-1)" : "var(--nt-text-3)",
          }}
          className="p-1.5 rounded-lg hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] transition-colors cursor-pointer"
        >
          {showHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
        </button>

        <button
          type="button"
          onClick={() => setCreatingDir(true)}
          title={t.files.newFolder}
          style={{ color: "var(--nt-text-2)" }}
          className="p-1.5 rounded-lg hover:text-[var(--nt-text-1)] hover:bg-[var(--nt-bg-hover)] cursor-pointer"
        >
          <FolderPlus className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          onClick={onRefresh}
          title={t.files.refresh}
          style={{ color: "var(--nt-text-2)" }}
          className="p-1.5 rounded-lg hover:text-[var(--nt-text-1)] hover:bg-[var(--nt-bg-hover)] cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin text-sky-400" : ""}`} />
        </button>
      </div>

      {/* Inline New Folder Row */}
      {creatingDir && (
        <div
          style={{
            backgroundColor: "var(--nt-sky-bg)",
            borderColor: "var(--nt-sky-border)",
          }}
          className="px-3 py-1.5 border-b flex items-center gap-2"
        >
          <Folder className="w-4 h-4 text-sky-400" />
          <input
            autoFocus
            value={newDirName}
            onChange={(e) => setNewDirName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitNewFolder();
              if (e.key === "Escape") {
                setCreatingDir(false);
                setNewDirName("");
              }
            }}
            placeholder={t.files.newFolderPlaceholder}
            style={{
              backgroundColor: "var(--nt-bg-input)",
              color: "var(--nt-text-1)",
              borderColor: "var(--nt-sky-border)",
            }}
            className="flex-1 h-7 px-2 rounded-lg border text-xs focus:outline-none"
          />
          <button
            type="button"
            onClick={() => void submitNewFolder()}
            className="px-2.5 py-1 rounded-lg bg-sky-500 text-white text-[11px] font-semibold cursor-pointer"
          >
            {t.files.create}
          </button>
          <button
            type="button"
            onClick={() => {
              setCreatingDir(false);
              setNewDirName("");
            }}
            style={{ color: "var(--nt-text-2)" }}
            className="px-2 py-1 rounded-lg text-[11px] hover:text-[var(--nt-text-1)] cursor-pointer"
          >
            {t.files.cancel}
          </button>
        </div>
      )}

      {/* Column Headers */}
      <div
        style={{
          color: "var(--nt-text-3)",
          borderColor: "var(--nt-border-subtle)",
        }}
        className="px-3 h-7 flex items-center text-[10px] font-semibold uppercase tracking-wider border-b shrink-0"
      >
        <span className="flex-1 min-w-0">{t.files.colName}</span>
        <span className="w-20 text-right">{t.files.colSize}</span>
        <span className="w-28 text-right hidden xl:block">{t.files.colModified}</span>
        <span className="w-20 text-right hidden lg:block">{t.files.colPerms}</span>
        <span className="w-16 text-right">{t.files.colActions}</span>
      </div>

      {/* File Rows */}
      <div className="flex-1 overflow-y-auto">
        {error && (
          <div
            style={{
              backgroundColor: "var(--nt-rose-bg)",
              borderColor: "var(--nt-rose-border)",
              color: "var(--nt-rose-text)",
            }}
            className="p-3 m-3 rounded-xl border flex items-center justify-between gap-2 text-xs"
          >
            <span className="truncate">{error}</span>
            {side === "remote" && onReconnectRemote && (
              <button
                type="button"
                onClick={onReconnectRemote}
                className="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-[11px] font-semibold shrink-0 cursor-pointer"
              >
                {t.files.reconnectFiles}
              </button>
            )}
          </div>
        )}
        {loading && entries.length === 0 ? (
          <div
            style={{ color: "var(--nt-text-3)" }}
            className="flex items-center justify-center h-32 text-xs gap-2"
          >
            <Loader2 className="w-4 h-4 animate-spin text-sky-400" />
            <span>{t.files.loadingDir}</span>
          </div>
        ) : visibleEntries.length === 0 && !error ? (
          <div
            style={{ color: "var(--nt-text-3)" }}
            className="flex items-center justify-center h-32 text-xs"
          >
            {t.files.emptyDir}
          </div>
        ) : (
          visibleEntries.map((entry) => {
            const isSelected = selectedPaths.has(entry.path);
            const isRenaming = renamingEntry?.path === entry.path;

            return (
              <div
                key={entry.path}
                draggable={!isRenaming}
                onDragStart={(e) => {
                  const pathsToDrag = isSelected
                    ? visibleEntries
                        .filter((it) => selectedPaths.has(it.path))
                        .map((it) => it.path)
                    : [entry.path];
                  e.dataTransfer.setData(
                    filePaneDragType,
                    JSON.stringify({ side, paths: pathsToDrag })
                  );
                }}
                onClick={(e) => onSelect(entry, e.metaKey || e.ctrlKey)}
                onDoubleClick={() => onDoubleClick(entry)}
                onContextMenu={(e) => {
                  if (!isSelected) onSelect(entry, false);
                  openPaneContextMenu(e, entry);
                }}
                style={{
                  backgroundColor: isSelected ? "var(--nt-sky-bg)" : "transparent",
                  color: "var(--nt-text-1)",
                  borderColor: "var(--nt-border-subtle)",
                }}
                className="group px-3 h-8 flex items-center text-xs cursor-pointer border-b hover:bg-[var(--nt-bg-subtle)] transition-colors"
              >
                <div className="flex-1 min-w-0 flex items-center gap-2 pr-2">
                  {getFileIcon(entry)}
                  {isRenaming ? (
                    <input
                      autoFocus
                      value={renameValue}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onBlur={() => void submitRename()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void submitRename();
                        if (e.key === "Escape") setRenamingEntry(null);
                      }}
                      style={{
                        backgroundColor: "var(--nt-bg-input)",
                        color: "var(--nt-text-1)",
                      }}
                      className="h-6 px-1.5 rounded border border-sky-400/60 text-xs focus:outline-none w-48"
                    />
                  ) : (
                    <span className="truncate font-medium">{entry.name}</span>
                  )}
                </div>

                <span
                  style={{ color: "var(--nt-text-2)" }}
                  className="w-20 text-right font-mono text-[11px] shrink-0"
                >
                  {entry.isDir ? "--" : formatBytes(entry.size)}
                </span>

                <span
                  style={{ color: "var(--nt-text-3)" }}
                  className="w-28 text-right font-mono text-[11px] hidden xl:block shrink-0"
                >
                  {entry.modified || "--"}
                </span>

                <span
                  style={{ color: "var(--nt-text-3)" }}
                  className="w-20 text-right font-mono text-[11px] hidden lg:block shrink-0"
                >
                  {entry.permissions || "--"}
                </span>

                <div className="w-16 flex items-center justify-end gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                  {!entry.isDir && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onTransferSelected([entry]);
                      }}
                      title={
                        side === "local"
                          ? t.files.uploadAction
                          : t.files.downloadAction
                      }
                      style={{ color: "var(--nt-text-2)" }}
                      className="p-1 rounded hover:bg-[var(--nt-sky-bg)] hover:!text-[var(--nt-sky-text)] cursor-pointer"
                    >
                      {side === "local" ? (
                        <ArrowUpRight className="w-3 h-3" />
                      ) : (
                        <ArrowDownLeft className="w-3 h-3" />
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setRenamingEntry(entry);
                      setRenameValue(entry.name);
                    }}
                    title={t.files.renameAction}
                    style={{ color: "var(--nt-text-2)" }}
                    className="p-1 rounded hover:bg-[var(--nt-bg-hover)] hover:!text-[var(--nt-text-1)] cursor-pointer"
                  >
                    <Pencil className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequestDelete([entry]);
                    }}
                    title={t.files.deleteAction}
                    style={{ color: "var(--nt-text-2)" }}
                    className="p-1 rounded hover:bg-rose-500/20 hover:!text-rose-500 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={ctxMenu.items}
          onClose={() => setCtxMenu(null)}
        />
      )}
    </div>
  );
};

export const FileBrowser: React.FC<FileBrowserProps> = ({ tab, compact = false, visible }) => {
  const t = useT();
  const { ensureFileConnection, reconnectFileConnection } = useWorkspaceStore();
  const enqueueTransfer = useTransferStore((state) => state.enqueueTransfer);

  const [showLocalPane, setShowLocalPane] = useState(!compact);
  const [transfersOpen, setTransfersOpen] = useState(false);
  const transferVisible = visible && tab.fileConnStatus === "connected";

  // Local pane state
  const [localHome, setLocalHome] = useState("");
  const [localDrives, setLocalDrives] = useState<string[]>([]);
  const [localPath, setLocalPath] = useState("");
  const [localEntries, setLocalEntries] = useState<FileEntry[]>([]);
  const [localLoading, setLocalLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localSelected, setLocalSelected] = useState<Set<string>>(new Set());
  const [localFilter, setLocalFilter] = useState("");
  const [localHidden, setLocalHidden] = useState(() => useClientPreferences.getState().preferences.showHiddenFiles);

  // Remote pane state
  const [remotePath, setRemotePath] = useState(tab.initialRemoteDir || "/");
  const [remoteEntries, setRemoteEntries] = useState<FileEntry[]>([]);
  const [remoteListedConnection, setRemoteListedConnection] = useState<string>();
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteSelected, setRemoteSelected] = useState<Set<string>>(new Set());
  const [remoteFilter, setRemoteFilter] = useState("");
  const [remoteHidden, setRemoteHidden] = useState(() => useClientPreferences.getState().preferences.showHiddenFiles);
  const [remoteEditor, setRemoteEditor] = useState<{ connId: string; file: FileEntry }>();

  // Collision, Delete & Chmod Modals
  const [pendingCollision, setPendingCollision] = useState<PendingCollision | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [chmodTarget, setChmodTarget] = useState<{ entry: FileEntry; mode: number } | null>(null);
  const [chmodSaving, setChmodSaving] = useState(false);
  const [externalDragOver, setExternalDragOver] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [trustingKey, setTrustingKey] = useState(false);
  const [trustError, setTrustError] = useState<string | null>(null);

  const localGenRef = useRef(0);
  const remoteGenRef = useRef(0);
  const localPathRef = useRef(localPath);
  const remotePathRef = useRef(remotePath);
  const hasCurrentRemoteListing = Boolean(tab.fileConnId && remoteListedConnection === tab.fileConnId);
  const displayedRemotePath = hasCurrentRemoteListing ? remotePath : tab.initialRemoteDir || "/";

  const loadLocal = useCallback(async (path: string, fallback?: string) => {
    const gen = ++localGenRef.current;
    setLocalLoading(true);
    setLocalError(null);
    try {
      let resolved = path;
      const items = await api.listLocalDir(path).catch((error) => {
        if (!fallback || gen !== localGenRef.current) throw error;
        resolved = fallback;
        return api.listLocalDir(fallback);
      });
      if (gen !== localGenRef.current) return;
      localPathRef.current = resolved;
      setLocalPath(resolved);
      setLocalEntries(items);
      setLocalSelected(new Set());
    } catch (err) {
      if (gen !== localGenRef.current) return;
      setLocalError(String(err));
    } finally {
      if (gen === localGenRef.current) {
        setLocalLoading(false);
      }
    }
  }, []);

  const loadRemote = useCallback(
    async (path: string) => {
      const connId = tab.fileConnId;
      const isCurrentConnection = () =>
        getFileSessionTab(useWorkspaceStore.getState(), tab.id)?.fileConnId === connId;
      if (!connId || !isCurrentConnection()) return;
      remotePathRef.current = path;
      const gen = ++remoteGenRef.current;
      setRemoteLoading(true);
      setRemoteError(null);
      try {
        const items = await api.listRemoteDir(connId, path);
        if (gen !== remoteGenRef.current || !isCurrentConnection()) return;
        setRemotePath(path);
        setRemoteEntries(items);
        setRemoteListedConnection(connId);
        setRemoteSelected(new Set());
        useWorkspaceStore.getState().setTabRemoteDirectory(tab.id, path);
      } catch (err) {
        if (gen !== remoteGenRef.current || !isCurrentConnection()) return;
        setRemoteError(String(err));
      } finally {
      if (gen === remoteGenRef.current && isCurrentConnection()) {
          setRemoteLoading(false);
        }
      }
    },
    [tab.id, tab.fileConnId]
  );

  useEffect(() => {
    setPendingCollision(null);
    setPendingDelete((pending) => pending?.side === "remote" ? null : pending);
  }, [tab.fileConnId]);

  useEffect(() => {
    setTrustError(null);
  }, [tab.fileConnError]);

  useEffect(() => {
    if (!transferVisible) setTransfersOpen(false);
  }, [transferVisible]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [home, drives] = await Promise.all([
          api.getLocalHomeDir(),
          api.listLocalDrives(),
        ]);
        if (!active) return;
        setLocalHome(home);
        setLocalDrives(drives);
        const folder = useClientPreferences.getState().preferences.localFolder;
        await loadLocal(folder || home, folder && folder !== home ? home : undefined);
      } catch (err) {
        if (active) setLocalError(String(err));
      }
    })();
    return () => { active = false; localGenRef.current++; };
  }, [loadLocal]);

  useEffect(() => {
    if (tab.fileConnId && tab.fileConnStatus === "connected") {
      const current = getFileSessionTab(useWorkspaceStore.getState(), tab.id);
      const target = current?.currentRemoteDir || tab.initialRemoteDir || "/";
      void loadRemote(target);
    }
  }, [tab.id, tab.fileConnId, tab.fileConnStatus, tab.initialRemoteDir, loadRemote]);

  const hasActiveDestination = (direction: "upload" | "download", dest: string) =>
    useTransferStore.getState().tasks.some((task) => {
      if (!isTransferActive(task.status) || task.direction !== direction) return false;
      if (direction === "upload") {
        return task.connId === tab.fileConnId && task.remotePath === dest;
      }
      return IS_WINDOWS ? task.localPath.toLowerCase() === dest.toLowerCase() : task.localPath === dest;
    });

  const destinationName = (direction: "upload" | "download", name: string) =>
    direction === "download" && IS_WINDOWS ? name.toLowerCase() : name;

  const makeUniqueName = (
    baseName: string,
    existing: FileEntry[],
    targetDir: string,
    direction: "upload" | "download"
  ): string => {
    const names = new Set(existing.map((entry) => destinationName(direction, entry.name)));
    const isTaken = (candidate: string) => {
      const fullPath =
        direction === "upload"
          ? joinPosix(targetDir, candidate)
          : joinLocalPath(targetDir, candidate);
      return names.has(destinationName(direction, candidate)) || hasActiveDestination(direction, fullPath);
    };
    if (!isTaken(baseName)) return baseName;
    const dot = baseName.lastIndexOf(".");
    const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
    const ext = dot > 0 ? baseName.slice(dot) : "";
    let counter = 1;
    while (isTaken(`${stem} (${counter})${ext}`)) {
      counter += 1;
    }
    return `${stem} (${counter})${ext}`;
  };

  const enqueueSingleTransfer = (
    direction: "upload" | "download",
    sourcePath: string,
    targetDir: string,
    fileName: string
  ) => {
    const connId = tab.fileConnId;
    const state = useWorkspaceStore.getState();
    const currentTab = getFileSessionTab(state, tab.id);
    if (!connId || currentTab?.fileConnId !== connId || currentTab.fileConnStatus !== "connected") return;
    const destFullPath =
      direction === "upload"
        ? joinPosix(targetDir, fileName)
        : joinLocalPath(targetDir, fileName);
    if (hasActiveDestination(direction, destFullPath)) return;

    const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
    if (getVisibleFileTabId(activeTab) === tab.id && useClientPreferences.getState().preferences.openTransferQueue) {
      setTransfersOpen(true);
    }
    void enqueueTransfer({
      connId,
      tabId: tab.id,
      direction,
      localPath: direction === "upload" ? sourcePath : destFullPath,
      remotePath: direction === "upload" ? destFullPath : sourcePath,
      onSettled: (outcome) => {
        if (outcome !== "completed") return;
        if (direction === "upload" && remotePathRef.current === targetDir) {
          void loadRemote(targetDir);
        } else if (direction === "download" && localPathRef.current === targetDir) {
          void loadLocal(targetDir);
        }
      },
    });
  };

  const processTransferQueue = async (
    direction: "upload" | "download",
    paths: string[],
    targetDir: string,
    batchPolicy?: "overwriteAll" | "skipAll"
  ) => {
    let destEntries = direction === "upload" ? remoteEntries : localEntries;
    if (direction === "download" && targetDir !== localPathRef.current) {
      destEntries = await api.listLocalDir(targetDir).catch(() => []);
    }
    const entriesByName = new Map(destEntries.map((entry) => [destinationName(direction, entry.name), entry]));

    for (let i = 0; i < paths.length; i += 1) {
      const src = paths[i];
      const fileName = direction === "upload" ? localFileName(src) : src.split("/").pop();
      if (!fileName || fileName === "." || fileName === "..") continue;
      if (direction === "download" && IS_WINDOWS && (
        /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(fileName) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(fileName)
      )) {
        setLocalError(t.files.invalidLocalFileName(fileName));
        continue;
      }
      const destFullPath =
        direction === "upload"
          ? joinPosix(targetDir, fileName)
          : joinLocalPath(targetDir, fileName);
      const isReserved = hasActiveDestination(direction, destFullPath);
      const existing = entriesByName.get(destinationName(direction, fileName));

      if (existing || isReserved) {
        const canOverwrite = Boolean(existing && !existing.isDir && !isReserved);
        if (batchPolicy === "overwriteAll" && canOverwrite) {
          enqueueSingleTransfer(direction, src, targetDir, fileName);
          continue;
        }
        if (batchPolicy === "skipAll") {
          continue;
        }
        setPendingCollision({
          direction,
          sourcePath: src,
          targetDir,
          fileName,
          canOverwrite,
          remainingPaths: paths.slice(i + 1),
        });
        return;
      }
      enqueueSingleTransfer(direction, src, targetDir, fileName);
    }
  };

  const MAX_RECURSIVE_FILES = 500;
  const MAX_RECURSIVE_DEPTH = 12;

  const isSafeChildName = (name: string): boolean => {
    return (
      Boolean(name) &&
      name !== "." &&
      name !== ".." &&
      !name.includes("/") &&
      !name.includes("\\") &&
      !name.includes("\0")
    );
  };

  const uploadDirectoryRecursive = async (
    localDir: string,
    remoteParent: string,
    budget: { remaining: number },
    depth = 0
  ) => {
    if (!tab.fileConnId || depth > MAX_RECURSIVE_DEPTH || budget.remaining <= 0) return;
    const dirName = localFileName(localDir);
    if (!isSafeChildName(dirName)) return;
    const remoteDir = joinPosix(remoteParent, dirName);
    await api.remoteMkdir(tab.fileConnId, remoteDir).catch(() => {});
    const children = await api.listLocalDir(localDir);
    for (const child of children) {
      if (budget.remaining <= 0 || !isSafeChildName(child.name)) continue;
      if (child.isDir) {
        const safeDir = await api.isLocalDir(child.path).catch(() => false);
        if (safeDir) {
          await uploadDirectoryRecursive(child.path, remoteDir, budget, depth + 1);
        }
      } else {
        budget.remaining -= 1;
        enqueueSingleTransfer("upload", child.path, remoteDir, child.name);
      }
    }
  };

  const downloadDirectoryRecursive = async (
    remoteDir: string,
    localParent: string,
    budget: { remaining: number },
    depth = 0
  ) => {
    if (!tab.fileConnId || depth > MAX_RECURSIVE_DEPTH || budget.remaining <= 0) return;
    const dirName = remoteDir.split("/").pop() || "";
    if (!isSafeChildName(dirName)) return;
    const localDir = joinLocalPath(localParent, dirName);
    await api.localMkdir(localDir).catch(() => {});
    const children = await api.listRemoteDir(tab.fileConnId, remoteDir);
    for (const child of children) {
      if (budget.remaining <= 0 || !isSafeChildName(child.name)) continue;
      if (child.isDir) {
        await downloadDirectoryRecursive(child.path, localDir, budget, depth + 1);
      } else {
        budget.remaining -= 1;
        enqueueSingleTransfer("download", child.path, localDir, child.name);
      }
    }
  };

  const handleUploadPaths = (localPaths: string[]) => {
    if (!hasCurrentRemoteListing || remoteLoading) return;
    void (async () => {
      const filesOnly: string[] = [];
      const budget = { remaining: MAX_RECURSIVE_FILES };
      let uploadedDir = false;
      for (const p of localPaths) {
        const isDir = await api.isLocalDir(p).catch(() => false);
        if (isDir) {
          uploadedDir = true;
          await uploadDirectoryRecursive(p, remotePathRef.current, budget);
        } else {
          filesOnly.push(p);
        }
      }
      if (filesOnly.length > 0) {
        processTransferQueue("upload", filesOnly, remotePathRef.current);
      } else if (uploadedDir) {
        await loadRemote(remotePathRef.current);
      }
    })();
  };

  const handleDownloadPaths = (remotePaths: string[], targetDirOverride?: string) => {
    const destDir = targetDirOverride || localPathRef.current;
    if (!hasCurrentRemoteListing || !destDir || (!targetDirOverride && localLoading)) return;
    const dirMap = new Map(remoteEntries.map((e) => [e.path, e.isDir]));
    void (async () => {
      const filesOnly: string[] = [];
      const budget = { remaining: MAX_RECURSIVE_FILES };
      let downloadedDir = false;
      for (const p of remotePaths) {
        if (dirMap.get(p)) {
          downloadedDir = true;
          await downloadDirectoryRecursive(p, destDir, budget);
        } else {
          filesOnly.push(p);
        }
      }
      if (filesOnly.length > 0) {
        processTransferQueue("download", filesOnly, destDir);
      } else if (downloadedDir && destDir === localPathRef.current) {
        await loadLocal(localPathRef.current);
      }
    })();
  };

  const handleDownloadWithPicker = (remotePaths: string[]) => {
    if (!hasCurrentRemoteListing || remotePaths.length === 0) return;
    void (async () => {
      try {
        const picked = await open({
          directory: true,
          multiple: false,
          defaultPath: localPathRef.current || undefined,
          title: t.files.colPerms === "权限" ? "选择下载保存位置" : "Choose Download Folder",
        });
        if (typeof picked === "string" && picked.trim()) {
          handleDownloadPaths(remotePaths, picked);
        }
      } catch {
        // Fallback to current local folder only if dialog fails unexpectedly
        if (localPathRef.current) handleDownloadPaths(remotePaths, localPathRef.current);
      }
    })();
  };

  const handleUploadPathsRef = useRef(handleUploadPaths);
  handleUploadPathsRef.current = handleUploadPaths;

  // Native OS external drag-and-drop (Finder / Windows Explorer -> Remote SFTP/FTP)
  useEffect(() => {
    if (!visible || tab.fileConnStatus !== "connected") return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onDragDropEvent((event) => {
        if (!active) return;
        if (event.payload.type === "over" || event.payload.type === "enter") {
          setExternalDragOver(true);
        } else if (event.payload.type === "leave") {
          setExternalDragOver(false);
        } else if (event.payload.type === "drop") {
          setExternalDragOver(false);
          if (event.payload.paths.length > 0) {
            handleUploadPathsRef.current(event.payload.paths);
          }
        }
      })
      .then((dispose) => {
        if (active) unlisten = dispose;
        else dispose();
      })
      .catch(() => {});
    return () => {
      active = false;
      setExternalDragOver(false);
      unlisten?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, tab.fileConnStatus, tab.fileConnId]);

  const parsePermissionsToOctal = (perms?: string): number => {
    if (!perms) return 0o644;
    if (/^[0-7]{3,4}$/.test(perms.trim())) {
      return parseInt(perms.trim(), 8) & 0o777;
    }
    const clean = perms.length >= 9 ? perms.slice(-9) : perms;
    if (clean.length === 9) {
      let mode = 0;
      const bits = [0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001];
      for (let i = 0; i < 9; i++) {
        if (clean[i] !== "-") mode |= bits[i];
      }
      return mode;
    }
    return 0o644;
  };

  const handleSaveChmod = async () => {
    if (!chmodTarget || !tab.fileConnId) return;
    setChmodSaving(true);
    try {
      await api.remoteChmod(tab.fileConnId, chmodTarget.entry.path, chmodTarget.mode);
      setChmodTarget(null);
      await loadRemote(remotePathRef.current);
    } catch (err) {
      setRemoteError(String(err));
    } finally {
      setChmodSaving(false);
    }
  };

  const handleResolveCollision = (action: "overwrite" | "overwriteAll" | "keepBoth" | "skipAll" | "cancel") => {
    if (!pendingCollision) return;
    const { direction, sourcePath, targetDir, fileName, canOverwrite, remainingPaths } =
      pendingCollision;
    setPendingCollision(null);

    if ((action === "overwrite" || action === "overwriteAll") && canOverwrite) {
      enqueueSingleTransfer(direction, sourcePath, targetDir, fileName);
    } else if (action === "keepBoth") {
      const destEntries = direction === "upload" ? remoteEntries : localEntries;
      const renamed = makeUniqueName(fileName, destEntries, targetDir, direction);
      enqueueSingleTransfer(direction, sourcePath, targetDir, renamed);
    }

    if (remainingPaths.length > 0) {
      const policy =
        action === "overwriteAll"
          ? "overwriteAll"
          : action === "skipAll"
            ? "skipAll"
            : undefined;
      void processTransferQueue(direction, remainingPaths, targetDir, policy);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    const { side, entries } = pendingDelete;
    try {
      if (side === "local") {
        for (const item of entries) {
          await api.localDelete(item.path, item.isDir);
        }
        await loadLocal(localPath);
      } else if (tab.fileConnId) {
        for (const item of entries) {
          await api.remoteDelete(tab.fileConnId, item.path, item.isDir);
        }
        await loadRemote(remotePath);
      }
    } catch (err) {
      if (side === "local") {
        await loadLocal(localPath);
        setLocalError(String(err));
      } else {
        await loadRemote(remotePath);
        setRemoteError(String(err));
      }
    } finally {
      setDeleting(false);
      setPendingDelete(null);
    }
  };

  const handlePickFilesToUpload = async () => {
    try {
      const selected = await open({
        multiple: true,
        directory: false,
        title: t.files.pickUploadTitle(tab.title, remotePath),
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      handleUploadPaths(paths);
    } catch (error) {
      setRemoteError(String(error));
    }
  };

  const handleTrustRemoteKey = async (challenge: HostKeyChallenge) => {
    if (trustingKey) return;
    setTrustingKey(true);
    setTrustError(null);
    try {
      await api.trustHostKey(challenge.hostPort, challenge.algorithm, challenge.fingerprint);
      await reconnectFileConnection(tab.id);
    } catch (error) {
      setTrustError(String(error));
    } finally {
      setTrustingKey(false);
    }
  };

  if (tab.fileConnStatus === "connecting" || tab.fileConnStatus === "idle") {
    return (
      <div
        style={{
          backgroundColor: "var(--nt-bg-pane)",
          color: "var(--nt-text-2)",
        }}
        className="w-full h-full flex flex-col items-center justify-center gap-3"
      >
        {tab.fileConnStatus === "connecting" && <Loader2 className="w-6 h-6 animate-spin text-sky-400" />}
        <p className="text-xs">
          {t.files.connectingRemote(tab.kind === "ssh" ? "SFTP" : "FTP/FTPS")}
        </p>
        {tab.fileConnStatus === "idle" && (
          <button
            type="button"
            onClick={() => void ensureFileConnection(tab.id)}
            className="px-3.5 py-1.5 rounded-xl border text-xs font-semibold cursor-pointer text-sky-400"
          >
            {t.files.retryConnect}
          </button>
        )}
      </div>
    );
  }

  if (tab.fileConnStatus === "error") {
    const challenge = parseHostKeyChallenge(tab.fileConnError);
    if (challenge) {
      return (
        <div
          style={{ backgroundColor: "var(--nt-bg-pane)" }}
          className="w-full h-full flex items-center justify-center p-6"
        >
          <div
            style={{
              backgroundColor: "var(--nt-bg-modal)",
              borderColor:
                challenge.status === "mismatch"
                  ? "rgba(244, 63, 94, 0.55)"
                  : "var(--nt-sky-border)",
            }}
            className="max-w-md w-full rounded-2xl p-5 border shadow-2xl space-y-4"
          >
            <div className="flex items-start gap-3">
              {challenge.status === "mismatch" ? (
                <ShieldAlert className="w-6 h-6 text-rose-500 shrink-0 mt-0.5" />
              ) : (
                <ShieldCheck className="w-6 h-6 text-sky-500 shrink-0 mt-0.5" />
              )}
              <div>
                <h3
                  style={{ color: "var(--nt-text-1)" }}
                  className="text-sm font-semibold"
                >
                  {challenge.status === "mismatch"
                    ? t.terminal.hostKeyMismatchTitle
                    : t.terminal.hostKeyUnknownTitle}
                </h3>
                <p
                  style={{ color: "var(--nt-text-2)" }}
                  className="text-xs mt-1 leading-relaxed"
                >
                  {challenge.status === "mismatch"
                    ? t.terminal.hostKeyMismatchDesc
                    : t.terminal.hostKeyUnknownDesc}
                </p>
              </div>
            </div>
            <div
              style={{
                backgroundColor: "var(--nt-bg-input)",
                borderColor: "var(--nt-border)",
              }}
              className="rounded-xl border p-3 space-y-1.5 text-[11px] font-mono"
            >
              <div className="flex justify-between gap-2">
                <span style={{ color: "var(--nt-text-3)" }}>
                  {t.terminal.hostKeyEndpoint}:
                </span>
                <span style={{ color: "var(--nt-text-1)" }}>{challenge.hostPort}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span style={{ color: "var(--nt-text-3)" }}>
                  {t.terminal.hostKeyFingerprint}:
                </span>
                <span style={{ color: "var(--nt-amber-text)" }} className="break-all">
                  {challenge.fingerprint}
                </span>
              </div>
            </div>
            {trustError && <p role="alert" className="text-xs text-[var(--nt-rose-text)]">{trustError}</p>}
            <div className="flex justify-end gap-2">
              {challenge.status === "unknown" && (
                <button
                  type="button"
                  onClick={() => void handleTrustRemoteKey(challenge)}
                  disabled={trustingKey}
                  className="h-8 px-4 rounded-xl bg-sky-500 hover:bg-sky-400 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  {t.terminal.trustAndConnect}
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        style={{ backgroundColor: "var(--nt-bg-pane)" }}
        className="w-full h-full flex flex-col items-center justify-center p-6 text-center gap-3"
      >
        <p
          style={{
            backgroundColor: "var(--nt-rose-bg)",
            borderColor: "var(--nt-rose-border)",
            color: "var(--nt-rose-text)",
          }}
          className="text-xs max-w-md border rounded-xl px-4 py-3"
        >
          {tab.fileConnError || t.files.connectErrorFallback}
        </p>
        <button
          type="button"
          onClick={() => void ensureFileConnection(tab.id)}
          style={{
            backgroundColor: "var(--nt-sky-bg)",
            borderColor: "var(--nt-sky-border)",
            color: "var(--nt-sky-text)",
          }}
          className="px-3.5 py-1.5 rounded-xl border text-xs font-semibold cursor-pointer"
        >
          {t.files.retryConnect}
        </button>
      </div>
    );
  }

  return (
    <div
      style={{ backgroundColor: "var(--nt-bg-pane)" }}
      className="relative w-full h-full flex flex-col overflow-hidden"
    >
      {compact && (
        <div
          style={{
            backgroundColor: "var(--nt-bg-pane-toolbar)",
            borderColor: "var(--nt-border-subtle)",
          }}
          className="h-7 px-2.5 flex items-center justify-between border-b shrink-0 select-none"
        >
          <span
            style={{ color: "var(--nt-text-3)" }}
            className="text-[11px] truncate"
          >
            {t.files.dragHint}
          </span>
          <button
            type="button"
            onClick={() => setShowLocalPane((v) => !v)}
            style={{ color: "var(--nt-text-2)" }}
            className="flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] hover:bg-[var(--nt-bg-hover)] shrink-0 cursor-pointer"
          >
            <Columns2 className="w-3 h-3" />
            <span>{showLocalPane ? t.files.remoteOnly : t.files.showLocal}</span>
          </button>
        </div>
      )}

      <div className="flex-1 min-h-0 flex overflow-hidden">
        {(!compact || showLocalPane) && (
          <>
            <FilePane
              side="local"
              title={t.files.localTitle}
              badge={t.files.localBadge}
              currentPath={localPath}
              localDrives={localDrives}
              entries={localEntries}
              loading={localLoading}
              error={localError}
              selectedPaths={localSelected}
              showHidden={localHidden}
              filter={localFilter}
              onToggleHidden={() => setLocalHidden((v) => !v)}
              onFilterChange={setLocalFilter}
              onNavigate={(p) => void loadLocal(p)}
              onGoHome={() => localHome && void loadLocal(localHome)}
              onRefresh={() => localPath && void loadLocal(localPath)}
              onSelect={(entry, multi) => {
                setLocalSelected((prev) => {
                  const next = new Set(multi ? prev : []);
                  if (next.has(entry.path) && multi) next.delete(entry.path);
                  else next.add(entry.path);
                  return next;
                });
              }}
              onDoubleClick={(entry) => {
                if (entry.isDir) {
                  void loadLocal(entry.path);
                } else {
                  handleUploadPaths([entry.path]);
                }
              }}
              onCreateFolder={async (name) => {
                try {
                  await api.localMkdir(joinLocalPath(localPath, name));
                  await loadLocal(localPath);
                } catch (err) {
                  setLocalError(String(err));
                }
              }}
              onRename={async (entry, newName) => {
                try {
                  await api.localRename(entry.path, joinLocalPath(localPath, newName));
                  await loadLocal(localPath);
                } catch (err) {
                  setLocalError(String(err));
                }
              }}
              onRequestDelete={(items) => setPendingDelete({ side: "local", entries: items })}
              onTransferSelected={(items) =>
                handleUploadPaths(items.map((i) => i.path))
              }
              onDropFromOtherPane={(remotePaths) => handleDownloadPaths(remotePaths)}
            />
            <div
              style={{ backgroundColor: "var(--nt-border)" }}
              className="w-px shrink-0"
            />
          </>
        )}

        <FilePane
          side="remote"
          title={tab.title}
          badge={tab.kind === "ssh" ? "SFTP" : "FTP/S"}
          currentPath={displayedRemotePath}
          entries={hasCurrentRemoteListing ? remoteEntries : []}
          loading={remoteLoading || (!hasCurrentRemoteListing && !remoteError)}
          error={remoteError}
          selectedPaths={remoteSelected}
          showHidden={remoteHidden}
          filter={remoteFilter}
          onToggleHidden={() => setRemoteHidden((v) => !v)}
          onFilterChange={setRemoteFilter}
          onNavigate={(p) => void loadRemote(p)}
          onGoHome={() => void loadRemote(tab.initialRemoteDir || "/")}
          onRefresh={() => void loadRemote(displayedRemotePath)}
          onReconnectRemote={() => void reconnectFileConnection(tab.id)}
          onSelect={(entry, multi) => {
            setRemoteSelected((prev) => {
              const next = new Set(multi ? prev : []);
              if (next.has(entry.path) && multi) next.delete(entry.path);
              else next.add(entry.path);
              return next;
            });
          }}
          onDoubleClick={(entry) => {
            if (entry.isDir) {
              void loadRemote(entry.path);
            } else {
              handleDownloadWithPicker([entry.path]);
            }
          }}
          onCreateFolder={async (name) => {
            if (!tab.fileConnId || !hasCurrentRemoteListing) return;
            try {
              await api.remoteMkdir(tab.fileConnId, joinPosix(remotePath, name));
              await loadRemote(remotePath);
            } catch (err) {
              setRemoteError(String(err));
            }
          }}
          onRename={async (entry, newName) => {
            if (!tab.fileConnId || !hasCurrentRemoteListing) return;
            try {
              await api.remoteRename(
                tab.fileConnId,
                entry.path,
                joinPosix(remotePath, newName)
              );
              await loadRemote(remotePath);
            } catch (err) {
              setRemoteError(String(err));
            }
          }}
          onEditText={tab.kind === "ssh" && hasCurrentRemoteListing ? (file) => {
            if (tab.fileConnId) setRemoteEditor({ connId: tab.fileConnId, file });
          } : undefined}
          onChmod={tab.kind === "ssh" && hasCurrentRemoteListing ? (entry) => {
            setChmodTarget({ entry, mode: parsePermissionsToOctal(entry.permissions) });
          } : undefined}
          onRequestDelete={(items) => setPendingDelete({ side: "remote", entries: items })}
          onTransferSelected={(items) =>
            handleDownloadWithPicker(items.map((i) => i.path))
          }
          onPickUploadFiles={() => void handlePickFilesToUpload()}
          transferControl={
            <TransferPopover tabId={tab.id} canUpload={hasCurrentRemoteListing && !remoteLoading}
              open={transferVisible && transfersOpen && !pendingCollision && !pendingDelete && !remoteEditor}
              onOpenChange={setTransfersOpen} onPickFiles={() => void handlePickFilesToUpload()} />
          }
          onDropFromOtherPane={(localPaths) => handleUploadPaths(localPaths)}
        />
      </div>

      {remoteEditor && (
        <Suspense fallback={null}>
          <RemoteTextEditor
            key={`${remoteEditor.connId}:${remoteEditor.file.path}`}
            visible={visible}
            connId={remoteEditor.connId}
            name={remoteEditor.file.name}
            path={remoteEditor.file.path}
            onClose={() => setRemoteEditor(undefined)}
            onSaved={() => {
              if (tab.fileConnId === remoteEditor.connId) void loadRemote(remotePathRef.current);
            }}
          />
        </Suspense>
      )}

      {/* Collision Confirmation Modal */}
      {pendingCollision && (
        <div
          style={{ backgroundColor: "var(--nt-backdrop)" }}
          className="absolute inset-0 z-40 flex items-center justify-center backdrop-blur-sm p-4"
        >
          <div
            style={{
              backgroundColor: "var(--nt-bg-modal)",
              borderColor: "var(--nt-border-strong)",
            }}
            className="max-w-sm w-full rounded-2xl border shadow-2xl p-5 space-y-4"
          >
            <h3
              style={{ color: "var(--nt-text-1)" }}
              className="text-sm font-semibold"
            >
              {t.files.collisionTitle}
            </h3>
            <p
              style={{ color: "var(--nt-text-2)" }}
              className="text-xs leading-relaxed"
            >
              {t.files.collisionDesc(pendingCollision.fileName)}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => handleResolveCollision("cancel")}
                style={{
                  backgroundColor: "var(--nt-bg-subtle)",
                  color: "var(--nt-text-2)",
                }}
                className="h-8 px-3 rounded-xl text-xs hover:bg-[var(--nt-bg-hover)] cursor-pointer"
              >
                {t.files.cancel}
              </button>
              {pendingCollision.remainingPaths.length > 0 && (
                <button
                  type="button"
                  onClick={() => handleResolveCollision("skipAll")}
                  style={{ color: "var(--nt-text-2)" }}
                  className="h-8 px-2.5 rounded-xl text-xs hover:bg-[var(--nt-bg-hover)] cursor-pointer"
                >
                  {t.files.colPerms === "权限" ? "全部跳过" : "Skip All"}
                </button>
              )}
              <button
                type="button"
                onClick={() => handleResolveCollision("keepBoth")}
                style={{
                  backgroundColor: "var(--nt-bg-subtle)",
                  color: "var(--nt-text-1)",
                  borderColor: "var(--nt-border)",
                }}
                className="h-8 px-3 rounded-xl border text-xs font-medium hover:bg-[var(--nt-bg-hover)] cursor-pointer"
              >
                {t.files.collisionKeepBoth}
              </button>
              {pendingCollision.canOverwrite && (
                <>
                  {pendingCollision.remainingPaths.length > 0 && (
                    <button
                      type="button"
                      onClick={() => handleResolveCollision("overwriteAll")}
                      className="h-8 px-3 rounded-xl border border-amber-500/40 bg-amber-500/15 hover:bg-amber-500/25 text-amber-400 text-xs font-semibold cursor-pointer"
                    >
                      {t.files.colPerms === "权限" ? "全部覆盖" : "Overwrite All"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleResolveCollision("overwrite")}
                    className="h-8 px-3.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-white text-xs font-semibold cursor-pointer"
                  >
                    {t.files.collisionOverwrite}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* External OS File Drag-Drop Overlay */}
      {externalDragOver && (
        <div className="pointer-events-none absolute inset-2 z-50 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-sky-400 bg-sky-500/15 backdrop-blur-xs">
          <Upload className="w-8 h-8 text-sky-400 mb-2" />
          <p className="text-sm font-semibold text-[var(--nt-text-1)]">
            {t.files.colPerms === "权限"
              ? `松开鼠标即可上传到 ${remotePath}`
              : `Drop files or folders to upload to ${remotePath}`}
          </p>
        </div>
      )}

      {/* SFTP Visual Permissions (chmod) Modal */}
      {chmodTarget && (
        <div
          style={{ backgroundColor: "var(--nt-backdrop)" }}
          className="absolute inset-0 z-40 flex items-center justify-center backdrop-blur-sm p-4"
        >
          <div
            style={{
              backgroundColor: "var(--nt-bg-modal)",
              borderColor: "var(--nt-border-strong)",
            }}
            className="max-w-sm w-full rounded-2xl border shadow-2xl p-5 space-y-4"
          >
            <div>
              <h3 className="text-sm font-semibold text-[var(--nt-text-1)]">
                {t.files.colPerms === "权限" ? "修改远端权限 (chmod)" : "Change Permissions (chmod)"}
              </h3>
              <p className="mt-1 truncate font-mono text-xs text-[var(--nt-text-3)]">
                {chmodTarget.entry.path}
              </p>
            </div>
            <div className="grid grid-cols-4 gap-2 text-xs text-[var(--nt-text-2)]">
              <div />
              <div className="text-center font-semibold">R (4)</div>
              <div className="text-center font-semibold">W (2)</div>
              <div className="text-center font-semibold">X (1)</div>
              {(
                [
                  { label: t.files.colPerms === "权限" ? "所有者" : "Owner", shift: 6 },
                  { label: t.files.colPerms === "权限" ? "所属组" : "Group", shift: 3 },
                  { label: t.files.colPerms === "权限" ? "其他人" : "Other", shift: 0 },
                ] as const
              ).map(({ label, shift }) => (
                <React.Fragment key={label}>
                  <div className="flex items-center font-medium">{label}</div>
                  {[4, 2, 1].map((bit) => {
                    const mask = bit << shift;
                    const checked = (chmodTarget.mode & mask) !== 0;
                    return (
                      <label key={bit} className="flex items-center justify-center cursor-pointer py-1">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            const nextMode = e.target.checked
                              ? chmodTarget.mode | mask
                              : chmodTarget.mode & ~mask;
                            setChmodTarget({ ...chmodTarget, mode: nextMode });
                          }}
                        />
                      </label>
                    );
                  })}
                </React.Fragment>
              ))}
            </div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-xs text-[var(--nt-text-2)]">Octal:</span>
              <input
                type="text"
                maxLength={3}
                value={chmodTarget.mode.toString(8).padStart(3, "0")}
                onChange={(e) => {
                  if (/^[0-7]{0,3}$/.test(e.target.value) && e.target.value.length === 3) {
                    setChmodTarget({ ...chmodTarget, mode: parseInt(e.target.value, 8) });
                  }
                }}
                className="w-20 h-8 px-2.5 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] font-mono text-xs text-center text-[var(--nt-text-1)]"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={chmodSaving}
                onClick={() => setChmodTarget(null)}
                className="h-8 px-3.5 rounded-xl bg-[var(--nt-bg-subtle)] text-xs text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] cursor-pointer"
              >
                {t.files.cancel}
              </button>
              <button
                type="button"
                disabled={chmodSaving}
                onClick={() => void handleSaveChmod()}
                className="h-8 px-4 rounded-xl bg-sky-500 hover:bg-sky-400 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
              >
                chmod {chmodTarget.mode.toString(8).padStart(3, "0")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Delete Confirmation Modal */}
      {pendingDelete && (
        <div
          style={{ backgroundColor: "var(--nt-backdrop)" }}
          className="absolute inset-0 z-40 flex items-center justify-center backdrop-blur-sm p-4"
        >
          <div
            style={{
              backgroundColor: "var(--nt-bg-modal)",
              borderColor: "rgba(244, 63, 94, 0.45)",
            }}
            className="max-w-md w-full rounded-2xl border shadow-2xl p-5 space-y-4"
          >
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-rose-500 shrink-0 mt-0.5" />
              <div>
                <h3
                  style={{ color: "var(--nt-text-1)" }}
                  className="text-sm font-semibold"
                >
                  {t.files.deleteModalTitle}
                </h3>
                <p
                  style={{ color: "var(--nt-text-2)" }}
                  className="text-xs mt-1 leading-relaxed"
                >
                  {t.files.deleteModalWarning}
                </p>
              </div>
            </div>
            <div
              style={{
                backgroundColor: "var(--nt-bg-input)",
                borderColor: "var(--nt-border)",
              }}
              className="rounded-xl border p-3 space-y-1.5 text-xs"
            >
              <div className="flex justify-between">
                <span style={{ color: "var(--nt-text-3)" }}>
                  {t.files.deleteTargetEndpoint}:
                </span>
                <span
                  style={{ color: "var(--nt-text-1)" }}
                  className="font-semibold"
                >
                  {pendingDelete.side === "local" ? t.files.localTitle : tab.title}
                </span>
              </div>
              <div
                style={{
                  color: "var(--nt-text-3)",
                  borderColor: "var(--nt-border-subtle)",
                }}
                className="pt-1 border-t"
              >
                {t.files.deleteTargetPaths}:
              </div>
              <div
                style={{ color: "var(--nt-rose-text)" }}
                className="max-h-24 overflow-y-auto space-y-1 font-mono text-[11px]"
              >
                {pendingDelete.entries.map((e) => (
                  <div key={e.path} className="truncate">
                    {e.isDir ? "[DIR] " : ""}
                    {e.path}
                  </div>
                ))}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setPendingDelete(null)}
                style={{
                  backgroundColor: "var(--nt-bg-subtle)",
                  color: "var(--nt-text-2)",
                }}
                className="h-8 px-3.5 rounded-xl text-xs hover:bg-[var(--nt-bg-hover)] cursor-pointer"
              >
                {t.files.cancel}
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="h-8 px-4 rounded-xl bg-rose-500 hover:bg-rose-400 text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
              >
                {t.files.confirmDeleteBtn}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
