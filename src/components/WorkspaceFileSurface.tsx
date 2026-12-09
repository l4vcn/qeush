import { FolderOpen } from "lucide-react";
import type { MouseEvent } from "react";
import { useHostStore } from "../stores/hostStore";
import { useT } from "../stores/settingsStore";
import { getVisibleFileTabId, useWorkspaceStore } from "../stores/workspaceStore";
import type { WorkspaceTab } from "../types";
import { FileBrowser } from "./FileBrowser";

export function WorkspaceFileSurface({ activeTab, onResize }: {
  activeTab?: WorkspaceTab;
  onResize: (event: MouseEvent<HTMLDivElement>) => void;
}) {
  const t = useT();
  const hosts = useHostStore((state) => state.hosts);
  const { tabs, dockedFileTabs, sftpSplitRatio, setSftpSplitRatio, setActiveFileTab } = useWorkspaceStore();
  const fileTabId = getVisibleFileTabId(activeTab);
  const grouped = dockedFileTabs.filter((tab) => tab.ownerTabId === activeTab?.id);
  const compact = activeTab?.viewMode === "split";
  const showPicker = !!fileTabId && grouped.length > 0;
  const splitPosition = `${sftpSplitRatio * 100}%`;
  const panelLeft = compact ? `calc(${splitPosition} + 4px)` : 0;

  const fileHosts = activeTab && showPicker ? [activeTab, ...grouped].map((tab) => ({
    id: tab.id,
    name: hosts.find((host) => host.id === tab.hostId)?.label ?? tab.title,
  })) : [];

  return (
    <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {compact && <div role="separator" aria-label={t.tabDocking.resizeFiles} tabIndex={0}
        aria-orientation="vertical" aria-valuemin={28} aria-valuemax={75} aria-valuenow={Math.round(sftpSplitRatio * 100)}
        onMouseDown={onResize} onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          setSftpSplitRatio(sftpSplitRatio + (event.key === "ArrowLeft" ? -0.05 : 0.05));
        }}
        style={{ left: splitPosition }}
        className="pointer-events-auto absolute inset-y-0 w-1 cursor-col-resize bg-[var(--nt-border)] transition-colors hover:!bg-sky-400/75 focus-visible:!bg-sky-400/75" />}

      {activeTab && showPicker && (
        <label className="pointer-events-auto absolute right-0 top-0 flex h-8 min-w-0 items-center gap-2 border-b border-[var(--nt-border-subtle)] bg-[var(--nt-bg-pane-toolbar)] px-2.5 text-xs text-[var(--nt-text-2)]"
          style={{ left: panelLeft }}>
          <FolderOpen size={14} className="shrink-0 text-[var(--nt-sky-text)]" aria-hidden="true" />
          <span>SFTP</span>
          <select aria-label={t.tabDocking.fileHosts} value={fileTabId}
            onChange={(event) => setActiveFileTab(activeTab.id, event.currentTarget.value)}
            className="h-6 min-w-0 max-w-full cursor-pointer truncate rounded border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-1.5 text-[var(--nt-text-1)]">
            {fileHosts.map(({ id, name }, index) => {
              const prior = fileHosts.slice(0, index).filter((entry) => entry.name === name).length;
              return <option key={id} value={id}>{prior > 0 ? `${name} (${prior + 1})` : name}</option>;
            })}
          </select>
        </label>
      )}

      {/* Direct siblings keyed by file session keep their state as workspaces merge. */}
      {[...tabs, ...dockedFileTabs].map((tab) => {
        const visible = tab.id === fileTabId;
        const docked = "ownerTabId" in tab;
        if (tab.kind === "local" || !(visible || tab.fileConnStatus !== "idle" || (!docked && tab.viewMode !== "terminal"))) return null;
        const owner = docked ? tabs.find((item) => item.id === tab.ownerTabId) : tab;
        return (
          <div key={tab.id} data-file-session={tab.id} aria-hidden={!visible}
            {...(!visible ? { inert: "" as unknown as boolean } : {})}
            className={`absolute bottom-0 right-0 overflow-hidden ${visible ? "pointer-events-auto" : "invisible"}`}
            style={{ left: panelLeft, top: showPicker ? "2rem" : 0 }}>
            <FileBrowser tab={tab} compact={owner?.viewMode === "split"} visible={visible} />
          </div>
        );
      })}
    </div>
  );
}
