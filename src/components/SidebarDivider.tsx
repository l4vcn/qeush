import { useEffect, useRef, useState, type RefObject } from "react";
import { sidebarDimensions, useAppearanceStore } from "../stores/appearanceStore";
import { useT } from "../stores/settingsStore";

export function useSidebarWidth(frame: RefObject<HTMLDivElement>) {
  const ratio = useAppearanceStore((state) => state.sidebarRatio);
  const [viewport, setViewport] = useState(() => typeof window === "undefined" ? 1280 : window.innerWidth || 1280);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => { if (element.clientWidth) setViewport(element.clientWidth); };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, [frame]);

  return { ...sidebarDimensions(viewport, ratio), viewport };
}

interface SidebarDividerProps {
  width: number;
  min: number;
  max: number;
  viewport: number;
}

export function SidebarDivider({ width, min, max, viewport }: SidebarDividerProps) {
  const { sidebarResize } = useT().workspaceUI;
  const activePointer = useRef<{ id: number; startX: number; startWidth: number }>();
  const setRatio = useAppearanceStore((state) => state.setSidebarRatio);

  function resize(next: number, persist: boolean) {
    const clamped = Math.min(max, Math.max(min, next));
    setRatio(clamped / viewport, persist);
  }

  return <div role="separator" aria-label={sidebarResize} aria-controls="hopslate-asset-sidebar"
    aria-orientation="vertical" aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
    aria-valuetext={`${width} px (${Math.round(width / viewport * 100)}%)`}
    tabIndex={0} title={sidebarResize}
    className="group relative z-20 w-[5px] shrink-0 touch-none cursor-col-resize outline-offset-[-1px] focus-visible:outline-2 focus-visible:outline-sky-500"
    onPointerDown={(event) => {
      if (event.button !== 0 || activePointer.current) return;
      event.preventDefault();
      event.currentTarget.focus();
      activePointer.current = { id: event.pointerId, startX: event.clientX, startWidth: width };
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={(event) => {
      const drag = activePointer.current;
      if (drag?.id === event.pointerId) resize(drag.startWidth + event.clientX - drag.startX, false);
    }}
    onPointerUp={(event) => {
      const drag = activePointer.current;
      if (drag?.id !== event.pointerId) return;
      activePointer.current = undefined;
      resize(drag.startWidth + event.clientX - drag.startX, true);
      event.currentTarget.releasePointerCapture(event.pointerId);
    }}
    onLostPointerCapture={() => {
      if (!activePointer.current) return;
      activePointer.current = undefined;
      setRatio(useAppearanceStore.getState().sidebarRatio, true);
    }}
    onKeyDown={(event) => {
      const step = event.shiftKey ? 40 : 12;
      const targets: Record<string, number | undefined> = { ArrowLeft: width - step, ArrowRight: width + step, Home: min, End: max };
      const next = targets[event.key];
      if (next === undefined) return;
      event.preventDefault();
      resize(next, true);
    }}>
    <span className="pointer-events-none absolute inset-y-0 left-0.5 w-px group-hover:bg-[var(--nt-sky-border)] group-focus-visible:bg-[var(--nt-sky-border)]" />
  </div>;
}
