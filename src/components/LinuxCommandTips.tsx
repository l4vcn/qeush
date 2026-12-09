import { Copy, FileJson, Search, Terminal, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { findLinuxCommands, linuxCommandCategories, linuxCommandComponents, linuxCommandGroups, type LinuxCommandCategory } from "../lib/linuxCommands";
import { useSettingsStore, useT } from "../stores/settingsStore";
import { CommandPacks } from "./CommandPacks";

const categories = ["all", ...linuxCommandCategories] as const;
const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-500";

export function LinuxCommandTips({ onClose, initialSearch = "" }: { onClose: () => void; initialSearch?: string }) {
  const { linuxCommandTips: t, commandPacks: packLabels } = useT();
  const locale = useSettingsStore((state) => state.resolvedLocale);
  const [search, setSearch] = useState(initialSearch);
  const [selected, setSelected] = useState<LinuxCommandCategory | "all">("all");
  const [showPacks, setShowPacks] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"copied" | "manual">();
  const searchField = useRef<HTMLInputElement>(null);
  const packFile = useRef<HTMLInputElement>(null);
  const inserted = useRef(false);
  const dialog = useRef<HTMLElement>(null);
  const title = useId();
  const hints = findLinuxCommands(search, selected, locale);
  const componentNotes: Partial<Record<LinuxCommandCategory, string>> = t.componentNotes;

  useEffect(() => {
    const previous = document.activeElement;
    searchField.current?.focus();
    return () => {
      if (!inserted.current && previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled):not([hidden])") ?? [])
      .filter((control) => control.getClientRects().length > 0);
    if (!controls.length) return;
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

  async function copyCommand(event: MouseEvent<HTMLButtonElement>, command: string) {
    const sample = event.currentTarget.previousElementSibling;
    try {
      await navigator.clipboard.writeText(command);
      setCopyStatus("copied");
    } catch {
      const selection = document.getSelection();
      if (selection && sample?.isConnected) {
        const range = document.createRange();
        range.selectNodeContents(sample);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      setCopyStatus("manual");
    }
  }

  function renderFilter(category: LinuxCommandCategory | "all") {
    return (
      <button key={category} type="button" aria-pressed={!showPacks && selected === category}
        onClick={() => { if (showPacks) setSearch(""); setShowPacks(false); setSelected(category); setCopyStatus(undefined); }}
        className={`rounded-md px-2.5 py-1.5 text-xs font-medium ${focusRing} ${!showPacks && selected === category ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : "text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)]"}`}>
        {t.categories[category]}
      </button>
    );
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--nt-backdrop)] p-5 backdrop-blur-sm">
      <section ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title} onKeyDown={handleKeys}
        className="flex h-[min(75vh,42rem)] w-full max-w-[42rem] flex-col overflow-hidden rounded-2xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] text-[var(--nt-text-1)] shadow-2xl">
        <header className="flex items-center gap-2.5 px-5 pt-3">
          <Terminal size={17} className="text-[var(--nt-sky-text)]" aria-hidden="true" />
          <h2 id={title} className="flex-1 text-sm font-semibold">{t.title}</h2>
          <button type="button" onClick={() => {
            setShowPacks(true);
            setSearch("");
            packFile.current?.click();
          }} className={`inline-flex items-center gap-1.5 rounded-md border border-[var(--nt-border)] px-2.5 py-1.5 text-xs font-medium text-[var(--nt-sky-text)] hover:bg-[var(--nt-bg-hover)] ${focusRing}`}>
            <FileJson size={14} aria-hidden="true" />{packLabels.import}
          </button>
          <button type="button" onClick={onClose} aria-label={t.close}
            className={`grid size-8 place-items-center rounded-lg text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)] ${focusRing}`}><X size={16} aria-hidden="true" /></button>
        </header>
        <div className="border-b border-[var(--nt-border)] px-5 pb-3 pt-2">
          <label className="relative block">
            <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--nt-text-3)]" aria-hidden="true" />
            <input ref={searchField} type="search" value={search} aria-label={showPacks ? packLabels.search : t.search} placeholder={showPacks ? packLabels.search : t.search}
              onChange={(event) => { setSearch(event.target.value); setCopyStatus(undefined); }}
              className={`h-9 w-full rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] pl-9 pr-3 text-sm placeholder:text-[var(--nt-text-3)] ${focusRing}`} />
          </label>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t.categoryFilter}>
              {categories.map(renderFilter)}
            </div>
            <div className="flex flex-wrap gap-1.5 border-l border-[var(--nt-border)] pl-3" role="group" aria-label={t.componentFilter}>
              {linuxCommandComponents.map(renderFilter)}
            </div>
            <button type="button" aria-pressed={showPacks} onClick={() => {
              if (!showPacks) setSearch("");
              setShowPacks(true);
            }} className={`rounded-md px-2.5 py-1.5 text-xs font-medium ${focusRing} ${showPacks ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : "text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)]"}`}>
              {packLabels.title}
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          <CommandPacks fileInput={packFile} visible={showPacks} search={search} onInserted={() => { inserted.current = true; onClose(); }} />
          {!showPacks && hints.length === 0 && <p role="status" className="py-5 text-center text-sm text-[var(--nt-text-3)]">{t.empty}</p>}
          {!showPacks && linuxCommandGroups.map((category) => {
            const commands = hints.filter((hint) => hint.category === category);
            if (!commands.length) return null;
            return (
              <section key={category} className="mb-4 last:mb-0">
                <h3 className="mb-2 text-xs font-semibold text-[var(--nt-text-3)]">{t.categories[category]}</h3>
                {componentNotes[category] && <p className="mb-2 text-xs leading-relaxed text-[var(--nt-text-3)]">{componentNotes[category]}</p>}
                <ul className="divide-y divide-[var(--nt-border-subtle)] rounded-lg border border-[var(--nt-border)]">
                  {commands.map(({ command, title, detail }) => (
                    <li key={command} className="px-3 py-2.5">
                      <p className="text-sm font-medium">{title}</p>
                      <p className="mt-0.5 text-xs leading-relaxed text-[var(--nt-text-3)]">{detail}</p>
                      <div className="mt-2 flex items-start gap-2">
                        <code className="min-w-0 flex-1 select-text break-words rounded-md bg-[var(--nt-bg-subtle)] px-2 py-1.5 font-mono text-xs text-[var(--nt-text-2)]">{command}</code>
                        <button type="button" aria-label={t.copyNamed(title)} onClick={(event) => void copyCommand(event, command)}
                          className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-[var(--nt-sky-text)] hover:bg-[var(--nt-bg-hover)] ${focusRing}`}>
                          <Copy size={13} aria-hidden="true" />{t.copy}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
        <footer className="min-h-10 border-t border-[var(--nt-border)] px-5 py-3 text-xs text-[var(--nt-text-3)]">
          <p role="status">{showPacks ? packLabels.hint : copyStatus ? t[copyStatus] : t.hint}</p>
        </footer>
      </section>
    </div>
  );
}
