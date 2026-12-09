import { invoke, isTauri } from "@tauri-apps/api/core";
import { ClipboardCopy, Database, Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { IS_MAC } from "../lib/platform";
import { useSettingsStore, useT } from "../stores/settingsStore";

type StartupState =
  | { status: "loading" | "ready" }
  | { status: "recovery"; reason: "vaultKey" | "storage" | "dataDirectory" | "unavailable"; dataDirectory?: string };

export function StartupGate({ children }: { children: ReactNode }) {
  const [native] = useState(() => isTauri() || "__TAURI_INTERNALS__" in window);
  const [state, setState] = useState<StartupState>(() => ({ status: native ? "loading" : "ready" }));
  const [retrying, setRetrying] = useState(false);
  const request = useRef(0);
  const pending = useRef(false);

  const check = useCallback(async (retry: boolean) => {
    if (pending.current) return;
    pending.current = true;
    const id = ++request.current;
    if (retry) setRetrying(true);
    try {
      const result = await invoke<StartupState>(retry ? "retry_startup" : "get_startup_status");
      if (id === request.current) setState(result);
    } catch {
      if (id === request.current) setState({ status: "recovery", reason: "unavailable" });
    } finally {
      if (id === request.current) {
        pending.current = false;
        setRetrying(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!native) return;
    void check(false);
    return () => {
      request.current++;
      pending.current = false;
    };
  }, [native, check]);

  if (state.status === "ready") return children;
  return <StartupRecovery state={state} retrying={retrying} onRetry={() => void check(true)} />;
}

function StartupRecovery({ state, retrying, onRetry }: {
  state: StartupState;
  retrying: boolean;
  onRetry: () => void;
}) {
  const t = useT();
  const locale = useSettingsStore((store) => store.resolvedLocale);
  const setLocale = useSettingsStore((store) => store.setLocale);
  const input = useRef<HTMLInputElement>(null);
  const [clipboard, setClipboard] = useState<"copied" | "selected">();
  const directory = state.status === "recovery" ? state.dataDirectory : undefined;
  useEffect(() => { setClipboard(undefined); }, [directory]);

  async function copyDirectory(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      setClipboard("copied");
    } catch {
      input.current?.focus();
      input.current?.select();
      setClipboard("selected");
    }
  }

  return (
    <main className="grid h-screen min-h-0 grid-rows-[auto_1fr] bg-[var(--nt-bg-app)] text-[var(--nt-text-1)]">
      <header className="flex items-center justify-between border-b border-[var(--nt-border)] bg-[var(--nt-bg-titlebar)] px-5 py-3"
        style={{ paddingLeft: IS_MAC ? 85 : undefined }}>
        <span className="text-sm font-semibold">HopSlate</span>
        <div className="titlebar-language" role="group" aria-label={t.titleBar.language}>
          <button type="button" lang="zh" aria-pressed={locale === "zh"} onClick={() => setLocale("zh")}>中文</button>
          <button type="button" lang="en" aria-label="English" aria-pressed={locale === "en"} onClick={() => setLocale("en")}>EN</button>
        </div>
      </header>
      <div className="grid min-h-0 place-items-center overflow-y-auto px-5 py-8">
        {state.status === "loading" ? (
          <p className="flex items-center gap-2 text-sm text-[var(--nt-text-2)]" role="status">
            <Loader2 size={16} className="animate-spin" aria-hidden="true" />{t.startup.loading}
          </p>
        ) : state.status === "recovery" && (
          <section className="w-full max-w-[560px] rounded-xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-card)] p-6 shadow-xl" aria-labelledby="startup-title">
            <div className="mb-3 flex items-center gap-3">
              <span className="settings-icon"><Database size={17} aria-hidden="true" /></span>
              <h1 id="startup-title" className="text-lg font-semibold">{t.startup.title}</h1>
            </div>
            <p className="mb-4 text-[13px] leading-relaxed text-[var(--nt-text-2)]" role="alert">{t.startup.reason[state.reason]}</p>
            {directory && (
              <div className="mb-4 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] p-3">
                <label className="text-xs font-semibold" htmlFor="startup-data-directory">{t.startup.directory}</label>
                <div className="mt-1.5 flex items-center gap-2">
                  <input ref={input} id="startup-data-directory" className="min-w-0 flex-1 rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2 py-1.5 font-mono text-xs" readOnly value={directory} />
                  <button type="button" className="settings-action shrink-0" onClick={() => void copyDirectory(directory)}>
                    <ClipboardCopy size={14} aria-hidden="true" />{t.startup.copy}
                  </button>
                </div>
                {clipboard && <p className="mt-2 text-xs text-[var(--nt-text-3)]" role="status">{t.startup[clipboard]}</p>}
              </div>
            )}
            <p className="mb-4 text-xs leading-relaxed text-[var(--nt-text-3)]">{state.reason === "vaultKey" ? t.startup.keepFiles : t.startup.tryAgain}</p>
            <div className="flex justify-end">
              <button type="button" disabled={retrying} className="settings-action" onClick={onRetry}>
                <RefreshCw size={14} className={retrying ? "animate-spin" : undefined} aria-hidden="true" />{retrying ? t.startup.checking : t.startup.retry}
              </button>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
