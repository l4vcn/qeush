import { invoke } from "@tauri-apps/api/core";
import { GitCompareArrows, History, Save, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { createPortal } from "react-dom";
import { diffRemoteText, type RemoteTextDiff } from "../lib/remoteTextDiff";
import { useT } from "../stores/settingsStore";

type LineEndings = "lf" | "crlf" | "cr" | "mixed";

interface RemoteTextEncoding {
  lineEndings: LineEndings;
  hasBom: boolean;
}

interface RemoteDocument extends RemoteTextEncoding {
  text: string;
  revision: string;
  readOnly: boolean;
}

interface Review {
  kind: "save" | "restore";
  before: RemoteDocument;
  text: string;
  encoding: RemoteTextEncoding;
  diff: RemoteTextDiff;
}

interface Problem {
  code?: string;
  detail?: string;
  path?: string;
}

interface RemoteTextEditorProps {
  visible: boolean;
  connId: string;
  name: string;
  path: string;
  onClose: () => void;
  onSaved: () => void;
}

const ACTION = "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[var(--nt-border)] px-3 text-xs font-medium hover:bg-[var(--nt-bg-hover)] disabled:cursor-not-allowed disabled:opacity-45";
const LIMIT = 512 * 1024;

function encodedSize(text: string, encoding: RemoteTextEncoding): number {
  let extraLineBytes = 0;
  if (encoding.lineEndings === "crlf") {
    for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) {
      extraLineBytes++;
    }
  }
  return new TextEncoder().encode(text).length + extraLineBytes + (encoding.hasBom ? 3 : 0);
}

function ChangePreview({ review, dirty, region }: { review: Review; dirty: boolean; region: Ref<HTMLElement> }) {
  const t = useT().remoteEdit;
  const heading = useId();
  const { before, encoding, diff } = review;
  const omitsLines = diff.removed + diff.added > diff.lines.length;
  const clipsText = diff.lines.some((line) => line.clippedStart || line.clippedEnd);
  const beforeEndings = before.text.includes("\n") ? before.lineEndings.toUpperCase() : t.noLineBreaks;
  const afterEndings = review.text.includes("\n") ? encoding.lineEndings.toUpperCase() : t.noLineBreaks;
  const beforeFinalNewline = before.text.endsWith("\n");
  const afterFinalNewline = review.text.endsWith("\n");
  const afterHasBom = encoding.hasBom || review.text.startsWith("\uFEFF");

  return (
    <section ref={region} tabIndex={0} aria-labelledby={heading}
      className="min-h-0 flex-1 space-y-3 overflow-auto p-4 text-xs outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sky-500">
      <div>
        <h3 id={heading} className="text-sm font-semibold">{review.kind === "restore" ? t.reviewRestore : t.reviewSave}</h3>
        <p className="mt-1 text-[var(--nt-text-3)]">{review.kind === "restore" ? t.comparePrevious : t.compareDraft}</p>
      </div>
      {review.kind === "restore" && dirty && <p className="text-[var(--nt-amber-text)]">{t.restoreDraftWarning}</p>}
      {Boolean(before.hasBom) !== afterHasBom && <p>{afterHasBom ? t.bomAdded : t.bomRemoved}</p>}
      {beforeEndings !== afterEndings && <p>{t.lineEndingsChanged(beforeEndings, afterEndings)}</p>}
      {beforeFinalNewline !== afterFinalNewline && <p>{afterFinalNewline ? t.finalNewlineAdded : t.finalNewlineRemoved}</p>}
      {diff.lines.length > 0 ? (
        <>
          <p className="font-medium">{diff.exact ? t.diffSummary(diff.removed, diff.added) : t.diffRegion(diff.removed, diff.added)}</p>
          {(!diff.exact || omitsLines || clipsText) && (
            <div className="space-y-1 text-[var(--nt-text-3)]">
              {!diff.exact && <p>{t.diffAlignmentLimited}</p>}
              {omitsLines && <p>{t.diffLinesLimited(diff.lines.length)}</p>}
              {clipsText && <p>{t.diffTextLimited}</p>}
            </div>
          )}
          <ul className="overflow-hidden rounded-md border border-[var(--nt-border-subtle)] font-mono">
            {diff.lines.map((line) => {
              const removed = line.kind === "removed";
              return (
                <li key={`${line.kind}:${line.number}`} className={`grid grid-cols-[4.5rem_1fr] items-baseline gap-2 border-b border-[var(--nt-border-subtle)] px-2 py-0.5 last:border-b-0 ${
                  removed ? "bg-[var(--nt-rose-bg)] text-[var(--nt-rose-text)]" : "bg-[var(--nt-emerald-bg)] text-[var(--nt-emerald-text)]"
                }`}>
                  <span className="sr-only">{removed ? t.diffRemovedLine(line.number) : t.diffAddedLine(line.number)}</span>
                  <span aria-hidden="true" className="text-right tabular-nums">{line.number} {removed ? "−" : "+"}</span>
                  <code className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{line.clippedStart ? "…" : ""}{line.text}{line.clippedEnd ? "…" : ""}</code>
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <p className="text-[var(--nt-text-3)]">{t.diffNoLineChanges}</p>
      )}
    </section>
  );
}

export function RemoteTextEditor({ connId, name, path, visible, onClose, onSaved }: RemoteTextEditorProps) {
  const t = useT().remoteEdit;
  const titleId = useId();
  const body = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const reviewRegion = useRef<HTMLElement>(null);
  const busy = useRef(false);
  const [original, setOriginal] = useState<RemoteDocument>();
  const [draft, setDraft] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<Review["kind"]>();
  const [previous, setPrevious] = useState<RemoteDocument>();
  const [review, setReview] = useState<Review>();
  const [discarding, setDiscarding] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const dirty = original !== undefined && draft !== original.text;

  useEffect(() => {
    if (!visible) return;
    const previous = document.activeElement;
    close.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [visible]);

  useEffect(() => {
    let active = true;
    invoke<RemoteDocument>("read_remote_text", { connId, path })
      .then((loaded) => {
        if (!active) return;
        setOriginal(loaded);
        setDraft(loaded.text);
      })
      .catch((cause: Problem) => { if (active) setProblem(cause); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [connId, path]);

  function closeEditor() {
    if (busy.current) return;
    if (review) exitReview();
    else if (dirty) setDiscarding(true);
    else onClose();
  }

  function exitReview() {
    if (busy.current) return;
    setReview(undefined);
  }

  function reviewChanges(kind: Review["kind"]) {
    if (!original || original.readOnly || review || discarding || busy.current) return;
    const candidate = kind === "restore" ? previous : original;
    if (!candidate || (kind === "save" && !dirty)) return;
    const text = kind === "restore" ? candidate.text : draft;
    const encoding = { lineEndings: candidate.lineEndings, hasBom: Boolean(candidate.hasBom) };
    if (encodedSize(text, encoding) > LIMIT) {
      setProblem({ code: "tooLarge" });
      return;
    }
    const parsedText = !encoding.hasBom && text.startsWith("\uFEFF") ? text.slice(1) : text;
    setReview({ kind, before: original, text, encoding, diff: diffRemoteText(original.text, parsedText) });
  }

  const wasReviewing = useRef(false);
  useEffect(() => {
    if (!visible) return;
    if (review) reviewRegion.current?.focus();
    else if (wasReviewing.current) editor.current?.focus();
    wasReviewing.current = Boolean(review);
  }, [review, visible]);

  async function save() {
    if (!review || !original || original.readOnly || review.before.revision !== original.revision || busy.current) return;
    busy.current = true;
    setSaving(true);
    setSaved(undefined);
    setProblem(undefined);
    try {
      const updated = await invoke<RemoteDocument>("save_remote_text", {
        connId, path, revision: review.before.revision, text: review.text,
        encoding: review.kind === "restore" ? review.encoding : undefined,
      });
      if (updated.revision !== original.revision) setPrevious(original);
      setOriginal(updated);
      setDraft(updated.text);
      setSaved(review.kind);
      setReview(undefined);
      onSaved();
    } catch (cause) {
      setProblem(cause as Problem);
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    event.stopPropagation();
    if (event.key === "Escape") {
      if (discarding) setDiscarding(false);
      else closeEditor();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      reviewChanges("save");
      return;
    }
    if (event.key !== "Tab") return;
    const controls = body.current?.querySelectorAll<HTMLElement>("button:not(:disabled), textarea, [tabindex='0']");
    if (!controls?.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    const active = document.activeElement;
    if ((event.shiftKey && active === first) || (!event.shiftKey && active === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }

  const problemText = problem?.code === "cleanup" && problem.path ? t.cleanup(problem.path)
    : problem?.code && Object.prototype.hasOwnProperty.call(t.errors, problem.code)
      ? t.errors[problem.code as keyof typeof t.errors] : problem && t.errors.io;

  if (!visible) return null;

  return createPortal(
    <div className="fixed inset-0 z-[90] flex justify-center p-6 bg-[var(--nt-backdrop)]">
      <section ref={body} role="dialog" aria-modal="true" aria-labelledby={titleId}
        onKeyDown={handleKeys}
        className="my-auto flex h-[min(75vh,680px)] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] text-[var(--nt-text-1)] shadow-2xl">
        <header className="flex shrink-0 items-start gap-3 border-b border-[var(--nt-border-subtle)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="truncate text-sm font-semibold" title={name}>{name}</h2>
            <p className="truncate font-mono text-xs text-[var(--nt-text-3)]" title={path}>{path}</p>
          </div>
          <button ref={close} type="button" aria-label={review ? t.backToEdit : t.close} title={review ? t.backToEdit : t.close} disabled={saving} onClick={closeEditor}
            className="grid size-8 shrink-0 place-items-center rounded-md hover:bg-[var(--nt-bg-hover)] disabled:opacity-45">
            <X size={16} />
          </button>
        </header>

        {loading ? (
          <p role="status" className="p-4 text-xs text-[var(--nt-text-3)]">{t.loading}</p>
        ) : review ? <ChangePreview review={review} dirty={dirty} region={reviewRegion} /> : original && (
          <div className="min-h-0 flex-1 flex overflow-hidden bg-[var(--nt-bg-input)]">
            <div
              ref={gutter}
              aria-hidden="true"
              className="w-12 shrink-0 select-none overflow-hidden border-r border-[var(--nt-border-subtle)] bg-[var(--nt-bg-pane-toolbar)] py-4 pr-2.5 text-right font-mono text-xs leading-relaxed text-[var(--nt-text-3)]"
            >
              {draft.split("\n").map((_, idx) => (
                <div key={idx}>{idx + 1}</div>
              ))}
            </div>
            <textarea
              ref={editor}
              aria-label={t.title}
              value={draft}
              readOnly={original.readOnly || saving || discarding}
              onScroll={(event) => {
                if (gutter.current) gutter.current.scrollTop = event.currentTarget.scrollTop;
              }}
              onChange={(event) => { setDraft(event.target.value); setSaved(undefined); }}
              maxLength={LIMIT}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              wrap="off"
              className="min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-xs leading-relaxed outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sky-500"
            />
          </div>
        )}

        {problemText && (
          <p role="alert" className="shrink-0 break-words border-t border-[var(--nt-border-subtle)] px-4 py-2 text-xs text-[var(--nt-rose-text)]">
            {problemText}{problem?.code === "io" && problem.detail && <span className="block text-[var(--nt-text-3)]">{problem.detail}</span>}
          </p>
        )}
        {original && (
          <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--nt-border-subtle)] px-4 py-2.5">
            <div aria-live="polite" className="text-xs text-[var(--nt-text-3)]">
              {original.hasBom ? "UTF-8 BOM" : "UTF-8"} · {original.lineEndings === "mixed" ? t.mixed : original.lineEndings.toUpperCase()}
              {original.readOnly ? ` · ${t.readOnly}` : dirty ? ` · ${t.unsaved}` : saved ? ` · ${saved === "restore" ? t.restored : t.saved}` : ""}
              {previous && <p className="mt-0.5">{t.previousRetention}</p>}
            </div>
            {discarding ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-[var(--nt-amber-text)]">{t.confirmDiscard}</span>
                <button type="button" className={ACTION} onClick={() => setDiscarding(false)}>{t.continueEditing}</button>
                <button type="button" className={`${ACTION} text-[var(--nt-rose-text)]`} onClick={onClose}>{t.discard}</button>
              </div>
            ) : review ? (
              <div className="flex flex-wrap items-center gap-2">
                <button type="button" className={ACTION} disabled={saving} onClick={exitReview}>{t.backToEdit}</button>
                <button type="button" className={`${ACTION} text-[var(--nt-sky-text)]`} disabled={saving} onClick={() => void save()}>
                  <Save size={14} /> {saving ? t.saving : review.kind === "restore" ? t.restore : t.save}
                </button>
              </div>
            ) : !original.readOnly && (
              <div className="flex flex-wrap items-center gap-2">
                {previous && (
                  <button type="button" className={ACTION} onClick={() => reviewChanges("restore")}>
                    <History size={14} /> {t.previousVersion}
                  </button>
                )}
                <button type="button" className={`${ACTION} text-[var(--nt-sky-text)]`} disabled={!dirty || saving} onClick={() => reviewChanges("save")}>
                  <GitCompareArrows size={14} /> {t.reviewChanges}
                </button>
              </div>
            )}
          </footer>
        )}
      </section>
    </div>,
    document.body,
  );
}
