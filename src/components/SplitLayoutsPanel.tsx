import { ArrowDown, ArrowUp, Columns2, LayoutGrid, PanelLeft, PanelTop, Rows2, X } from "lucide-react";
import { useEffect, useId, useRef, type KeyboardEvent } from "react";
import type { SplitLayoutPreset } from "../lib/splitLayouts";
import { useT } from "../stores/settingsStore";
import { collectLeavesFromNode, getActiveTerminalPane, useWorkspaceStore } from "../stores/workspaceStore";

const presets = [
  { id: "grid", Icon: LayoutGrid },
  { id: "columns", Icon: Columns2 },
  { id: "rows", Icon: Rows2 },
  { id: "mainLeft", Icon: PanelLeft },
  { id: "mainTop", Icon: PanelTop },
] as const satisfies ReadonlyArray<{ id: SplitLayoutPreset; Icon: typeof LayoutGrid }>;

const action = "inline-flex items-center justify-center gap-1.5 rounded-md border border-[var(--nt-border)] px-2.5 py-1.5 text-xs font-medium hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500 disabled:cursor-not-allowed disabled:opacity-45";

export function SplitLayoutsPanel({ onClose }: { onClose: () => void }) {
  const t = useT().splitLayouts;
  const tab = useWorkspaceStore((state) => state.tabs.find((item) => item.id === state.activeTabId));
  const setActivePane = useWorkspaceStore((state) => state.setActivePane);
  const splitPane = useWorkspaceStore((state) => state.splitPane);
  const applyLayout = useWorkspaceStore((state) => state.applySplitLayout);
  const movePane = useWorkspaceStore((state) => state.moveSplitPane);
  const active = getActiveTerminalPane(tab);
  const panes = tab && active ? collectLeavesFromNode(tab.splitTree, tab.id, tab.title) : [];
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  function handleKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
    }
    if (event.key !== "Tab") return;
    const buttons = dialogRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    if (!buttons?.length) return;
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--nt-backdrop)] p-5 backdrop-blur-sm">
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={handleKeys}
        className="flex max-h-[86vh] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] text-[var(--nt-text-1)] shadow-xl">
        <header className="flex items-center gap-2.5 border-b border-[var(--nt-border-subtle)] px-4 py-3">
          <LayoutGrid size={16} className="text-[var(--nt-sky-text)]" aria-hidden="true" />
          <h2 id={titleId} className="flex-1 text-sm font-semibold">{t.title}</h2>
          <button ref={closeRef} type="button" className="rounded-md p-1 hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500"
            aria-label={t.close} onClick={onClose}><X size={16} aria-hidden="true" /></button>
        </header>
        {tab && active ? (
          <div className="space-y-4 overflow-auto p-4">
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={action} onClick={() => splitPane(tab.id, active.paneId, "horizontal")}>
                <Columns2 size={15} aria-hidden="true" />{t.splitRight}
              </button>
              <button type="button" className={action} onClick={() => splitPane(tab.id, active.paneId, "vertical")}>
                <Rows2 size={15} aria-hidden="true" />{t.splitDown}
              </button>
            </div>
            {panes.length > 1 && (
              <>
                <section aria-label={t.arrange}>
                  <h3 className="mb-2 text-xs font-semibold">{t.arrange}</h3>
                  <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                    {presets.map(({ id, Icon }) => (
                      <button key={id} type="button" className={action} onClick={() => applyLayout(tab.id, id)}>
                        <Icon size={15} aria-hidden="true" />{t.presets[id]}
                      </button>
                    ))}
                  </div>
                </section>
                <section aria-label={t.order}>
                  <h3 className="mb-2 text-xs font-semibold">{t.order}</h3>
                  <ul className="divide-y divide-[var(--nt-border-subtle)]">
                    {panes.map((pane, index) => (
                      <li key={pane.paneId} className="flex items-center gap-1.5 py-1.5">
                        <button type="button" aria-pressed={pane.paneId === active.paneId}
                          className={`min-w-0 flex-1 truncate rounded-md px-2 py-1 text-left text-xs ${pane.paneId === active.paneId ? "bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : "hover:bg-[var(--nt-bg-hover)]"}`}
                          onClick={() => setActivePane(tab.id, pane.paneId)} title={pane.subtitle ?? pane.title}>
                          <span className="mr-2 font-mono text-[var(--nt-text-3)]">{index + 1}</span>{pane.title}
                          {pane.subtitle && <span className="ml-1.5 font-mono text-[var(--nt-text-3)]">{pane.subtitle}</span>}
                        </button>
                        <button type="button" className={`${action} px-1.5`} aria-label={t.up(pane.title)}
                          disabled={index === 0} onClick={() => movePane(tab.id, pane.paneId, -1)}><ArrowUp size={14} aria-hidden="true" /></button>
                        <button type="button" className={`${action} px-1.5`} aria-label={t.down(pane.title)}
                          disabled={index === panes.length - 1} onClick={() => movePane(tab.id, pane.paneId, 1)}><ArrowDown size={14} aria-hidden="true" /></button>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs text-[var(--nt-text-3)]">{t.workspaceHelp}</p>
                </section>
              </>
            )}
          </div>
        ) : (
          <p className="p-4 text-sm text-[var(--nt-text-3)]">{t.empty}</p>
        )}
      </div>
    </div>
  );
}
