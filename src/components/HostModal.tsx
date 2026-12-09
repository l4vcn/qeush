import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { ArrowRight, Check, ChevronDown, FolderOpen, KeyRound, Network, Server, SlidersHorizontal, X } from "lucide-react";
import { api } from "../lib/ipc";
import { hostEndpoint, hostFolderPaths } from "../lib/hostDisplay";
import type { WorkspaceHostRef } from "../lib/projectWorkspace";
import { useHostStore } from "../stores/hostStore";
import { useT } from "../stores/settingsStore";
import { useWorkspaceStore } from "../stores/workspaceStore";
import type { AuthType, HostEntry, HostProtocol } from "../types";

interface HostModalProps {
  openModal: boolean;
  mode: "host" | "quick";
  editingHost: HostEntry | null;
  defaultFolderId?: string | null;
  defaultProtocol?: HostProtocol;
  initialProfile?: WorkspaceHostRef;
  initialAuthType?: AuthType;
  onClose: () => void;
}

const COLOR_TAGS = ["#38bdf8", "#34d399", "#a78bfa", "#fbbf24", "#f472b6", "#fb7185"];
const PROTOCOLS = ["ssh", "ftp", "ftps"] as const;
const CONTROL = "block h-9 w-full min-w-0 rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 text-sm text-[var(--nt-text-1)] placeholder:text-[var(--nt-text-3)] hover:border-[var(--nt-border-strong)] focus:border-[var(--nt-sky-text)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--nt-sky-bg)]";
const ACTION = "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--nt-sky-text)] disabled:cursor-not-allowed disabled:opacity-50";
const QUIET_ACTION = `${ACTION} text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)]`;
const OUTLINE_ACTION = `${ACTION} border border-[var(--nt-border-strong)] text-[var(--nt-text-1)] hover:bg-[var(--nt-bg-hover)]`;
const BOX = "space-y-3 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] p-3 sm:p-3.5";

// SQLite NOCASE and SSH alias lookup both fold only ASCII letters.
const aliasKey = (value: string) => value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function defaultPort(protocol: HostProtocol, implicit: boolean) {
  if (protocol === "ssh") return "22";
  return protocol === "ftps" && implicit ? "990" : "21";
}

function Field({ id, label, children, action, className = "" }: {
  id: string;
  label: string;
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={`min-w-0 space-y-1 ${className}`}>
      <div className="flex min-h-4 flex-wrap items-center justify-between gap-x-2">
        <label htmlFor={id} className="text-xs font-medium text-[var(--nt-text-2)]">{label}</label>
        {action}
      </div>
      {children}
    </div>
  );
}

export function HostModal({
  openModal,
  mode,
  editingHost,
  defaultFolderId,
  defaultProtocol = "ssh",
  initialProfile,
  initialAuthType,
  onClose,
}: HostModalProps) {
  const t = useT();
  const labels = t.modal;
  const folders = useHostStore((state) => state.folders);
  const hosts = useHostStore((state) => state.hosts);
  const saveHost = useHostStore((state) => state.saveHost);
  const openHostTab = useWorkspaceStore((state) => state.openHostTab);
  const openQuickConnectTab = useWorkspaceStore((state) => state.openQuickConnectTab);

  const isSavedProfile = mode === "host";
  const existing = isSavedProfile ? editingHost : null;
  const [label, setLabel] = useState("");
  const [folderId, setFolderId] = useState("");
  const [protocol, setProtocol] = useState<HostProtocol>("ssh");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [username, setUsername] = useState("");
  const [authType, setAuthType] = useState<AuthType>("password");
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [privateKeyPath, setPrivateKeyPath] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [clearPassphrase, setClearPassphrase] = useState(false);
  const [ftpsImplicit, setFtpsImplicit] = useState(false);
  const [defaultRemoteDir, setDefaultRemoteDir] = useState("");
  const [proxyJump, setProxyJump] = useState("");
  const [jumpEnabled, setJumpEnabled] = useState(false);
  const [customJump, setCustomJump] = useState(false);
  const [colorTag, setColorTag] = useState(COLOR_TAGS[0]);
  const [extraOpen, setExtraOpen] = useState(false);
  const [resetKeyStatus, setResetKeyStatus] = useState<"idle" | "confirm" | "pending" | "done">("idle");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const draftVersion = useRef(0);
  const panelRef = useRef<HTMLFormElement>(null);
  const hostInput = useRef<HTMLInputElement>(null);
  const userInput = useRef<HTMLInputElement>(null);
  const portInput = useRef<HTMLInputElement>(null);
  const jumpInput = useRef<HTMLSelectElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const id = useId();

  const folderPaths = useMemo(() => hostFolderPaths(folders), [folders]);
  const jumpChoices = useMemo(() => {
    const byAlias = new Map<string, HostEntry[]>();
    for (const candidate of hosts) {
      if (candidate.protocol !== "ssh" || !/^[\p{Alphabetic}\p{Number}._-]+$/u.test(candidate.label) || aliasKey(candidate.label) === "none") continue;
      const key = aliasKey(candidate.label);
      const entries = byAlias.get(key) ?? [];
      entries.push(candidate);
      byAlias.set(key, entries);
    }
    return [...byAlias.values()].flatMap((entries) => entries.length === 1 && entries[0].id !== existing?.id ? entries : []);
  }, [hosts, existing?.id]);
  const normalizedJump = aliasKey(proxyJump.trim());
  const chosenJump = jumpChoices.find((candidate) => aliasKey(candidate.label) === normalizedJump);
  const jumpMode = customJump || (normalizedJump && normalizedJump !== "none" && !chosenJump) ? "custom" : chosenJump?.id ?? "";
  const effectiveAuth = protocol === "ssh" ? authType : "password";
  const colorChoices = COLOR_TAGS.includes(colorTag) ? COLOR_TAGS : [colorTag, ...COLOR_TAGS];
  const extraSummary = jumpEnabled && protocol === "ssh" ? proxyJump || labels.jumpSection : folderPaths.get(folderId);

  useEffect(() => {
    if (!openModal) return;
    const initialProtocol = existing?.protocol ?? defaultProtocol;
    const initialImplicit = !!existing?.ftpsImplicit;
    const initialFolderId = typeof defaultFolderId === "string" ? defaultFolderId : "";
    const jump = (existing?.proxyJump ?? initialProfile?.proxyJump)?.trim() ?? "";
    const hasJump = Boolean(jump && aliasKey(jump) !== "none");
    setError(null);
    setResetKeyStatus("idle");
    setExtraOpen(hasJump);
    setCustomJump(false);
    setJumpEnabled(hasJump);
    setProxyJump(hasJump ? jump : "");
    setLabel(existing?.label ?? initialProfile?.label ?? "");
    setFolderId(existing?.folderId ?? (existing ? "" : initialFolderId));
    setProtocol(initialProtocol);
    setHost(existing?.host ?? initialProfile?.host ?? "");
    setPort(String(existing?.port ?? initialProfile?.port ?? defaultPort(initialProtocol, initialImplicit)));
    setUsername(existing?.username ?? initialProfile?.username ?? "");
    setAuthType(existing?.authType ?? initialAuthType ?? (initialProfile ? "agent" : "password"));
    setPassword("");
    setClearPassword(false);
    setPrivateKeyPath(existing?.privateKeyPath ?? "");
    setPassphrase("");
    setClearPassphrase(false);
    setFtpsImplicit(initialImplicit);
    setDefaultRemoteDir(existing?.defaultRemoteDir ?? "");
    setColorTag(existing?.colorTag || (initialProtocol === "ftps" ? COLOR_TAGS[1] : initialProtocol === "ftp" ? COLOR_TAGS[3] : COLOR_TAGS[0]));
    return () => { draftVersion.current += 1; };
  }, [openModal, existing, defaultFolderId, defaultProtocol, initialProfile, initialAuthType]);

  useEffect(() => {
    if (!openModal) return;
    const previous = document.activeElement;
    hostInput.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected && document.activeElement === document.body) {
        previous.focus();
      }
    };
  }, [openModal]);

  if (!openModal) return null;

  function dismiss() {
    if (!pending.current && resetKeyStatus !== "pending") onClose();
  }

  function handleKeys(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled)',
    ) ?? []).filter((element) => element.getClientRects().length);
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  function changeProtocol(next: HostProtocol) {
    if (port === defaultPort(protocol, ftpsImplicit)) setPort(defaultPort(next, ftpsImplicit));
    setProtocol(next);
  }

  function changeFtpsImplicit(checked: boolean) {
    if (port === defaultPort("ftps", ftpsImplicit)) setPort(defaultPort("ftps", checked));
    setFtpsImplicit(checked);
  }

  async function handlePickKey() {
    const version = draftVersion.current;
    try {
      const selected = await open({ multiple: false, directory: false, title: labels.pickKeyTitle });
      if (typeof selected === "string" && version === draftVersion.current) setPrivateKeyPath(selected);
    } catch (error) {
      if (version === draftVersion.current) showError(String(error));
    }
  }

  function showError(message: string, field?: HTMLElement | null) {
    setError(message);
    if (field) field.focus();
    else requestAnimationFrame(() => errorRef.current?.focus());
  }

  async function resetTrustedKey() {
    if (existing?.protocol !== "ssh" || resetKeyStatus !== "confirm") return;
    setResetKeyStatus("pending");
    try {
      await api.removeTrustedHostKey(`${existing.host}:${existing.port}`);
      setResetKeyStatus("done");
    } catch (error) {
      setResetKeyStatus("idle");
      showError(String(error));
    }
  }

  async function handleSubmit(connectImmediately: boolean) {
    if (pending.current || resetKeyStatus === "pending") return;
    const address = host.trim();
    const user = username.trim();
    const parsedPort = Number(port);
    if (!address) return showError(labels.errHostRequired, hostInput.current);
    if (!user) return showError(labels.errUserRequired, userInput.current);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return showError(labels.errPortInvalid, portInput.current);
    }
    if (isSavedProfile && protocol === "ssh" && jumpEnabled && (!normalizedJump || normalizedJump === "none")) {
      setExtraOpen(true);
      return showError(labels.jumpRequired, jumpInput.current);
    }

    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      const profile = {
        protocol,
        host: address,
        port: parsedPort,
        username: user,
        authType: effectiveAuth,
        password: effectiveAuth === "password" ? password || undefined : undefined,
        passphrase: effectiveAuth === "key" ? passphrase || undefined : undefined,
        ftpsImplicit: protocol === "ftps" && ftpsImplicit,
      };
      if (!isSavedProfile) {
        openQuickConnectTab({
          ...profile,
          privateKeyPath: effectiveAuth === "key" ? privateKeyPath || undefined : undefined,
        });
        onClose();
        return;
      }

      const chosenFolder = folders.find((folder) => folder.id === folderId);
      const saved = await saveHost({
        ...profile,
        id: existing?.id,
        label: label.trim() || address,
        group: chosenFolder?.name || (!existing?.folderId && existing?.group) || "Default",
        folderId: folderId || null,
        clearPassword,
        clearPassphrase,
        privateKeyPath: privateKeyPath || undefined,
        proxyJump: protocol === "ssh" && jumpEnabled ? proxyJump.trim() : "",
        defaultRemoteDir: defaultRemoteDir.trim() || undefined,
        colorTag,
      });
      if (connectImmediately) openHostTab(saved);
      onClose();
    } catch (error) {
      showError(String(error));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  function handleForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    void handleSubmit(!isSavedProfile || submitter?.getAttribute("data-connect") === "true");
  }

  const title = !isSavedProfile ? labels.quickTitle : existing ? labels.editTitle : labels.newTitle;
  const isBusy = saving || resetKeyStatus === "pending";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--nt-backdrop)] p-3 sm:p-5">
      <form ref={panelRef} role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}
        noValidate onSubmit={handleForm} onKeyDown={handleKeys}
        className="flex max-h-full w-full max-w-[630px] flex-col overflow-hidden rounded-xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] text-[var(--nt-text-1)] shadow-2xl">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--nt-border)] px-4 py-3.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center rounded-md bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]">
              <Server size={16} aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h2 id={`${id}-title`} className="truncate text-base font-semibold">{title}</h2>
              {!isSavedProfile && <p className="text-xs text-[var(--nt-text-3)]">{labels.quickDesc}</p>}
            </div>
          </div>
          <button type="button" onClick={dismiss} disabled={isBusy} aria-label={labels.close}
            className={`${QUIET_ACTION} size-8 px-0 text-[var(--nt-text-3)]`}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="min-h-0 space-y-3 overflow-y-auto px-4 py-4 sm:px-5">
          {error && <p ref={errorRef} tabIndex={-1} role="alert"
            className="break-words rounded-md border border-[var(--nt-rose-border)] bg-[var(--nt-rose-bg)] px-3 py-2 text-xs text-[var(--nt-rose-text)]">{error}</p>}
          <fieldset disabled={isBusy} onChange={() => { if (error) setError(null); }}
            className="min-w-0 space-y-3 disabled:opacity-70">
            <section aria-labelledby={`${id}-target`} className={BOX}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id={`${id}-target`} className="text-sm font-semibold">{labels.connectionSection}</h3>
                <div role="group" aria-label={labels.protocol}
                  className="flex items-center gap-0.5 rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-segmented)] p-0.5">
                  {PROTOCOLS.map((option) => (
                    <button key={option} type="button" aria-pressed={protocol === option} onClick={() => changeProtocol(option)}
                      className="rounded px-2.5 py-1.5 text-[11px] font-semibold text-[var(--nt-text-3)] hover:text-[var(--nt-text-1)] focus-visible:outline-2 focus-visible:outline-[var(--nt-sky-text)] aria-pressed:bg-[var(--nt-bg-segmented-active)] aria-pressed:text-[var(--nt-sky-text)]">
                      {option === "ssh" ? labels.sshSftp : option.toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-x-3 gap-y-2.5 sm:grid-cols-[minmax(0,1.75fr)_5rem_minmax(0,1fr)]">
                <Field id={`${id}-host`} label={labels.hostname}>
                  <input id={`${id}-host`} ref={hostInput} value={host} onChange={(event) => setHost(event.target.value)}
                    placeholder={labels.hostnamePlaceholder} autoCapitalize="none" autoCorrect="off" spellCheck={false}
                    aria-required="true" className={`${CONTROL} font-mono`} />
                </Field>
                <Field id={`${id}-port`} label={labels.port}>
                  <input id={`${id}-port`} ref={portInput} type="number" min={1} max={65535} value={port}
                    onChange={(event) => setPort(event.target.value)} aria-required="true" className={`${CONTROL} font-mono tabular-nums`} />
                </Field>
                <Field id={`${id}-user`} label={labels.username} className="col-span-2 sm:col-span-1">
                  <input id={`${id}-user`} ref={userInput} value={username} onChange={(event) => setUsername(event.target.value)}
                    placeholder={labels.usernamePlaceholder} autoCapitalize="none" autoCorrect="off" spellCheck={false}
                    aria-required="true" className={`${CONTROL} font-mono`} />
                </Field>
              </div>
              {protocol === "ftps" && (
                <label className="inline-flex items-center gap-2 text-xs text-[var(--nt-text-2)]">
                  <input type="checkbox" checked={ftpsImplicit} onChange={(event) => changeFtpsImplicit(event.target.checked)}
                    className="size-3.5 shrink-0 accent-sky-600" />
                  {labels.ftpsImplicit}
                </label>
              )}
              {protocol === "ftp" && (
                <p className="rounded-md border border-[var(--nt-amber-border)] bg-[var(--nt-amber-bg)] px-2.5 py-2 text-xs text-[var(--nt-amber-text)]">
                  {labels.plainFtpWarning}
                </p>
              )}
            </section>

            <section aria-labelledby={`${id}-auth`} className={BOX}>
              <h3 id={`${id}-auth`} className="text-sm font-semibold">{labels.authenticationSection}</h3>
              <div className={`grid min-w-0 gap-x-3 gap-y-2.5 ${protocol === "ssh" ? "sm:grid-cols-[minmax(0,1fr)_minmax(0,1.75fr)]" : ""}`}>
                {protocol === "ssh" && (
                  <Field id={`${id}-auth-type`} label={labels.authMethod}>
                    <select id={`${id}-auth-type`} value={authType} onChange={(event) => setAuthType(event.target.value as AuthType)} className={CONTROL}>
                      <option value="password">{labels.authPassword}</option>
                      <option value="key">{labels.authKey}</option>
                      <option value="agent">{labels.authAgent}</option>
                      <option value="interactive">{labels.authInteractive}</option>
                    </select>
                  </Field>
                )}

                {effectiveAuth === "password" && (
                  <Field id={`${id}-password`} label={labels.password}
                    action={existing?.hasPassword && (
                      <button type="button" className="rounded-sm text-[11px] text-[var(--nt-sky-text)] hover:underline"
                        onClick={() => { setClearPassword(!clearPassword); setPassword(""); }}>
                        {clearPassword ? labels.keepSavedSecret : labels.clearSavedPassword}
                      </button>
                    )}>
                    <input id={`${id}-password`} type="password" autoComplete="new-password" value={password}
                      onChange={(event) => { setPassword(event.target.value); if (event.target.value) setClearPassword(false); }}
                      placeholder={clearPassword ? labels.passwordClearedNotice : existing?.hasPassword ? labels.passwordSavedPlaceholder : labels.passwordPlaceholder}
                      className={CONTROL} />
                  </Field>
                )}
                {effectiveAuth === "key" && (
                  <>
                    <Field id={`${id}-key`} label={labels.privateKeyFile}>
                      <div className="flex min-w-0 items-center gap-2">
                        <input id={`${id}-key`} value={privateKeyPath} onChange={(event) => setPrivateKeyPath(event.target.value)}
                          placeholder="~/.ssh/id_ed25519" spellCheck={false} className={`${CONTROL} font-mono`} />
                        <button type="button" onClick={() => void handlePickKey()} className={`${OUTLINE_ACTION} h-9`}>
                          <FolderOpen size={14} aria-hidden="true" /><span>{labels.browse}</span>
                        </button>
                      </div>
                    </Field>
                    <Field id={`${id}-passphrase`} label={labels.passphrase} className="sm:col-start-2"
                      action={existing?.hasPassphrase && (
                        <button type="button" className="rounded-sm text-[11px] text-[var(--nt-sky-text)] hover:underline"
                          onClick={() => { setClearPassphrase(!clearPassphrase); setPassphrase(""); }}>
                          {clearPassphrase ? labels.keepSavedSecret : labels.clearSavedPassphrase}
                        </button>
                      )}>
                      <input id={`${id}-passphrase`} type="password" autoComplete="new-password" value={passphrase}
                        onChange={(event) => { setPassphrase(event.target.value); if (event.target.value) setClearPassphrase(false); }}
                        placeholder={clearPassphrase ? labels.secretRemovedOnSave : existing?.hasPassphrase ? labels.passwordSavedPlaceholder : labels.passphrasePlaceholder}
                        className={CONTROL} />
                    </Field>
                  </>
                )}
                {effectiveAuth === "interactive" && <p className="self-end pb-1 text-xs leading-normal text-[var(--nt-text-3)]">{labels.interactiveHelp}</p>}
                {effectiveAuth === "agent" && <p className="self-end pb-1 text-xs leading-normal text-[var(--nt-text-3)]">{labels.agentHelp}</p>}
              </div>
            </section>

            {isSavedProfile && (
              <section className="overflow-hidden rounded-lg border border-[var(--nt-border)]">
                <button type="button" aria-expanded={extraOpen} aria-controls={`${id}-extras`} onClick={() => setExtraOpen(!extraOpen)}
                  className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-xs font-medium text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--nt-sky-text)]">
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  <span>{labels.extraSection}</span>
                  {extraSummary && !extraOpen && <span className="truncate text-[var(--nt-text-3)]">{extraSummary}</span>}
                  <ChevronDown size={14} aria-hidden="true" className={`ml-auto shrink-0 ${extraOpen ? "rotate-180" : ""}`} />
                </button>
                {extraOpen && (
                  <div id={`${id}-extras`} className="space-y-3 border-t border-[var(--nt-border-subtle)] p-3 sm:p-3.5">
                    <div className="grid gap-x-3 gap-y-2.5 sm:grid-cols-2">
                      <Field id={`${id}-label`} label={labels.displayLabel}>
                        <input id={`${id}-label`} value={label} onChange={(event) => setLabel(event.target.value)}
                          placeholder={labels.displayPlaceholder} className={CONTROL} />
                      </Field>
                      <Field id={`${id}-folder`} label={labels.folder}>
                        <select id={`${id}-folder`} value={folderId} onChange={(event) => setFolderId(event.target.value)} className={CONTROL}>
                          <option value="">{labels.noFolder}</option>
                          {folders.map((folder) => <option key={folder.id} value={folder.id}>{folderPaths.get(folder.id) || folder.name}</option>)}
                        </select>
                      </Field>
                      <Field id={`${id}-directory`} label={labels.defaultDir}>
                        <input id={`${id}-directory`} value={defaultRemoteDir} onChange={(event) => setDefaultRemoteDir(event.target.value)}
                          placeholder={labels.defaultDirPlaceholder} spellCheck={false} className={`${CONTROL} font-mono`} />
                      </Field>
                      <div className="space-y-1" role="group" aria-labelledby={`${id}-color`}>
                        <span id={`${id}-color`} className="block min-h-4 text-xs font-medium text-[var(--nt-text-2)]">{labels.colorAccent}</span>
                        <div className="flex min-h-9 flex-wrap items-center gap-1.5">
                          {colorChoices.map((color) => {
                            const colorName = labels.colorNames[COLOR_TAGS.indexOf(color)] ?? labels.customColor;
                            return (
                              <button key={color} type="button" aria-pressed={colorTag === color} aria-label={colorName} title={colorName}
                                onClick={() => setColorTag(color)} style={{ backgroundColor: color }}
                                className="grid size-6 shrink-0 place-items-center rounded-full text-black/75 opacity-70 ring-offset-2 ring-offset-[var(--nt-bg-modal)] hover:opacity-100 focus-visible:ring-2 focus-visible:ring-[var(--nt-sky-text)] aria-pressed:opacity-100">
                                {colorTag === color && <Check size={13} strokeWidth={2.5} aria-hidden="true" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    {protocol === "ssh" && (
                      <div className="space-y-2.5 border-t border-[var(--nt-border-subtle)] pt-2.5">
                        {!jumpEnabled ? (
                          <button type="button" onClick={() => setJumpEnabled(true)} className={OUTLINE_ACTION}>
                            <Network size={14} aria-hidden="true" />{labels.addJump}
                          </button>
                        ) : (
                          <>
                            <Field id={`${id}-jump`} label={labels.jumpSection}
                              action={<button type="button" className="rounded-sm text-xs text-[var(--nt-sky-text)] hover:underline" onClick={() => {
                                setJumpEnabled(false);
                                setCustomJump(false);
                                setProxyJump("");
                                setError(null);
                              }}>{labels.removeJump}</button>}>
                              <select id={`${id}-jump`} ref={jumpInput} value={jumpMode} aria-required="true" className={CONTROL}
                                onChange={(event) => {
                                  const choice = event.target.value;
                                  setCustomJump(choice === "custom");
                                  if (choice !== "custom") setProxyJump(jumpChoices.find((candidate) => candidate.id === choice)?.label ?? "");
                                }}>
                                <option value="" disabled>{labels.selectJump}</option>
                                {jumpChoices.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.label} · {hostEndpoint(candidate)}</option>)}
                                <option value="custom">{labels.manualJump}</option>
                              </select>
                            </Field>
                            {jumpMode === "custom" && (
                              <Field id={`${id}-proxy`} label={labels.proxyJump}>
                                <input id={`${id}-proxy`} value={proxyJump} onChange={(event) => setProxyJump(event.target.value)} maxLength={2048}
                                  placeholder="bastion, ops@jump.example:22" spellCheck={false} className={`${CONTROL} font-mono`} />
                                <p className="text-xs text-[var(--nt-text-3)]">{labels.proxyJumpHint}</p>
                              </Field>
                            )}
                            {chosenJump && jumpMode !== "custom" && (
                              <div className="flex items-center gap-2 rounded-md bg-[var(--nt-sky-bg)] px-2.5 py-1.5 text-xs text-[var(--nt-sky-text)]">
                                <span className="truncate">{chosenJump.label}</span>
                                <ArrowRight size={13} aria-hidden="true" className="shrink-0" />
                                <span className="truncate font-mono">{host.trim() || labels.routeTarget}</span>
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    )}

                    {existing?.protocol === "ssh" && protocol === "ssh" && (
                      <div className="space-y-2 border-t border-[var(--nt-border-subtle)] pt-2.5">
                        {resetKeyStatus === "done" ? (
                          <p role="status" className="text-xs text-[var(--nt-emerald-text)]">{labels.resetTrustedKeyDone}</p>
                        ) : resetKeyStatus === "confirm" || resetKeyStatus === "pending" ? (
                          <>
                            <p className="text-xs leading-normal text-[var(--nt-text-2)]">{labels.resetTrustedKeyExplanation(hostEndpoint(existing))}</p>
                            <div className="flex flex-wrap gap-2">
                              <button type="button" className={OUTLINE_ACTION} onClick={() => void resetTrustedKey()}>{labels.resetTrustedKeyConfirm}</button>
                              <button type="button" className={QUIET_ACTION} onClick={() => setResetKeyStatus("idle")}>{labels.cancel}</button>
                            </div>
                          </>
                        ) : (
                          <button type="button" className={OUTLINE_ACTION} onClick={() => setResetKeyStatus("confirm")}>
                            <KeyRound size={14} aria-hidden="true" />{labels.resetTrustedKey}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}
          </fieldset>
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--nt-border)] bg-[var(--nt-bg-modal-footer)] px-4 py-3 sm:px-5">
          {isSavedProfile && <span className="text-[11px] text-[var(--nt-text-3)]">{labels.secretsStoredLocally}</span>}
          <div className="ml-auto flex flex-wrap justify-end gap-1.5">
            <button type="button" disabled={isBusy} className={QUIET_ACTION} onClick={dismiss}>{labels.cancel}</button>
            {isSavedProfile && <button type="submit" disabled={isBusy} className={OUTLINE_ACTION}>
              {saving ? labels.saving : labels.saveOnly}
            </button>}
            <button type="submit" data-connect="true" disabled={isBusy}
              className={`${ACTION} border border-transparent bg-sky-700 px-3 text-white hover:bg-sky-600`}>
              {!isSavedProfile ? labels.connectNow : labels.saveAndConnect}
            </button>
          </div>
        </footer>
      </form>
    </div>
  );
}
