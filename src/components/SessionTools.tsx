import { invoke } from "@tauri-apps/api/core";
import { Activity, ArrowRight, Cable, History, X } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { formatBytes } from "../lib/ipc";
import { metricPercent, retryServerMetrics, useServerMetrics } from "../lib/serverMetrics";
import { useT } from "../stores/settingsStore";
import { collectAllTerminalPanes, useWorkspaceStore } from "../stores/workspaceStore";
import { TmuxSessionsPanel } from "./TmuxSessionsPanel";

export type SessionToolView = "forward" | "metrics" | "tmux";

interface SessionToolsProps {
  onClose: () => void;
  initialView?: SessionToolView;
}

interface LocalForward {
  id: string;
  localPort: number;
  remoteHost: string;
  remotePort: number;
  lastError?: string | null;
}

interface SocksProxy {
  id: string;
  localPort: number;
  lastError?: string | null;
}

const INPUT = "w-full rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 py-2 text-sm text-[var(--nt-text-1)] focus-visible:outline-2 focus-visible:outline-sky-500";
const BUTTON = "rounded-md border border-[var(--nt-border)] px-3 py-2 text-xs font-semibold text-[var(--nt-text-1)] hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-50";

function ForwardPanel({ sessionId }: { sessionId: string }) {
  const t = useT().sessionTools;
  const [localPort, setLocalPort] = useState("");
  const [remoteHost, setRemoteHost] = useState("127.0.0.1");
  const [remotePort, setRemotePort] = useState("");
  const [items, setItems] = useState<LocalForward[]>([]);
  const [socksPort, setSocksPort] = useState("1080");
  const [socksItems, setSocksItems] = useState<SocksProxy[]>([]);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    if (busy) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh() {
      try {
        const [current, proxies] = await Promise.all([
          invoke<LocalForward[]>("list_local_forwards", { sessionId }),
          invoke<SocksProxy[]>("list_socks5_proxies", { sessionId }),
        ]);
        if (!active) return;
        setItems(current);
        setSocksItems(proxies);
        if (current.length > 0 || proxies.length > 0) timer = setTimeout(refresh, 3000);
      } catch (cause) {
        if (active) setError(String(cause));
      } finally {
        if (active) setLoading(false);
      }
    }

    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [busy, sessionId]);

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || loading || !event.currentTarget.reportValidity()) return;
    setError("");
    setBusy(true);
    try {
      const forward = await invoke<LocalForward>("start_local_forward", {
        sessionId, localPort: Number(localPort || 0), remoteHost, remotePort: Number(remotePort),
      });
      setItems((prev) => [...prev, forward].sort((a, b) => a.localPort - b.localPort));
      setLocalPort("");
      setRemotePort("");
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function stop(forwardId: string) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      await invoke("stop_local_forward", { sessionId, forwardId });
      setItems((prev) => prev.filter((item) => item.id !== forwardId));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function startSocks(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || loading) return;
    setError("");
    setBusy(true);
    try {
      const proxy = await invoke<SocksProxy>("start_socks5_proxy", {
        sessionId, localPort: Number(socksPort || 0),
      });
      setSocksItems((prev) => [...prev, proxy].sort((a, b) => a.localPort - b.localPort));
      setSocksPort("");
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function stopSocks(proxyId: string) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      await invoke("stop_socks5_proxy", { proxyId });
      setSocksItems((prev) => prev.filter((item) => item.id !== proxyId));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-[var(--nt-text-2)]">{t.forwardDescription}</p>
      {loading ? <p role="status" className="text-xs text-[var(--nt-text-3)]">{t.loading}</p> : (
        <>
          {items.length > 0 && (
            <div className="space-y-2">
              {items.map((info) => {
                const remoteAddress = `${info.remoteHost.includes(":") ? `[${info.remoteHost}]` : info.remoteHost}:${info.remotePort}`;
                return (
                  <div key={info.id} className="space-y-2 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-sm text-[var(--nt-text-1)]">
                        <span className="size-2 rounded-full bg-emerald-400" />
                        <span>127.0.0.1:{info.localPort}</span>
                        <ArrowRight size={14} aria-hidden="true" className="text-[var(--nt-text-3)]" />
                        <span className="break-all">{remoteAddress}</span>
                      </div>
                      <button type="button" onClick={() => void stop(info.id)} disabled={busy} className={BUTTON}>{t.stopForward}</button>
                    </div>
                    {info.lastError && <p role="status" className="break-words text-xs text-[var(--nt-rose-text)]">{info.lastError}</p>}
                  </div>
                );
              })}
            </div>
          )}
          <form className="space-y-3 rounded-lg border border-[var(--nt-border-subtle)] p-3" onSubmit={(event) => void start(event)}>
            <div className="grid gap-3 sm:grid-cols-[1fr_2fr_1fr]">
              <label className="grid gap-1 text-xs text-[var(--nt-text-2)]">
                {t.localPort}
                <input type="number" min="0" max="65535" step="1" value={localPort} placeholder={t.autoPort}
                  onChange={(event) => setLocalPort(event.target.value)} className={INPUT} />
              </label>
              <label className="grid gap-1 text-xs text-[var(--nt-text-2)]">
                {t.destinationHost}
                <input required value={remoteHost} maxLength={253} spellCheck={false}
                  onChange={(event) => setRemoteHost(event.target.value)} className={INPUT} />
              </label>
              <label className="grid gap-1 text-xs text-[var(--nt-text-2)]">
                {t.destinationPort}
                <input type="number" required min="1" max="65535" step="1" value={remotePort}
                  onChange={(event) => setRemotePort(event.target.value)} className={INPUT} />
              </label>
            </div>
            <div className="flex justify-end">
              <button type="submit" disabled={busy} className={BUTTON}>{t.startForward}</button>
            </div>
          </form>

          {/* SOCKS5 Dynamic Proxy (-D) */}
          <div className="space-y-2.5 rounded-lg border border-[var(--nt-border-subtle)] p-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-[var(--nt-text-1)]">
                SOCKS5 Dynamic Proxy (-D)
              </h4>
              <span className="font-mono text-[11px] text-[var(--nt-text-3)]">socks5://127.0.0.1</span>
            </div>
            {socksItems.map((proxy) => (
              <div key={proxy.id} className="space-y-1 rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 font-mono text-xs text-[var(--nt-text-1)]">
                    <span className="size-2 rounded-full bg-sky-400" />
                    <span>socks5://127.0.0.1:{proxy.localPort}</span>
                  </div>
                  <button type="button" onClick={() => void stopSocks(proxy.id)} disabled={busy} className={BUTTON}>{t.stopForward}</button>
                </div>
                {proxy.lastError && <p className="text-[11px] text-[var(--nt-rose-text)]">{proxy.lastError}</p>}
              </div>
            ))}
            <form className="flex items-end gap-2" onSubmit={(event) => void startSocks(event)}>
              <label className="grid flex-1 gap-1 text-xs text-[var(--nt-text-2)]">
                {t.localPort}
                <input type="number" min="0" max="65535" step="1" value={socksPort} placeholder="1080"
                  onChange={(event) => setSocksPort(event.target.value)} className={INPUT} />
              </label>
              <button type="submit" disabled={busy} className={BUTTON}>SOCKS5 (-D)</button>
            </form>
          </div>
        </>
      )}
      {error && <p role="alert" className="break-words text-xs text-[var(--nt-rose-text)]">{error}</p>}
    </div>
  );
}

function MetricsSparkline({ points, color }: { points: number[]; color: string }) {
  if (points.length < 2) return null;
  const w = 160;
  const h = 30;
  const step = w / Math.max(points.length - 1, 1);
  const coords = points
    .map((v, idx) => {
      const clamped = Math.max(0, Math.min(100, v));
      const x = (idx * step).toFixed(1);
      const y = (h - (clamped / 100) * (h - 4) - 2).toFixed(1);
      return `${x},${y}`;
    })
    .join(" ");
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="mt-1.5 h-7 w-full overflow-visible" aria-hidden="true">
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={coords}
      />
    </svg>
  );
}

function MetricsPanel({ sessionId }: { sessionId: string }) {
  const t = useT().sessionTools;
  const [sampling, setSampling] = useState(false);
  const [pausedState, setPausedState] = useState<ReturnType<typeof useServerMetrics>>();
  const [history, setHistory] = useState<{ cpu: number[]; mem: number[]; disk: number[] }>({
    cpu: [],
    mem: [],
    disk: [],
  });
  const sharedState = useServerMetrics(sessionId, sampling);
  const state = sampling ? sharedState : pausedState ?? sharedState;
  const sample = state.status === "ready" ? state.sample : undefined;
  const error = state.status === "unsupported" || state.status === "error" ? state.message : undefined;
  const running = sampling && !error;

  useEffect(() => {
    if (!sample) return;
    const memPct = metricPercent(sample.data.memoryUsedBytes, sample.data.memoryTotalBytes);
    const diskPct = metricPercent(sample.data.diskUsedBytes, sample.data.diskTotalBytes);
    setHistory((prev) => ({
      cpu: sample.cpuPercent !== undefined ? [...prev.cpu.slice(-19), sample.cpuPercent] : prev.cpu,
      mem: [...prev.mem.slice(-19), memPct],
      disk: [...prev.disk.slice(-19), diskPct],
    }));
  }, [sample]);

  const readings = sample ? [
    { label: "CPU", value: sample.cpuPercent, detail: sample.cpuPercent === undefined ? t.cpuBaseline : "", points: history.cpu, color: "#38bdf8" },
    { label: t.memory, value: metricPercent(sample.data.memoryUsedBytes, sample.data.memoryTotalBytes), detail: `${formatBytes(sample.data.memoryUsedBytes)} / ${formatBytes(sample.data.memoryTotalBytes)}`, points: history.mem, color: "#10b981" },
    { label: t.disk, value: metricPercent(sample.data.diskUsedBytes, sample.data.diskTotalBytes), detail: `${formatBytes(sample.data.diskUsedBytes)} / ${formatBytes(sample.data.diskTotalBytes)}`, points: history.disk, color: "#f59e0b" },
  ] : [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-sm text-xs leading-relaxed text-[var(--nt-text-2)]">{t.metricsDescription}</p>
        <button className={BUTTON} type="button" onClick={() => {
          if (running) setPausedState(sharedState);
          if (error) retryServerMetrics(sessionId);
          setSampling(!running);
        }}>
          {running ? t.pauseMetrics : t.startMetrics}
        </button>
      </div>
      {readings.length > 0 && (
        <div className="grid gap-2 sm:grid-cols-3">
          {readings.map(({ label, value, detail, points, color }) => (
            <div key={label} className="rounded-lg border border-[var(--nt-border)] p-3">
              <div className="flex items-center justify-between gap-2 text-xs text-[var(--nt-text-2)]">
                <span>{label}</span><span className="font-mono tabular-nums">{value === undefined ? "—" : `${value}%`}</span>
              </div>
              <div className="my-2 h-1 rounded-full bg-[var(--nt-bg-subtle)]" aria-hidden="true">
                <div className="h-full rounded-full" style={{ width: `${value ?? 0}%`, backgroundColor: color }} />
              </div>
              <MetricsSparkline points={points} color={color} />
              <p className="min-h-4 text-[11px] text-[var(--nt-text-3)]">{detail}</p>
            </div>
          ))}
        </div>
      )}
      {sample && <p className="text-[11px] text-[var(--nt-text-3)]">{t.updated(new Date(sample.sampledAt).toLocaleTimeString())}</p>}
      {!sample && running && <p role="status" className="text-xs text-[var(--nt-text-3)]">{t.loading}</p>}
      {error && <p role="alert" className="break-words text-xs text-[var(--nt-rose-text)]">{error}</p>}
    </div>
  );
}

export function SessionTools({ onClose, initialView = "forward" }: SessionToolsProps) {
  const { sessionTools: t, tmuxSessions } = useT();
  const tabs = useWorkspaceStore((state) => state.tabs);
  const activeTabId = useWorkspaceStore((state) => state.activeTabId);
  const [view, setView] = useState<SessionToolView>(initialView);
  const [selectedId, setSelectedId] = useState<string>();
  const titleId = useId();
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const sessions = collectAllTerminalPanes(tabs).flatMap((pane) =>
    pane.protocol === "ssh" && pane.sessionId ? [{ ...pane, sessionId: pane.sessionId }] : []);
  const selected = sessions.find((pane) => pane.sessionId === selectedId)
    ?? sessions.find((pane) => pane.paneId === activeTab?.activePaneId)
    ?? sessions.find((pane) => pane.tabId === activeTabId)
    ?? sessions[0];

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--nt-backdrop)] p-5 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-labelledby={titleId}
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.stopPropagation(); onClose(); }
          if (event.key !== "Tab") return;
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), select:not(:disabled), input:not(:disabled)"));
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (event.shiftKey && first === document.activeElement) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && last === document.activeElement) { event.preventDefault(); first?.focus(); }
        }}
        className="flex max-h-[88vh] w-full max-w-[650px] flex-col overflow-hidden rounded-2xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] shadow-2xl">
        <header className="flex items-center justify-between border-b border-[var(--nt-border-subtle)] px-5 py-4">
          <h2 id={titleId} className="text-sm font-semibold text-[var(--nt-text-1)]">{t.title}</h2>
          <button autoFocus type="button" onClick={onClose} aria-label={t.close} title={t.close}
            className="grid size-8 place-items-center rounded-md text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500">
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <div className="space-y-4 overflow-y-auto px-5 py-4">
          <nav aria-label={t.title} className="flex flex-wrap gap-2">
            {([
              { id: "forward", label: t.forward, icon: Cable },
              { id: "metrics", label: t.metrics, icon: Activity },
              { id: "tmux", label: tmuxSessions.title, icon: History },
            ] as const).map(({ id, label, icon: Icon }) => (
              <button key={id} type="button" onClick={() => setView(id)} aria-pressed={view === id}
                className={`${BUTTON} flex items-center gap-2 ${view === id ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : ""}`}>
                <Icon aria-hidden="true" size={14} />{label}
              </button>
            ))}
          </nav>
          {selected ? (
            <>
              <label className="grid gap-1 text-xs text-[var(--nt-text-2)]">
                {t.session}
                <select value={selected.sessionId} onChange={(event) => setSelectedId(event.target.value)} className={INPUT}>
                  {sessions.map((pane) => <option key={pane.sessionId} value={pane.sessionId}>{pane.tabTitle} · {pane.title}</option>)}
                </select>
              </label>
              {view === "forward" && <ForwardPanel key={selected.sessionId} sessionId={selected.sessionId} />}
              {view === "metrics" && <MetricsPanel key={selected.sessionId} sessionId={selected.sessionId} />}
              {view === "tmux" && <TmuxSessionsPanel key={selected.sessionId} sessionId={selected.sessionId} onClose={onClose} />}
            </>
          ) : <p className="py-5 text-sm text-[var(--nt-text-3)]" role="status">{t.noSession}</p>}
        </div>
      </div>
    </div>
  );
}
