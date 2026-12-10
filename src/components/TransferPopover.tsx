import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, ArrowDownToLine, ArrowUpDown, Check, RefreshCw, Upload, X } from "lucide-react";
import { formatBytes } from "../lib/ipc";
import { useT } from "../stores/settingsStore";
import { isTransferActive, useTransferStore } from "../stores/transferStore";
import type { TransferTask } from "../types";

interface TransferPopoverProps {
  tabId: string;
  open: boolean;
  canUpload: boolean;
  onOpenChange: (open: boolean) => void;
  onPickFiles: () => void;
}

function percent(task: TransferTask): number | undefined {
  if (task.status === "completed") return 100;
  if (task.totalBytes <= 0) return;
  return Math.min(100, Math.max(0, Math.round(task.bytesTransferred * 100 / task.totalBytes)));
}

function TransferRow({ task }: { task: TransferTask }) {
  const t = useT().transfers;
  const cancelTask = useTransferStore((state) => state.cancelTask);
  const enqueueTransfer = useTransferStore((state) => state.enqueueTransfer);
  const active = isTransferActive(task.status);
  const progress = percent(task);
  const Direction = task.direction === "upload" ? Upload : ArrowDownToLine;
  const direction = task.direction === "upload" ? t.upload : t.download;
  const status = t.status[task.status];

  return (
    <li className="flex items-start gap-2 border-b border-[var(--nt-border-subtle)] px-3 py-2 last:border-b-0">
      <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md bg-[var(--nt-bg-subtle)] text-[var(--nt-text-2)]" title={direction}>
        <Direction size={13} aria-label={direction} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="flex-1 truncate text-xs font-semibold text-[var(--nt-text-1)]" title={task.fileName}>{task.fileName}</span>
          <span className={task.status === "completed" ? "shrink-0 text-[11px] text-[var(--nt-emerald-text)]"
            : task.status === "failed" ? "shrink-0 text-[11px] text-[var(--nt-rose-text)]"
            : "shrink-0 text-[11px] text-[var(--nt-text-3)]"}>
            {task.status === "running" && progress !== undefined ? `${progress}%` : status}
          </span>
        </div>
        {active && (
          <>
            <div role="progressbar" aria-label={task.fileName} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}
              className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--nt-bg-subtle)]">
              <div className="h-full rounded-full bg-sky-500 transition-[width] duration-150" style={{ width: `${progress ?? 0}%` }} />
            </div>
            <div className="mt-1 flex flex-wrap gap-x-2 text-[10px] tabular-nums text-[var(--nt-text-3)]">
              <span>{formatBytes(task.bytesTransferred)}{task.totalBytes > 0 ? ` / ${formatBytes(task.totalBytes)}` : ""}</span>
              {task.speedBytesPerSec > 0 && <span>{formatBytes(task.speedBytesPerSec)}/s</span>}
            </div>
          </>
        )}
        {task.error && <p className="mt-1 break-all text-[11px] text-[var(--nt-rose-text)]">{task.error}</p>}
      </div>
      {active && (
        <button type="button" title={t.cancelTransfer} aria-label={`${t.cancelTransfer} · ${task.fileName}`}
          onClick={() => void cancelTask(task.id)} disabled={task.status === "cancelling"}
          className="grid size-6 shrink-0 place-items-center rounded-md text-[var(--nt-text-3)] hover:bg-[var(--nt-rose-bg)] hover:text-[var(--nt-rose-text)] disabled:opacity-45 cursor-pointer">
          <X size={13} aria-hidden="true" />
        </button>
      )}
      {(task.status === "failed" || task.status === "cancelled") && (
        <button
          type="button"
          title={t.upload === "上传" ? "重试传输" : "Retry Transfer"}
          aria-label={`Retry ${task.fileName}`}
          onClick={() =>
            void enqueueTransfer({
              connId: task.connId,
              tabId: task.tabId,
              direction: task.direction,
              localPath: task.localPath,
              remotePath: task.remotePath,
            })
          }
          className="grid size-6 shrink-0 place-items-center rounded-md text-[var(--nt-text-3)] hover:bg-[var(--nt-sky-bg)] hover:text-[var(--nt-sky-text)] cursor-pointer"
        >
          <RefreshCw size={12} aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

interface PopoverPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

export function TransferPopover({ tabId, open, canUpload, onOpenChange, onPickFiles }: TransferPopoverProps) {
  const t = useT();
  const tasks = useTransferStore((state) => state.tasks);
  const clearCompleted = useTransferStore((state) => state.clearCompleted);
  const currentTasks = useMemo(() => tasks.filter((task) => task.tabId === tabId), [tasks, tabId]);
  const activeCount = currentTasks.filter((task) => isTransferActive(task.status)).length;
  const summary = activeCount > 0 ? t.transfers.activeCount(activeCount) : t.transfers.totalCount(currentTasks.length);
  const failed = currentTasks.some((task) => task.status === "failed");
  const groupRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const manualOpen = useRef(false);
  const id = useId();
  const [position, setPosition] = useState<PopoverPosition>();

  useLayoutEffect(() => {
    const group = groupRef.current;
    if (!open || !group) return;

    const measure = () => {
      const rect = group.getBoundingClientRect();
      const margin = 8;
      const width = Math.max(0, Math.min(336, window.innerWidth - margin * 2));
      const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin));
      const spaceAbove = rect.top - margin * 2;
      const spaceBelow = window.innerHeight - rect.bottom - margin * 2;
      setPosition(spaceBelow < 220 && spaceAbove > spaceBelow
        ? { left, width, bottom: window.innerHeight - rect.top + 6, maxHeight: Math.min(350, spaceAbove) }
        : { left, width, top: rect.bottom + 6, maxHeight: Math.min(350, spaceBelow) });
    };

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(group.closest("[data-file-pane]") ?? group);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [open]);

  useEffect(() => {
    if (open && position && manualOpen.current) {
      manualOpen.current = false;
      closeRef.current?.focus();
    }
  }, [open, position]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (!popupRef.current?.contains(event.target) && !groupRef.current?.contains(event.target)) onOpenChange(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const restoreFocus = popupRef.current?.contains(document.activeElement);
      onOpenChange(false);
      if (restoreFocus) triggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape);
    };
  }, [open, onOpenChange]);

  const close = () => {
    onOpenChange(false);
    triggerRef.current?.focus();
  };

  return (
    <div ref={groupRef} className="flex shrink-0 overflow-hidden rounded-md border border-[var(--nt-border)] bg-[var(--nt-bg-subtle)]">
      <button type="button" onClick={onPickFiles} disabled={!canUpload} title={t.files.uploadPicker}
        className="flex h-7 items-center gap-1.5 px-2 text-[11px] font-medium text-[var(--nt-text-1)] hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-500 disabled:opacity-45">
        <Upload size={13} aria-hidden="true" />
        <span>{t.transfers.upload}</span>
      </button>
      <button ref={triggerRef} type="button" aria-label={t.transfers.title} aria-expanded={open}
        aria-controls={open ? id : undefined} title={t.transfers.title}
        className="flex min-w-7 items-center justify-center gap-0.5 border-l border-[var(--nt-border)] px-1.5 text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] aria-expanded:bg-[var(--nt-sky-bg)] aria-expanded:text-[var(--nt-sky-text)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-500"
        onClick={() => {
          manualOpen.current = !open;
          onOpenChange(!open);
        }}>
        {activeCount > 0 ? <>
          <ArrowUpDown size={12} className="text-[var(--nt-sky-text)]" aria-hidden="true" />
          <span className="text-[10px] font-semibold tabular-nums">{activeCount}</span>
        </> : failed ? <AlertCircle size={14} className="text-[var(--nt-rose-text)]" aria-hidden="true" />
          : currentTasks.some((task) => task.status === "completed")
            ? <Check size={14} className="text-[var(--nt-emerald-text)]" aria-hidden="true" />
            : <ArrowUpDown size={13} aria-hidden="true" />}
      </button>
      {open && position && createPortal(
        <section ref={popupRef} id={id} role="dialog" aria-label={t.transfers.title} style={position}
          className="fixed z-[35] flex min-h-0 flex-col overflow-hidden rounded-lg border border-[var(--nt-border-strong)] bg-[var(--nt-bg-popover)] text-[var(--nt-text-1)] shadow-xl"
          onContextMenu={(event) => event.stopPropagation()}>
          <div className="flex shrink-0 items-center gap-2 border-b border-[var(--nt-border-subtle)] px-3 py-2">
            <div className="min-w-0 flex-1">
              <h3 className="truncate text-xs font-semibold">{t.transfers.title}</h3>
              {currentTasks.length > 0 && <p className="mt-0.5 text-[11px] text-[var(--nt-text-3)]">{summary}</p>}
            </div>
            {currentTasks.length > activeCount && (
              <button type="button" className="shrink-0 rounded px-1.5 py-1 text-[11px] text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)]"
                onClick={() => clearCompleted(tabId)}>{t.transfers.clearDone}</button>
            )}
            <button ref={closeRef} type="button" title={t.transfers.close} aria-label={t.transfers.close}
              className="grid size-6 shrink-0 place-items-center rounded text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500"
              onClick={close}><X size={14} aria-hidden="true" /></button>
          </div>
          {currentTasks.length ? <ul className="min-h-0 overflow-y-auto">{currentTasks.map((task) => <TransferRow key={task.id} task={task} />)}</ul>
            : <p className="px-3 py-3 text-xs text-[var(--nt-text-3)]">{t.transfers.empty}</p>}
        </section>,
        document.body,
      )}
    </div>
  );
}
