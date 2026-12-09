import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { KeyRound } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { useSettingsStore } from "../stores/settingsStore";

interface SshAuthPrompt {
  id: string;
  host: string;
  port: number;
  username: string;
  hop: number;
  total: number;
  name: string;
  instructions: string;
  prompts: { text: string; echo: boolean }[];
}

const translations = {
  en: {
    title: "SSH authentication",
    hop: (hop: number, total: number) => `Hop ${hop} of ${total}`,
    pending: (count: number) => `${count} authentication requests waiting`,
    answer: (number: number) => `Response ${number}`,
    submit: "Send to server",
    cancel: "Cancel connection",
    sendError: "Could not answer this authentication request. Check whether the connection is still open.",
  },
  zh: {
    title: "SSH 身份验证",
    hop: (hop: number, total: number) => `第 ${hop} 跳，共 ${total} 跳`,
    pending: (count: number) => `${count} 个身份验证请求等待处理`,
    answer: (number: number) => `回答 ${number}`,
    submit: "发送给服务器",
    cancel: "取消连接",
    sendError: "无法提交验证，请检查连接是否仍然有效。",
  },
};

function PromptSheet({ prompt, count }: { prompt: SshAuthPrompt; count: number }) {
  const t = translations[useSettingsStore((state) => state.resolvedLocale)];
  const [answers, setAnswers] = useState(() => prompt.prompts.map(() => ""));
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const endpoint = prompt.host.includes(":") && !prompt.host.startsWith("[")
    ? `[${prompt.host}]:${prompt.port}`
    : `${prompt.host}:${prompt.port}`;

  useEffect(() => {
    const previouslyFocused = document.activeElement;
    form.current?.querySelector<HTMLElement>("input, button")?.focus();
    return () => {
      if (previouslyFocused instanceof HTMLElement && previouslyFocused.isConnected) previouslyFocused.focus();
    };
  }, []);

  async function respond(values: string[] | null) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setFailed(false);
    try {
      await invoke("respond_ssh_auth", { id: prompt.id, answers: values });
      // Wait for the backend dismissal before presenting another connection's prompt.
      setAnswers([]);
    } catch {
      inFlight.current = false;
      setSending(false);
      setFailed(true);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void respond(answers);
  }

  function handleDialogKeys(event: KeyboardEvent<HTMLFormElement>) {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      void respond(null);
    } else if (event.key === "Tab") {
      const fields = form.current?.querySelectorAll<HTMLElement>("input:not(:disabled), button:not(:disabled)");
      if (!fields?.length) return;
      const first = fields[0];
      const last = fields[fields.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  return (
    <div className="fixed inset-0 z-[110] grid place-items-center bg-[var(--nt-backdrop)] p-5 backdrop-blur-sm">
      <form ref={form} role="dialog" aria-modal="true" aria-labelledby="ssh-auth-title" onSubmit={submit}
        onKeyDown={handleDialogKeys} autoComplete="off"
        className="max-h-[85vh] w-full max-w-[460px] overflow-y-auto rounded-2xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] p-5 text-[var(--nt-text-1)] shadow-2xl">
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]"><KeyRound size={17} /></span>
          <div className="min-w-0">
            <h2 id="ssh-auth-title" className="text-sm font-semibold">{t.title}</h2>
            <p className="mt-1 break-all font-mono text-xs"><bdi>{prompt.username}@{endpoint}</bdi></p>
            {prompt.total > 1 && <p className="mt-1 text-[11px] text-[var(--nt-text-2)]">{t.hop(prompt.hop, prompt.total)}</p>}
          </div>
        </div>
        {count > 1 && <p className="mt-3 text-xs text-[var(--nt-text-2)]">{t.pending(count)}</p>}
        {(prompt.name || prompt.instructions) && (
          <div className="mt-4 whitespace-pre-wrap break-words rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)] p-3 text-xs text-[var(--nt-text-2)]">
            {prompt.name && <p className="font-semibold"><bdi>{prompt.name}</bdi></p>}
            {prompt.instructions && <p><bdi>{prompt.instructions}</bdi></p>}
          </div>
        )}
        {prompt.prompts.map(({ text, echo }, index) => (
          <label key={index} className="mt-4 block text-xs font-medium">
            <span className="block whitespace-pre-wrap break-words"><bdi>{text || t.answer(index + 1)}</bdi></span>
            <input type={echo ? "text" : "password"} autoComplete="off" spellCheck={false} maxLength={4096} disabled={sending}
              className="mt-1.5 w-full rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-3 py-2 text-sm focus:outline-none focus:border-sky-500"
              value={answers[index] ?? ""} onChange={(event) => {
                const value = event.target.value;
                setAnswers((previous) => previous.map((answer, position) => position === index ? value : answer));
              }} />
          </label>
        ))}
        {failed && <p role="alert" className="mt-3 text-xs text-[var(--nt-rose-text)]">{t.sendError}</p>}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button type="button" onClick={() => void respond(null)} disabled={sending}
            className="rounded-lg border border-[var(--nt-border)] px-3 py-2 text-xs font-semibold hover:bg-[var(--nt-bg-hover)] disabled:opacity-50">
            {t.cancel}
          </button>
          <button type="submit" disabled={sending}
            className="rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50">
            {t.submit}
          </button>
        </div>
      </form>
    </div>
  );
}

export function KeyboardInteractivePrompt() {
  const [pending, setPending] = useState<SshAuthPrompt[]>([]);
  useEffect(() => {
    if (!isTauri()) return;
    const window = getCurrentWebviewWindow();
    let active = true;
    const subscriptions = [
      window.listen<SshAuthPrompt>("ssh-auth-prompt", ({ payload }) => {
        if (active) setPending((queue) => queue.some(({ id }) => id === payload.id) ? queue : [...queue, payload]);
      }),
      window.listen<string>("ssh-auth-dismiss", ({ payload }) => {
        if (active) setPending((queue) => queue.filter(({ id }) => id !== payload));
      }),
    ];
    for (const subscription of subscriptions) void subscription.catch(() => {});
    return () => {
      active = false;
      for (const subscription of subscriptions) void subscription.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  const prompt = pending[0];
  return prompt ? <PromptSheet key={prompt.id} prompt={prompt} count={pending.length} /> : null;
}
