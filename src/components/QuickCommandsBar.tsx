import { Code2, PenLine, Plus, Settings2, Trash2, X } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import {
  loadQuickCommands,
  mentionsRemoveCommand,
  QUICK_COMMAND_LENGTH_LIMIT,
  QUICK_COMMAND_NAME_LIMIT,
  QUICK_COMMANDS_LIMIT,
  saveQuickCommands,
  sendQuickCommand,
  validQuickCommand,
  type QuickCommand,
  type QuickCommandTarget,
} from "../lib/quickCommands";
import { api } from "../lib/ipc";
import { useT } from "../stores/settingsStore";
import {
  getActiveTerminalPane,
  resolveBroadcastTargetPanes,
  useWorkspaceStore,
} from "../stores/workspaceStore";

const button = "rounded-md border border-[var(--nt-border)] px-2.5 py-1.5 text-xs hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500 disabled:cursor-not-allowed disabled:opacity-45";
const field = "w-full rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 py-1.5 text-sm focus:outline-2 focus:outline-sky-500";

export function QuickCommandsBar() {
  const t = useT().quickCommands;
  const tab = useWorkspaceStore((state) => state.tabs.find((item) => item.id === state.activeTabId));
  const broadcastEnabled = useWorkspaceStore((state) => state.broadcastEnabled);
  const pane = getActiveTerminalPane(tab);
  const [commands, setCommands] = useState(loadQuickCommands);
  const [managing, setManaging] = useState(false);
  const [draft, setDraft] = useState({ id: "", name: "", command: "" });
  const [review, setReview] = useState<{ item: QuickCommand; target: QuickCommandTarget } | null>(null);
  const [removalReviewed, setRemovalReviewed] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  if (!pane) return null;

  const canAdd = commands.length < QUICK_COMMANDS_LIMIT;
  const reviewIsCurrent = review?.target.paneId === pane.paneId && review.target.sessionId === pane.sessionId;
  const reviewMentionsRemoval = !!review && mentionsRemoveCommand(review.item.command);

  const persist = (next: QuickCommand[]) => {
    try {
      saveQuickCommands(next);
      setCommands(next);
      setStatus(null);
      return true;
    } catch {
      setStatus({ text: t.saveFailed, error: true });
      return false;
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!validQuickCommand(draft.name, draft.command)) {
      setStatus({ text: t.invalid, error: true });
      return;
    }
    if (!draft.id && !canAdd) return;
    const item = { id: draft.id || crypto.randomUUID(), name: draft.name.trim(), command: draft.command };
    const next = draft.id ? commands.map((command) => command.id === draft.id ? item : command) : [...commands, item];
    if (persist(next)) setDraft({ id: "", name: "", command: "" });
  };

  const toggleManage = () => {
    setReview(null);
    setStatus(null);
    setManaging(!managing);
  };

  const choose = (item: QuickCommand, insertOnly = false) => {
    if (!pane.sessionId || busyRef.current) return;
    setManaging(false);
    setStatus(null);
    setRemovalReviewed(false);
    const target: QuickCommandTarget = {
      paneId: pane.paneId,
      sessionId: pane.sessionId,
      title: pane.title,
      subtitle: pane.subtitle,
    };

    // Dangerous commands ALWAYS open the safety review panel; safe commands execute directly in 1 click!
    if (mentionsRemoveCommand(item.command)) {
      setReview(review?.item.id === item.id && reviewIsCurrent ? null : { item, target });
      return;
    }

    setReview(null);
    void dispatchDirect(target, item, !insertOnly);
  };

  const dispatchDirect = async (target: QuickCommandTarget, item: QuickCommand, run: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setStatus(null);
    try {
      const ws = useWorkspaceStore.getState();
      if (run && ws.broadcastEnabled) {
        const targets = resolveBroadcastTargetPanes(ws);
        const sids = Array.from(
          new Set(targets.map((p) => p.sessionId).filter((id): id is string => Boolean(id)))
        );
        if (sids.length > 0) {
          await api.broadcastWriteSessions(sids, new TextEncoder().encode(`${item.command}\r`));
          setStatus({ text: `${t.sent} (${sids.length})` });
          return;
        }
      }
      const sent = await sendQuickCommand(target, item, run, ws.broadcastEnabled);
      if (sent) {
        setStatus({ text: run ? t.sent : t.inserted });
      } else {
        setStatus({ text: t.changed, error: true });
      }
    } catch {
      setStatus({ text: t.sendFailed, error: true });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const dispatch = async (run: boolean) => {
    if (!review || !reviewIsCurrent || busyRef.current || (run && reviewMentionsRemoval && !removalReviewed)) return;
    busyRef.current = true;
    setBusy(true);
    setStatus(null);
    try {
      const sent = await sendQuickCommand(review.target, review.item, run, broadcastEnabled);
      if (sent) {
        setReview(null);
        setStatus({ text: run ? t.sent : t.inserted });
      } else {
        setStatus({ text: t.changed, error: true });
      }
    } catch {
      setStatus({ text: t.sendFailed, error: true });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <section aria-label={t.title} className="relative z-20 shrink-0 border-t border-[var(--nt-border-subtle)] bg-[var(--nt-bg-modal-footer)] text-[var(--nt-text-1)]"
      onKeyDown={(event) => {
        if (event.key === "Escape" && (managing || review)) {
          event.stopPropagation();
          if (!busy) { setManaging(false); setReview(null); }
        }
      }}>
      {managing && (
        <div className="grid max-h-[32vh] gap-3 overflow-auto border-b border-[var(--nt-border-subtle)] p-3 md:grid-cols-[minmax(12rem,0.8fr)_minmax(16rem,1.2fr)]">
          <div className="min-w-0">
            <h3 className="mb-2 text-xs font-semibold">{t.saved}</h3>
            {commands.length === 0 && <p className="text-xs text-[var(--nt-text-3)]">{t.empty}</p>}
            <ul className="space-y-1">
              {commands.map((item) => (
                <li key={item.id} className="flex items-center gap-2 rounded-md px-2 py-1 text-xs hover:bg-[var(--nt-bg-hover)]">
                  <span className="min-w-0 flex-1 truncate" title={item.name}>{item.name}</span>
                  <button type="button" className="p-1 hover:text-sky-400" aria-label={t.edit(item.name)} onClick={() => {
                    setDraft(item);
                    inputRef.current?.focus();
                  }}><PenLine size={13} aria-hidden="true" /></button>
                  <button type="button" className="p-1 hover:text-red-400" aria-label={t.remove(item.name)} onClick={() => {
                    if (persist(commands.filter((command) => command.id !== item.id)) && draft.id === item.id) {
                      setDraft({ id: "", name: "", command: "" });
                    }
                  }}><Trash2 size={13} aria-hidden="true" /></button>
                </li>
              ))}
            </ul>
          </div>
          <form className="min-w-0 space-y-2" onSubmit={submit}>
            <div className="grid gap-1.5 text-xs sm:grid-cols-[112px_minmax(0,1fr)]">
              <label className="space-y-1"><span>{t.name}</span><input className={field} ref={inputRef} required maxLength={QUICK_COMMAND_NAME_LIMIT}
                value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
              <label className="space-y-1"><span>{t.command}</span><textarea className={`${field} resize-none font-mono`} rows={1} placeholder="uptime" spellCheck={false} required
                maxLength={QUICK_COMMAND_LENGTH_LIMIT} value={draft.command}
                onChange={(event) => setDraft({ ...draft, command: event.target.value })} /></label>
            </div>
            <p className="text-[11px] text-[var(--nt-text-3)]">{t.localStorage}</p>
            <div className="flex gap-2">
              <button type="submit" className={button} disabled={!draft.id && !canAdd}>{draft.id ? t.save : t.add}</button>
              {draft.id && <button type="button" className={button} onClick={() => setDraft({ id: "", name: "", command: "" })}>{t.cancelEdit}</button>}
              {!canAdd && !draft.id && <span className="self-center text-xs text-[var(--nt-text-3)]">{t.limit(QUICK_COMMANDS_LIMIT)}</span>}
            </div>
          </form>
        </div>
      )}
      {review && (
        <div className="grid gap-2 border-b border-[var(--nt-border-subtle)] px-3 py-2 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold" title={`${review.target.title} ${review.target.subtitle ?? ""}`}>
              {t.target} · {review.target.title} {review.target.subtitle && <span className="font-normal text-[var(--nt-text-3)]">{review.target.subtitle}</span>}
            </p>
            <pre className="mt-1 max-h-16 overflow-auto whitespace-pre-wrap break-all rounded-md bg-[var(--nt-bg-input)] px-2 py-1 font-mono text-xs">{review.item.command}</pre>
            <p className="mt-1 text-[11px] text-[var(--nt-text-3)]">{reviewIsCurrent ? t.checkPrompt : t.changed}</p>
            {reviewMentionsRemoval && (
              <div className="mt-1.5 rounded-md border border-[var(--nt-amber-border)] bg-[var(--nt-amber-bg)] px-2 py-1.5 text-[11px] text-[var(--nt-amber-text)]">
                <p>{t.removalHelp}</p>
                <code className="mt-1 block font-mono">ls -ld -- &lt;path&gt;</code>
                <label className="mt-1.5 flex items-center gap-1.5">
                  <input type="checkbox" checked={removalReviewed} disabled={!reviewIsCurrent || busy}
                    onChange={(event) => setRemovalReviewed(event.target.checked)} />
                  {t.removalConfirm}
                </label>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" className={button} disabled={!reviewIsCurrent || busy}
              onClick={() => void dispatch(false)}>{broadcastEnabled ? t.pauseAndInsert : t.insert}</button>
            <button type="button" className={`${button} border-[var(--nt-sky-border)] font-semibold text-[var(--nt-sky-text)]`}
              disabled={!reviewIsCurrent || busy || (reviewMentionsRemoval && !removalReviewed)} onClick={() => void dispatch(true)}>{t.run}</button>
            <button type="button" className={button} aria-label={t.dismiss} disabled={busy} onClick={() => setReview(null)}><X size={14} aria-hidden="true" /></button>
          </div>
        </div>
      )}
      <div className="flex min-h-9 items-center gap-2 px-3 py-1">
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-[var(--nt-text-2)]"><Code2 size={14} aria-hidden="true" />{t.title}</span>
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-px">
          {commands.map((item) => (
            <button key={item.id} type="button" title={`${item.name}: ${item.command}`} disabled={!pane.sessionId || busy}
              className={`${button} shrink-0 max-w-[12rem] truncate py-0.5 ${review?.item.id === item.id ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : "bg-[var(--nt-bg-subtle)]"}`}
              aria-pressed={review?.item.id === item.id} onClick={(e) => choose(item, e.shiftKey)}>{item.name}</button>
          ))}
          {commands.length === 0 && <button type="button" onClick={toggleManage}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-[var(--nt-sky-text)] hover:bg-[var(--nt-bg-hover)]"><Plus size={13} aria-hidden="true" />{t.add}</button>}
        </div>
        {status && <span role={status.error ? "alert" : "status"} className={`max-w-[14rem] truncate text-[11px] ${status.error ? "text-red-400" : "text-[var(--nt-text-3)]"}`} title={status.text}>{status.text}</span>}
        <button type="button" className="shrink-0 rounded-md p-1.5 text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500" disabled={busy}
          aria-expanded={managing} aria-label={t.manage} title={t.manage} onClick={toggleManage}><Settings2 size={15} aria-hidden="true" /></button>
      </div>
    </section>
  );
}
