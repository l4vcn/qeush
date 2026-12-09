import { invoke } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronsUpDown,
  Copy,
  CornerDownLeft,
  Loader2,
  Play,
  Send,
  Settings2,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  mentionsRemoveCommand,
  readTerminalContext,
  sendAiCommand,
} from "../lib/quickCommands";
import { AI_PROVIDER_PRESETS, useAiStore } from "../stores/aiStore";
import { useSettingsStore } from "../stores/settingsStore";
import { getActiveTerminalPane, useWorkspaceStore } from "../stores/workspaceStore";

interface AiChatReply {
  content: string;
  reasoning?: string | null;
  model: string;
}

interface ParsedBlock {
  kind: "text" | "code";
  lang?: string;
  content: string;
}

function parseAssistantBlocks(text: string): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  const regex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const before = text.slice(lastIndex, match.index).trim();
      if (before) blocks.push({ kind: "text", content: before });
    }
    const code = match[2].trim();
    if (code) {
      blocks.push({ kind: "code", lang: match[1] || "sh", content: code });
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    const rest = text.slice(lastIndex).trim();
    if (rest) blocks.push({ kind: "text", content: rest });
  }
  return blocks;
}

const QUICK_PROMPTS_ZH = [
  "分析当前终端输出里的报错并给出修复命令",
  "排查当前服务器 CPU / 内存占用最高的进程",
  "查看 80/443/3306 端口占用情况",
  "排查 Docker 容器异常退出与日志",
  "检查磁盘空间占用最大的目录",
];

const QUICK_PROMPTS_EN = [
  "Analyze errors in the current terminal output and suggest fixes",
  "Find top CPU and memory consuming processes",
  "Check listening ports (80, 443, 3306)",
  "Troubleshoot exited Docker containers and logs",
  "Find largest directories consuming disk space",
];

export function AiOpsDrawer() {
  const locale = useSettingsStore((s) => s.resolvedLocale);
  const isZh = locale === "zh";
  const {
    open,
    providerId,
    includeContext,
    messages,
    setOpen,
    setProviderId,
    setIncludeContext,
    updateActiveConfig,
    getActiveConfig,
    appendMessage,
    clearMessages,
  } = useAiStore();

  const tabs = useWorkspaceStore((s) => s.tabs);
  const activeTabId = useWorkspaceStore((s) => s.activeTabId);
  const activeTab = tabs.find((t) => t.id === activeTabId);
  const activePane = getActiveTerminalPane(activeTab);

  const preset = AI_PROVIDER_PRESETS.find((p) => p.id === providerId) ?? AI_PROVIDER_PRESETS[0];
  const cfg = getActiveConfig();

  const [configExpanded, setConfigExpanded] = useState(!cfg.apiKey && preset.requiresKey);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [dangerConfirm, setDangerConfirm] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, busy]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setOpen]);

  if (!open) return null;

  const canSendToTerminal = Boolean(activePane?.paneId && activePane?.sessionId);

  async function handleSend(promptOverride?: string) {
    const prompt = (promptOverride ?? input).trim();
    if (!prompt || busy) return;
    if (preset.requiresKey && !cfg.apiKey.trim()) {
      setConfigExpanded(true);
      setError(
        isZh
          ? `请先填写 ${preset.name} 的 API Key（或切换至本机 Ollama 离线模型）。`
          : `Please enter your API key for ${preset.nameEn} (or switch to local Ollama).`
      );
      return;
    }
    if (!cfg.baseUrl.trim() || !cfg.model.trim()) {
      setConfigExpanded(true);
      setError(isZh ? "请填写有效的 API Base URL 与模型名称。" : "Please configure Base URL and model.");
      return;
    }

    setError(null);
    if (!promptOverride) setInput("");
    appendMessage({ id: crypto.randomUUID(), role: "user", content: prompt });
    setBusy(true);

    try {
      const termCtx = includeContext && activePane ? readTerminalContext(activePane.paneId) : "";
      const systemPrompt = isZh
        ? "你是 Qeush 内置的资深 Linux/DevOps 运维专家。回答务必简明直接、优先给出可直接执行的只读排查命令；所有命令行请放在 ```bash 代码块中，避免危险破坏性操作。"
        : "You are Qeush's built-in senior Linux/DevOps engineer. Be concise and direct; prefer safe read-only diagnostic commands wrapped in ```bash fenced blocks.";

      const apiMessages = [
        { role: "system", content: systemPrompt },
        ...messages.slice(-6).map((m) => ({ role: m.role, content: m.content })),
        {
          role: "user",
          content: termCtx
            ? `${prompt}\n\n[Active terminal recent output (${activePane?.title ?? "terminal"})]\n\`\`\`\n${termCtx}\n\`\`\``
            : prompt,
        },
      ];

      const reply = await invoke<AiChatReply>("ai_chat_completion", {
        baseUrl: cfg.baseUrl,
        apiKey: cfg.apiKey,
        model: cfg.model,
        messages: apiMessages,
      });

      appendMessage({
        id: crypto.randomUUID(),
        role: "assistant",
        content: reply.content,
        reasoning: reply.reasoning ?? undefined,
        model: reply.model,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function dispatchCommand(cmd: string, run: boolean) {
    if (!activePane?.paneId || !activePane.sessionId) return;
    if (run && mentionsRemoveCommand(cmd) && dangerConfirm !== cmd) {
      setDangerConfirm(cmd);
      return;
    }
    setDangerConfirm(null);
    await sendAiCommand(activePane.paneId, activePane.sessionId, cmd, run);
  }

  const quickPrompts = isZh ? QUICK_PROMPTS_ZH : QUICK_PROMPTS_EN;

  return (
    <aside
      aria-label={isZh ? "AI 运维助手" : "AI Ops Assistant"}
      className="fixed top-10 right-0 bottom-0 z-40 flex w-[420px] max-w-[92vw] flex-col border-l border-[var(--nt-border-strong)] bg-[var(--nt-bg-panel)] shadow-2xl"
    >
      {/* Header */}
      <header className="flex items-center gap-2 border-b border-[var(--nt-border-subtle)] px-4 py-2.5">
        <span className="grid size-7 place-items-center rounded-lg bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]">
          <Bot size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--nt-text-1)]">
            <span>{isZh ? "AI 运维助手" : "AI Ops Assistant"}</span>
            <span className="rounded bg-[var(--nt-bg-input)] px-1.5 py-0.5 font-mono text-[10px] font-normal text-[var(--nt-text-3)]">
              {cfg.model || preset.defaultModel}
            </span>
          </div>
          <div className="text-[10px] text-[var(--nt-text-3)]">
            {isZh ? "BYOK 本地直连 · 支持大陆多模型与 Ollama" : "BYOK Direct · CN/Global Models & Ollama"}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setConfigExpanded((v) => !v)}
          title={isZh ? "模型与 API 配置" : "Model & API Settings"}
          className={`chrome-icon ${configExpanded ? "!text-[var(--nt-sky-text)]" : ""}`}
        >
          <Settings2 size={15} />
        </button>
        {messages.length > 0 && (
          <button
            type="button"
            onClick={clearMessages}
            title={isZh ? "清空对话" : "Clear Chat"}
            className="chrome-icon"
          >
            <Trash2 size={14} />
          </button>
        )}
        <button type="button" onClick={() => setOpen(false)} className="chrome-icon" aria-label="Close">
          <X size={15} />
        </button>
      </header>

      {/* Model & API Config Panel */}
      {configExpanded && (
        <div className="space-y-2.5 border-b border-[var(--nt-border-subtle)] bg-[var(--nt-bg-subtle)] px-4 py-3 text-xs">
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-[var(--nt-text-2)]">
              {isZh ? "模型服务商（内置大陆主流 + 离线 Ollama）" : "Model Provider"}
            </label>
            <div className="settings-pill-select-wrap w-full">
              <select
                value={providerId}
                onChange={(e) => {
                  setProviderId(e.target.value);
                  setError(null);
                }}
                className="settings-pill-select w-full"
              >
                {AI_PROVIDER_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {isZh ? p.name : p.nameEn}
                  </option>
                ))}
              </select>
              <ChevronsUpDown size={13} className="settings-pill-chevron" />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--nt-text-2)]">
                {isZh ? "模型名称" : "Model"}
              </label>
              {preset.models.length > 0 ? (
                <div className="settings-pill-select-wrap w-full">
                  <select
                    value={preset.models.includes(cfg.model) ? cfg.model : "__custom"}
                    onChange={(e) => {
                      if (e.target.value !== "__custom") updateActiveConfig({ model: e.target.value });
                    }}
                    className="settings-pill-select w-full min-w-0"
                  >
                    {preset.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  <ChevronsUpDown size={13} className="settings-pill-chevron" />
                </div>
              ) : (
                <input
                  type="text"
                  value={cfg.model}
                  onChange={(e) => updateActiveConfig({ model: e.target.value })}
                  placeholder="deepseek-chat"
                  className="h-[30px] w-full rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 text-xs text-[var(--nt-text-1)] focus:border-[var(--nt-sky-border)] focus:outline-none"
                />
              )}
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-[var(--nt-text-2)]">
                {preset.requiresKey ? "API Key" : isZh ? "API Key（本地留空）" : "API Key (Optional)"}
              </label>
              <input
                type="password"
                value={cfg.apiKey}
                onChange={(e) => updateActiveConfig({ apiKey: e.target.value })}
                placeholder={preset.requiresKey ? "sk-..." : "Optional"}
                className="h-[30px] w-full rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 text-xs text-[var(--nt-text-1)] focus:border-[var(--nt-sky-border)] focus:outline-none"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-medium text-[var(--nt-text-2)]">
              API Base URL
            </label>
            <input
              type="text"
              value={cfg.baseUrl}
              onChange={(e) => updateActiveConfig({ baseUrl: e.target.value })}
              placeholder="https://api.deepseek.com/v1"
              className="h-[30px] w-full rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 font-mono text-[11px] text-[var(--nt-text-1)] focus:border-[var(--nt-sky-border)] focus:outline-none"
            />
          </div>
        </div>
      )}

      {/* Messages */}
      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
        {messages.length === 0 ? (
          <div className="space-y-3 py-4">
            <div className="rounded-xl border border-[var(--nt-border)] bg-[var(--nt-bg-input)] p-3.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--nt-text-1)]">
                <Sparkles size={13} className="text-[var(--nt-sky-text)]" />
                {isZh ? "试试这些常见运维提问" : "Quick DevOps Prompts"}
              </div>
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {quickPrompts.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => void handleSend(p)}
                    className="rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-elevated)] px-2.5 py-1.5 text-left text-[11px] text-[var(--nt-text-2)] transition hover:border-[var(--nt-sky-border)] hover:text-[var(--nt-text-1)] cursor-pointer"
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          messages.map((m) => (
            <div
              key={m.id}
              className={`rounded-xl border px-3 py-2.5 text-xs ${
                m.role === "user"
                  ? "ml-6 border-[var(--nt-sky-border)] bg-[var(--nt-sky-bg)] text-[var(--nt-text-1)]"
                  : "mr-2 border-[var(--nt-border)] bg-[var(--nt-bg-input)] text-[var(--nt-text-1)]"
              }`}
            >
              {m.role === "user" ? (
                <div className="whitespace-pre-wrap leading-relaxed">{m.content}</div>
              ) : (
                <div className="space-y-2">
                  {m.reasoning && (
                    <details className="rounded-lg border border-[var(--nt-border-subtle)] bg-[var(--nt-bg-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--nt-text-3)]">
                      <summary className="cursor-pointer font-medium">
                        {isZh ? "查看思考过程" : "Show Reasoning"}
                      </summary>
                      <p className="mt-1 whitespace-pre-wrap leading-relaxed">{m.reasoning}</p>
                    </details>
                  )}
                  {parseAssistantBlocks(m.content).map((block, bIdx) =>
                    block.kind === "text" ? (
                      <div key={bIdx} className="whitespace-pre-wrap leading-relaxed text-[var(--nt-text-2)]">
                        {block.content}
                      </div>
                    ) : (
                      <div
                        key={bIdx}
                        className="overflow-hidden rounded-lg border border-[var(--nt-border-strong)] bg-[var(--nt-bg-base)]"
                      >
                        <pre className="overflow-x-auto px-2.5 py-2 font-mono text-[11px] leading-relaxed text-[var(--nt-text-1)]">
                          {block.content}
                        </pre>
                        <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--nt-border-subtle)] bg-[var(--nt-bg-subtle)] px-2 py-1">
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(block.content);
                              setCopiedId(`${m.id}-${bIdx}`);
                              window.setTimeout(() => setCopiedId(null), 1500);
                            }}
                            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] cursor-pointer"
                          >
                            {copiedId === `${m.id}-${bIdx}` ? <Check size={11} /> : <Copy size={11} />}
                            {isZh ? "复制" : "Copy"}
                          </button>
                          {canSendToTerminal && (
                            <>
                              <button
                                type="button"
                                onClick={() => void dispatchCommand(block.content, false)}
                                className="inline-flex items-center gap-1 rounded border border-[var(--nt-border)] bg-[var(--nt-bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--nt-text-1)] hover:border-[var(--nt-sky-border)] cursor-pointer"
                              >
                                <CornerDownLeft size={11} />
                                {isZh ? "填入终端" : "Fill"}
                              </button>
                              <button
                                type="button"
                                onClick={() => void dispatchCommand(block.content, true)}
                                className="inline-flex items-center gap-1 rounded bg-sky-500 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-sky-400 cursor-pointer"
                              >
                                <Play size={10} />
                                {isZh ? "执行" : "Run"}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    )
                  )}
                </div>
              )}
            </div>
          ))
        )}

        {busy && (
          <div className="flex items-center gap-2 rounded-xl border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-3 py-2.5 text-xs text-[var(--nt-text-2)]">
            <Loader2 size={14} className="animate-spin text-[var(--nt-sky-text)]" />
            <span>{isZh ? "正在思考并生成运维建议..." : "Analyzing..."}</span>
          </div>
        )}

        {dangerConfirm && (
          <div className="space-y-2 rounded-xl border border-[var(--nt-rose-border)] bg-[var(--nt-rose-bg)] p-3 text-xs text-[var(--nt-rose-text)]">
            <div className="flex items-center gap-1.5 font-semibold">
              <AlertTriangle size={14} />
              {isZh ? "高危命令二次确认" : "Confirm Dangerous Command"}
            </div>
            <code className="block truncate rounded bg-black/20 px-2 py-1 font-mono text-[11px]">
              {dangerConfirm}
            </code>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDangerConfirm(null)}
                className="rounded px-2.5 py-1 text-[11px] hover:bg-black/15 cursor-pointer"
              >
                {isZh ? "取消" : "Cancel"}
              </button>
              <button
                type="button"
                onClick={() => void dispatchCommand(dangerConfirm, true)}
                className="rounded bg-rose-500 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-400 cursor-pointer"
              >
                {isZh ? "确认执行" : "Run Anyway"}
              </button>
            </div>
          </div>
        )}

        {error && (
          <div className="rounded-xl border border-[var(--nt-rose-border)] bg-[var(--nt-rose-bg)] p-3 text-xs text-[var(--nt-rose-text)] break-words">
            {error}
          </div>
        )}
      </div>

      {/* Composer */}
      <footer className="border-t border-[var(--nt-border-subtle)] bg-[var(--nt-bg-subtle)] p-3 space-y-2">
        <div className="flex items-center justify-between text-[11px]">
          <label className="inline-flex items-center gap-1.5 text-[var(--nt-text-2)] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={includeContext}
              onChange={(e) => setIncludeContext(e.target.checked)}
              className="accent-sky-500"
            />
            <Terminal size={12} />
            <span>
              {isZh ? "附带当前终端最近输出" : "Include recent terminal output"}
            </span>
          </label>
          {activePane && (
            <span className="truncate max-w-[140px] font-mono text-[10px] text-[var(--nt-text-3)]">
              {activePane.title}
            </span>
          )}
        </div>
        <div className="flex items-end gap-2">
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={
              isZh
                ? "输入运维问题或需求（Enter 发送，Shift+Enter 换行）..."
                : "Ask a Linux/DevOps question (Enter to send)..."
            }
            className="flex-1 resize-none rounded-xl border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-3 py-2 text-xs text-[var(--nt-text-1)] placeholder:text-[var(--nt-text-3)] focus:border-[var(--nt-sky-border)] focus:outline-none"
          />
          <button
            type="button"
            disabled={busy || !input.trim()}
            onClick={() => void handleSend()}
            className="grid size-9 shrink-0 place-items-center rounded-xl bg-sky-500 text-white shadow-sm hover:bg-sky-400 disabled:opacity-40 cursor-pointer"
            aria-label={isZh ? "发送" : "Send"}
          >
            <Send size={14} />
          </button>
        </div>
      </footer>
    </aside>
  );
}
