import { lazy, Suspense, useMemo, useRef, type CSSProperties, type PointerEvent } from "react";
import { isDockableSshTab, useWorkspaceStore, type DockSide } from "../stores/workspaceStore";
import { useT } from "../stores/settingsStore";
import { useTabDockingStore } from "../stores/tabDockingStore";
import type { PaneSplitNode, WorkspaceTab } from "../types";

const TerminalView = lazy(async () => ({ default: (await import("./TerminalView")).TerminalView }));

interface WorkspaceTerminalSurfaceProps {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  sftpSplitRatio: number;
}

interface LeafRect {
  pane: Extract<PaneSplitNode, { kind: "leaf" }>;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface DividerRect {
  splitId: string;
  direction: "horizontal" | "vertical";
  ratio: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

function computeLayout(
  node: PaneSplitNode,
  left: number,
  top: number,
  width: number,
  height: number,
): { leaves: LeafRect[]; dividers: DividerRect[] } {
  if (node.kind === "leaf") {
    return { leaves: [{ pane: node, left, top, width, height }], dividers: [] };
  }

  const firstWidth = node.direction === "horizontal" ? width * node.ratio : width;
  const firstHeight = node.direction === "vertical" ? height * node.ratio : height;
  const first = computeLayout(node.first, left, top, firstWidth, firstHeight);
  const second = node.direction === "horizontal"
    ? computeLayout(node.second, left + firstWidth, top, width - firstWidth, height)
    : computeLayout(node.second, left, top + firstHeight, width, height - firstHeight);
  return {
    leaves: [...first.leaves, ...second.leaves],
    dividers: [
      { splitId: node.splitId, direction: node.direction, ratio: node.ratio, left, top, width, height },
      ...first.dividers,
      ...second.dividers,
    ],
  };
}

const dockSides = ["left", "right", "top", "bottom"] as const;

const previewRect: Record<DockSide, string> = {
  left: "inset-y-0 left-0 w-1/2",
  right: "inset-y-0 right-0 w-1/2",
  top: "inset-x-0 top-0 h-1/2",
  bottom: "inset-x-0 bottom-0 h-1/2",
};

const hintPosition: Record<DockSide, string> = {
  left: "left-1.5 top-1/2 -translate-y-1/2",
  right: "right-1.5 top-1/2 -translate-y-1/2",
  top: "left-1/2 top-1.5 -translate-x-1/2",
  bottom: "left-1/2 bottom-1.5 -translate-x-1/2",
};

function TerminalDropTarget({ side }: { side?: DockSide }) {
  const t = useT().tabDocking;
  return (
    <div aria-hidden="true"
      className="absolute inset-0 z-50 pointer-events-auto border border-dashed border-[var(--nt-sky-border)] bg-[var(--nt-backdrop)]/25"
      data-dock-side={side}>
      {side && <div className={`pointer-events-none absolute border-2 border-[var(--nt-sky-text)] bg-[var(--nt-sky-bg)] ${previewRect[side]}`} />}
      {dockSides.map((direction) => (
        <span key={direction} className={`pointer-events-none absolute whitespace-nowrap rounded-md border px-2 py-1 text-[11px] font-medium ${hintPosition[direction]} ${side === direction ? "border-[var(--nt-sky-border)] bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]" : "border-[var(--nt-border)] bg-[var(--nt-bg-pane)] text-[var(--nt-text-2)]"}`}>
          {t[direction]}
        </span>
      ))}
    </div>
  );
}

/** Keep one stable parent for every pane so docking changes its rectangle without remounting xterm. */
export function WorkspaceTerminalSurface({ tabs, activeTabId, sftpSplitRatio }: WorkspaceTerminalSurfaceProps) {
  const t = useT().splitLayouts;
  const updateSplitRatio = useWorkspaceStore((state) => state.updateSplitRatio);
  const sourceTabId = useTabDockingStore((state) => state.sourceTabId);
  const sourcePaneId = useTabDockingStore((state) => state.sourcePaneId);
  const dockTarget = useTabDockingStore((state) => state.target);
  const containerRef = useRef<HTMLDivElement>(null);
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  const dockingSource = tabs.find((tab) => tab.id === sourceTabId);
  const allowTabDrop = !!sourceTabId && !sourcePaneId && sourceTabId !== activeTabId &&
    isDockableSshTab(activeTab) && isDockableSshTab(dockingSource);
  const allowPaneMove = !!sourcePaneId && sourceTabId === activeTabId;

  const { panes, dividers } = useMemo(() => {
    const panes: Array<LeafRect & { tabId: string; visible: boolean; active: boolean; multiple: boolean }> = [];
    let dividers: DividerRect[] = [];
    for (const tab of tabs) {
      if (!tab.splitTree || (tab.viewMode === "files" && !tab.terminalOpened)) continue;
      const visible = tab.id === activeTabId && tab.viewMode !== "files";
      const width = tab.viewMode === "split" ? sftpSplitRatio * 100 : 100;
      const layout = computeLayout(tab.splitTree, 0, 0, width, 100);

      for (const leaf of layout.leaves) {
        panes.push({
          ...leaf,
          tabId: tab.id,
          visible,
          active: tab.activePaneId === leaf.pane.paneId,
          multiple: layout.leaves.length > 1,
        });
      }
      if (visible) dividers = layout.dividers;
    }
    return { panes, dividers };
  }, [tabs, activeTabId, sftpSplitRatio]);

  const resize = (div: DividerRect, event: PointerEvent<HTMLDivElement>) => {
    if (!activeTabId || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;

    const isHorizontal = div.direction === "horizontal";
    const start = isHorizontal
      ? rect.left + div.left * rect.width / 100
      : rect.top + div.top * rect.height / 100;
    const size = isHorizontal ? div.width * rect.width / 100 : div.height * rect.height / 100;
    const position = isHorizontal ? event.clientX : event.clientY;
    if (size > 0) updateSplitRatio(activeTabId, div.splitId, (position - start) / size);
  };

  return (
    <div ref={containerRef} className="pointer-events-none absolute inset-0 z-[11] overflow-hidden">
      {panes.map((pane) => (
        <div
          key={pane.pane.paneId}
          aria-hidden={!pane.visible}
          data-dock-tab={pane.visible ? pane.tabId : undefined}
          data-dock-pane={pane.visible ? pane.pane.paneId : undefined}
          {...(!pane.visible ? { inert: "" as unknown as boolean } : {})}
          style={{
            left: `${pane.left}%`,
            top: `${pane.top}%`,
            width: `${pane.width}%`,
            height: `${pane.height}%`,
          }}
          className={`absolute overflow-hidden ${pane.visible ? "pointer-events-auto" : "invisible"}`}
        >
          <Suspense fallback={<div className="h-full bg-[var(--nt-bg-pane)]" aria-busy="true" />}>
            <TerminalView tabId={pane.tabId} pane={pane.pane} isActivePane={pane.active}
              hasMultiplePanes={pane.multiple} isTabVisible={pane.visible} />
          </Suspense>
          {pane.visible && (allowTabDrop || (allowPaneMove && pane.pane.paneId !== sourcePaneId)) && (
            <TerminalDropTarget side={dockTarget?.paneId === pane.pane.paneId ? dockTarget.side : undefined} />
          )}
        </div>
      ))}

      {dividers.map((div) => {
        const horizontal = div.direction === "horizontal";
        const style: CSSProperties = horizontal
          ? { left: `calc(${div.left + div.width * div.ratio}% - 2px)`, top: `${div.top}%`, width: "4px", height: `${div.height}%` }
          : { left: `${div.left}%`, top: `calc(${div.top + div.height * div.ratio}% - 2px)`, width: `${div.width}%`, height: "4px" };
        return (
          <div key={div.splitId} role="separator" aria-label={t.resizeDivider}
            aria-orientation={horizontal ? "vertical" : "horizontal"} aria-valuemin={15} aria-valuemax={85}
            aria-valuenow={Math.round(div.ratio * 100)} tabIndex={0} style={style}
            onPointerDown={(event) => {
              if (!event.isPrimary || event.button !== 0) return;
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => resize(div, event)}
            onKeyDown={(event) => {
              const decrease = event.key === (horizontal ? "ArrowLeft" : "ArrowUp");
              const increase = event.key === (horizontal ? "ArrowRight" : "ArrowDown");
              if (!activeTabId || (!decrease && !increase)) return;
              event.preventDefault();
              event.stopPropagation();
              updateSplitRatio(activeTabId, div.splitId, div.ratio + (increase ? 0.05 : -0.05));
            }}
            className={`pointer-events-auto absolute z-20 touch-none bg-[var(--nt-border)] hover:!bg-sky-400/75 focus-visible:!bg-sky-400/75 transition-colors ${horizontal ? "cursor-col-resize" : "cursor-row-resize"}`}
          />
        );
      })}
    </div>
  );
}
