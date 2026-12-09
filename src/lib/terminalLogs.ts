import type { IBuffer, IMarker, Terminal } from "@xterm/xterm";

export type LogSeverity = "error" | "warning";

export interface TerminalLogLine {
  row: number;
  text: string;
  severity: LogSeverity | null;
}

const ERROR_WORDS = String.raw`\b(?:err(?:or)?s?|fatal|panic(?:ked)?|fail(?:ed|ure|ures)?|traceback|exceptions?)\b|错误|异常|失败`;
const ERROR_TYPES = String.raw`\b[A-Za-z_][A-Za-z_0-9]*(?:Error|Exception)\b`;
const WARNING_WORDS = String.raw`\b(?:warn(?:ing)?s?|deprecated|deprecationwarning)\b|警告`;
const ERROR_PATTERN = new RegExp(ERROR_WORDS, "i");
const ERROR_TYPE_PATTERN = new RegExp(ERROR_TYPES);
const WARNING_PATTERN = new RegExp(WARNING_WORDS, "i");
const KEYWORDS = new RegExp(`(${ERROR_WORDS})|(${ERROR_TYPES})|(${WARNING_WORDS})`, "gi");

export const LOG_BUFFER_ROWS = 600;
const MAX_LOG_LINE_LENGTH = 1200;
const MAX_HIGHLIGHT_ROWS = 180;
const HIGHLIGHT_DELAY_MS = 150;

export function logSeverity(text: string): LogSeverity | null {
  if (ERROR_PATTERN.test(text) || ERROR_TYPE_PATTERN.test(text)) return "error";
  return WARNING_PATTERN.test(text) ? "warning" : null;
}

export function logTextParts(text: string): Array<{ text: string; severity?: LogSeverity }> {
  const parts: Array<{ text: string; severity?: LogSeverity }> = [];
  let end = 0;
  for (const match of text.matchAll(KEYWORDS)) {
    if (match[2] && !ERROR_TYPE_PATTERN.test(match[2])) continue;
    const start = match.index;
    if (start > end) parts.push({ text: text.slice(end, start) });
    parts.push({ text: match[0], severity: match[3] ? "warning" : "error" });
    end = start + match[0].length;
  }
  if (end < text.length) parts.push({ text: text.slice(end) });
  return parts;
}

interface LogText {
  text: string;
  nextRow: number;
}

function readLogLine(buffer: IBuffer, startRow: number, columns: number): LogText {
  let text = "";
  let row = startRow;
  do {
    const line = buffer.getLine(row);
    if (!line) break;
    row += 1;
    const remaining = MAX_LOG_LINE_LENGTH - text.length;
    if (remaining > 0) {
      const wraps = buffer.getLine(row)?.isWrapped === true;
      text += line.translateToString(!wraps, 0, Math.min(columns, remaining)).slice(0, remaining);
    }
  } while (row < buffer.length && buffer.getLine(row)?.isWrapped);
  return { text: text.trimEnd(), nextRow: Math.max(row, startRow + 1) };
}

export function recentTerminalLogs(buffer: IBuffer, columns: number): TerminalLogLine[] {
  const logs: TerminalLogLine[] = [];
  for (let row = Math.max(0, buffer.length - LOG_BUFFER_ROWS); row < buffer.length;) {
    const { text, nextRow } = readLogLine(buffer, row, columns);
    if (text) logs.push({ row, text, severity: logSeverity(text) });
    row = nextRow;
  }
  return logs;
}

export function scrollToLogLine(term: Terminal, line: TerminalLogLine): boolean {
  const buffer = term.buffer.active;
  if (buffer.type !== "normal" || line.row >= buffer.length) return false;
  if (readLogLine(buffer, line.row, term.cols).text !== line.text) return false;
  term.scrollToLine(line.row);
  return true;
}

interface Highlight {
  marker: IMarker;
  severity: LogSeverity;
}

/** Marks only the visible screen and leaves VT data, cells and selection untouched. */
export function markTerminalLogs(term: Terminal, initiallyVisible: boolean) {
  let visible = initiallyVisible;
  let highlights: Highlight[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const page = typeof document === "undefined" ? undefined : document;

  function refresh() {
    timer = undefined;
    const buffer = term.buffer.active;
    const desired = new Map<number, LogSeverity>();
    if (visible && !page?.hidden && buffer.type === "normal") {
      const start = buffer.viewportY;
      const end = Math.min(buffer.length, start + Math.min(term.rows, MAX_HIGHLIGHT_ROWS));
      for (let row = start; row < end; row++) {
        const text = buffer.getLine(row)?.translateToString(true, 0, Math.min(term.cols, MAX_LOG_LINE_LENGTH));
        const severity = text && logSeverity(text);
        if (severity) desired.set(row, severity);
      }
    }

    highlights = highlights.filter(({ marker, severity }) => {
      if (desired.get(marker.line) === severity) {
        desired.delete(marker.line);
        return true;
      }
      marker.dispose();
      return false;
    });

    for (const [row, severity] of desired) {
      const marker = term.registerMarker(row - buffer.baseY - buffer.cursorY);
      if (!marker) continue;
      const decoration = term.registerDecoration({ marker, layer: "top" });
      if (!decoration) {
        marker.dispose();
        continue;
      }
      decoration.onRender((element) => {
        if (element.dataset.logSeverity) return;
        element.dataset.logSeverity = severity;
        element.style.pointerEvents = "none";
        element.style.boxShadow = `inset 2px 0 var(--nt-${severity === "error" ? "rose" : "amber"}-text)`;
      });
      highlights.push({ marker, severity });
    }
  }

  function schedule() {
    if (visible && !page?.hidden && timer === undefined) timer = setTimeout(refresh, HIGHLIGHT_DELAY_MS);
  }

  const subscriptions = [term.onWriteParsed(schedule), term.onScroll(schedule), term.onResize(schedule), term.buffer.onBufferChange(schedule)];
  page?.addEventListener("visibilitychange", schedule);
  schedule();

  return {
    setVisible(next: boolean) {
      if (visible === next) return;
      visible = next;
      clearTimeout(timer);
      refresh();
    },
    dispose() {
      visible = false;
      clearTimeout(timer);
      refresh();
      for (const subscription of subscriptions) subscription.dispose();
      page?.removeEventListener("visibilitychange", schedule);
    },
  };
}

const logOpeners = new Map<string, () => void>();

export function registerTerminalLog(tabId: string, paneId: string, open: () => void) {
  const key = `${tabId}:${paneId}`;
  logOpeners.set(key, open);
  return () => {
    if (logOpeners.get(key) === open) logOpeners.delete(key);
  };
}

export function openTerminalLog(tabId: string, paneId: string) {
  logOpeners.get(`${tabId}:${paneId}`)?.();
}
