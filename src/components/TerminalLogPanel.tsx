import type { Terminal } from "@xterm/xterm";
import { Crosshair, Pause, Play, Search, X } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { LOG_BUFFER_ROWS, logTextParts, recentTerminalLogs, scrollToLogLine, type LogSeverity, type TerminalLogLine } from "../lib/terminalLogs";
import { useT } from "../stores/settingsStore";

interface Props {
  terminal: Terminal;
  isVisible: boolean;
  onClose: () => void;
  onLocate: () => void;
}

const DISPLAY_LIMIT = 180;
const REFRESH_DELAY_MS = 280;
const CONTROL_STYLE = "h-7 shrink-0 rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2 text-[11px] text-[var(--nt-text-2)] focus-visible:outline-2 focus-visible:outline-sky-500";
const ICON_STYLE = "grid size-7 shrink-0 place-items-center rounded-md text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] focus-visible:outline-2 focus-visible:outline-sky-500 cursor-pointer";

export function TerminalLogPanel({ terminal, isVisible, onClose, onLocate }: Props) {
  const t = useT().terminalLogs;
  const titleId = useId();
  const [logs, setLogs] = useState<TerminalLogLine[]>([]);
  const [alternate, setAlternate] = useState(false);
  const [filter, setFilter] = useState<"all" | LogSeverity>("all");
  const [query, setQuery] = useState("");
  const [paused, setPaused] = useState(false);
  const [locateFailed, setLocateFailed] = useState(false);

  useEffect(() => {
    if (paused || !isVisible) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function refresh() {
      timer = undefined;
      if (document.hidden) return;
      setAlternate(terminal.buffer.active.type === "alternate");
      setLogs(recentTerminalLogs(terminal.buffer.normal, terminal.cols));
    }

    function schedule() {
      if (!document.hidden && timer === undefined) timer = setTimeout(refresh, REFRESH_DELAY_MS);
    }

    refresh();
    const subscriptions = [terminal.onWriteParsed(schedule), terminal.onResize(schedule), terminal.buffer.onBufferChange(schedule)];
    document.addEventListener("visibilitychange", schedule);
    return () => {
      clearTimeout(timer);
      for (const subscription of subscriptions) subscription.dispose();
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [isVisible, paused, terminal]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return logs.filter((line) =>
      (filter === "all" || line.severity === filter) && (!needle || line.text.toLowerCase().includes(needle))
    ).reverse();
  }, [filter, logs, query]);

  function locate(line: TerminalLogLine) {
    if (scrollToLogLine(terminal, line)) onLocate();
    else setLocateFailed(true);
  }

  return (
    <section aria-labelledby={titleId} data-terminal-logs
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
      className="absolute inset-x-2 bottom-2 z-20 flex h-[min(20rem,calc(100%_-_1rem))] min-h-0 flex-col overflow-hidden rounded-lg border border-[var(--nt-border-strong)] bg-[var(--nt-bg-popover)] text-[var(--nt-text-1)] shadow-xl"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-[var(--nt-border-subtle)] px-2.5 py-1.5">
        <h3 id={titleId} className="shrink-0 text-xs font-semibold">{t.title}</h3>
        <label className="relative min-w-[5rem] flex-1">
          <Search size={12} className="pointer-events-none absolute left-2 top-2 text-[var(--nt-text-3)]" aria-hidden="true" />
          <input autoFocus type="search" aria-label={t.search} placeholder={t.search} value={query} maxLength={120}
            className={`${CONTROL_STYLE} w-full pl-6`} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <select aria-label={t.level} value={filter} className={CONTROL_STYLE}
          onChange={(event) => setFilter(event.target.value as typeof filter)}>
          <option value="all">{t.all}</option>
          <option value="error">{t.errors}</option>
          <option value="warning">{t.warnings}</option>
        </select>
        <button type="button" title={paused ? t.resume : t.pause} aria-label={paused ? t.resume : t.pause}
          aria-pressed={paused} className={ICON_STYLE} onClick={() => setPaused((value) => !value)}>
          {paused ? <Play aria-hidden="true" size={13} /> : <Pause aria-hidden="true" size={13} />}
        </button>
        <button type="button" title={t.close} aria-label={t.close} className={ICON_STYLE} onClick={onClose}>
          <X aria-hidden="true" size={14} />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {matches.length === 0 ? (
          <p className="px-3 py-4 text-xs text-[var(--nt-text-3)]">{logs.length === 0 ? t.empty : t.noMatch}</p>
        ) : (
          <ul className="divide-y divide-[var(--nt-border-subtle)]">
            {matches.slice(0, DISPLAY_LIMIT).map((line) => (
              <li key={line.row} data-log-row={line.row}
                className={`flex min-w-0 items-start gap-2 border-l-2 pl-2.5 pr-1.5 ${line.severity === "error"
                  ? "border-[var(--nt-rose-border)]" : line.severity === "warning"
                    ? "border-[var(--nt-amber-border)]" : "border-transparent"}`}>
                <code className="min-w-0 flex-1 whitespace-pre-wrap break-all py-1.5 text-[11px] leading-relaxed">
                  {logTextParts(line.text).map((part, index) => part.severity ? (
                    <mark key={index} className={part.severity === "error"
                      ? "rounded-sm bg-[var(--nt-rose-bg)] font-semibold text-[var(--nt-rose-text)]"
                      : "rounded-sm bg-[var(--nt-amber-bg)] font-semibold text-[var(--nt-amber-text)]"}>
                      {part.text}
                    </mark>
                  ) : part.text)}
                </code>
                {!alternate && (
                  <button type="button" title={t.locate} aria-label={t.locate} className={`${ICON_STYLE} mt-0.5 size-6`}
                    onClick={() => locate(line)}>
                    <Crosshair aria-hidden="true" size={12} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="border-t border-[var(--nt-border-subtle)] px-2.5 py-1.5 text-[10px] text-[var(--nt-text-3)]">
        {locateFailed ? t.moved : alternate ? t.alternate : t.recent(LOG_BUFFER_ROWS)}
        {matches.length > DISPLAY_LIMIT && ` · ${t.inView(DISPLAY_LIMIT, matches.length)}`}
      </p>
    </section>
  );
}
