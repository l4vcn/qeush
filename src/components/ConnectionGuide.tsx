import { ArrowLeft, ArrowRight, Building2, Check, Server, Terminal, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useT } from "../stores/settingsStore";

export interface ConnectionGuideDraft {
  intent: "vps" | "gateway" | "pasted";
  label?: string;
  host: string;
  port: number;
  username?: string;
  proxyJump?: string;
}

interface ConnectionGuideProps {
  onClose: () => void;
  onConfigure: (draft: ConnectionGuideDraft) => void;
  onOpenLibrary?: () => void;
}

const paths = [
  { intent: "vps", caption: "vpsCaption", help: "vpsHelp", Icon: Server },
  { intent: "gateway", caption: "gatewayCaption", help: "gatewayHelp", Icon: Building2 },
  { intent: "pasted", caption: "pastedCaption", help: "pastedHelp", Icon: Terminal },
] as const;

const fieldsClass = "w-full rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-3 py-2.5 text-sm text-[var(--nt-text-1)] placeholder:text-[var(--nt-text-3)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-500";
const controlClass = "inline-flex min-h-9 cursor-pointer items-center justify-center gap-2 rounded-md px-3 text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-sky-500";
const primaryClass = `${controlClass} bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)] hover:bg-[var(--nt-sky-bg-hover)]`;
const secondaryClass = `${controlClass} border border-[var(--nt-border)] text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)]`;

type GuideStep = "method" | "details" | "review";
const steps = ["method", "details", "review"] as const;

function parseHost(value: string): string | undefined {
  const host = value.trim();
  if (host.includes(":")) {
    const address = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
    if (!/^[a-f0-9:.]+$/i.test(address)) return undefined;
    try {
      return new URL(`http://[${address}]/`).hostname.slice(1, -1);
    } catch {
      return undefined;
    }
  }
  const labels = host.replace(/\.$/, "").split(".");
  if (labels.length === 4 && labels.every((label) => /^\d+$/.test(label)) &&
    !labels.every((label) => /^(?:0|[1-9]\d{0,2})$/.test(label) && Number(label) <= 255)) return undefined;
  if (host.length > 254 || !labels.every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label))) {
    return undefined;
  }
  return host;
}

function parsePort(value: string): number | undefined {
  if (!/^\d{1,5}$/.test(value)) return undefined;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : undefined;
}

function isLoginUser(value: string, allowDomainSeparator = false): boolean {
  const pattern = allowDomainSeparator ? /^[\p{L}\p{N}_][\p{L}\p{N}_.@\\-]*$/u : /^[\p{L}\p{N}_][\p{L}\p{N}_.@-]*$/u;
  return value.length <= 128 && pattern.test(value);
}

function isJumpList(value: string): boolean {
  if (value.toLowerCase() === "none") return true;
  const jumps = value.split(",");
  return jumps.length <= 8 && jumps.every((jump) => {
    if (/\s/.test(jump) || jump.toLowerCase() === "none") return false;
    const target = jump.startsWith("ssh://") ? jump.slice(6) : jump;
    const at = target.indexOf("@");
    const endpoint = target.slice(at + 1);
    if (at >= 0 && !/^[\p{L}\p{N}_.-]+$/u.test(target.slice(0, at))) return false;
    if (parseHost(endpoint)) return true;
    const withPort = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(endpoint);
    return withPort !== null && parseHost(withPort[1]) !== undefined && parsePort(withPort[2]) !== undefined;
  });
}

/** Converts a limited OpenSSH command into editable connection fields. */
export function parseConnectionGuideCommand(input: string): ConnectionGuideDraft | null {
  const command = input.trim();
  if (!command || command.length > 1024 || /[\r\n]/.test(command)) return null;
  const [program, ...args] = command.split(/[ \t]+/);
  if (program !== "ssh" && program !== "ssh.exe") return null;

  const parsed: { port?: number; username?: string; proxyJump?: string } = {};
  while (args[0]?.startsWith("-")) {
    const token = args[0];
    args.shift();
    const option = token.slice(0, 2);
    const value = token.slice(2) || args.shift();
    if (!value) return null;
    if (option === "-p" && parsed.port === undefined) {
      parsed.port = parsePort(value);
      if (parsed.port === undefined) return null;
    } else if (option === "-l" && parsed.username === undefined && isLoginUser(value)) {
      parsed.username = value;
    } else if (option === "-J" && parsed.proxyJump === undefined && isJumpList(value)) {
      parsed.proxyJump = value;
    } else {
      return null;
    }
  }

  if (args.length !== 1) return null;
  const target = args[0];
  const at = target.lastIndexOf("@");
  const host = parseHost(target.slice(at + 1));
  const userFromTarget = at >= 0 ? target.slice(0, at) : undefined;
  if (!host || (userFromTarget !== undefined && (!isLoginUser(userFromTarget) || parsed.username))) return null;
  return {
    intent: "pasted",
    host,
    port: parsed.port ?? 22,
    username: parsed.username ?? userFromTarget,
    proxyJump: parsed.proxyJump?.toLowerCase() === "none" ? undefined : parsed.proxyJump,
  };
}

export function ConnectionGuide({ onClose, onConfigure, onOpenLibrary }: ConnectionGuideProps) {
  const t = useT().connectionGuide;
  const titleId = useId();
  const stepId = useId();
  const formId = useId();
  const errorId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const stepFocus = useRef<HTMLElement | null>(null);
  const movingForward = useRef(false);
  const [step, setStep] = useState<GuideStep>("method");
  const [intent, setIntent] = useState<ConnectionGuideDraft["intent"]>("vps");
  const [review, setReview] = useState<ConnectionGuideDraft>();
  const [manualAddress, setManualAddress] = useState("");
  const [manualPort, setManualPort] = useState("22");
  const [manualUser, setManualUser] = useState("");
  const [manualJump, setManualJump] = useState("");
  const [command, setCommand] = useState("");
  const [error, setError] = useState<string>();

  useEffect(() => {
    const previous = document.activeElement;
    return () => {
      if (!movingForward.current && previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  useEffect(() => {
    stepFocus.current?.focus();
  }, [step]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    } else if (event.key === "Tab") {
      const controls = Array.from(panel.current?.querySelectorAll<HTMLElement>("button, input, textarea") ?? [])
        .filter((control) => !control.hasAttribute("disabled") && control.getClientRects().length > 0);
      const first = controls[0];
      const last = controls[controls.length - 1];
      const wrapFrom = event.shiftKey ? first : last;
      const wrapTo = event.shiftKey ? last : first;
      if (document.activeElement === wrapFrom && wrapTo) {
        event.preventDefault();
        wrapTo.focus();
      }
    }
  }

  const selectedPath = paths.find((path) => path.intent === intent);
  const currentStep = steps.indexOf(step);

  function goTo(next: GuideStep) {
    setError(undefined);
    setStep(next);
  }

  function leaveGuide(action: () => void) {
    movingForward.current = true;
    action();
  }

  function reviewConnection(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (intent === "pasted") {
      const parsed = parseConnectionGuideCommand(command);
      if (!parsed) return setError(t.invalidCommand);
      setReview(parsed);
    } else {
      const host = parseHost(manualAddress);
      const port = parsePort(manualPort.trim());
      const username = manualUser.trim();
      const jump = intent === "gateway" ? manualJump.trim().split(/\s*,\s*/).join(",") : "";
      if (!host) return setError(t.invalidHost);
      if (!username) return setError(t.usernameRequired);
      if (!isLoginUser(username, true)) return setError(t.invalidUsername);
      if (!port) return setError(t.invalidPort);
      if (jump && !isJumpList(jump)) return setError(t.invalidJump);
      setReview({ intent, host, port, username, proxyJump: jump && jump.toLowerCase() !== "none" ? jump : undefined });
    }
    goTo("review");
  }

  const bindStepFocus = (element: HTMLElement | null) => {
    stepFocus.current = element;
  };

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--nt-backdrop)] p-3 backdrop-blur-sm sm:p-5">
      <div ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onKeyDown}
        className="flex max-h-[calc(100vh-1.5rem)] w-full max-w-[43rem] flex-col overflow-hidden rounded-xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] text-[var(--nt-text-1)] shadow-2xl sm:max-h-[calc(100vh-2.5rem)]">
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--nt-border-subtle)] px-4 py-3 sm:px-6">
          <h2 id={titleId} className="text-sm font-semibold">{t.title}</h2>
          <button type="button" onClick={onClose} aria-label={t.close} title={t.close}
            className="grid size-8 cursor-pointer place-items-center rounded-md text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] focus-visible:outline-2 focus-visible:outline-sky-500">
            <X size={17} aria-hidden="true" />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-5 pt-4 sm:px-6">
          <ol aria-label={t.stepsLabel} className="mb-5 grid grid-cols-3 gap-2">
            {steps.map((name, index) => (
              <li key={name} aria-current={step === name ? "step" : undefined}
                className={`flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-[11px] font-medium sm:gap-2 sm:px-3 ${step === name ? "border-[var(--nt-sky-border)] bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : "border-[var(--nt-border-subtle)] text-[var(--nt-text-3)]"}`}>
                <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center font-mono text-[10px] tabular-nums">
                  {index < currentStep ? <Check size={13} className="text-[var(--nt-emerald-text)]" /> : index + 1}
                </span>
                <span>{t.steps[name]}</span>
              </li>
            ))}
          </ol>

          <section aria-labelledby={stepId}>
            {step === "method" && (
              <>
                <h3 id={stepId} ref={bindStepFocus} tabIndex={-1} className="text-lg font-semibold tracking-tight outline-none">{t.chooseMethod}</h3>
                <div className="mt-3 grid gap-2 sm:grid-cols-3">
                  {paths.map(({ intent: path, caption, Icon }) => (
                    <button key={path} type="button" onClick={() => { setIntent(path); goTo("details"); }}
                      className="group flex cursor-pointer flex-col items-start gap-2 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] p-3 text-left hover:border-[var(--nt-sky-border)] hover:bg-[var(--nt-sky-bg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-500">
                      <Icon size={17} className="shrink-0 text-[var(--nt-sky-text)]" aria-hidden="true" />
                      <span className="flex w-full items-center gap-1 text-xs font-semibold">
                        <span className="flex-1">{t[path]}</span>
                        <ArrowRight size={14} className="shrink-0 text-[var(--nt-text-3)] group-hover:text-[var(--nt-sky-text)]" aria-hidden="true" />
                      </span>
                      <span className="text-xs leading-relaxed text-[var(--nt-text-2)]">{t[caption]}</span>
                    </button>
                  ))}
                </div>
              </>
            )}

            {step === "details" && (
              <>
                <h3 id={stepId} className="text-lg font-semibold tracking-tight">{t[intent]}</h3>
                {selectedPath && <p className="mt-1 text-xs leading-relaxed text-[var(--nt-text-2)]">{t[selectedPath.help]}</p>}
                <form id={formId} onSubmit={reviewConnection} className="mt-4 space-y-3" aria-describedby={error ? errorId : undefined}>
                  {intent === "pasted" ? (
                    <label className="block text-xs font-medium">
                      <span className="mb-1.5 block">{t.command}</span>
                      <textarea ref={bindStepFocus} value={command} onChange={(event) => { setCommand(event.target.value); setError(undefined); }}
                        maxLength={1024} rows={3} spellCheck={false} placeholder="ssh -p 22 ubuntu@203.0.113.42" className={`${fieldsClass} resize-y font-mono`} />
                    </label>
                  ) : (
                    <>
                      <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-3">
                        <label className="text-xs font-medium">
                          <span className="mb-1.5 block">{t.host}</span>
                          <input ref={bindStepFocus} value={manualAddress}
                            onChange={(event) => { setManualAddress(event.target.value); setError(undefined); }}
                            autoComplete="off" spellCheck={false} maxLength={254} placeholder={t.hostPlaceholder} className={fieldsClass} />
                        </label>
                        <label className="text-xs font-medium">
                          <span className="mb-1.5 block">{t.port}</span>
                          <input value={manualPort} onChange={(event) => { setManualPort(event.target.value); setError(undefined); }}
                            inputMode="numeric" maxLength={5} className={`${fieldsClass} font-mono`} />
                        </label>
                      </div>
                      <label className="block text-xs font-medium">
                        <span className="mb-1.5 block">{t.username}</span>
                        <input value={manualUser} onChange={(event) => { setManualUser(event.target.value); setError(undefined); }}
                          autoComplete="off" spellCheck={false} maxLength={128} placeholder={t.usernamePlaceholder} className={fieldsClass} />
                      </label>
                      {intent === "gateway" && (
                        <label className="block text-xs font-medium">
                          <span className="mb-1.5 block">{t.jump}</span>
                          <input value={manualJump} onChange={(event) => { setManualJump(event.target.value); setError(undefined); }}
                            autoComplete="off" spellCheck={false} maxLength={1024} placeholder={t.jumpPlaceholder} className={fieldsClass} />
                        </label>
                      )}
                    </>
                  )}
                  {error && <p id={errorId} role="alert" className="text-xs text-[var(--nt-rose-text)]">{error}</p>}
                </form>
              </>
            )}

            {step === "review" && review && (
              <>
                <h3 id={stepId} ref={bindStepFocus} tabIndex={-1} className="text-lg font-semibold tracking-tight outline-none">{t.review}</h3>
                <dl className="mt-3 divide-y divide-[var(--nt-border-subtle)] rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] px-3 text-xs">
                  <div className="grid grid-cols-[minmax(5rem,auto)_1fr] items-baseline gap-3 py-2.5">
                    <dt className="text-[var(--nt-text-2)]">{t.host}</dt><dd className="break-all text-right font-mono">{review.host}</dd>
                  </div>
                  <div className="grid grid-cols-[minmax(5rem,auto)_1fr] items-baseline gap-3 py-2.5">
                    <dt className="text-[var(--nt-text-2)]">{t.port}</dt><dd className="text-right font-mono">{review.port}</dd>
                  </div>
                  <div className="grid grid-cols-[minmax(5rem,auto)_1fr] items-baseline gap-3 py-2.5">
                    <dt className="text-[var(--nt-text-2)]">{t.username}</dt>
                    <dd className={`break-all text-right ${review.username ? "font-mono" : "text-[var(--nt-text-3)]"}`}>{review.username ?? t.usernameReview}</dd>
                  </div>
                  {review.proxyJump && <div className="grid grid-cols-[minmax(5rem,auto)_1fr] items-baseline gap-3 py-2.5">
                    <dt className="text-[var(--nt-text-2)]">{t.reviewJump}</dt><dd className="break-all text-right font-mono">{review.proxyJump}</dd>
                  </div>}
                </dl>
                <p className="mt-3 text-xs leading-relaxed text-[var(--nt-text-2)]">{t.reviewHelp}</p>
              </>
            )}
          </section>

        </div>

        <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--nt-border-subtle)] bg-[var(--nt-bg-modal-footer)] px-4 py-3 sm:px-6">
          {step === "method" ? (
            onOpenLibrary && <button type="button" className={secondaryClass}
              onClick={() => leaveGuide(onOpenLibrary)}>{t.workspaces}</button>
          ) : (
            <button type="button" className={secondaryClass} onClick={() => goTo(step === "review" ? "details" : "method")}>
              <ArrowLeft size={14} aria-hidden="true" />{t.back}
            </button>
          )}
          {step === "details" && <button type="submit" form={formId} className={primaryClass}>
            {t.reviewAction} <ArrowRight size={15} aria-hidden="true" />
          </button>}
          {step === "review" && review && <button type="button" className={primaryClass} onClick={() => leaveGuide(() => onConfigure(review))}>
            {t.continue} <ArrowRight size={15} aria-hidden="true" />
          </button>}
        </footer>
      </div>
    </div>
  );
}
