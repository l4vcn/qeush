import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowDownToLine, BookOpen, FolderOpen, Plus, Radio, Search, Settings2, Terminal, Zap, type LucideIcon } from "lucide-react";
import { hostEndpoint, hostFolderPaths, hostSearchTerms, matchesHostSearch } from "../lib/hostDisplay";
import { SHORTCUTS } from "../lib/platform";
import { useHostStore } from "../stores/hostStore";
import { useT } from "../stores/settingsStore";
import { collectAllTerminalPanes, useWorkspaceStore } from "../stores/workspaceStore";

interface CommandPaletteProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onOpenQuickConnect: () => void;
  onAddHost: () => void;
  onOpenSettings: () => void;
  onOpenCommandTips: (query?: string) => void;
  onOpenImport: () => void;
}

interface SearchOption {
  id: string;
  label: string;
  detail?: string;
  searchKeywords?: string;
  icon: LucideIcon;
  run: (files?: boolean) => unknown;
  files?: boolean;
}

const COMPONENT_KEYWORDS = ["k3s", "k8s", "kubernetes", "kubectl", "docker", "compose"];

export function CommandPalette({ open, onOpen, onClose, onOpenQuickConnect, onAddHost, onOpenSettings, onOpenCommandTips, onOpenImport }: CommandPaletteProps) {
  const t = useT();
  const { hosts, folders } = useHostStore();
  const { tabs, openHostTab, openLocalTab, setActiveTab, toggleBroadcast, broadcastEnabled } = useWorkspaceStore();
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const terms = useMemo(() => hostSearchTerms(query), [query]);
  const folderPaths = useMemo(() => hostFolderPaths(folders), [folders]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setSelectedIndex(0);
      return;
    }
    input.current?.focus();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) onClose();
    };
    window.addEventListener("pointerdown", outside);
    return () => window.removeEventListener("pointerdown", outside);
  }, [open, onClose]);

  const matches = (value: string) => terms.every((term) => value.toLowerCase().includes(term));
  const searchesForComponent = terms.some((term) => COMPONENT_KEYWORDS.includes(term));
  const actions: SearchOption[] = [
    { id: "local", label: t.sidebar.localTerminal, icon: Terminal, run: openLocalTab },
    { id: "quick", label: t.titleBar.quickConnect, icon: Zap, run: onOpenQuickConnect },
    { id: "add", label: t.hostOverview.newHost, icon: Plus, run: onAddHost },
    { id: "command-tips", label: t.chrome.commandTips, searchKeywords: "linux命令", icon: BookOpen, run: () => onOpenCommandTips(searchesForComponent ? query.trim() : undefined) },
    { id: "import", label: t.profileImport.title, searchKeywords: "aws ec2 digitalocean droplet azure cloud import 云主机 导入", icon: ArrowDownToLine, run: onOpenImport },
    { id: "settings", label: t.appearanceSettings.title, icon: Settings2, run: onOpenSettings },
  ];
  if (open && collectAllTerminalPanes(tabs).length) {
    actions.push({ id: "sync", label: broadcastEnabled ? t.workspaceUI.stopBroadcast : t.titleBar.syncInput, icon: Radio, run: toggleBroadcast });
  }

  const options: SearchOption[] = open ? [
    ...tabs.filter((tab) => matches(tab.title)).slice(0, 6).map((tab) => ({
      id: `tab-${tab.id}`, label: tab.title, detail: t.chrome.openTab, icon: Terminal, run: () => setActiveTab(tab.id),
    })),
    ...hosts.filter((host) => matchesHostSearch(host, folderPaths.get(host.folderId ?? "") ?? host.group, terms)).slice(0, 12).map((host) => ({
      id: `host-${host.id}`, label: host.label, detail: hostEndpoint(host), icon: host.protocol === "ssh" ? Terminal : FolderOpen,
      run: (files?: boolean) => openHostTab(host, files ? "files" : undefined),
      files: true,
    })),
    ...actions.filter((action) => (action.id === "command-tips" && searchesForComponent) || matches(`${action.label} ${action.searchKeywords ?? ""}`)),
  ] : [];

  const current = Math.min(selectedIndex, options.length - 1);
  const select = (index: number, files = false) => {
    const option = options[index];
    if (!option) return;
    input.current?.blur();
    onClose();
    option.run(files);
  };

  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      input.current?.blur();
      onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) onOpen();
      if (options.length) {
        const next = (current + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length;
        setSelectedIndex(next);
        document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: "nearest" });
      }
    } else if (event.key === "Enter" && open && current >= 0) {
      event.preventDefault();
      select(current, event.shiftKey);
    }
  }

  return (
    <div ref={root} data-no-drag className="relative min-w-0"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) onClose();
      }}>
      <div className="workbench-search">
        <Search size={15} aria-hidden="true" />
        <input ref={input} type="text" role="combobox" aria-label={t.chrome.search} aria-autocomplete="list"
          aria-expanded={open} aria-controls={open ? listId : undefined}
          aria-activedescendant={open && current >= 0 ? `${listId}-${current}` : undefined}
          value={query} placeholder={t.chrome.search} onFocus={onOpen} onClick={onOpen}
          onChange={(event) => { setQuery(event.target.value); setSelectedIndex(0); onOpen(); }}
          onKeyDown={handleKey} />
        <kbd aria-hidden="true">{SHORTCUTS.palette}</kbd>
      </div>
      {open && (
        <div className="chrome-popover absolute inset-x-0 top-full mt-2">
          <div role="listbox" id={listId} aria-label={t.chrome.searchResults} className="max-h-[min(52vh,380px)] overflow-y-auto">
            {options.map((option, index) => (
              <div role="option" id={`${listId}-${index}`} aria-selected={index === current} key={option.id}
                onMouseDown={(event) => event.preventDefault()} onMouseMove={() => setSelectedIndex(index)} onClick={() => select(index)}
                className="workbench-search-option">
                <option.icon size={15} aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{option.label}</div>
                  {option.detail && <div className="truncate text-[11px] text-[var(--nt-text-3)]">{option.detail}</div>}
                </div>
                {option.files && <button type="button" tabIndex={-1} className="chrome-icon" title={t.palette.openFilesTooltip}
                  aria-label={`${t.palette.openFilesTooltip} · ${option.label}`}
                  onClick={(event) => { event.stopPropagation(); select(index, true); }}><FolderOpen size={14} /></button>}
              </div>
            ))}
            {options.length === 0 && <p className="px-3 py-3 text-xs text-[var(--nt-text-3)]">{t.chrome.noResults}</p>}
          </div>
          <div className="chrome-menu-section flex justify-between px-2 pb-0.5 pt-1.5 text-[10px] text-[var(--nt-text-3)]">
            <span>{t.chrome.searchKeys}</span><span>{t.chrome.filesKey}</span>
          </div>
        </div>
      )}
    </div>
  );
}
