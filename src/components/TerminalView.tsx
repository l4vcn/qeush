import React, { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Channel } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import {
  Clipboard,
  ClipboardCheck,
  Columns2,
  Copy,
  Download,
  Eraser,
  ExternalLink,
  GripVertical,
  ListFilter,
  Radio,
  RefreshCw,
  Route,
  Rows2,
  Search,
  ShieldAlert,
  ShieldCheck,
  TextSelect,
  Upload,
  X,
} from "lucide-react";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { api, formatBytes, parseHostKeyChallenge } from "../lib/ipc";
import { SHORTCUTS } from "../lib/platform";
import {
  registerQuickCommandSender,
  registerTerminalContextReader,
} from "../lib/quickCommands";
import { markTerminalLogs, registerTerminalLog } from "../lib/terminalLogs";
import { TERMINAL_THEMES } from "../lib/themes";
import { tmuxFailure } from "../lib/tmuxSessions";
import { terminalWallpaperTheme, useAppearanceStore } from "../stores/appearanceStore";
import {
  PADDING_PX_MAP,
  resolveTerminalFontFamily,
  useClientPreferences,
} from "../stores/clientPreferences";
import { useSettingsStore, useT } from "../stores/settingsStore";
import { useTabDockingStore } from "../stores/tabDockingStore";
import { useTerminalLogPreferences } from "../stores/terminalLogPreferences";
import {
  collectAllTerminalPanes,
  resolveBroadcastTargetPanes,
  useWorkspaceStore,
  type DockSide,
} from "../stores/workspaceStore";
import type { HostKeyChallenge, PaneSplitNode, SessionEvent, SshRouteEvent } from "../types";
import { LiveServerMetrics } from "./LiveServerMetrics";

interface TerminalViewProps {
  tabId: string;
  pane: Extract<PaneSplitNode, { kind: "leaf" }>;
  isActivePane: boolean;
  hasMultiplePanes: boolean;
  isTabVisible: boolean;
}

const TerminalLogPanel = lazy(() => import("./TerminalLogPanel").then((module) => ({ default: module.TerminalLogPanel })));
const SSH_RECONNECT_DELAY_MS = 5_000;
const SSH_RECONNECT_LIMIT = 3;
const SSH_TRANSIENT_CONNECT = "SSH_TRANSIENT_CONNECT:";

function terminalStatusText(message: string): string {
  return message.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

function routeEndpoint({ host, port }: SshRouteEvent): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]:${port}` : `${host}:${port}`;
}

export const TerminalView: React.FC<TerminalViewProps> = ({
  tabId,
  pane,
  isActivePane,
  hasMultiplePanes,
  isTabVisible,
}) => {
  const t = useT();
  const wallpaperStrength = useAppearanceStore((state) => state.wallpaper?.strength ?? 0);
  const highlightLogs = useTerminalLogPreferences((state) => state.highlightingEnabled);
  const cursor = useClientPreferences((state) => state.preferences.cursor);
  const cursorBlink = useClientPreferences((state) => state.preferences.blink);
  const fontFamilyPref = useClientPreferences((state) => state.preferences.fontFamily);
  const fontWeight = useClientPreferences((state) => state.preferences.fontWeight);
  const fontWeightBold = useClientPreferences((state) => state.preferences.fontWeightBold);
  const drawBoldInBrightColors = useClientPreferences((state) => state.preferences.drawBoldInBrightColors);
  const lineHeight = useClientPreferences((state) => state.preferences.lineHeight);
  const letterSpacing = useClientPreferences((state) => state.preferences.letterSpacing);
  const terminalPadding = useClientPreferences((state) => state.preferences.terminalPadding);
  const sshAutoReconnect = useClientPreferences((state) => state.preferences.sshAutoReconnect);
  const showServerMetrics = useClientPreferences((state) => state.preferences.showServerMetrics);
  const {
    tabs,
    activeTabId,
    terminalTheme,
    fontSize,
    broadcastEnabled,
    broadcastScope,
    broadcastSelectedPaneIds,
    setPaneSessionId,
    setActivePane,
    splitPane,
    relocatePane,
    undockPaneToTab,
    closePane,
  } = useWorkspaceStore();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const webglRef = useRef<{ dispose: () => void; clearTextureAtlas?: () => void } | null>(null);
  const logMarkersRef = useRef<ReturnType<typeof markTerminalLogs> | null>(null);
  const logToggleRef = useRef<HTMLButtonElement | null>(null);
  const routeToggleRef = useRef<HTMLButtonElement | null>(null);
  const routePanelRef = useRef<HTMLElement | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const exclusivePaste = useRef(false);
  const pasteCancelRef = useRef<HTMLButtonElement>(null);
  const attemptRef = useRef<Channel<SessionEvent> | null>(null);
  const sshAttemptRef = useRef<string | null>(null);
  const reconnectTimerRef = useRef<number | undefined>(undefined);
  const isTabVisibleRef = useRef(isTabVisible);
  const isActivePaneRef = useRef(isActivePane);

  const [status, setStatus] = useState<"connecting" | "connected" | "closed" | "error">(
    "connecting"
  );
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [reconnectSeconds, setReconnectSeconds] = useState<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [logsOpen, setLogsOpen] = useState(false);
  const [hostKeyChallenge, setHostKeyChallenge] = useState<HostKeyChallenge | null>(null);
  const [routeOpen, setRouteOpen] = useState(false);
  const [routeEvents, setRouteEvents] = useState<SshRouteEvent[]>([]);
  const [pasteReview, setPasteReview] = useState<{ text: string; sessionId: string }>();
  const [termMenu, setTermMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null);
  const [zmodemState, setZmodemState] = useState<{
    kind: "rz" | "sz";
    phase: "selecting" | "transferring" | "done";
    fileName: string;
    bytesTransferred: number;
    totalBytes: number;
    speedBytesPerSec: number;
    status?: "completed" | "failed" | "cancelled";
    message?: string;
  } | null>(null);
  const zmodemDismissTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(zmodemDismissTimerRef.current), []);
  const [recording, setRecording] = useState(false);
  const recordingRef = useRef<{ active: boolean; startedAt: number; decoder: TextDecoder; events: Array<[number, "o", string]> }>({
    active: false,
    startedAt: 0,
    decoder: new TextDecoder(),
    events: [],
  });
  const routeId = useId();
  const pasteTitleId = useId();
  const latestRouteEvent = routeEvents[routeEvents.length - 1];
  const showRouteDetails = pane.protocol === "ssh" &&
    !!latestRouteEvent && (latestRouteEvent.total > 1 || status === "error");
  const routeProgress = latestRouteEvent && (
    `${t.route.hop(latestRouteEvent.hop, latestRouteEvent.total)} · ${t.route.stages[latestRouteEvent.stage]}`
  );
  const routeHops = useMemo(() => {
    const byHop = new Map<number, SshRouteEvent[]>();
    for (const event of routeEvents) {
      const events = byHop.get(event.hop) ?? [];
      events.push(event);
      byHop.set(event.hop, events);
    }
    return Array.from(byHop.values());
  }, [routeEvents]);
  const challengeHop = hostKeyChallenge && (
    typeof hostKeyChallenge.hop === "number" && typeof hostKeyChallenge.total === "number"
      ? t.route.hop(hostKeyChallenge.hop, hostKeyChallenge.total)
      : latestRouteEvent?.stage === "hostKey"
        ? t.route.hop(latestRouteEvent.hop, latestRouteEvent.total)
        : null
  );

  const isSyncedPane = useMemo(() => {
    if (!broadcastEnabled) return false;
    const targets = resolveBroadcastTargetPanes({
      tabs,
      activeTabId,
      broadcastScope,
      broadcastSelectedPaneIds,
    });
    return targets.some((item) => item.paneId === pane.paneId);
  }, [
    broadcastEnabled,
    tabs,
    activeTabId,
    broadcastScope,
    broadcastSelectedPaneIds,
    pane.paneId,
  ]);

  const syncFit = useCallback(() => {
    const el = containerRef.current;
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!el || !term || !fitAddon) return;
    if (el.offsetWidth <= 20 || el.offsetHeight <= 20) return;

    const dims = fitAddon.proposeDimensions();
    if (!dims || dims.cols < 2 || dims.rows < 1) return;
    if (dims.cols !== term.cols || dims.rows !== term.rows) {
      term.resize(dims.cols, dims.rows);
    }
  }, []);

  const focusTerminal = useCallback(() => {
    // A connection finishing in another pane must not steal keyboard focus from a modal.
    if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    const activeElement = document.activeElement;
    if (activeElement === logToggleRef.current || activeElement?.closest("[data-terminal-logs]")) return;
    if (activeElement && (activeElement === routeToggleRef.current || routePanelRef.current?.contains(activeElement))) {
      return;
    }
    termRef.current?.focus();
  }, []);

  const openLogs = useCallback(() => {
    setSearchOpen(false);
    setRouteOpen(false);
    setLogsOpen(true);
  }, []);

  useEffect(() => registerTerminalLog(tabId, pane.paneId, openLogs), [tabId, pane.paneId, openLogs]);

  useEffect(() => {
    logMarkersRef.current?.setVisible(isTabVisible && highlightLogs);
  }, [isTabVisible, highlightLogs]);

  useEffect(() => {
    isTabVisibleRef.current = isTabVisible;
    isActivePaneRef.current = isActivePane;
    if (isTabVisible && isActivePane) {
      syncFit();
      focusTerminal();
    }
  }, [isTabVisible, isActivePane, syncFit, focusTerminal, tabId]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const useTransparency = wallpaperStrength > 0;
    const palette = (TERMINAL_THEMES[terminalTheme] ?? TERMINAL_THEMES["tokyo-night"]).theme;
    term.options.allowTransparency = useTransparency;
    term.options.theme = terminalWallpaperTheme(palette, wallpaperStrength);
    term.options.fontFamily = resolveTerminalFontFamily(fontFamilyPref);
    term.options.fontSize = fontSize;
    term.options.fontWeight = fontWeight;
    term.options.fontWeightBold = fontWeightBold;
    term.options.drawBoldTextInBrightColors = drawBoldInBrightColors;
    term.options.lineHeight = lineHeight;
    term.options.letterSpacing = letterSpacing;
    term.options.cursorStyle = cursor;
    term.options.cursorBlink = cursorBlink;
    if (useTransparency) {
      if (webglRef.current) {
        webglRef.current.dispose();
        webglRef.current = null;
      }
    } else if (!webglRef.current) {
      void import("@xterm/addon-webgl").then(({ WebglAddon }) => {
        if (termRef.current !== term || webglRef.current || useAppearanceStore.getState().wallpaper) return;
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          webgl.dispose();
          if (webglRef.current === webgl) webglRef.current = null;
        });
        term.loadAddon(webgl);
        webglRef.current = webgl;
      }).catch(() => {});
    } else {
      webglRef.current.clearTextureAtlas?.();
    }
    syncFit();
  }, [
    terminalTheme,
    fontFamilyPref,
    fontSize,
    fontWeight,
    fontWeightBold,
    drawBoldInBrightColors,
    lineHeight,
    letterSpacing,
    terminalPadding,
    wallpaperStrength,
    cursor,
    cursorBlink,
    syncFit,
  ]);

  useEffect(() => {
    if (!isTabVisible || !isActivePane || status !== "connected") {
      setPasteReview(undefined);
      setTermMenu(null);
    }
  }, [isTabVisible, isActivePane, status]);

  useEffect(() => {
    if (pasteReview) pasteCancelRef.current?.focus();
  }, [pasteReview]);

  const clearReconnectTimer = useCallback(() => {
    window.clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = undefined;
  }, []);

  const cancelReconnect = useCallback(() => {
    clearReconnectTimer();
    setReconnectSeconds(null);
  }, [clearReconnectTimer]);

  useEffect(() => {
    if (!sshAutoReconnect) cancelReconnect();
  }, [sshAutoReconnect, cancelReconnect]);

  const startSession = useCallback(async function connect(automaticAttempt = 0): Promise<void> {
    cancelReconnect();
    const term = termRef.current;
    if (!term) return;

    const channel = new Channel<SessionEvent>();
    attemptRef.current = channel;
    const isCurrentAttempt = () => attemptRef.current === channel;
    if (sshAttemptRef.current) void api.cancelSshAttempt(sshAttemptRef.current).catch(() => {});
    const attachment = pane.tmuxAttachment;
    const sshAttemptId = pane.protocol === "ssh" && !attachment ? crypto.randomUUID() : null;
    sshAttemptRef.current = sshAttemptId;
    let ended = false;
    let established = false;
    const sessionMessage = (message: string) => {
      const kind = attachment && tmuxFailure(message);
      return kind ? t.tmuxSessions[kind] : message;
    };

    const scheduleReconnect = (nextAttempt: number) => {
      if (nextAttempt > SSH_RECONNECT_LIMIT) return;
      const deadline = performance.now() + SSH_RECONNECT_DELAY_MS;
      const tick = () => {
        reconnectTimerRef.current = undefined;
        if (!isCurrentAttempt() || !useClientPreferences.getState().preferences.sshAutoReconnect) {
          setReconnectSeconds(null);
          return;
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          const panes = collectAllTerminalPanes(useWorkspaceStore.getState().tabs);
          if (panes.some((item) => item.paneId === pane.paneId)) void connect(nextAttempt);
          else setReconnectSeconds(null);
          return;
        }
        setReconnectSeconds(Math.ceil(remaining / 1000));
        reconnectTimerRef.current = window.setTimeout(tick, Math.min(remaining, 1000));
      };
      tick();
    };

    if (sessionIdRef.current) {
      const prev = sessionIdRef.current;
      sessionIdRef.current = null;
      setPaneSessionId(pane.paneId, null);
      void api.closeSession(prev).catch(() => {});
    }

    setHostKeyChallenge(null);
    setRouteEvents([]);
    setStatus("connecting");
    setStatusMsg(t.terminal.connecting);

    channel.onmessage = (ev) => {
      if (!isCurrentAttempt()) return;
      if (ev.type === "sshRoute") {
        setRouteEvents((events) => [...events, ev]);
        return;
      }
      if (ended) return;
      if (ev.type === "data") {
        const chunk = new Uint8Array(ev.bytes);
        if (recordingRef.current.active) {
          const elapsed = Number(((performance.now() - recordingRef.current.startedAt) / 1000).toFixed(4));
          const text = recordingRef.current.decoder.decode(chunk, { stream: true });
          if (text) recordingRef.current.events.push([elapsed, "o", text]);
        }
        term.write(chunk);
      } else if (ev.type === "status") {
        if (ev.state === "connected") {
          established = true;
          setStatus("connected");
          setStatusMsg(ev.message || "");
        } else if (ev.state === "closed" || ev.state === "error") {
          ended = true;
          const sid = sessionIdRef.current;
          sessionIdRef.current = null;
          setPaneSessionId(pane.paneId, null);
          if (sid) void api.closeSession(sid).catch(() => {});
          setStatus(ev.state);
          const message = attachment && ev.state === "closed" ? t.tmuxSessions.terminalClosed : sessionMessage(ev.message || t.terminal.sessionClosed);
          setStatusMsg(message);
          if (sshAttemptId && established && ev.retryable === true) {
            // Save the current buffer cursor before leaving full-screen mode, then reset terminal modes.
            term.write("\x1b7\x1b[?1049l\x1b[!p");
            scheduleReconnect(sid ? 1 : automaticAttempt + 1);
          }
          term.writeln(`\r\n\x1b[90m[${terminalStatusText(message)}]\x1b[0m`);
        } else if (ev.state === "connecting") {
          setStatus("connecting");
          setStatusMsg(ev.message || t.terminal.connecting);
        }
      } else if (ev.type === "zmodemOffer") {
        window.clearTimeout(zmodemDismissTimerRef.current);
        const kind = ev.kind;
        setZmodemState({
          kind,
          phase: "selecting",
          fileName: kind === "rz" ? "选择要上传的文件..." : "选择文件保存目录...",
          bytesTransferred: 0,
          totalBytes: 0,
          speedBytesPerSec: 0,
        });
        void (async () => {
          const sid = sessionIdRef.current;
          if (!sid) return;
          try {
            if (kind === "rz") {
              const selected = await openDialog({
                multiple: true,
                directory: false,
                title: "选择通过 rz 上传的文件",
              });
              const paths = Array.isArray(selected)
                ? selected.filter((p): p is string => typeof p === "string" && p.length > 0)
                : [];
              if (paths.length > 0) {
                await api.zmodemSendFiles(sid, paths);
              } else {
                await api.zmodemCancel(sid);
              }
            } else {
              const selected = await openDialog({
                multiple: false,
                directory: true,
                title: "选择 sz 文件保存目录",
              });
              if (typeof selected === "string" && selected.length > 0) {
                await api.zmodemReceiveDir(sid, selected);
              } else {
                await api.zmodemCancel(sid);
              }
            }
          } catch {
            if (sessionIdRef.current === sid) {
              void api.zmodemCancel(sid).catch(() => {});
            }
          }
        })();
      } else if (ev.type === "zmodemProgress") {
        window.clearTimeout(zmodemDismissTimerRef.current);
        setZmodemState({
          kind: ev.kind,
          phase: "transferring",
          fileName: ev.fileName,
          bytesTransferred: ev.bytesTransferred,
          totalBytes: ev.totalBytes,
          speedBytesPerSec: ev.speedBytesPerSec,
        });
      } else if (ev.type === "zmodemDone") {
        window.clearTimeout(zmodemDismissTimerRef.current);
        setZmodemState((prev) => ({
          kind: ev.kind,
          phase: "done",
          fileName: prev?.fileName ?? "",
          bytesTransferred: prev?.bytesTransferred ?? 0,
          totalBytes: prev?.totalBytes ?? 0,
          speedBytesPerSec: 0,
          status: ev.status,
          message: ev.message,
        }));
        zmodemDismissTimerRef.current = window.setTimeout(() => {
          setZmodemState(null);
        }, 3800);
        if (isTabVisibleRef.current && isActivePaneRef.current) {
          focusTerminal();
        }
      }
    };

    try {
      const cols = term.cols || 80;
      const rows = term.rows || 24;
      let sid: string;
      if (pane.protocol === "local") {
        sid = await api.connectLocalShell(cols, rows, channel);
      } else if (attachment) {
        const tabs = useWorkspaceStore.getState().tabs;
        const sourceConnected = collectAllTerminalPanes(tabs).some((source) =>
          source.protocol === "ssh" && source.sessionId === attachment.sourceSessionId);
        if (!sourceConnected) throw new Error(t.tmuxSessions.sourceClosed);
        sid = await api.attachTmuxSession(attachment.sourceSessionId, attachment.tmuxId, cols, rows, channel);
      } else {
        sid = await api.connectSsh(
          { hostId: pane.hostId, quickConfig: pane.quickConfig, authAttemptId: sshAttemptId ?? undefined },
          cols,
          rows,
          channel,
        );
      }

      if (!isCurrentAttempt() || ended) {
        void api.closeSession(sid).catch(() => {});
        return;
      }

      sessionIdRef.current = sid;
      established = true;
      setPaneSessionId(pane.paneId, sid);
      setStatus("connected");
      if (term.cols !== cols || term.rows !== rows) {
        void api.resizeSession(sid, term.cols, term.rows).catch(() => {});
      }
      if (!automaticAttempt && isTabVisibleRef.current && isActivePaneRef.current) {
        focusTerminal();
      }
    } catch (err) {
      if (!isCurrentAttempt() || ended) return;
      ended = true;
      const challenge = parseHostKeyChallenge(err);
      if (challenge) {
        setHostKeyChallenge(challenge);
        setStatus("error");
        setStatusMsg(challenge.hostPort);
        return;
      }
      setStatus("error");
      const detail = err instanceof Error ? err.message : String(err);
      const transient = sshAttemptId && detail.startsWith(SSH_TRANSIENT_CONNECT);
      const message = sessionMessage(transient ? detail.slice(SSH_TRANSIENT_CONNECT.length).trim() : detail);
      setStatusMsg(message);
      term.writeln(`\r\n\x1b[31m${attachment ? "" : "Connection error: "}${terminalStatusText(message)}\x1b[0m`);
      if (transient && automaticAttempt > 0) scheduleReconnect(automaticAttempt + 1);
    } finally {
      if (sshAttemptRef.current === sshAttemptId) sshAttemptRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.paneId, pane.protocol, pane.hostId, pane.quickConfig, pane.tmuxAttachment, focusTerminal, cancelReconnect]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const prefs = useClientPreferences.getState().preferences;
    const palette = (TERMINAL_THEMES[terminalTheme] ?? TERMINAL_THEMES["tokyo-night"]).theme;
    const term = new Terminal({
      cursorBlink: prefs.blink,
      cursorStyle: prefs.cursor,
      fontSize,
      fontFamily: resolveTerminalFontFamily(prefs.fontFamily),
      fontWeight: prefs.fontWeight,
      fontWeightBold: prefs.fontWeightBold,
      drawBoldTextInBrightColors: prefs.drawBoldInBrightColors,
      lineHeight: prefs.lineHeight,
      letterSpacing: prefs.letterSpacing,
      scrollback: prefs.scrollback,
      customGlyphs: true,
      fastScrollModifier: "alt",
      scrollSensitivity: 1.5,
      smoothScrollDuration: 0,
      allowProposedApi: true,
      allowTransparency: wallpaperStrength > 0,
      theme: terminalWallpaperTheme(palette, wallpaperStrength),
    });

    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    const linksAddon = new WebLinksAddon();

    term.loadAddon(fitAddon);
    term.loadAddon(searchAddon);
    term.loadAddon(linksAddon);
    term.open(el);

    termRef.current = term;
    fitRef.current = fitAddon;
    searchAddonRef.current = searchAddon;
    const logMarkers = markTerminalLogs(term, isTabVisible && highlightLogs);
    logMarkersRef.current = logMarkers;
    syncFit();
    if (wallpaperStrength === 0) {
      void import("@xterm/addon-webgl").then(({ WebglAddon }) => {
        if (termRef.current !== term || webglRef.current || useAppearanceStore.getState().wallpaper) return;
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          webgl.dispose();
          if (webglRef.current === webgl) webglRef.current = null;
        });
        term.loadAddon(webgl);
        webglRef.current = webgl;
      }).catch(() => {
        // The DOM renderer remains active when WebGL is unavailable.
      });
    }

    const encoder = new TextEncoder();
    let inFlight = false;
    let pendingSid: string | null = null;
    let pendingBroadcastKey = "";
    let pendingBroadcastTo: string[] | undefined;
    let pendingChunks: Uint8Array[] = [];
    let pendingWaiters: Array<{ resolve: (ok: boolean) => void; reject: (err: unknown) => void }> = [];

    const mergeChunks = (chunks: Uint8Array[]): Uint8Array => {
      if (chunks.length === 1) return chunks[0];
      let total = 0;
      for (const c of chunks) total += c.length;
      const out = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
      }
      return out;
    };

    const drainQueue = () => {
      if (inFlight || pendingChunks.length === 0 || !pendingSid) return;
      inFlight = true;
      const sid = pendingSid;
      const broadcastTo = pendingBroadcastTo;
      const payload = mergeChunks(pendingChunks);
      const waiters = pendingWaiters;
      pendingChunks = [];
      pendingWaiters = [];

      const op =
        sessionIdRef.current !== sid
          ? Promise.resolve(false)
          : (broadcastTo
              ? api.broadcastWriteSessions(broadcastTo, payload)
              : api.writeSession(sid, payload)
            ).then(() => true);

      void op.then(
        (ok) => {
          inFlight = false;
          for (const w of waiters) w.resolve(ok);
          if (pendingChunks.length > 0) drainQueue();
        },
        (err) => {
          inFlight = false;
          for (const w of waiters) w.reject(err);
          if (pendingChunks.length > 0) drainQueue();
        }
      );
    };

    const enqueueInput = (sid: string, getBytes: () => Uint8Array | null, broadcastTo?: string[]) => {
      const bytes = getBytes();
      if (!bytes || bytes.length === 0) return Promise.resolve(false);
      const bKey = broadcastTo ? broadcastTo.join(",") : "";
      if (pendingChunks.length > 0 && (pendingSid !== sid || pendingBroadcastKey !== bKey)) {
        // Different target while queued — flush current batch on next cycle after resetting target cleanly.
        const prevChunks = pendingChunks;
        const prevSid = pendingSid;
        const prevBroadcast = pendingBroadcastTo;
        const prevWaiters = pendingWaiters;
        pendingChunks = [];
        pendingWaiters = [];
        if (prevSid && prevChunks.length > 0) {
          const prevPayload = mergeChunks(prevChunks);
          void (prevBroadcast
            ? api.broadcastWriteSessions(prevBroadcast, prevPayload)
            : api.writeSession(prevSid, prevPayload)
          ).then(
            () => prevWaiters.forEach((w) => w.resolve(true)),
            (err) => prevWaiters.forEach((w) => w.reject(err))
          );
        }
      }
      pendingSid = sid;
      pendingBroadcastKey = bKey;
      pendingBroadcastTo = broadcastTo;
      pendingChunks.push(bytes);
      return new Promise<boolean>((resolve, reject) => {
        pendingWaiters.push({ resolve, reject });
        drainQueue();
      });
    };

    const sendInput = (bytes: Uint8Array) => {
      const sid = sessionIdRef.current;
      if (!sid) return;

      const wsState = useWorkspaceStore.getState();
      let broadcastTo: string[] | undefined;
      if (wsState.broadcastEnabled && !exclusivePaste.current) {
        const targets = resolveBroadcastTargetPanes(wsState);
        if (targets.some((item) => item.paneId === pane.paneId)) {
          broadcastTo = Array.from(
            new Set([
              sid,
              ...targets
                .map((item) => item.sessionId)
                .filter((id): id is string => Boolean(id)),
            ])
          );
        }
      }

      void enqueueInput(sid, () => bytes, broadcastTo).catch((err) => {
        if (sessionIdRef.current === sid) {
          setStatus("error");
          setStatusMsg(String(err));
        }
      });
    };
    const dataDisposable = term.onData((text) => sendInput(encoder.encode(text)));
    const binaryDisposable = term.onBinary((data) =>
      sendInput(Uint8Array.from(data, (byte) => byte.charCodeAt(0)))
    );
    const selectionDisposable = term.onSelectionChange(() => {
      if (!useClientPreferences.getState().preferences.copyOnSelect) return;
      const selected = term.getSelection();
      if (selected) void navigator.clipboard?.writeText(selected).catch(() => {});
    });

    const reviewClipboard = (event: ClipboardEvent) => {
      if (!useClientPreferences.getState().preferences.confirmMultilinePaste) return;
      const text = event.clipboardData?.getData("text/plain");
      const sessionId = sessionIdRef.current;
      if (!sessionId || !text || !/[\r\n]/.test(text)) return;
      event.preventDefault();
      event.stopPropagation();
      setPasteReview({ text, sessionId });
    };
    el.addEventListener("paste", reviewClipboard, true);

    const unregisterQuickCommands = registerQuickCommandSender(pane.paneId, async (sid, command, run, pauseBroadcast) => {
      const sent = await enqueueInput(sid, () => {
        const state = useWorkspaceStore.getState();
        const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
        if (activeTab?.activePaneId !== pane.paneId || activeTab.viewMode === "files") return null;
        if (!run && state.broadcastEnabled) {
          if (!pauseBroadcast) return null;
          state.setBroadcastEnabled(false);
        }
        const paste = term.modes.bracketedPasteMode && !term.options.ignoreBracketedPasteMode
          ? `\x1b[200~${command}\x1b[201~` : command;
        return encoder.encode(run ? `${paste}\r` : paste);
      });
      if (sent && sessionIdRef.current === sid && isTabVisibleRef.current && isActivePaneRef.current) focusTerminal();
      return sent;
    });

    const unregisterContextReader = registerTerminalContextReader(pane.paneId, () => {
      const buf = term.buffer.active;
      const lines: string[] = [];
      const start = Math.max(0, buf.length - 45);
      for (let i = start; i < buf.length; i++) {
        const line = buf.getLine(i)?.translateToString(true) ?? "";
        if (line.trim()) lines.push(line);
      }
      return lines.slice(-40).join("\n");
    });

    const resizeDisposable = term.onResize(({ cols, rows }) => {
      const sid = sessionIdRef.current;
      if (sid) {
        void api.resizeSession(sid, cols, rows).catch(() => {});
      }
    });

    // Synchronous resize before browser paint eliminates 1-frame canvas flash on split/view toggle
    const observer = new ResizeObserver(() => {
      syncFit();
    });
    observer.observe(el);

    void startSession();

    return () => {
      attemptRef.current = null;
      clearReconnectTimer();
      const pendingSsh = sshAttemptRef.current;
      sshAttemptRef.current = null;
      if (pendingSsh) void api.cancelSshAttempt(pendingSsh).catch(() => {});
      termRef.current = null;
      fitRef.current = null;
      searchAddonRef.current = null;
      logMarkersRef.current = null;
      logMarkers.dispose();
      observer.disconnect();
      unregisterQuickCommands();
      unregisterContextReader();
      dataDisposable.dispose();
      binaryDisposable.dispose();
      selectionDisposable.dispose();
      webglRef.current?.dispose();
      webglRef.current = null;
      el.removeEventListener("paste", reviewClipboard, true);
      resizeDisposable.dispose();
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid) {
        void api.closeSession(sid).catch(() => {});
      }
      term.dispose();
    };
    // Mount once per paneId
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane.paneId]);

  const handleFind = (next: boolean) => {
    if (!searchTerm) return;
    if (next) {
      searchAddonRef.current?.findNext(searchTerm);
    } else {
      searchAddonRef.current?.findPrevious(searchTerm);
    }
  };

  const handleTrustHostKey = async () => {
    if (!hostKeyChallenge || hostKeyChallenge.status === "mismatch") return;
    const attempt = attemptRef.current;
    try {
      await api.trustHostKey(
        hostKeyChallenge.hostPort,
        hostKeyChallenge.algorithm,
        hostKeyChallenge.fingerprint
      );
      if (attemptRef.current === attempt) await startSession();
    } catch (err) {
      if (attemptRef.current !== attempt) return;
      setStatus("error");
      setStatusMsg(String(err));
      setHostKeyChallenge(null);
    }
  };

  // Deduplicated secondary badge text: never repeat root@192.168.40.22 twice!
  const secondaryText = useMemo(() => {
    if (status === "connecting" && routeProgress) return routeProgress;
    if (status !== "connected") {
      return statusMsg || "";
    }
    if (pane.protocol === "local") {
      return statusMsg && statusMsg !== pane.title ? statusMsg : "";
    }
    if (pane.subtitle && pane.subtitle !== pane.title) {
      return pane.subtitle;
    }
    return "";
  }, [status, statusMsg, pane.protocol, pane.subtitle, pane.title, routeProgress]);
  const metricsSessionId = showServerMetrics && isTabVisible && status === "connected" && pane.protocol === "ssh"
    ? pane.sessionId : null;

  function closePaste(approve: boolean) {
    const state = useWorkspaceStore.getState();
    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    const isTarget = active?.id === tabId && active.activePaneId === pane.paneId && active.viewMode !== "files";
    setPasteReview(undefined);
    if (!isTarget) return;
    if (approve && pasteReview && sessionIdRef.current === pasteReview.sessionId) {
      exclusivePaste.current = true;
      try { termRef.current?.paste(pasteReview.text); }
      finally { exclusivePaste.current = false; }
    }
    requestAnimationFrame(() => {
      if (isTabVisibleRef.current && isActivePaneRef.current) focusTerminal();
    });
  }

  function pasteFromClipboard() {
    const term = termRef.current;
    const sessionId = sessionIdRef.current;
    if (!term || !sessionId || !isTabVisibleRef.current || !isActivePaneRef.current || !navigator.clipboard?.readText) return;
    void navigator.clipboard.readText().then((text) => {
      if (!text || sessionIdRef.current !== sessionId || !isTabVisibleRef.current || !isActivePaneRef.current) return;
      if (useClientPreferences.getState().preferences.confirmMultilinePaste && /[\r\n]/.test(text)) {
        setPasteReview({ text, sessionId });
        return;
      }
      term.paste(text);
      term.focus();
    }).catch(() => {});
  }

  function toggleRecording() {
    const term = termRef.current;
    if (!term) return;
    if (!recordingRef.current.active) {
      recordingRef.current = {
        active: true,
        startedAt: performance.now(),
        decoder: new TextDecoder(),
        events: [],
      };
      setRecording(true);
      return;
    }
    recordingRef.current.active = false;
    setRecording(false);
    const header = JSON.stringify({
      version: 2,
      width: term.cols || 80,
      height: term.rows || 24,
      timestamp: Math.floor(Date.now() / 1000),
      title: pane.title,
    });
    const body = recordingRef.current.events.map((ev) => JSON.stringify(ev)).join("\n");
    const cast = `${header}\n${body}\n`;
    recordingRef.current.events = [];
    const safeName = `${pane.title.replace(/[^\w.-]+/g, "_") || "session"}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.cast`;
    void api.saveWorkspaceFile(safeName, cast).catch(() => {});
  }

  function exportBufferLog() {
    const term = termRef.current;
    if (!term) return;
    const buffer = term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i++) {
      const line = buffer.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    const content = `${lines.join("\n").replace(/\n+$/, "")}\n`;
    const safeName = `${pane.title.replace(/[^\w.-]+/g, "_") || "session"}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}`;
    void api.saveWorkspaceFile(safeName, content).catch(() => {});
  }

  function handleTerminalContextMenu(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    setActivePane(tabId, pane.paneId);
    const term = termRef.current;
    if (!term) return;

    const { rightClickPaste } = useClientPreferences.getState().preferences;
    if (rightClickPaste) {
      if (term.hasSelection()) {
        const selected = term.getSelection();
        if (selected) void navigator.clipboard?.writeText(selected).catch(() => {});
        term.clearSelection();
      } else {
        pasteFromClipboard();
      }
      return;
    }

    const hasSel = term.hasSelection();
    const isZh = useSettingsStore.getState().resolvedLocale === "zh";
    setTermMenu({
      x: event.clientX,
      y: event.clientY,
      items: [
        {
          id: "copy",
          label: isZh ? "复制选中内容" : "Copy Selection",
          icon: <Copy className="w-3.5 h-3.5" />,
          disabled: !hasSel,
          onClick: () => {
            const selected = term.getSelection();
            if (selected) void navigator.clipboard?.writeText(selected).catch(() => {});
            term.focus();
          },
        },
        {
          id: "paste",
          label: isZh ? "粘贴" : "Paste",
          icon: <Clipboard className="w-3.5 h-3.5" />,
          disabled: !sessionIdRef.current,
          onClick: pasteFromClipboard,
        },
        {
          id: "select-all",
          label: isZh ? "全选终端输出" : "Select All",
          icon: <TextSelect className="w-3.5 h-3.5" />,
          onClick: () => {
            term.selectAll();
            term.focus();
          },
        },
        {
          id: "clear",
          label: isZh ? "清空屏幕" : "Clear Screen",
          icon: <Eraser className="w-3.5 h-3.5" />,
          onClick: () => {
            term.clear();
            term.focus();
          },
        },
        { id: "div-1", divider: true },
        {
          id: "split-right",
          label: t.terminal.splitRight.split(" (")[0],
          icon: <Columns2 className="w-3.5 h-3.5" />,
          shortcut: SHORTCUTS.splitRight,
          onClick: () => splitPane(tabId, pane.paneId, "horizontal"),
        },
        {
          id: "split-down",
          label: t.terminal.splitDown.split(" (")[0],
          icon: <Rows2 className="w-3.5 h-3.5" />,
          shortcut: SHORTCUTS.splitDown,
          onClick: () => splitPane(tabId, pane.paneId, "vertical"),
        },
        { id: "div-2", divider: true },
        {
          id: "export-log",
          label: isZh ? "导出终端缓冲日志" : "Export Buffer Log",
          icon: <Download className="w-3.5 h-3.5" />,
          onClick: exportBufferLog,
        },
        {
          id: "toggle-recording",
          label: recording
            ? isZh
              ? "停止录制并导出 (.cast)"
              : "Stop & Export Recording (.cast)"
            : isZh
              ? "开始会话录制 (.cast)"
              : "Record Session (.cast)",
          icon: <Radio className={`w-3.5 h-3.5 ${recording ? "text-rose-400" : ""}`} />,
          onClick: toggleRecording,
        },
      ],
    });
  }

  function startPaneDrag(event: React.PointerEvent<HTMLDivElement>) {
    if (!hasMultiplePanes || !event.isPrimary || event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button")) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    let dragging = false;

    const findDropTarget = (ev: PointerEvent) => {
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>("[data-dock-pane]");
      const targetTabId = hit?.dataset.dockTab;
      const targetPaneId = hit?.dataset.dockPane;
      if (!hit || targetTabId !== tabId || !targetPaneId || targetPaneId === pane.paneId) return null;
      const rect = hit.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      const x = (ev.clientX - rect.left) / rect.width;
      const y = (ev.clientY - rect.top) / rect.height;
      const horizontal: [DockSide, number] = x < 0.5 ? ["left", x] : ["right", 1 - x];
      const vertical: [DockSide, number] = y < 0.5 ? ["top", y] : ["bottom", 1 - y];
      return {
        tabId,
        paneId: targetPaneId,
        side: horizontal[1] <= vertical[1] ? horizontal[0] : vertical[0],
      };
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      if (dragging) useTabDockingStore.getState().clear();
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
        dragging = true;
        useTabDockingStore.getState().startPane(tabId, pane.paneId);
      }
      ev.preventDefault();
      useTabDockingStore.getState().preview(findDropTarget(ev));
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (dragging) {
        const hit = findDropTarget(ev);
        if (hit) relocatePane(tabId, pane.paneId, hit.paneId, hit.side);
      }
      cleanup();
    };

    const onCancel = () => cleanup();

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
  }

  return (
    <div
      onMouseDown={() => setActivePane(tabId, pane.paneId)}
      className={`terminal-pane group relative w-full h-full flex flex-col overflow-hidden ${
        isSyncedPane
          ? "ring-1 ring-inset ring-amber-400/50"
          : hasMultiplePanes && isActivePane
            ? "ring-1 ring-inset ring-sky-400/40"
            : ""
      }`}
      style={{ backgroundColor: wallpaperStrength > 0 ? "transparent" : (TERMINAL_THEMES[terminalTheme] ?? TERMINAL_THEMES["tokyo-night"]).theme.background }}
    >
      <div
        data-metrics={metricsSessionId ? "" : undefined}
        className="terminal-pane-header shrink-0 select-none"
      >
        <div
          onPointerDown={startPaneDrag}
          title={hasMultiplePanes ? (useSettingsStore.getState().resolvedLocale === "zh" ? "拖动标题栏调整窗格位置" : "Drag header to relocate pane") : undefined}
          className={`terminal-pane-identity flex items-center gap-2 min-w-0 text-[11px] ${hasMultiplePanes ? "cursor-grab active:cursor-grabbing touch-none" : ""}`}
        >
          {hasMultiplePanes && (
            <GripVertical className="w-3 h-3 shrink-0 text-[var(--nt-text-3)] opacity-60 group-hover:opacity-100" aria-hidden="true" />
          )}
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${
              status === "connected"
                ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.75)]"
                : status === "connecting"
                  ? "bg-amber-400 animate-pulse"
                  : "bg-rose-400"
            }`}
          />
          <span
            title={pane.title}
            className="terminal-pane-name font-semibold truncate text-[var(--nt-text-1)]"
          >
            {pane.title}
          </span>
          {secondaryText && (
            <span
              title={secondaryText}
              style={{
                color: status === "error" ? "var(--nt-rose-text)" : "var(--nt-text-3)",
                backgroundColor: "var(--nt-bg-subtle)",
              }}
              className="terminal-pane-endpoint text-[10px] font-mono px-1.5 py-0.2 rounded truncate max-w-[260px]"
            >
              {secondaryText}
            </span>
          )}
          {isSyncedPane && (
            <span
              style={{
                backgroundColor: "var(--nt-amber-bg)",
                color: "var(--nt-amber-text)",
                borderColor: "var(--nt-amber-border)",
              }}
              className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded border text-[9px] font-bold uppercase tracking-wider shrink-0"
            >
              <Radio className="w-2.5 h-2.5 animate-pulse" />
              <span>{t.terminal.syncBadge}</span>
            </span>
          )}
        </div>

        {metricsSessionId && <LiveServerMetrics sessionId={metricsSessionId} title={pane.title} />}

        <div className="terminal-pane-actions flex items-center gap-0.5 shrink-0">
          {hasMultiplePanes && (
            <button
              type="button"
              onClick={() => undockPaneToTab(tabId, pane.paneId)}
              title={useSettingsStore.getState().resolvedLocale === "zh" ? "拆分为独立标签页" : "Undock to Standalone Tab"}
              aria-label={useSettingsStore.getState().resolvedLocale === "zh" ? "拆分为独立标签页" : "Undock to Standalone Tab"}
              className="p-1 rounded-md text-[var(--nt-text-3)] hover:text-[var(--nt-sky-text)] hover:bg-[var(--nt-bg-hover)] cursor-pointer"
            >
              <ExternalLink className="w-3 h-3" />
            </button>
          )}
          {showRouteDetails && (
            <button
              ref={routeToggleRef}
              type="button"
              aria-label={t.route.title}
              aria-expanded={routeOpen}
              aria-controls={routeOpen ? routeId : undefined}
              title={t.route.title}
              onMouseDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={() => setRouteOpen((open) => !open)}
              onKeyDown={(event) => {
                if (routeOpen && event.key === "Escape") {
                  event.stopPropagation();
                  setRouteOpen(false);
                }
              }}
              className={`p-1 rounded-md cursor-pointer hover:bg-[var(--nt-bg-hover)] focus-visible:ring-1 focus-visible:ring-sky-400 ${
                routeOpen ? "text-[var(--nt-sky-text)] bg-[var(--nt-sky-bg)]" : "text-[var(--nt-text-3)]"
              }`}
            >
              <Route className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
          <button ref={logToggleRef} type="button" title={t.terminalLogs.title} aria-label={t.terminalLogs.title}
            aria-expanded={logsOpen}
            onClick={(event) => {
              event.stopPropagation();
              if (logsOpen) setLogsOpen(false);
              else openLogs();
            }}
            className={`p-1 rounded-md cursor-pointer focus-visible:ring-1 focus-visible:ring-sky-400 ${logsOpen
              ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]"
              : "text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)]"}`}>
            <ListFilter className="w-3 h-3" aria-hidden="true" />
          </button>
          {(status === "closed" || status === "error") && !hostKeyChallenge && !pane.tmuxAttachment && reconnectSeconds === null && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                void startSession();
              }}
              style={{
                backgroundColor: "var(--nt-sky-bg)",
                color: "var(--nt-sky-text)",
                borderColor: "var(--nt-sky-border)",
              }}
              className="flex items-center gap-1 px-2 py-0.5 rounded-md border text-[10px] font-semibold mr-1 cursor-pointer"
            >
              <RefreshCw className="w-2.5 h-2.5" />
              <span>{t.terminal.reconnect}</span>
            </button>
          )}
          <button
            onClick={(e) => {
              e.stopPropagation();
              setLogsOpen(false);
              setSearchOpen((v) => !v);
            }}
            title={t.terminal.findBtn}
            style={{ color: "var(--nt-text-3)" }}
            className="p-1 rounded-md hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] cursor-pointer"
          >
            <Search className="w-3 h-3" />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              splitPane(tabId, pane.paneId, "horizontal");
            }}
            title={`${t.terminal.splitRight.split(" (")[0]} (${SHORTCUTS.splitRight})`}
            style={{ color: "var(--nt-text-3)" }}
            className="p-1 rounded-md hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] cursor-pointer"
          >
            <Columns2 className="w-3 h-3" />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              splitPane(tabId, pane.paneId, "vertical");
            }}
            title={`${t.terminal.splitDown.split(" (")[0]} (${SHORTCUTS.splitDown})`}
            style={{ color: "var(--nt-text-3)" }}
            className="p-1 rounded-md hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] cursor-pointer"
          >
            <Rows2 className="w-3 h-3" />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              cancelReconnect();
              void closePane(tabId, pane.paneId);
            }}
            title={t.terminal.closePane}
            style={{ color: "var(--nt-text-3)" }}
            className="p-1 rounded-md hover:bg-rose-500/20 hover:text-rose-400 cursor-pointer"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>

      {showRouteDetails && routeOpen && (
        <section
          id={routeId}
          ref={routePanelRef}
          aria-labelledby={`${routeId}-title`}
          tabIndex={0}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setRouteOpen(false);
              routeToggleRef.current?.focus();
            }
          }}
          className="max-h-[min(11rem,35%)] shrink-0 overflow-y-auto border-b border-[var(--nt-border-subtle)] bg-[var(--nt-bg-pane-toolbar)] px-3 py-2.5 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sky-400"
        >
          <h3 id={`${routeId}-title`} className="text-xs font-semibold text-[var(--nt-text-1)]">
            {t.route.title}
          </h3>
          {status === "connecting" && (
            <p className="mt-1 text-[11px] text-[var(--nt-text-2)]">{routeProgress || t.route.waiting}</p>
          )}
          {(status === "error" || status === "closed") && statusMsg && !hostKeyChallenge && (
            <p className="mt-1 break-words text-[11px] text-[var(--nt-rose-text)]">{statusMsg}</p>
          )}
          {routeHops.length > 0 && (
            <ol className="mt-2 grid gap-2">
              {routeHops.map((events) => {
                const [first] = events;
                return (
                  <li key={first.hop} className="border-l border-[var(--nt-sky-border)] pl-2">
                    <div className="flex flex-wrap items-baseline gap-x-2 text-[11px]">
                      <strong className="break-all font-mono font-medium text-[var(--nt-text-1)]">
                        {routeEndpoint(first)}
                      </strong>
                      <span className="text-[var(--nt-text-3)]">{t.route.hop(first.hop, first.total)}</span>
                    </div>
                    <ol className="flex flex-wrap gap-1.5 pt-1">
                      {events.map((event, index) => {
                        const latest = event === latestRouteEvent;
                        return (
                          <li
                            key={index}
                            aria-current={latest ? "step" : undefined}
                            className={`rounded px-1.5 py-0.5 text-[10px] ${
                              latest && status === "error" ? "bg-[var(--nt-rose-bg)] text-[var(--nt-rose-text)]"
                                : latest ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]"
                                : "bg-[var(--nt-bg-subtle)] text-[var(--nt-text-3)]"
                            }`}
                          >
                            {t.route.stages[event.stage]}
                          </li>
                        );
                      })}
                    </ol>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      )}

      <div className="relative flex-1 w-full min-h-0 overflow-hidden">
        {reconnectSeconds !== null && (
          <div className="absolute top-2 left-2 z-10 flex max-w-[calc(100%-1rem)] flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-[var(--nt-amber-border)] bg-[var(--nt-bg-popover)] px-2 py-1 text-[11px] shadow-lg">
            <span className="tabular-nums text-[var(--nt-amber-text)]" role="timer">{t.terminal.reconnectCountdown(reconnectSeconds)}</span>
            <button type="button" className="chrome-menu-action !w-auto text-[var(--nt-sky-text)]" onClick={() => void startSession()}>{t.terminal.reconnectNow}</button>
            <button type="button" className="chrome-menu-action !w-auto" aria-label={t.terminal.cancelReconnect} onClick={cancelReconnect}>{t.modal.cancel}</button>
          </div>
        )}
        {/* Inline Search Bar */}
        {searchOpen && (
          <div
            style={{
              backgroundColor: "var(--nt-bg-popover)",
              borderColor: "var(--nt-border-strong)",
            }}
            className="absolute top-2 right-3 z-20 flex items-center gap-1.5 backdrop-blur-md border rounded-xl px-2.5 py-1.5 shadow-xl"
          >
            <input
              autoFocus
              type="text"
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                searchAddonRef.current?.findNext(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleFind(!e.shiftKey);
                if (e.key === "Escape") setSearchOpen(false);
              }}
              placeholder={t.terminal.searchInOutput}
              style={{ color: "var(--nt-text-1)" }}
              className="w-40 bg-transparent text-xs focus:outline-none"
            />
            <button
              onClick={() => handleFind(false)}
              style={{
                backgroundColor: "var(--nt-bg-subtle)",
                color: "var(--nt-text-2)",
              }}
              className="px-1.5 py-0.5 text-[10px] rounded hover:opacity-80 cursor-pointer"
            >
              {t.terminal.prev}
            </button>
            <button
              onClick={() => handleFind(true)}
              style={{
                backgroundColor: "var(--nt-bg-subtle)",
                color: "var(--nt-text-2)",
              }}
              className="px-1.5 py-0.5 text-[10px] rounded hover:opacity-80 cursor-pointer"
            >
              {t.terminal.next}
            </button>
            <button
              onClick={() => setSearchOpen(false)}
              style={{ color: "var(--nt-text-3)" }}
              className="hover:text-[var(--nt-text-1)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Host Key Verification Overlay (TOFU / MITM Protection) */}
        {hostKeyChallenge && (
          <div
            style={{ backgroundColor: "var(--nt-backdrop)" }}
            className="absolute inset-0 z-30 flex overflow-y-auto backdrop-blur-md p-6"
          >
            <div
              style={{
                backgroundColor: "var(--nt-bg-modal)",
                borderColor:
                  hostKeyChallenge.status === "mismatch"
                    ? "rgba(244, 63, 94, 0.55)"
                    : "var(--nt-sky-border)",
              }}
              className="m-auto max-w-md w-full rounded-2xl p-5 border shadow-2xl space-y-4"
            >
              <div className="flex items-start gap-3">
                {hostKeyChallenge.status === "mismatch" ? (
                  <ShieldAlert className="w-6 h-6 text-rose-500 shrink-0 mt-0.5" />
                ) : (
                  <ShieldCheck className="w-6 h-6 text-sky-500 shrink-0 mt-0.5" />
                )}
                <div>
                  <h3
                    style={{ color: "var(--nt-text-1)" }}
                    className="text-sm font-semibold"
                  >
                    {hostKeyChallenge.status === "mismatch"
                      ? t.terminal.hostKeyMismatchTitle
                      : t.terminal.hostKeyUnknownTitle}
                  </h3>
                  {challengeHop && (
                    <p className="mt-1 text-xs font-medium text-[var(--nt-text-1)]">{challengeHop}</p>
                  )}
                  <p
                    style={{ color: "var(--nt-text-2)" }}
                    className="text-xs mt-1 leading-relaxed"
                  >
                    {hostKeyChallenge.status === "mismatch"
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
                  <span style={{ color: "var(--nt-text-1)" }}>
                    {hostKeyChallenge.hostPort}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span style={{ color: "var(--nt-text-3)" }}>
                    {t.terminal.hostKeyAlgorithm}:
                  </span>
                  <span style={{ color: "var(--nt-sky-text)" }}>
                    {hostKeyChallenge.algorithm}
                  </span>
                </div>
                <div
                  style={{ borderColor: "var(--nt-border-subtle)" }}
                  className="pt-1 border-t"
                >
                  <div style={{ color: "var(--nt-text-3)" }} className="mb-0.5">
                    {t.terminal.hostKeyFingerprint}:
                  </div>
                  <div style={{ color: "var(--nt-amber-text)" }} className="break-all">
                    {hostKeyChallenge.fingerprint}
                  </div>
                </div>
                {hostKeyChallenge.expectedFingerprint && (
                  <div
                    style={{ borderColor: "var(--nt-border-subtle)" }}
                    className="pt-1 border-t"
                  >
                    <div style={{ color: "var(--nt-text-3)" }} className="mb-0.5">
                      {t.terminal.hostKeyExpected}:
                    </div>
                    <div style={{ color: "var(--nt-emerald-text)" }} className="break-all">
                      {hostKeyChallenge.expectedFingerprint}
                    </div>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  onClick={() => setHostKeyChallenge(null)}
                  style={{
                    backgroundColor: "var(--nt-bg-subtle)",
                    color: "var(--nt-text-2)",
                  }}
                  className="h-8 px-3.5 rounded-xl hover:opacity-85 text-xs cursor-pointer"
                >
                  {hostKeyChallenge.status === "mismatch"
                    ? t.terminal.closeWarning
                    : t.modal.cancel}
                </button>
                {hostKeyChallenge.status === "unknown" && (
                  <button
                    onClick={() => void handleTrustHostKey()}
                    className="h-8 px-4 rounded-xl bg-sky-500 hover:bg-sky-400 text-white text-xs font-semibold cursor-pointer"
                  >
                    {t.terminal.trustAndConnect}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {pasteReview && isActivePane && isTabVisible && (
          <div className="absolute inset-0 z-30 grid place-items-center bg-[var(--nt-backdrop)] p-2.5">
            <section role="dialog" aria-modal="true" aria-labelledby={pasteTitleId}
              className="flex max-h-full w-full max-w-[410px] flex-col overflow-hidden rounded-xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] shadow-xl"
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Escape") closePaste(false);
                if (event.key === "Tab") {
                  const actions = event.currentTarget.querySelectorAll("button");
                  event.preventDefault();
                  (event.target === actions[0] ? actions[1] : actions[0])?.focus();
                }
              }}>
              <header className="border-b border-[var(--nt-border-subtle)] p-3">
                <h3 id={pasteTitleId} className="flex items-center gap-2 text-sm font-semibold"><ClipboardCheck size={16} aria-hidden="true" />{t.clientSettings.pasteTitle}</h3>
                <p className="mt-1 truncate text-xs text-[var(--nt-text-3)]" title={pane.subtitle ?? pane.title}>{t.clientSettings.pasteTarget(pane.title)}</p>
              </header>
              <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all px-3 py-2.5 font-mono text-xs text-[var(--nt-text-2)]">{pasteReview.text.slice(0, 2000)}{pasteReview.text.length > 2000 ? "…" : ""}</pre>
              <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--nt-border-subtle)] px-3 py-2">
                <button ref={pasteCancelRef} type="button" className="chrome-menu-action !w-auto" onClick={() => closePaste(false)}>{t.modal.cancel}</button>
                <button type="button" className="chrome-menu-action !w-auto bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" onClick={() => closePaste(true)}>{t.clientSettings.pasteAccept}</button>
              </footer>
            </section>
          </div>
        )}

        {/* xterm mount container */}
        <div
          ref={containerRef}
          onContextMenu={handleTerminalContextMenu}
          style={{ padding: PADDING_PX_MAP[terminalPadding] }}
          className="w-full h-full overflow-hidden box-border"
        />
        {zmodemState && (
          <div className="pointer-events-auto absolute bottom-3 left-1/2 -translate-x-1/2 z-20 w-[min(420px,calc(100%-24px))] rounded-xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)]/95 backdrop-blur-md shadow-2xl px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                {zmodemState.kind === "rz" ? (
                  <Upload className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                ) : (
                  <Download className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                )}
                <span className="font-mono text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-[var(--nt-bg-subtle)] text-[var(--nt-text-2)] shrink-0">
                  {zmodemState.kind}
                </span>
                <span className="truncate font-medium text-[var(--nt-text-1)]" title={zmodemState.message || zmodemState.fileName}>
                  {zmodemState.phase === "done" ? zmodemState.message : zmodemState.fileName}
                </span>
              </div>
              {zmodemState.phase === "done" ? (
                <button
                  type="button"
                  onClick={() => setZmodemState(null)}
                  className="p-1 rounded hover:bg-[var(--nt-bg-hover)] text-[var(--nt-text-3)] cursor-pointer shrink-0"
                  title="关闭"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    const sid = sessionIdRef.current;
                    if (sid) void api.zmodemCancel(sid).catch(() => {});
                  }}
                  className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-rose-500/15 text-rose-400 hover:bg-rose-500/25 cursor-pointer shrink-0"
                >
                  取消
                </button>
              )}
            </div>
            {zmodemState.phase === "transferring" && (
              <div className="mt-2 space-y-1">
                <div className="h-1.5 w-full rounded-full bg-[var(--nt-bg-subtle)] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-150 ${
                      zmodemState.kind === "rz" ? "bg-sky-500" : "bg-emerald-500"
                    }`}
                    style={{
                      width: `${
                        zmodemState.totalBytes > 0
                          ? Math.min(100, Math.round((zmodemState.bytesTransferred / zmodemState.totalBytes) * 100))
                          : 100
                      }%`,
                    }}
                  />
                </div>
                <div className="flex items-center justify-between text-[10px] font-mono text-[var(--nt-text-3)]">
                  <span>
                    {formatBytes(zmodemState.bytesTransferred)}
                    {zmodemState.totalBytes > 0 ? ` / ${formatBytes(zmodemState.totalBytes)}` : ""}
                  </span>
                  <span>
                    {zmodemState.speedBytesPerSec > 0 ? `${formatBytes(zmodemState.speedBytesPerSec)}/s` : ""}
                  </span>
                </div>
              </div>
            )}
          </div>
        )}
        {termMenu && (
          <ContextMenu
            x={termMenu.x}
            y={termMenu.y}
            items={termMenu.items}
            onClose={() => setTermMenu(null)}
          />
        )}
        {logsOpen && termRef.current && (
          <Suspense fallback={null}>
            <TerminalLogPanel terminal={termRef.current} isVisible={isTabVisible}
              onClose={() => {
                setLogsOpen(false);
                logToggleRef.current?.focus();
              }}
              onLocate={() => {
                setLogsOpen(false);
                termRef.current?.focus();
              }} />
          </Suspense>
        )}
      </div>
    </div>
  );
};
