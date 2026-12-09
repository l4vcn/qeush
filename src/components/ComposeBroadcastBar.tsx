import React, { useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronUp,
  Eraser,
  OctagonX,
  Radio,
  Send,
  Terminal,
  X,
} from "lucide-react";
import { api } from "../lib/ipc";
import { useT } from "../stores/settingsStore";
import {
  collectAllTerminalPanes,
  resolveBroadcastTargetPanes,
  useWorkspaceStore,
} from "../stores/workspaceStore";
import type { BroadcastScope } from "../types";

export const ComposeBroadcastBar: React.FC = () => {
  const t = useT();
  const {
    tabs,
    activeTabId,
    broadcastEnabled,
    broadcastScope,
    broadcastSelectedPaneIds,
    composeBarOpen,
    setBroadcastEnabled,
    setBroadcastScope,
    toggleBroadcastPaneSelection,
    selectBroadcastPanes,
    setComposeBarOpen,
  } = useWorkspaceStore();

  const [command, setCommand] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [selectorOpen, setSelectorOpen] = useState(false);
  const [dispatching, setDispatching] = useState(false);
  const [dispatchError, setDispatchError] = useState("");
  const dispatchingRef = useRef(false);
  const historyDraftRef = useRef("");

  const allPanes = useMemo(() => collectAllTerminalPanes(tabs), [tabs]);
  const targetPanes = useMemo(
    () =>
      resolveBroadcastTargetPanes({
        tabs,
        activeTabId,
        broadcastScope,
        broadcastSelectedPaneIds,
      }),
    [tabs, activeTabId, broadcastScope, broadcastSelectedPaneIds]
  );

  if ((!broadcastEnabled && !composeBarOpen) || allPanes.length === 0) {
    return null;
  }

  const connectedSessionIds = Array.from(
    new Set(
      targetPanes
        .map((p) => p.sessionId)
        .filter((id): id is string => Boolean(id))
    )
  );

  const dispatchRaw = async (rawText: string): Promise<number> => {
    if (dispatchingRef.current || connectedSessionIds.length === 0) return 0;
    dispatchingRef.current = true;
    setDispatching(true);
    setDispatchError("");
    try {
      const sent = await api.broadcastWriteSessions(connectedSessionIds, new TextEncoder().encode(rawText));
      if (sent < connectedSessionIds.length) {
        setDispatchError(t.broadcast.dispatchPartial(sent, connectedSessionIds.length));
      }
      return sent;
    } catch (error) {
      setDispatchError(t.broadcast.dispatchFailed(String(error)));
      return 0;
    } finally {
      dispatchingRef.current = false;
      setDispatching(false);
    }
  };

  const handleSendCommand = async (event: React.FormEvent) => {
    event.preventDefault();
    const payload = command;
    if (await dispatchRaw(`${payload}\r`) === 0) return;
    if (payload.trim()) {
      setHistory((prev) => [payload, ...prev.filter((item) => item !== payload)].slice(0, 40));
    }
    setHistoryIdx(-1);
    setCommand((current) => current === payload ? "" : current);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowUp") {
      if (history.length === 0) return;
      e.preventDefault();
      if (historyIdx === -1) historyDraftRef.current = command;
      const nextIdx = Math.min(history.length - 1, historyIdx + 1);
      setHistoryIdx(nextIdx);
      setCommand(history[nextIdx]);
    } else if (e.key === "ArrowDown") {
      if (historyIdx === -1) return;
      e.preventDefault();
      if (historyIdx === 0) {
        setHistoryIdx(-1);
        setCommand(historyDraftRef.current);
        return;
      }
      const nextIdx = historyIdx - 1;
      setHistoryIdx(nextIdx);
      setCommand(history[nextIdx]);
    } else if (e.key === "Escape") {
      setSelectorOpen(false);
    }
  };

  const scopeOptions: { id: BroadcastScope; label: string }[] = [
    { id: "all-tabs", label: t.broadcast.scopeAll },
    { id: "current-tab", label: t.broadcast.scopeTab },
    { id: "custom", label: t.broadcast.scopeCustom },
  ];

  return (
    <div
      style={{
        backgroundColor: "var(--nt-bg-modal-footer)",
        borderColor: broadcastEnabled
          ? "var(--nt-amber-border)"
          : "var(--nt-border)",
      }}
      className="relative shrink-0 border-t px-3 py-2 z-30 select-none"
    >
      {/* Top Row: Live Keystroke Sync Toggle + Scope Selector + Quick Signals */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setBroadcastEnabled(!broadcastEnabled)}
            style={{
              backgroundColor: broadcastEnabled
                ? "var(--nt-amber-bg)"
                : "var(--nt-bg-subtle)",
              color: broadcastEnabled
                ? "var(--nt-amber-text)"
                : "var(--nt-text-2)",
              borderColor: broadcastEnabled
                ? "var(--nt-amber-border)"
                : "var(--nt-border)",
            }}
            className="flex items-center gap-1.5 h-6 px-2.5 rounded-lg border text-[11px] font-semibold transition-all cursor-pointer"
          >
            <Radio className={`w-3 h-3 ${broadcastEnabled ? "animate-pulse" : ""}`} />
            <span>
              {broadcastEnabled ? t.broadcast.liveSyncOn : t.broadcast.toggleLiveSync}
            </span>
          </button>

          {/* Scope Switcher */}
          <div
            style={{
              backgroundColor: "var(--nt-bg-segmented)",
              borderColor: "var(--nt-border)",
            }}
            className="flex items-center p-0.5 rounded-lg border"
          >
            {scopeOptions.map((opt) => {
              const active = broadcastScope === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setBroadcastScope(opt.id);
                    if (opt.id === "custom") {
                      setSelectorOpen(true);
                    }
                  }}
                  style={
                    active
                      ? {
                          backgroundColor: "var(--nt-bg-segmented-active)",
                          color: "var(--nt-text-1)",
                        }
                      : { color: "var(--nt-text-3)" }
                  }
                  className="px-2 py-0.5 rounded-md text-[11px] font-medium transition-all cursor-pointer"
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {/* Target Sessions Picker Popover Trigger */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setSelectorOpen((v) => !v)}
              style={{
                backgroundColor: "var(--nt-sky-bg)",
                color: "var(--nt-sky-text)",
                borderColor: "var(--nt-sky-border)",
              }}
              className="flex items-center gap-1 h-6 px-2.5 rounded-lg border text-[11px] font-medium cursor-pointer"
            >
              <Terminal className="w-3 h-3" />
              <span>{t.broadcast.targetCount(targetPanes.length)}</span>
              <ChevronUp
                className={`w-3 h-3 transition-transform ${
                  selectorOpen ? "rotate-180" : ""
                }`}
              />
            </button>

            {selectorOpen && (
              <>
                <div
                  className="fixed inset-0 z-40"
                  onClick={() => setSelectorOpen(false)}
                />
                <div
                  style={{
                    backgroundColor: "var(--nt-bg-popover)",
                    borderColor: "var(--nt-border-strong)",
                  }}
                  className="absolute bottom-8 left-0 z-50 w-72 rounded-2xl border shadow-2xl p-3 space-y-2 backdrop-blur-xl"
                >
                  <div className="flex items-center justify-between">
                    <span
                      style={{ color: "var(--nt-text-2)" }}
                      className="text-[11px] font-semibold"
                    >
                      {t.broadcast.selectTargetsTitle}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 text-[10px]">
                    <button
                      type="button"
                      onClick={() =>
                        selectBroadcastPanes(allPanes.map((p) => p.paneId))
                      }
                      style={{
                        backgroundColor: "var(--nt-bg-subtle)",
                        color: "var(--nt-text-2)",
                      }}
                      className="px-2 py-0.5 rounded hover:opacity-80 cursor-pointer"
                    >
                      {t.broadcast.selectAll}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        selectBroadcastPanes(
                          allPanes
                            .filter((p) => p.protocol === "ssh")
                            .map((p) => p.paneId)
                        )
                      }
                      style={{
                        backgroundColor: "var(--nt-bg-subtle)",
                        color: "var(--nt-text-2)",
                      }}
                      className="px-2 py-0.5 rounded hover:opacity-80 cursor-pointer"
                    >
                      {t.broadcast.selectSshOnly}
                    </button>
                    <button
                      type="button"
                      onClick={() => selectBroadcastPanes([])}
                      style={{
                        backgroundColor: "var(--nt-bg-subtle)",
                        color: "var(--nt-text-3)",
                      }}
                      className="px-2 py-0.5 rounded hover:opacity-80 cursor-pointer"
                    >
                      {t.broadcast.clearAll}
                    </button>
                  </div>

                  <div className="max-h-48 overflow-y-auto space-y-1 pt-1">
                    {allPanes.map((item) => {
                      const checked = targetPanes.some(
                        (p) => p.paneId === item.paneId
                      );
                      return (
                        <button
                          key={item.paneId}
                          type="button"
                          onClick={() => toggleBroadcastPaneSelection(item.paneId)}
                          style={{
                            backgroundColor: checked
                              ? "var(--nt-sky-bg)"
                              : "transparent",
                            color: "var(--nt-text-1)",
                          }}
                          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl text-left text-xs hover:bg-[var(--nt-bg-hover)] cursor-pointer"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="font-medium truncate">
                              {item.title}
                            </div>
                            <div
                              style={{ color: "var(--nt-text-3)" }}
                              className="text-[10px] font-mono truncate"
                            >
                              {item.subtitle || item.tabTitle}
                            </div>
                          </div>
                          <div
                            style={{
                              borderColor: checked
                                ? "var(--nt-sky-border)"
                                : "var(--nt-border-strong)",
                              backgroundColor: checked
                                ? "#0ea5e9"
                                : "transparent",
                            }}
                            className="w-4 h-4 rounded flex items-center justify-center border shrink-0"
                          >
                            {checked && <Check className="w-2.5 h-2.5 text-white" />}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        {/* Right Controls: Quick Signals & Close */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={dispatching || connectedSessionIds.length === 0}
            onClick={() => void dispatchRaw("\x03")}
            style={{
              backgroundColor: "var(--nt-bg-subtle)",
              color: "var(--nt-text-2)",
              borderColor: "var(--nt-border)",
            }}
            className="flex items-center gap-1 h-6 px-2 rounded-lg border text-[10px] font-mono hover:bg-[var(--nt-bg-hover)] disabled:opacity-40 cursor-pointer"
          >
            <OctagonX className="w-3 h-3 text-rose-400" />
            <span>{t.broadcast.sendCtrlC}</span>
          </button>
          <button
            type="button"
            disabled={dispatching || connectedSessionIds.length === 0}
            onClick={() => void dispatchRaw("clear\r")}
            style={{
              backgroundColor: "var(--nt-bg-subtle)",
              color: "var(--nt-text-2)",
              borderColor: "var(--nt-border)",
            }}
            className="flex items-center gap-1 h-6 px-2 rounded-lg border text-[10px] hover:bg-[var(--nt-bg-hover)] disabled:opacity-40 cursor-pointer"
          >
            <Eraser className="w-3 h-3" />
            <span>{t.broadcast.sendClear}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setBroadcastEnabled(false);
              setComposeBarOpen(false);
            }}
            style={{
              color: "var(--nt-text-3)",
            }}
            className="flex items-center gap-1 h-6 px-2 rounded-lg text-[11px] hover:bg-rose-500/15 hover:text-rose-400 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
            <span>{t.broadcast.closeBar}</span>
          </button>
        </div>
      </div>

      {/* Bottom Row: Xshell Compose Command Input */}
      <form onSubmit={(e) => void handleSendCommand(e)} className="flex items-center gap-2">
        <div
          style={{
            backgroundColor: "var(--nt-bg-input)",
            borderColor: "var(--nt-border)",
          }}
          className="flex-1 h-8 px-3 rounded-xl border flex items-center gap-2 focus-within:!border-sky-400/60"
        >
          <span className="text-xs font-mono font-bold text-sky-400">$</span>
          <input
            type="text"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={
              connectedSessionIds.length > 0
                ? t.broadcast.placeholder
                : t.broadcast.noConnectedTargets
            }
            style={{ color: "var(--nt-text-1)" }}
            className="flex-1 bg-transparent text-xs font-mono placeholder:text-[var(--nt-text-3)] focus:outline-none"
          />
        </div>

        <button
          type="submit"
          disabled={dispatching || connectedSessionIds.length === 0}
          className="h-8 px-3.5 rounded-xl bg-gradient-to-r from-sky-500 to-indigo-500 hover:from-sky-400 hover:to-indigo-400 text-white text-xs font-semibold flex items-center gap-1.5 shadow-sm disabled:opacity-40 cursor-pointer"
        >
          <Send className="w-3 h-3" />
          <span>{t.broadcast.sendEnter}</span>
        </button>
      </form>
      {dispatchError && (
        <p role="status" className="mt-1 break-all text-[11px] text-[var(--nt-rose-text)]">
          {dispatchError}
        </p>
      )}
    </div>
  );
};
