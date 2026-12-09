import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

export interface ContextMenuItem {
  id: string;
  label?: string;
  icon?: ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  divider?: boolean;
  header?: string;
  onClick?: () => void;
}

interface ContextMenuProps {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onClose: () => void;
}

export function ContextMenu({ x, y, items, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const header = items.find((item) => item.header)?.header;

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const fit = () => {
      const { width, height } = menu.getBoundingClientRect();
      setPos({
        left: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
        top: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
      });
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [x, y, items]);

  useEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const menu = menuRef.current;
    (menu?.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? menu)?.focus();
  }, []);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) onClose();
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      previousFocus.current?.focus();
    }
    if (event.key === "Tab") onClose();
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
    const actions = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    if (!actions.length) return;
    event.preventDefault();
    const current = actions.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Home") actions[0].focus();
    else if (event.key === "End") actions[actions.length - 1].focus();
    else if (event.key === "ArrowDown") actions[(current + 1) % actions.length].focus();
    else actions[(current <= 0 ? actions.length : current) - 1].focus();
  }

  return createPortal(
    <div ref={menuRef} role="menu" aria-label={header} tabIndex={-1} onKeyDown={handleKey}
      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }} style={pos}
      className="context-panel fixed !z-[100] min-w-[166px] max-w-[260px] max-h-[calc(100vh-16px)] overflow-y-auto select-none">
      {items.map((item) => {
        if (item.divider) return <div key={item.id} role="separator" className="mx-1 my-1 h-px bg-[var(--nt-border-subtle)]" />;
        if (item.header) return <div key={item.id} title={item.header} className="truncate px-2 py-1 text-[11px] font-medium text-[var(--nt-text-3)]">{item.header}</div>;
        return (
          <button type="button" role="menuitem" key={item.id} disabled={item.disabled} title={item.label}
            onClick={() => { onClose(); item.onClick?.(); }}
            className="chrome-menu-action disabled:opacity-45 disabled:cursor-not-allowed" data-danger={item.danger || undefined}>
            {item.icon && <span aria-hidden="true" className="context-icon">{item.icon}</span>}
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.shortcut && <kbd>{item.shortcut}</kbd>}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
