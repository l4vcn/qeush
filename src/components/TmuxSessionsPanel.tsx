import { Copy, RefreshCw, Terminal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/ipc";
import { tmuxFailure, tmuxSessionLabel } from "../lib/tmuxSessions";
import { useT } from "../stores/settingsStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import type { TmuxSession } from "../types";

const NEW_SESSION_COMMAND = "tmux new -s work";
const BUTTON = "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--nt-border)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-50";
type ListState = { status: "loading" } | { status: "ready"; sessions: TmuxSession[] } | { status: "error"; message: string };

export function TmuxSessionsPanel({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const t = useT().tmuxSessions;
  const openTmuxTab = useWorkspaceStore((state) => state.openTmuxTab);
  const [list, setList] = useState<ListState>({ status: "loading" });
  const [refresh, setRefresh] = useState(0);
  const [sourceClosed, setSourceClosed] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"copied" | "selected">();
  const commandInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    setList({ status: "loading" });
    setSourceClosed(false);
    setCopyStatus(undefined);
    void api.listTmuxSessions(sessionId).then((sessions) => {
      if (active) setList({ status: "ready", sessions });
    }, (error: unknown) => {
      if (active) setList({ status: "error", message: String(error) });
    });
    return () => { active = false; };
  }, [sessionId, refresh]);

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(NEW_SESSION_COMMAND);
      setCopyStatus("copied");
    } catch {
      commandInput.current?.focus();
      commandInput.current?.select();
      setCopyStatus("selected");
    }
  }

  return (
    <section className="space-y-3" aria-label={t.title}>
      <div className="flex items-start justify-between gap-4">
        <p className="text-xs leading-relaxed text-[var(--nt-text-2)]">{t.description}</p>
        <button type="button" onClick={() => setRefresh((value) => value + 1)} disabled={list.status === "loading"} className={BUTTON}>
          <RefreshCw size={14} aria-hidden="true" />{t.refresh}
        </button>
      </div>
      {list.status === "loading" && <p role="status" className="text-xs text-[var(--nt-text-3)]">{t.loading}</p>}
      {list.status === "error" && (
        <p role="alert" className="break-words text-xs leading-relaxed text-[var(--nt-rose-text)]">
          {tmuxFailure(list.message) === "unavailable" ? t.unavailable : `${t.listFailed} ${list.message.slice(0, 250)}`}
        </p>
      )}
      {list.status === "ready" && (list.sessions.length ? (
        <ul className="max-h-60 divide-y divide-[var(--nt-border-subtle)] overflow-auto rounded-lg border border-[var(--nt-border)]">
          {list.sessions.map((session) => {
            const label = tmuxSessionLabel(session);
            return (
              <li key={session.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <span className="flex min-w-0 items-center gap-2 text-sm text-[var(--nt-text-1)]">
                  <Terminal size={15} className="shrink-0 text-[var(--nt-text-3)]" aria-hidden="true" />
                  <span className="truncate" title={label}>{label}</span>
                </span>
                <button type="button" className={`${BUTTON} text-[var(--nt-sky-text)]`} aria-label={t.attachLabel(label)}
                  onClick={() => { if (openTmuxTab(sessionId, session)) onClose(); else setSourceClosed(true); }}>
                  {t.attach}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="space-y-2 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] p-3">
          <p role="status" className="text-xs leading-relaxed text-[var(--nt-text-2)]">{t.empty}</p>
          <div className="flex flex-wrap items-center gap-2">
            <input ref={commandInput} value={NEW_SESSION_COMMAND} readOnly aria-label={t.example}
              className="min-w-0 flex-1 rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 py-1.5 font-mono text-xs focus-visible:outline-2 focus-visible:outline-sky-500" />
            <button type="button" onClick={() => void copyCommand()} className={BUTTON}>
              <Copy size={14} aria-hidden="true" />{t.copy}
            </button>
          </div>
          {copyStatus && <p role="status" className="text-xs text-[var(--nt-text-3)]">{t[copyStatus]}</p>}
        </div>
      ))}
      {sourceClosed && <p role="alert" className="text-xs text-[var(--nt-rose-text)]">{t.sourceClosed}</p>}
      <p className="text-[11px] leading-relaxed text-[var(--nt-text-3)]">{t.detachHint}</p>
    </section>
  );
}
