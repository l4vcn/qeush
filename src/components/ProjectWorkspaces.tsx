import { ArrowDownToLine, ArrowRight, ArrowUpFromLine, Check, FolderOpen, Layers3, Plus, Save, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { api } from "../lib/ipc";
import {
  MAX_WORKSPACE_PANES, captureWorkspace, createWorkspace, describeWorkspaceHost, loadWorkspaceLibrary,
  parseProjectWorkspace, saveWorkspaceLibrary, workspaceBindings, workspaceProfiles,
  type ProjectWorkspace, type SavedWorkspace, type WorkspaceHostRef,
} from "../lib/projectWorkspace";
import { useHostStore } from "../stores/hostStore";
import { useT } from "../stores/settingsStore";
import { getFileSessionTab, getSelectedFileTabId, useWorkspaceStore } from "../stores/workspaceStore";

const BUTTON = "inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold cursor-pointer disabled:cursor-default disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-sky-500";
const SECONDARY = `${BUTTON} border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] text-[var(--nt-text-1)] hover:bg-[var(--nt-bg-hover)]`;
const PRIMARY = `${BUTTON} bg-sky-600 text-white hover:bg-sky-500`;
const FIELD = "w-full rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-3 py-2 text-sm text-[var(--nt-text-1)] focus:outline-none focus:border-sky-500";

type Draft =
  | { kind: "new"; name: string; remoteDir: string; hostIds: string[] }
  | { kind: "capture"; name: string; workspace: ProjectWorkspace; replaceId?: string };

interface ProjectWorkspacesProps {
  visible: boolean;
  onClose: () => void;
  onAddProfile: (profile: WorkspaceHostRef) => void;
}

export function ProjectWorkspaces({ visible, onClose, onAddProfile }: ProjectWorkspacesProps) {
  const t = useT().projectWorkspace;
  const hosts = useHostStore((state) => state.hosts);
  const tab = useWorkspaceStore((state) => state.tabs.find((entry) => entry.id === state.activeTabId));
  const openProjectWorkspace = useWorkspaceStore((state) => state.openProjectWorkspace);
  const [library, setLibrary] = useState<{ entries: SavedWorkspace[]; loadError?: string }>(() => {
    try {
      return { entries: loadWorkspaceLibrary() };
    } catch (error) {
      return { entries: [], loadError: String(error) };
    }
  });
  const [selectedId, setSelectedId] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState<"import" | "export">();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const selected = library.entries.find((entry) => entry.id === selectedId) ?? library.entries[0];
  const bindings = selected ? workspaceBindings(selected.workspace, hosts) : [];
  const missing = bindings.some(({ host }) => !host);
  const sshHosts = hosts.filter((host) => host.protocol === "ssh");

  useEffect(() => {
    if (!visible) return;
    const previous = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [visible]);

  const editing = draft !== undefined;
  useEffect(() => {
    if (editing && visible) nameRef.current?.focus();
  }, [editing, visible]);

  function handleKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && !busy) {
      event.stopPropagation();
      onClose();
    }
    if (event.key !== "Tab") return;
    const focusable = panelRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)");
    if (!focusable?.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function clearMessages() {
    setError(undefined);
    setNotice(undefined);
    setConfirmRemove(false);
  }

  function persist(entries: SavedWorkspace[]) {
    saveWorkspaceLibrary(entries);
    setLibrary({ entries });
  }

  function save(workspace: ProjectWorkspace, replaceId?: string) {
    const id = replaceId ?? crypto.randomUUID();
    const updated: SavedWorkspace = { id, workspace };
    const next = replaceId
      ? library.entries.map((entry) => entry.id === id ? updated : entry)
      : [updated, ...library.entries];
    persist(next);
    setSelectedId(id);
    setDraft(undefined);
  }

  function startCapture() {
    if (!tab) return;
    clearMessages();
    try {
      const name = tab.title.slice(0, 80);
      const fileTab = getFileSessionTab(useWorkspaceStore.getState(), getSelectedFileTabId(tab));
      const workspace = captureWorkspace(name, tab, hosts, fileTab);
      const existing = library.entries.find((entry) => entry.id === tab.projectWorkspaceId);
      setDraft({ kind: "capture", name, workspace, replaceId: existing?.id });
    } catch {
      setError(t.invalidCapture);
    }
  }

  function saveDraft() {
    if (!draft || busy) return;
    clearMessages();
    try {
      if (draft.kind === "new") {
        const chosen = draft.hostIds.map((id) => sshHosts.find((host) => host.id === id))
          .filter((host) => host !== undefined);
        save(createWorkspace(draft.name.trim(), chosen, draft.remoteDir.trim() || undefined, hosts));
      } else {
        const workspace = parseProjectWorkspace(JSON.stringify({ ...draft.workspace, name: draft.name.trim() }));
        save(workspace, draft.replaceId);
      }
    } catch (cause) {
      setError(String(cause));
    }
  }

  async function importFile() {
    clearMessages();
    setBusy("import");
    try {
      const json = await api.pickWorkspaceFile();
      if (json === null) return;
      const workspace = parseProjectWorkspace(json);
      const same = library.entries.find((entry) => JSON.stringify(entry.workspace) === JSON.stringify(workspace));
      if (same) {
        setSelectedId(same.id);
        setDraft(undefined);
      } else {
        save(workspace);
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(undefined);
    }
  }

  async function exportFile(entry: SavedWorkspace) {
    clearMessages();
    setBusy("export");
    try {
      if (await api.saveWorkspaceFile(entry.workspace.name, `${JSON.stringify(entry.workspace, null, 2)}\n`)) setNotice(t.exported);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(undefined);
    }
  }

  function remove(entry: SavedWorkspace) {
    clearMessages();
    try {
      persist(library.entries.filter((item) => item.id !== entry.id));
      setSelectedId(undefined);
    } catch (cause) {
      setError(String(cause));
    }
  }

  if (!visible) return null;

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--nt-backdrop)] p-5 backdrop-blur-sm">
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby="project-workspaces-title" onKeyDown={handleKeys}
        className="flex max-h-[88vh] w-full max-w-[880px] flex-col overflow-hidden rounded-2xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] shadow-2xl">
        <header className="flex items-center justify-between gap-5 border-b border-[var(--nt-border-subtle)] px-5 py-4">
          <div className="flex items-center gap-3">
            <span className="grid size-9 place-items-center rounded-xl bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]"><Layers3 size={17} /></span>
            <h2 id="project-workspaces-title" className="text-sm font-semibold text-[var(--nt-text-1)]">{t.title}</h2>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button type="button" className={SECONDARY} disabled={Boolean(busy || library.loadError)} onClick={() => void importFile()}>
              <ArrowUpFromLine size={14} /> {busy === "import" ? t.importing : t.import}
            </button>
            <button type="button" className={SECONDARY} title={tab?.kind === "ssh" && tab.hostId ? t.capture : t.captureHint}
              disabled={Boolean(busy || library.loadError || tab?.kind !== "ssh" || !tab.hostId)} onClick={startCapture}>
              <Save size={14} /> {t.capture}
            </button>
            <button type="button" className={PRIMARY} disabled={Boolean(busy || library.loadError)} onClick={() => {
              clearMessages(); setDraft({ kind: "new", name: "", remoteDir: "", hostIds: [] });
            }}><Plus size={14} /> {t.new}</button>
            <button ref={closeRef} type="button" title={t.close} aria-label={t.close} onClick={onClose} disabled={Boolean(busy)}
              className={`${BUTTON} px-2 text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)]`}><X size={17} /></button>
          </div>
        </header>

        {(error || library.loadError || notice) && (
          <p role={error || library.loadError ? "alert" : "status"} className={`px-5 py-2 text-xs ${error || library.loadError ? "text-[var(--nt-rose-text)]" : "text-[var(--nt-emerald-text)]"}`}>
            {error ?? (library.loadError ? `${t.libraryError} ${library.loadError}` : notice)}
          </p>
        )}

        <div className="grid min-h-[330px] grid-cols-[minmax(190px,0.65fr)_minmax(0,1.35fr)] overflow-hidden">
          <aside className="overflow-y-auto border-r border-[var(--nt-border-subtle)] bg-[var(--nt-bg-subtle)] p-3">
            {library.entries.length === 0 && <p className="px-2 py-4 text-xs text-[var(--nt-text-3)]">{t.empty}</p>}
            {library.entries.map((entry) => (
              <button key={entry.id} type="button" aria-pressed={entry.id === selected?.id && !draft} disabled={Boolean(busy)}
                onClick={() => { clearMessages(); setDraft(undefined); setSelectedId(entry.id); }}
                className={`mb-1 flex w-full items-start gap-2 rounded-xl px-3 py-2.5 text-left hover:bg-[var(--nt-bg-hover)] ${entry.id === selected?.id && !draft ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : "text-[var(--nt-text-2)]"}`}>
                <FolderOpen size={16} className="mt-0.5 shrink-0" />
                <span className="min-w-0"><span className="block truncate text-sm font-semibold">{entry.workspace.name}</span>
                  <span className="text-[11px] opacity-80">{t.hostsCount(workspaceProfiles(entry.workspace).length)}</span>
                </span>
              </button>
            ))}
          </aside>

          {draft ? (
            <form className="overflow-y-auto p-5" onSubmit={(event) => { event.preventDefault(); saveDraft(); }}>
              <label className="block space-y-1.5 text-xs text-[var(--nt-text-2)]">
                <span>{t.name}</span>
                <input ref={nameRef} className={FIELD} placeholder={t.namePlaceholder} maxLength={80} required
                  value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
              </label>
              {draft.kind === "new" && (
                <>
                  <h3 className="mb-1 mt-4 text-xs font-semibold text-[var(--nt-text-1)]">{t.selectHosts}</h3>
                  <p className="mb-2 text-[11px] text-[var(--nt-text-3)]">{sshHosts.length ? `${t.firstHost} ${t.maxHosts(MAX_WORKSPACE_PANES)}` : t.noHosts}</p>
                  <div className="max-h-44 overflow-y-auto rounded-xl border border-[var(--nt-border)]">
                    {sshHosts.map((host) => {
                      const order = draft.hostIds.indexOf(host.id);
                      return (
                        <label key={host.id} className="flex cursor-pointer items-center gap-2 border-b border-[var(--nt-border-subtle)] px-3 py-2 last:border-0 hover:bg-[var(--nt-bg-hover)]">
                          <input type="checkbox" checked={order >= 0} disabled={order < 0 && draft.hostIds.length >= MAX_WORKSPACE_PANES}
                            onChange={() => setDraft({ ...draft, hostIds: order >= 0 ? draft.hostIds.filter((id) => id !== host.id) : [...draft.hostIds, host.id] })} />
                          <span className="min-w-0 flex-1 truncate text-xs text-[var(--nt-text-1)]">{host.label}</span>
                          {order === 0 && <span className="shrink-0 text-[10px] text-[var(--nt-sky-text)]">{t.fileHost}</span>}
                          <span className="min-w-0 truncate font-mono text-[11px] text-[var(--nt-text-3)]" title={host.host}>{host.host}</span>
                        </label>
                      );
                    })}
                  </div>
                  <label className="mt-4 block space-y-1.5 text-xs text-[var(--nt-text-2)]">
                    <span>{t.remoteDir}</span>
                    <input className={`${FIELD} font-mono`} placeholder="/var/log" maxLength={4096}
                      value={draft.remoteDir} onChange={(event) => setDraft({ ...draft, remoteDir: event.target.value })} />
                    <span className="text-[11px] text-[var(--nt-text-3)]">{t.remoteDirHint}</span>
                  </label>
                </>
              )}
              <div className="mt-5 flex justify-end gap-2">
                <button type="button" className={SECONDARY} onClick={() => { clearMessages(); setDraft(undefined); }}>{t.cancel}</button>
                <button type="submit" className={PRIMARY} disabled={Boolean(busy || !draft.name.trim() || (draft.kind === "new" && !draft.hostIds.length))}>{t.save}</button>
              </div>
            </form>
          ) : selected ? (
            <section className="overflow-y-auto p-5">
              <h3 className="text-lg font-semibold text-[var(--nt-text-1)]">{selected.workspace.name}</h3>
              <p className="mt-1 break-all text-xs text-[var(--nt-text-3)]">
                {t.mode[selected.workspace.viewMode]}{selected.workspace.remoteDir && <> · <span className="font-mono">{selected.workspace.remoteDir}</span></>}
              </p>
              <div className="mt-4 space-y-2">
                {bindings.map(({ profile, host, jumpAlias, aliasConflict, alias }, index) => {
                  const jumps = profile.proxyJump && profile.proxyJump.toLowerCase() !== "none" ? profile.proxyJump.split(",").map((hop) => hop.trim()) : [];
                  return (
                    <div key={`${profile.label}-${index}`} className="rounded-xl border border-[var(--nt-border)] p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="min-w-0 truncate text-xs font-semibold text-[var(--nt-text-1)]">
                          {profile.label}{jumpAlias && <span className="ml-1.5 text-[10px] font-normal text-[var(--nt-text-3)]">{t.jumpHost}</span>}
                        </span>
                        {aliasConflict ? <span className="text-right text-[11px] text-[var(--nt-rose-text)]">{t.aliasConflict(alias ?? profile.label)}</span>
                          : host ? <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--nt-emerald-text)]"><Check size={13} />{t.ready}</span>
                          : <button type="button" className={SECONDARY} disabled={Boolean(busy)} onClick={() => onAddProfile(profile)}>{t.addProfile}</button>}
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--nt-text-2)]">
                        <span className="rounded-md bg-[var(--nt-bg-subtle)] px-1.5 py-0.5">{t.fromLocal}</span>
                        {[...jumps, describeWorkspaceHost(profile)].map((step, stepIndex) => (
                          <span key={`${step}-${stepIndex}`} className="inline-flex min-w-0 items-center gap-1.5">
                            <ArrowRight size={12} className="shrink-0 text-[var(--nt-text-3)]" />
                            <span className="break-all rounded-md bg-[var(--nt-bg-subtle)] px-1.5 py-0.5 font-mono">{step}</span>
                          </span>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="mt-4 text-[11px] text-[var(--nt-text-3)]">{t.credentials}</p>
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
                {confirmRemove ? (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--nt-text-2)]">
                    {t.confirmRemove}
                    <button type="button" className={SECONDARY} onClick={() => remove(selected)}>{t.remove}</button>
                    <button type="button" className={SECONDARY} onClick={() => setConfirmRemove(false)}>{t.cancel}</button>
                  </div>
                ) : (
                  <button type="button" className={SECONDARY} aria-label={t.remove} title={t.remove} disabled={Boolean(busy)}
                    onClick={() => setConfirmRemove(true)}><Trash2 size={14} /></button>
                )}
                <div className="ml-auto flex flex-wrap gap-2">
                  <button type="button" className={SECONDARY} disabled={Boolean(busy)} onClick={() => void exportFile(selected)}><ArrowDownToLine size={14} /> {busy === "export" ? t.exporting : t.export}</button>
                  <button type="button" className={PRIMARY} disabled={Boolean(busy || missing)} title={missing ? t.missing : t.open}
                    onClick={() => {
                      try { openProjectWorkspace(selected, hosts); onClose(); }
                      catch (cause) { setError(String(cause)); }
                    }}><FolderOpen size={14} /> {t.open}</button>
                </div>
              </div>
            </section>
          ) : (
            <div className="grid place-content-center px-7 py-10 text-center text-xs text-[var(--nt-text-3)]">
              <Layers3 size={28} className="mx-auto mb-3 opacity-60" />
              <p>{t.emptyHint}</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
