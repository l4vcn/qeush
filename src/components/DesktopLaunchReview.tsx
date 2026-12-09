import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Link2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "../stores/settingsStore";
import type { HostEntry } from "../types";

export function useDesktopLaunches() {
  const [pending, setPending] = useState<string[]>([]);

  useEffect(() => {
    let active = true;
    let unlisten: UnlistenFn | undefined;
    let running = false;
    let requested = false;

    async function refresh() {
      requested = true;
      if (running) return;
      running = true;
      try {
        while (active && requested) {
          requested = false;
          const ids = await invoke<string[]>("take_desktop_launches");
          if (active && ids.length > 0) {
            setPending((current) => [...new Set([...current, ...ids])].slice(0, 8));
          }
        }
      } catch {
        // The browser preview does not provide desktop IPC.
      } finally {
        running = false;
      }
    }

    void listen("hopslate://desktop-launch", () => void refresh()).then((dispose) => {
      if (active) unlisten = dispose;
      else dispose();
      if (active) void refresh();
    }).catch(() => { if (active) void refresh(); });

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  return {
    pendingProfileId: pending[0],
    dismissLaunch: () => setPending((current) => current.slice(1)),
  };
}

interface DesktopLaunchReviewProps {
  host?: HostEntry;
  onDismiss: () => void;
  onConnect: (host: HostEntry) => void;
}

export function DesktopLaunchReview({ host, onDismiss, onConnect }: DesktopLaunchReviewProps) {
  const t = useT().desktopLaunch;
  const endpoint = host && `${host.username}@${host.host.includes(":") && !host.host.startsWith("[") ? `[${host.host}]` : host.host}:${host.port}`;

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--nt-backdrop)] p-4 backdrop-blur-sm">
      <section role="dialog" aria-modal="true" aria-labelledby="desktop-launch-title"
        className="w-full max-w-md rounded-xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] p-5 shadow-xl"
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.stopPropagation(); onDismiss(); }
        }}>
        <div className="flex items-center gap-2 text-[var(--nt-text-1)]">
          <Link2 className="text-[var(--nt-sky-text)]" size={18} />
          <h2 id="desktop-launch-title" className="text-base font-semibold">{t.title}</h2>
        </div>
        <p className="mt-2 text-sm text-[var(--nt-text-2)]">{host ? t.description : t.noProfile}</p>
        {host && (
          <dl className="mt-3 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] p-3">
            <dt className="break-words text-sm font-semibold text-[var(--nt-text-1)]">{host.label}</dt>
            <dd className="mt-1 break-all font-mono text-xs text-[var(--nt-text-2)]">{endpoint}</dd>
            {host.proxyJump && host.proxyJump.toLowerCase() !== "none" && (
              <>
                <dt className="mt-2 text-xs font-medium text-[var(--nt-text-3)]">{t.route}</dt>
                <dd className="mt-1 break-all font-mono text-xs text-[var(--nt-text-2)]">{host.proxyJump}</dd>
              </>
            )}
          </dl>
        )}
        <div className="mt-4 flex flex-wrap justify-end gap-2">
          <button type="button" autoFocus onClick={onDismiss}
            className="rounded-lg border border-[var(--nt-border)] px-3 py-2 text-xs font-semibold hover:bg-[var(--nt-bg-hover)] cursor-pointer">{t.cancel}</button>
          {host && <button type="button" onClick={() => onConnect(host)}
            className="rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500 cursor-pointer">{t.connect}</button>}
        </div>
      </section>
    </div>
  );
}

export function DesktopLaunchLink({ link, onClose }: { link: string; onClose: () => void }) {
  const t = useT().desktopLaunch;

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--nt-backdrop)] p-4">
      <section role="dialog" aria-modal="true" aria-labelledby="desktop-link-title"
        className="w-full max-w-lg rounded-xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] p-5 shadow-xl"
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.stopPropagation(); onClose(); }
        }}>
        <h2 id="desktop-link-title" className="text-base font-semibold">{t.linkLabel}</h2>
        <p className="mt-2 text-sm text-[var(--nt-text-2)]">{t.copyManually}</p>
        <input readOnly value={link} autoFocus aria-label={t.linkLabel} onFocus={(event) => event.currentTarget.select()}
          className="mt-3 w-full rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 py-2 font-mono text-xs" />
        <button type="button" onClick={onClose}
          className="ml-auto mt-4 block rounded-lg border border-[var(--nt-border)] px-3 py-2 text-xs font-semibold hover:bg-[var(--nt-bg-hover)] cursor-pointer">{t.cancel}</button>
      </section>
    </div>
  );
}
