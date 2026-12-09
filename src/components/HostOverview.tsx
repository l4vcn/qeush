import { useId, useMemo, useState } from "react";
import {
  ArrowDownToLine,
  CircleHelp,
  Folder,
  FolderOpen,
  GitBranch,
  LayoutGrid,
  List,
  Pencil,
  Plus,
  Server,
  SlidersHorizontal,
  Terminal,
} from "lucide-react";
import { useHostStore } from "../stores/hostStore";
import { hostEndpoint, hostFolderPaths, hostSearchTerms, jumpRoute, matchesHostSearch } from "../lib/hostDisplay";
import { useT } from "../stores/settingsStore";
import type { FolderEntry, HostEntry, WorkspaceViewMode } from "../types";

interface HostOverviewProps {
  onAddHost: () => void;
  onImportHosts: () => HostEntry[] | void | Promise<HostEntry[] | void>;
  onOpenGuide: () => void;
  onOpenWorkspaces: () => void;
  onConnectHost: (host: HostEntry, mode: WorkspaceViewMode) => void;
  onEditHost: (host: HostEntry) => void;
}

type HostView = "cards" | "list";

const HOST_VIEW_KEY = "hopslate_host_overview_view";
const CONTROL = "inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-sky-500 disabled:cursor-not-allowed disabled:opacity-50";
const MUTED_CONTROL = `${CONTROL} text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)]`;
const OUTLINE_CONTROL = `${MUTED_CONTROL} border border-[var(--nt-border)] bg-[var(--nt-bg-pane)]`;
const ICON_CONTROL = `${MUTED_CONTROL} aspect-square px-0`;
const PRIMARY_CONTROL = `${CONTROL} bg-[#14649b] text-white hover:bg-[#1974ad]`;

function groupHosts(
  hosts: HostEntry[],
  folders: FolderEntry[],
  ungrouped: string,
  protocol: "all" | "ssh" | "ftp",
  query: string,
  requireJump: boolean,
) {
  const groups = new Map<string, { id: string; label: string; hosts: HostEntry[] }>();
  const folderPaths = hostFolderPaths(folders);
  const searchTerms = hostSearchTerms(query);

  for (const host of hosts) {
    const route = jumpRoute(host);
    if (requireJump && !route) continue;
    if (protocol === "ssh" && host.protocol !== "ssh") continue;
    if (protocol === "ftp" && host.protocol === "ssh") continue;

    const folderPath = host.folderId ? folderPaths.get(host.folderId) : undefined;
    const storedGroup = host.group.trim();
    const namedGroup = Boolean(storedGroup && storedGroup !== "Default");
    const label = folderPath ?? (namedGroup ? storedGroup : ungrouped);
    if (!matchesHostSearch(host, label, searchTerms)) continue;

    const id = folderPath ? `folder-${host.folderId}` : namedGroup ? `group-${label}` : "ungrouped";
    const group = groups.get(id) ?? { id, label, hosts: [] };
    group.hosts.push(host);
    groups.set(id, group);
  }

  return [...groups.values()].sort((a, b) => Number(a.id === "ungrouped") - Number(b.id === "ungrouped") || a.label.localeCompare(b.label));
}

export function HostOverview({ onAddHost, onImportHosts, onOpenGuide, onOpenWorkspaces, onConnectHost, onEditHost }: HostOverviewProps) {
  const t = useT();
  const labels = t.hostOverview;
  const { hosts, folders, loading, searchQuery, selectedProtocolFilter, setSearchQuery, setProtocolFilter } = useHostStore();
  const [jumpOnly, setJumpOnly] = useState(false);
  const [view, setView] = useState<HostView>(() => {
    try {
      return localStorage.getItem(HOST_VIEW_KEY) === "cards" ? "cards" : "list";
    } catch {
      return "list";
    }
  });
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState<{ text: string; isError?: boolean }>();
  const titleId = useId();

  const hasJumpHosts = hosts.some((host) => Boolean(jumpRoute(host)));
  const filterByJump = jumpOnly && selectedProtocolFilter === "ssh";
  const groups = useMemo(
    () => groupHosts(hosts, folders, t.sidebar.ungroupedTitle, selectedProtocolFilter, searchQuery, filterByJump),
    [hosts, folders, t.sidebar.ungroupedTitle, selectedProtocolFilter, searchQuery, filterByJump],
  );
  const visibleCount = groups.reduce((total, group) => total + group.hosts.length, 0);
  const hasActiveFilter = Boolean(searchQuery.trim() || selectedProtocolFilter !== "all");

  function changeView(next: HostView) {
    setView(next);
    try {
      localStorage.setItem(HOST_VIEW_KEY, next);
    } catch {
      // Keep the selection active for this view when storage is unavailable.
    }
  }

  async function importHosts() {
    if (importing) return;
    setImportStatus(undefined);
    setImporting(true);
    try {
      const result = await onImportHosts();
      if (Array.isArray(result)) {
        setImportStatus({ text: result.length > 0 ? t.sidebar.importedCount(result.length) : t.sidebar.importedNone });
      }
    } catch (error) {
      setImportStatus({ text: labels.importFailed(String(error)), isError: true });
    } finally {
      setImporting(false);
    }
  }

  function resetFilters() {
    setSearchQuery("");
    setProtocolFilter("all");
    setJumpOnly(false);
  }

  function hostActions(host: HostEntry) {
    return (
      <div className="flex shrink-0 items-center gap-1">
        {host.protocol === "ssh" && (
          <button type="button" onClick={() => onConnectHost(host, "terminal")} className={MUTED_CONTROL}
            aria-label={`${labels.terminal}: ${host.label}`}>
            <Terminal size={14} aria-hidden="true" /> {labels.terminal}
          </button>
        )}
        <button type="button" onClick={() => onConnectHost(host, "files")} className={MUTED_CONTROL}
          aria-label={`${labels.files}: ${host.label}`}>
          <FolderOpen size={14} aria-hidden="true" /> {labels.files}
        </button>
        <button type="button" onClick={() => onEditHost(host)} className={ICON_CONTROL}
          aria-label={`${labels.edit}: ${host.label}`} title={labels.edit}>
          <Pencil size={13} aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <section className="asset-overview flex h-full min-w-0 flex-col bg-[var(--nt-bg-pane)]" aria-labelledby={titleId}>
      <header className="asset-overview-header shrink-0 border-b border-[var(--nt-border-subtle)] px-6 pb-3 pt-6 xl:px-8">
        <div className="mx-auto flex max-w-[1500px] flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-baseline gap-3">
            <h1 id={titleId} className="text-[26px] font-semibold tracking-[-0.035em] text-[var(--nt-text-1)]">{labels.title}</h1>
            {hosts.length > 0 && (
              <p className="truncate text-xs tabular-nums text-[var(--nt-text-3)]">
                {hasActiveFilter ? labels.showing(visibleCount, hosts.length) : labels.count(hosts.length)}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={PRIMARY_CONTROL} onClick={onAddHost}>
              <Plus size={15} aria-hidden="true" />{labels.newHost}
            </button>
          </div>
        </div>

        {hosts.length > 0 && (
          <div className="mx-auto mt-4 flex max-w-[1500px] flex-wrap items-center gap-x-3 gap-y-2">
            <div className="inline-flex items-center gap-1" role="group" aria-label={labels.filters}>
              {([
                { value: "all", label: labels.all }, { value: "ssh", label: "SSH" },
                { value: "ftp", label: "FTP / FTPS" },
              ] as const).map(({ value, label }) => {
                const active = selectedProtocolFilter === value;
                return (
                  <button key={value} type="button" aria-pressed={active} onClick={() => {
                    setJumpOnly(false);
                    setProtocolFilter(value);
                  }} className={`${CONTROL} ${active ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : "text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)]"}`}>
                    {label}
                  </button>
                );
              })}
            </div>
            <div className="ml-auto flex items-center gap-2">
              {hasJumpHosts && selectedProtocolFilter === "ssh" && <button type="button" aria-pressed={filterByJump}
                className={OUTLINE_CONTROL} onClick={() => setJumpOnly(!jumpOnly)} title={t.chrome.routedOnly}>
                <SlidersHorizontal size={13} aria-hidden="true" />{t.chrome.routedOnly}
              </button>}
              <div className="flex items-center rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-segmented)] p-0.5" role="group" aria-label={labels.display}>
                {([{ value: "list", label: labels.list, Icon: List }, { value: "cards", label: labels.cards, Icon: LayoutGrid }] as const).map(({ value, label, Icon }) => (
                  <button key={value} type="button" aria-pressed={view === value} aria-label={label} title={label} onClick={() => changeView(value)}
                    className={`grid size-6 place-items-center rounded transition-colors focus-visible:outline-2 focus-visible:outline-sky-500 ${view === value ? "bg-[var(--nt-bg-segmented-active)] text-[var(--nt-sky-text)]" : "text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)]"}`}>
                    <Icon size={14} aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
        {importStatus && (
          <p role={importStatus.isError ? "alert" : "status"} className={`mx-auto mt-3 max-w-[1500px] break-words text-xs ${importStatus.isError ? "text-[var(--nt-rose-text)]" : "text-[var(--nt-emerald-text)]"}`}>
            {importStatus.text}
          </p>
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 xl:px-8" aria-busy={loading && hosts.length === 0}>
        {loading && hosts.length === 0 ? (
          <p className="mx-auto max-w-[1500px] text-xs text-[var(--nt-text-3)]" role="status">{labels.loading}</p>
        ) : hosts.length === 0 ? (
          <div className="mx-auto grid min-h-full max-w-[1050px] place-items-center py-9">
            <div className="w-full max-w-[440px] rounded-xl border border-[var(--nt-border)] bg-[var(--nt-bg-card)] px-7 py-8">
              <div className="mb-4 grid size-10 place-items-center rounded-lg bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]"><Server size={20} aria-hidden="true" /></div>
              <h2 className="text-lg font-semibold text-[var(--nt-text-1)]">{labels.emptyTitle}</h2>
              <p className="mb-5 mt-1.5 text-sm leading-relaxed text-[var(--nt-text-3)]">{labels.emptyDescription}</p>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={PRIMARY_CONTROL} onClick={onOpenGuide}><CircleHelp size={15} aria-hidden="true" /> {labels.startGuide}</button>
                <button type="button" className={OUTLINE_CONTROL} onClick={() => void importHosts()} disabled={importing}>
                  <ArrowDownToLine size={14} aria-hidden="true" />{importing ? labels.importing : labels.import}
                </button>
                <button type="button" className={MUTED_CONTROL} onClick={onOpenWorkspaces}>{labels.workspaces}</button>
              </div>
            </div>
          </div>
        ) : groups.length === 0 ? (
          <div className="mx-auto max-w-[1500px] py-9 text-center">
            <p className="mb-3 text-sm text-[var(--nt-text-2)]">{labels.noMatches}</p>
            <button type="button" className={OUTLINE_CONTROL} onClick={resetFilters}>{labels.reset}</button>
          </div>
        ) : (
          <div className="mx-auto max-w-[1500px] space-y-6 pb-2">
            {groups.map((group) => (
              <section key={group.id} aria-label={group.label}>
                <div className="mb-2.5 flex items-center gap-2.5">
                  <Folder size={14} className="shrink-0 text-[var(--nt-text-3)]" aria-hidden="true" />
                  <h2 className="truncate text-[13px] font-semibold text-[var(--nt-text-1)]">{group.label}</h2>
                  <span className="text-xs tabular-nums text-[var(--nt-text-3)]">{group.hosts.length}</span>
                  <span className="h-px flex-1 bg-[var(--nt-border-subtle)]" aria-hidden="true" />
                </div>
                <ul className={view === "cards"
                  ? "grid grid-cols-[repeat(auto-fill,minmax(min(100%,260px),1fr))] gap-2.5"
                  : "divide-y divide-[var(--nt-border-subtle)] rounded-xl border border-[var(--nt-border-subtle)] bg-[var(--nt-bg-card)]"}>
                  {group.hosts.map((host) => {
                    const endpoint = hostEndpoint(host);
                    const route = jumpRoute(host);
                    return (
                      <li key={host.id} className={view === "cards"
                        ? "flex min-w-0 flex-col rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-card)] transition-colors hover:border-[var(--nt-border-strong)]"
                        : "flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2.5 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-[var(--nt-bg-card-hover)]"}>
                        <div className={`flex min-w-0 flex-1 gap-2.5 ${view === "cards" ? "px-3.5 pb-2.5 pt-3.5" : "items-center"}`}>
                          <span className="relative grid size-8 shrink-0 place-items-center rounded-md bg-[var(--nt-bg-subtle)] text-[var(--nt-text-3)]">
                            {host.protocol === "ssh" ? <Terminal size={15} aria-hidden="true" /> : <FolderOpen size={15} aria-hidden="true" />}
                            <span aria-hidden="true" className="absolute -bottom-0.5 -right-0.5 size-1.5 rounded-full" style={{ backgroundColor: host.colorTag }} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                              <h3 title={host.label} className="truncate text-sm font-semibold text-[var(--nt-text-1)]">{host.label}</h3>
                              <span className="text-[10px] font-medium uppercase text-[var(--nt-text-3)]">{host.protocol}</span>
                            </div>
                            <p title={endpoint} className="mt-0.5 truncate font-mono text-[11px] text-[var(--nt-text-2)]">{endpoint}</p>
                            {route && (
                              <p title={route} className="mt-1.5 flex items-center gap-1.5 text-[11px] text-[var(--nt-sky-text)]">
                                <GitBranch size={12} className="shrink-0" aria-hidden="true" />
                                <span className="min-w-0 truncate">{labels.viaRoute(route)}</span>
                              </p>
                            )}
                          </div>
                        </div>
                        <div className={view === "cards" ? "flex justify-end border-t border-[var(--nt-border-subtle)] px-2 py-0.5" : "ml-auto"}>
                          {hostActions(host)}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
