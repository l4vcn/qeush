import { ArrowLeft, Copy, FileJson, Terminal, Trash2 } from "lucide-react";
import { useRef, useState, type ChangeEvent, type RefObject } from "react";
import {
  COMMAND_PACK_BYTES, COMMAND_PACK_LIMIT, COMMAND_PARAMETER_LIMIT, CommandPackError,
  commandPackKey, commandTemplate, loadCommandPacks, parseCommandPack, renderPackedCommand, saveCommandPacks,
  type CommandPack, type PackedCommand,
} from "../lib/commandPacks";
import { sendQuickCommand, type QuickCommandTarget } from "../lib/quickCommands";
import { useT } from "../stores/settingsStore";
import { getActiveTerminalPane, useWorkspaceStore } from "../stores/workspaceStore";

const control = "inline-flex items-center gap-1.5 rounded-md border border-[var(--nt-border)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-45";
const primary = `${control} border-[var(--nt-sky-border)] bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]`;
const codeStyle = "block max-h-28 overflow-auto break-all rounded-md bg-[var(--nt-bg-input)] px-2.5 py-2 font-mono text-xs text-[var(--nt-text-2)]";

interface Review {
  command: PackedCommand;
  values: Record<string, string>;
  target?: QuickCommandTarget;
}

interface CommandPacksProps {
  visible: boolean;
  search: string;
  fileInput: RefObject<HTMLInputElement>;
  onInserted: () => void;
}

export function CommandPacks({ visible, search, fileInput, onInserted }: CommandPacksProps) {
  const { commandPacks: t, linuxCommandTips: tips, quickCommands: quick } = useT();
  const tab = useWorkspaceStore((state) => state.tabs.find((item) => item.id === state.activeTabId));
  const broadcast = useWorkspaceStore((state) => state.broadcastEnabled);
  const pane = getActiveTerminalPane(tab);
  const [packs, setPacks] = useState(loadCommandPacks);
  const [preview, setPreview] = useState<CommandPack>();
  const [review, setReview] = useState<Review>();
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [sending, setSending] = useState(false);
  const readingFile = useRef(false);
  const sendingCommand = useRef(false);
  const renderedCommand = useRef<HTMLElement>(null);

  const candidateKey = preview && commandPackKey(preview);
  const replacesPack = !!candidateKey && packs.some((pack) => commandPackKey(pack) === candidateKey);
  const hasRoom = replacesPack || packs.length < COMMAND_PACK_LIMIT;
  const rendered = review && renderPackedCommand(review.command, review.values);
  const target = review?.target;
  const targetIsCurrent = !!target && pane?.paneId === target.paneId && pane.sessionId === target.sessionId;
  const items = packs.flatMap((pack) => {
    const query = search.trim().toLowerCase();
    const commands = pack.commands.filter((command) => `${pack.name} ${command.name} ${command.description} ${commandTemplate(command)}`.toLowerCase().includes(query));
    return commands.length ? [{ pack, commands }] : [];
  });

  async function readFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || readingFile.current || sendingCommand.current) return;
    readingFile.current = true;
    setPreview(undefined);
    setReview(undefined);
    setNotice(undefined);
    try {
      if (file.size > COMMAND_PACK_BYTES) throw new CommandPackError("format");
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      setPreview(parseCommandPack(contents));
    } catch (error) {
      const message = error instanceof CommandPackError && error.index ? t.invalidCommand(error.index) : t.invalidFile;
      setNotice({ text: message, error: true });
    } finally {
      readingFile.current = false;
    }
  }

  function persist(next: CommandPack[]) {
    try {
      saveCommandPacks(next);
      setPacks(next);
      return true;
    } catch {
      setNotice({ text: t.storageError, error: true });
      return false;
    }
  }

  function confirmImport() {
    if (!preview || !hasRoom) return;
    const next = replacesPack ? packs.map((pack) => commandPackKey(pack) === candidateKey ? preview : pack) : [...packs, preview];
    if (persist(next)) {
      setPreview(undefined);
      setNotice({ text: t.imported(preview.name) });
    }
  }

  function choose(command: PackedCommand) {
    const target = pane?.protocol === "ssh" && pane.sessionId
      ? { paneId: pane.paneId, sessionId: pane.sessionId, title: pane.title, subtitle: pane.subtitle }
      : undefined;
    setReview({ command, target, values: Object.fromEntries(command.parameters.map((field) => [field.name, field.defaultValue ?? ""])) });
    setNotice(undefined);
  }

  async function copy() {
    if (!rendered) return;
    try {
      await navigator.clipboard.writeText(rendered);
      setNotice({ text: tips.copied });
    } catch {
      if (renderedCommand.current) {
        const range = document.createRange();
        range.selectNodeContents(renderedCommand.current);
        const selection = document.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      setNotice({ text: tips.manual });
    }
  }

  async function insert() {
    if (!review || !rendered || !targetIsCurrent || !target || sendingCommand.current) return;
    sendingCommand.current = true;
    setSending(true);
    setNotice(undefined);
    try {
      const item = { id: review.command.name, name: review.command.name, command: rendered };
      if (await sendQuickCommand(target, item, false, broadcast)) onInserted();
      else setNotice({ text: quick.changed, error: true });
    } catch {
      setNotice({ text: quick.sendFailed, error: true });
    } finally {
      sendingCommand.current = false;
      setSending(false);
    }
  }

  return (
    <>
      <input type="file" hidden ref={fileInput} accept=".json,application/json" onChange={(event) => void readFile(event)} />
      {visible && (
        <div className="space-y-3">
          {notice && <p role={notice.error ? "alert" : "status"} className={`rounded-md px-3 py-2 text-xs ${notice.error ? "bg-[var(--nt-rose-bg)] text-[var(--nt-rose-text)]" : "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]"}`}>{notice.text}</p>}
          {preview ? (
            <section className="space-y-3" aria-label={t.importPreview}>
              <div>
                <h3 className="text-sm font-semibold">{t.importPreview} · {preview.name}</h3>
                <p className="mt-1 text-xs text-[var(--nt-text-3)]">{t.reviewHelp}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" disabled={!hasRoom} className={primary} onClick={confirmImport}>{replacesPack ? t.replace : t.importConfirm}</button>
                <button type="button" className={control} onClick={() => { setPreview(undefined); setNotice(undefined); }}>{t.cancel}</button>
                {!hasRoom && <span className="text-xs text-[var(--nt-text-3)]">{t.limit(COMMAND_PACK_LIMIT)}</span>}
              </div>
              <ul className="divide-y divide-[var(--nt-border-subtle)] rounded-md border border-[var(--nt-border)]">
                {preview.commands.map((command) => (
                  <li key={command.name} className="space-y-1 px-3 py-2.5">
                    <p className="text-sm font-medium">{command.name}</p>
                    <p className="text-xs text-[var(--nt-text-3)]">{command.description}</p>
                    <code className={codeStyle}>{commandTemplate(command)}</code>
                    {command.parameters.length > 0 && <p className="text-xs text-[var(--nt-text-3)]">{t.parameters} · {command.parameters.map((field) => field.label).join(" · ")}</p>}
                  </li>
                ))}
              </ul>
            </section>
          ) : review ? (
            <section className="space-y-3" aria-label={review.command.name}>
              <button type="button" className={control} disabled={sending} onClick={() => { setReview(undefined); setNotice(undefined); }}>
                <ArrowLeft size={14} aria-hidden="true" />{t.back}
              </button>
              <div>
                <h3 className="text-sm font-semibold">{review.command.name}</h3>
                <p className="mt-1 text-xs text-[var(--nt-text-3)]">{review.command.description}</p>
              </div>
              {review.command.parameters.map((field) => (
                <label key={field.name} className="block space-y-1 text-xs">
                  <span>{field.label}</span>
                  <input type="text" spellCheck={false} autoComplete="off" maxLength={COMMAND_PARAMETER_LIMIT}
                    className="block w-full rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 py-1.5 font-mono focus-visible:outline-2 focus-visible:outline-sky-500"
                    value={review.values[field.name]} onChange={(event) => {
                      setReview({ ...review, values: { ...review.values, [field.name]: event.target.value } });
                      setNotice(undefined);
                    }} />
                </label>
              ))}
              <div>
                <p className="mb-1 text-xs font-semibold">{t.commandPreview}</p>
                <code className={codeStyle} ref={renderedCommand}>{rendered ?? commandTemplate(review.command)}</code>
                {!rendered && <p className="mt-1 text-xs text-[var(--nt-text-3)]">{t.fillParameters}</p>}
              </div>
              {target && <p className="break-all text-xs font-semibold">{quick.target} · {target.title} {target.subtitle && <span className="font-normal text-[var(--nt-text-3)]">{target.subtitle}</span>}</p>}
              <p className="text-xs text-[var(--nt-text-3)]">{target ? targetIsCurrent ? t.checkTarget : quick.changed : t.noTarget}</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={control} disabled={!rendered || sending} onClick={() => void copy()}><Copy size={14} aria-hidden="true" />{tips.copy}</button>
                <button type="button" className={primary} disabled={!rendered || !targetIsCurrent || sending} onClick={() => void insert()}>
                  <Terminal size={14} aria-hidden="true" />{broadcast ? quick.pauseAndInsert : t.insert}
                </button>
              </div>
            </section>
          ) : (
            <>
              {items.length === 0 && <p className="py-4 text-center text-sm text-[var(--nt-text-3)]">{packs.length ? tips.empty : t.empty}</p>}
              {items.map(({ pack, commands }) => (
                <section key={commandPackKey(pack)} className="overflow-hidden rounded-lg border border-[var(--nt-border)]">
                  <header className="flex items-center gap-2 bg-[var(--nt-bg-subtle)] px-3 py-2">
                    <FileJson size={15} className="shrink-0 text-[var(--nt-sky-text)]" aria-hidden="true" />
                    <h3 className="min-w-0 flex-1 break-words text-sm font-semibold">{pack.name}</h3>
                    <button type="button" className={control} aria-label={t.remove(pack.name)} title={t.remove(pack.name)} onClick={() => {
                      if (persist(packs.filter((item) => item !== pack))) setNotice({ text: t.removed(pack.name) });
                    }}><Trash2 size={14} aria-hidden="true" /></button>
                  </header>
                  <ul className="divide-y divide-[var(--nt-border-subtle)]">
                    {commands.map((command) => (
                      <li key={command.name} className="flex items-center gap-3 px-3 py-2.5">
                        <div className="min-w-0 flex-1">
                          <p className="break-words text-sm font-medium">{command.name}</p>
                          <p className="mt-0.5 break-words text-xs text-[var(--nt-text-3)]">{command.description}</p>
                        </div>
                        <button type="button" className={control} aria-label={t.use(command.name)} onClick={() => choose(command)}>{t.prepare}</button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </>
          )}
        </div>
      )}
    </>
  );
}
