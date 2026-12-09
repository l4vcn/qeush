import { invoke } from "@tauri-apps/api/core";
import { ArrowDownToLine, Cloud, Files, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useHostStore } from "../stores/hostStore";
import { useT } from "../stores/settingsStore";

const CLOUD_EXPORTS = [
  { format: "cloudAws", command: "aws ec2 describe-instances --output json --no-cli-pager > aws-ec2.json" },
  { format: "cloudDigitalOcean", command: "doctl compute droplet list --output json > digitalocean-droplets.json" },
  { format: "cloudAzure", command: "az vm list --show-details --output json > azure-vms.json" },
] as const;

type ProfileFormat = "openSsh" | "putty" | "xshell" | (typeof CLOUD_EXPORTS)[number]["format"];

interface ProfilePreview {
  token: string | null;
  hosts: {
    label: string;
    host: string;
    port: number;
    username: string;
    proxyJump?: string | null;
    format: ProfileFormat;
    status: "ready" | "existing" | "conflict";
  }[];
  files: { fileName: string; reason: "unreadable" | "unsupported" | "xshellArchive" | "unsafeConfig" }[];
  omitted: number;
  ready: number;
}

interface ImportResult {
  imported: number;
  skipped: number;
}

const BUTTON = "inline-flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold cursor-pointer disabled:cursor-default disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-sky-500";

export function ProfileImport({ onClose }: { onClose: () => void }) {
  const labels = useT().profileImport;
  const fetchHosts = useHostStore((state) => state.fetchHosts);
  const [preview, setPreview] = useState<ProfilePreview>();
  const [result, setResult] = useState<ImportResult>();
  const [busy, setBusy] = useState<"choosing" | "importing">();
  const [error, setError] = useState<string>();
  const dialog = useRef<HTMLDivElement>(null);
  const entryButton = useRef<HTMLButtonElement>(null);
  const title = useId();

  useEffect(() => {
    const previous = document.activeElement;
    entryButton.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  function handleKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && !busy) {
      event.stopPropagation();
      onClose();
    } else if (event.key === "Tab") {
      const controls = dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), summary");
      if (!controls?.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  async function pickFiles() {
    if (busy) return;
    setBusy("choosing");
    setError(undefined);
    try {
      const picked = await invoke<ProfilePreview | null>("preview_profile_import");
      if (picked) {
        setResult(undefined);
        setPreview(picked);
      }
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(undefined);
    }
  }

  async function importProfiles() {
    if (!preview?.token || busy) return;
    setBusy("importing");
    setError(undefined);
    try {
      const outcome = await invoke<ImportResult>("confirm_profile_import", { token: preview.token });
      setResult(outcome);
      setPreview(undefined);
      if (outcome.imported) await fetchHosts();
    } catch (error) {
      setPreview(undefined);
      setError(String(error));
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--nt-backdrop)] p-4 backdrop-blur-sm">
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title} onKeyDown={handleKeys}
        className="flex max-h-[88vh] w-full max-w-[760px] flex-col overflow-hidden rounded-2xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] shadow-2xl">
        <header className="flex items-center gap-3 border-b border-[var(--nt-border-subtle)] px-5 py-4">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]"><ArrowDownToLine size={17} aria-hidden="true" /></span>
          <div className="flex-1">
            <h2 id={title} className="text-sm font-semibold text-[var(--nt-text-1)]">{labels.title}</h2>
            <p className="mt-1 text-xs text-[var(--nt-text-3)]">{labels.description}</p>
          </div>
          <button type="button" aria-label={labels.close} title={labels.close} onClick={onClose} disabled={Boolean(busy)}
            className="grid size-8 place-items-center rounded-md text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-50 cursor-pointer"><X size={17} aria-hidden="true" /></button>
        </header>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="space-y-1.5 text-xs text-[var(--nt-text-3)]">
            <p className="font-semibold text-[var(--nt-text-1)]">{labels.formats}</p>
            <p>{labels.pathHelp}</p>
            <p>{labels.routeHelp}</p>
            <p>{labels.secretHelp}</p>
          </div>
          <section className="rounded-lg border border-[var(--nt-border)] px-3 py-3 text-xs">
            <div className="flex items-start gap-2.5">
              <Cloud size={16} aria-hidden="true" className="mt-px shrink-0 text-[var(--nt-sky-text)]" />
              <div className="min-w-0 space-y-1">
                <h3 className="font-semibold text-[var(--nt-text-1)]">{labels.cloud.title}</h3>
                <p className="text-[var(--nt-text-2)]">{CLOUD_EXPORTS.map(({ format }) => labels.format[format]).join(" · ")}</p>
                <p className="text-[var(--nt-text-3)]">{labels.cloud.description}</p>
              </div>
            </div>
            <details className="mt-2">
              <summary className="w-fit cursor-pointer rounded-sm font-medium text-[var(--nt-sky-text)] focus-visible:outline-2 focus-visible:outline-sky-500">
                {labels.cloud.instructions}
              </summary>
              <dl className="mt-2 space-y-2.5">
                {CLOUD_EXPORTS.map(({ format, command }) => (
                  <div key={format} className="space-y-1">
                    <dt className="font-medium text-[var(--nt-text-1)]">{labels.format[format]}</dt>
                    <dd><code className="block select-all break-all rounded-md bg-[var(--nt-bg-subtle)] px-2 py-1.5 font-mono text-[var(--nt-text-2)]">{command}</code></dd>
                    <dd className="text-[var(--nt-text-3)]">{labels.cloud.username[format]}</dd>
                  </div>
                ))}
              </dl>
              <p className="mt-2.5 text-[var(--nt-text-3)]">{labels.cloud.addressHelp}</p>
            </details>
          </section>
          {error && <p role="alert" className="rounded-lg bg-[var(--nt-rose-bg)] px-3 py-2 text-xs text-[var(--nt-rose-text)]">{error}</p>}
          {result && <p role="status" className="rounded-lg bg-[var(--nt-emerald-bg)] px-3 py-2 text-sm font-semibold text-[var(--nt-emerald-text)]">{labels.outcome(result.imported, result.skipped)}</p>}
          {preview && (
            <>
              <p role="status" className="text-sm font-semibold text-[var(--nt-text-1)]">{labels.reviewed(preview.ready, preview.hosts.length - preview.ready + preview.omitted)}</p>
              {preview.hosts.length > 0 && (
                <div className="overflow-x-auto rounded-lg border border-[var(--nt-border)]">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="bg-[var(--nt-bg-subtle)] text-[var(--nt-text-3)]">
                      <tr>{Object.values(labels.columns).map((heading) => <th key={heading} scope="col" className="px-3 py-2 font-semibold">{heading}</th>)}</tr>
                    </thead>
                    <tbody>
                      {preview.hosts.map((host, index) => (
                        <tr key={index} className="border-t border-[var(--nt-border-subtle)] align-top text-[var(--nt-text-2)]">
                          <td className="max-w-[155px] break-words px-3 py-2 font-medium text-[var(--nt-text-1)]">{host.label}</td>
                          <td className="max-w-[275px] break-all px-3 py-2 font-mono">
                            {host.username}@{host.host.includes(":") ? `[${host.host}]` : host.host}:{host.port}
                            {host.proxyJump && <span className="mt-1 block text-[var(--nt-text-3)]" title="ProxyJump">⇢ {host.proxyJump}</span>}
                          </td>
                          <td className="px-3 py-2">{labels.format[host.format]}</td>
                          <td className={`px-3 py-2 ${host.status === "ready" ? "text-[var(--nt-emerald-text)]" : host.status === "conflict" ? "text-[var(--nt-amber-text)]" : "text-[var(--nt-text-3)]"}`}>{labels.state[host.status]}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {preview.files.length > 0 && (
                <ul className="space-y-1 rounded-lg bg-[var(--nt-amber-bg)] px-3 py-2 text-xs text-[var(--nt-amber-text)]">
                  {preview.files.map((file, index) => <li key={index} className="break-words"><strong>{file.fileName}</strong> · {labels.fileIssue[file.reason]}</li>)}
                </ul>
              )}
            </>
          )}
        </div>
        <footer className="flex flex-wrap justify-end gap-2 border-t border-[var(--nt-border-subtle)] px-5 py-3">
          <button ref={entryButton} type="button" onClick={() => void pickFiles()} disabled={Boolean(busy)}
            className={`${BUTTON} border border-[var(--nt-border)] text-[var(--nt-text-1)] hover:bg-[var(--nt-bg-hover)]`}>
            <Files size={14} aria-hidden="true" /> {busy === "choosing" ? labels.reading : preview || result ? labels.chooseAgain : labels.choose}
          </button>
          {preview?.token && (
            <button type="button" onClick={() => void importProfiles()} disabled={Boolean(busy)}
              className={`${BUTTON} bg-sky-600 text-white hover:bg-sky-500`}>
              <ArrowDownToLine size={14} aria-hidden="true" /> {busy === "importing" ? labels.importing : labels.confirm(preview.ready)}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
