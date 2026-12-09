import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Box, Check, ChevronsUpDown, Copy, Download, Folder, ImagePlus, KeyRound, ListEnd, Monitor, Moon, Network,
  Search, Settings2, Shield, Sun, Terminal, Trash2, Upload, X,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  getSshPreferences, saveSshPreferences, SSH_PREFERENCE_INTERVALS,
  type SshIntervalSeconds, type SshPreferences,
} from "../lib/sshPreferences";
import { TERMINAL_THEMES } from "../lib/themes";
import { prepareWallpaper, useAppearanceStore } from "../stores/appearanceStore";
import {
  BOLD_WEIGHT_CHOICES, FONT_WEIGHT_CHOICES, LETTER_SPACING_CHOICES, LINE_HEIGHT_CHOICES,
  PADDING_PX_MAP, resolveTerminalFontFamily, SCROLLBACK_CHOICES, TERMINAL_FONT_OPTIONS,
  TERMINAL_PRESETS, useClientPreferences,
  type CursorShape, type ScrollbackRows, type TerminalBoldWeight, type TerminalFontWeight,
  type TerminalLetterSpacing, type TerminalLineHeight, type TerminalPaddingPreset, type TerminalPreset,
} from "../stores/clientPreferences";
import { useHostStore } from "../stores/hostStore";
import { useSettingsStore, useT } from "../stores/settingsStore";
import { useTerminalLogPreferences } from "../stores/terminalLogPreferences";
import { useWorkspaceStore } from "../stores/workspaceStore";
import type { AppThemePreference, TerminalThemeId, WorkspaceViewMode } from "../types";

const SECTIONS = [
  { id: "terminal", Icon: Terminal },
  { id: "connection", Icon: Network },
  { id: "appearance", Icon: Monitor },
  { id: "files", Icon: Folder },
  { id: "vault", Icon: Shield },
] as const;
type SettingsSection = typeof SECTIONS[number]["id"];

const PRESETS: Array<{ id: TerminalPreset; Icon: typeof Terminal }> = [
  { id: "everyday", Icon: Terminal },
  { id: "logs", Icon: ListEnd },
  { id: "compact", Icon: Box },
];

interface GeneratedKeypair {
  privateKeyPath: string;
  publicKeyPath: string;
  publicKey: string;
  fingerprint: string;
}

interface BackupImportSummary {
  foldersImported: number;
  hostsImported: number;
  hostsSkipped: number;
}

function Setting({ name, help, children }: { name: string; help?: string; children: ReactNode }) {
  return (
    <div className="settings-row">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-semibold text-[var(--nt-text-1)]">{name}</div>
        {help && <p className="mt-0.5 max-w-[40ch] text-xs leading-relaxed text-[var(--nt-text-3)]">{help}</p>}
      </div>
      <div className="settings-control">{children}</div>
    </div>
  );
}

function Switch({ name, checked, onChange }: { name: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-label={name} aria-checked={checked}
      className="settings-switch" onClick={() => onChange(!checked)}><span aria-hidden="true" /></button>
  );
}

function Segmented<T extends string | number>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  disabled?: boolean;
  onChange: (next: T) => void;
}) {
  return (
    <div className="settings-segmented" role="group" aria-label={label}>
      {options.map((opt) => (
        <button
          key={String(opt.value)}
          type="button"
          disabled={disabled}
          aria-pressed={value === opt.value}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function AppearanceSettings({ onClose }: { onClose: () => void }) {
  const t = useT();
  const locale = useSettingsStore((state) => state.resolvedLocale);
  const isZh = locale === "zh";
  const labels = t.clientSettings;
  const appearance = t.appearanceSettings;
  const fetchHosts = useHostStore((state) => state.fetchHosts);
  const [section, setSection] = useState<SettingsSection>("terminal");
  const { themePreference, setThemePreference } = useSettingsStore();
  const { terminalTheme, setTerminalTheme, fontSize, setFontSize, syncTerminalThemeWithApp } = useWorkspaceStore();
  const { wallpaper, setWallpaper, clearWallpaper, setWallpaperStrength } = useAppearanceStore();
  const { highlightingEnabled, setHighlightingEnabled } = useTerminalLogPreferences();
  const { preferences, update } = useClientPreferences();
  const [imageBusy, setImageBusy] = useState(false);
  const [imageError, setImageError] = useState(false);
  const [folderError, setFolderError] = useState(false);
  const [ssh, setSsh] = useState<SshPreferences>();
  const [sshBusy, setSshBusy] = useState(false);
  const [sshError, setSshError] = useState<"load" | "save">();

  // Theme gallery filter state
  const [themeFilter, setThemeFilter] = useState<"all" | "dark" | "light">("all");
  const [themeQuery, setThemeQuery] = useState("");

  // Vault & SSH Keygen state
  const [keyName, setKeyName] = useState("id_ed25519_hopslate");
  const [keyPass, setKeyPass] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [generatedKey, setGeneratedKey] = useState<GeneratedKeypair | null>(null);
  const [keyCopied, setKeyCopied] = useState(false);
  const [keyError, setKeyError] = useState("");
  const [backupPass, setBackupPass] = useState("");
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupNotice, setBackupNotice] = useState<{ text: string; error?: boolean } | null>(null);

  const sshOperation = useRef<number | null>(null);
  const sshSequence = useRef(0);
  const running = useRef(false);
  const startedLoading = useRef(false);
  const dismiss = useRef<HTMLButtonElement>(null);
  const imageInput = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const previewPalette = TERMINAL_THEMES[terminalTheme]?.theme ?? TERMINAL_THEMES["tokyo-night"].theme;
  const filteredThemeIds = useMemo(() => {
    const q = themeQuery.trim().toLowerCase();
    return (Object.keys(TERMINAL_THEMES) as TerminalThemeId[]).filter((id) => {
      const entry = TERMINAL_THEMES[id];
      if (themeFilter !== "all" && entry.mode !== themeFilter) return false;
      if (q && !entry.name.toLowerCase().includes(q) && !id.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [themeFilter, themeQuery]);

  useEffect(() => {
    running.current = true;
    const previous = document.activeElement;
    dismiss.current?.focus();
    return () => {
      running.current = false;
      sshOperation.current = null;
      startedLoading.current = false;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  const loadSsh = useCallback(async () => {
    if (sshOperation.current !== null) return;
    const operation = ++sshSequence.current;
    sshOperation.current = operation;
    setSshBusy(true);
    setSshError(undefined);
    try {
      const saved = await getSshPreferences();
      if (sshOperation.current === operation) setSsh(saved);
    } catch {
      if (sshOperation.current === operation) setSshError("load");
    } finally {
      if (sshOperation.current === operation) {
        sshOperation.current = null;
        setSshBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    if (section !== "connection" || startedLoading.current) return;
    startedLoading.current = true;
    void loadSsh();
  }, [section, loadSsh]);

  async function updateSsh(key: keyof SshPreferences, value: SshIntervalSeconds) {
    if (!ssh || sshOperation.current !== null) return;
    const operation = ++sshSequence.current;
    sshOperation.current = operation;
    setSshBusy(true);
    setSshError(undefined);
    try {
      const saved = await saveSshPreferences({ ...ssh, [key]: value });
      if (sshOperation.current === operation) setSsh(saved);
    } catch {
      if (sshOperation.current === operation) setSshError("save");
    } finally {
      if (sshOperation.current === operation) {
        sshOperation.current = null;
        setSshBusy(false);
      }
    }
  }

  async function selectWallpaper(file?: File) {
    if (!file || imageBusy) return;
    setImageBusy(true);
    setImageError(false);
    try {
      const image = await prepareWallpaper(file);
      if (running.current) setWallpaper(image);
    } catch {
      if (running.current) setImageError(true);
    } finally {
      if (running.current) setImageBusy(false);
    }
  }

  function changeWallpaper(action: () => void) {
    try {
      action();
      setImageError(false);
    } catch {
      setImageError(true);
    }
  }

  async function pickLocalFolder() {
    setFolderError(false);
    try {
      const path = await open({ directory: true, multiple: false, title: labels.chooseFolder });
      if (typeof path === "string" && running.current) update({ localFolder: path });
    } catch {
      if (running.current) setFolderError(true);
    }
  }

  async function handleGenerateKey() {
    if (keyBusy) return;
    setKeyError("");
    setKeyCopied(false);
    setKeyBusy(true);
    try {
      const res = await invoke<GeneratedKeypair>("generate_ssh_keypair", {
        name: keyName,
        passphrase: keyPass || null,
      });
      if (running.current) {
        setGeneratedKey(res);
        setKeyPass("");
      }
    } catch (err) {
      if (running.current) setKeyError(String(err));
    } finally {
      if (running.current) setKeyBusy(false);
    }
  }

  async function handleExportBackup() {
    if (backupBusy) return;
    setBackupNotice(null);
    setBackupBusy(true);
    try {
      const saved = await invoke<boolean>("export_encrypted_backup", { passphrase: backupPass });
      if (running.current && saved) {
        setBackupNotice({
          text: isZh ? "加密备份文件已导出保存。" : "Encrypted vault backup exported.",
        });
      }
    } catch (err) {
      if (running.current) setBackupNotice({ text: String(err), error: true });
    } finally {
      if (running.current) setBackupBusy(false);
    }
  }

  async function handleImportBackup() {
    if (backupBusy) return;
    setBackupNotice(null);
    setBackupBusy(true);
    try {
      const res = await invoke<BackupImportSummary | null>("import_encrypted_backup", {
        passphrase: backupPass,
      });
      if (running.current && res) {
        await fetchHosts();
        setBackupNotice({
          text: isZh
            ? `恢复完成：导入 ${res.foldersImported} 个文件夹、${res.hostsImported} 台主机（跳过重复 ${res.hostsSkipped} 台）。`
            : `Restored ${res.foldersImported} folder(s), ${res.hostsImported} host(s) (${res.hostsSkipped} skipped).`,
        });
      }
    } catch (err) {
      if (running.current) setBackupNotice({ text: String(err), error: true });
    } finally {
      if (running.current) setBackupBusy(false);
    }
  }

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const controls = event.currentTarget.querySelectorAll<HTMLElement>(
      "button:not(:disabled), input:not([hidden]):not(:disabled), select:not(:disabled)",
    );
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && event.target === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && event.target === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  const sectionLabel = (id: SettingsSection) => {
    if (id === "vault") return isZh ? "密钥与备份" : "Keys & Backup";
    return labels[id];
  };

  const scrollbackOptions = SCROLLBACK_CHOICES.map((rows) => ({
    value: rows,
    label: rows >= 1000 ? `${rows / 1000}K` : String(rows),
  }));

  const cursorOptions = (Object.keys(labels.cursorShapes) as CursorShape[]).map((shape) => ({
    value: shape,
    label: labels.cursorShapes[shape],
  }));

  const viewOptions: Array<{ value: WorkspaceViewMode; label: string }> = [
    { value: "terminal", label: labels.terminalOnly },
    { value: "split", label: labels.both },
    { value: "files", label: labels.filesOnly },
  ];

  const intervalOptions = SSH_PREFERENCE_INTERVALS.map((sec) => ({
    value: sec,
    label: `${sec}s`,
  }));

  return (
    <div className="settings-backdrop">
      <section role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={handleKeys} className="settings-window">
        <header className="settings-header">
          <span className="settings-icon"><Settings2 size={18} aria-hidden="true" /></span>
          <h2 id={titleId} className="flex-1 text-base font-semibold">{appearance.title}</h2>
          <button ref={dismiss} type="button" className="chrome-icon" aria-label={appearance.close} title={appearance.close} onClick={onClose}>
            <X size={17} aria-hidden="true" />
          </button>
        </header>
        <div className="settings-body">
          <aside className="settings-sidebar">
            <nav aria-label={appearance.title}>
              {SECTIONS.map(({ id, Icon }) => (
                <button key={id} type="button" aria-pressed={section === id} onClick={() => setSection(id)}>
                  <Icon size={15} aria-hidden="true" />
                  {sectionLabel(id)}
                </button>
              ))}
            </nav>
            <p>{labels.local}</p>
          </aside>
          <div className="settings-content" key={section}>
            <h3 className="mb-4 text-[18px] font-semibold tracking-tight">{sectionLabel(section)}</h3>

            {section === "terminal" && (
              <>
                <div className="settings-block">
                  <div className="flex items-baseline justify-between gap-3">
                    <h4 className="text-[13px] font-semibold">{labels.presets}</h4>
                    <span className="text-[11px] text-[var(--nt-text-3)]">{labels.presetHelp}</span>
                  </div>
                  <div className="settings-presets" role="group" aria-label={labels.presets}>
                    {PRESETS.map(({ id, Icon }) => {
                      const preset = TERMINAL_PRESETS[id];
                      const selected = preferences.cursor === preset.cursor && preferences.blink === preset.blink && preferences.scrollback === preset.scrollback;
                      return (
                        <button type="button" key={id} aria-pressed={selected} onClick={() => update(preset)}>
                          <span className="flex items-center justify-between"><Icon size={15} aria-hidden="true" />{selected && <Check size={14} aria-hidden="true" />}</span>
                          <strong>{labels[id]}</strong>
                          <span>{labels.rows(preset.scrollback)}</span>
                        </button>
                      );
                    })}
                  </div>
                  <div
                    className="settings-terminal-preview"
                    aria-label={labels.preview}
                    role="img"
                    style={{
                      backgroundColor: previewPalette.background,
                      color: previewPalette.foreground,
                      fontSize,
                      fontFamily: resolveTerminalFontFamily(preferences.fontFamily),
                      fontWeight: preferences.fontWeight,
                      lineHeight: preferences.lineHeight,
                      letterSpacing: `${preferences.letterSpacing}px`,
                      padding: PADDING_PX_MAP[preferences.terminalPadding],
                    }}
                  >
                    <div>
                      <span
                        style={{
                          color: preferences.drawBoldInBrightColors
                            ? (previewPalette.brightGreen ?? previewPalette.green)
                            : previewPalette.green,
                          fontWeight: preferences.fontWeightBold,
                        }}
                      >
                        ops@prod-01
                      </span>
                      <span style={{ color: previewPalette.cyan }}>:~/srv</span>
                      <span>$ ls -la && tail -n 1 app.log</span>
                    </div>
                    <div>
                      <span
                        style={{
                          color: preferences.drawBoldInBrightColors
                            ? (previewPalette.brightBlue ?? previewPalette.blue)
                            : previewPalette.blue,
                          fontWeight: preferences.fontWeightBold,
                        }}
                      >
                        drwxr-xr-x
                      </span>
                      <span> 4 ops 4096 </span>
                      <span
                        style={{
                          color: preferences.drawBoldInBrightColors
                            ? (previewPalette.brightRed ?? previewPalette.red)
                            : previewPalette.red,
                          fontWeight: preferences.fontWeightBold,
                        }}
                      >
                        ERROR
                      </span>
                      <span> upstream timeout (204ms)</span>
                    </div>
                    <div>
                      <span
                        style={{
                          color: preferences.drawBoldInBrightColors
                            ? (previewPalette.brightGreen ?? previewPalette.green)
                            : previewPalette.green,
                          fontWeight: preferences.fontWeightBold,
                        }}
                      >
                        ops@prod-01
                      </span>
                      <span>:~$ </span>
                      <span
                        aria-hidden="true"
                        data-cursor={preferences.cursor}
                        className="settings-preview-cursor"
                        style={{
                          backgroundColor: previewPalette.cursor ?? previewPalette.foreground,
                          borderColor: previewPalette.cursor ?? previewPalette.foreground,
                        }}
                      />
                    </div>
                  </div>
                </div>

                {/* Termius-style Visual Terminal Theme Gallery (33 Themes) */}
                <div className="settings-block">
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h4 className="text-[13px] font-semibold">{t.titleBar.terminalTheme}</h4>
                      <span className="rounded-full bg-[var(--nt-bg-input)] px-2 py-0.5 text-[10px] font-medium text-[var(--nt-text-3)]">
                        {Object.keys(TERMINAL_THEMES).length}
                      </span>
                    </div>
                    <Segmented<"all" | "dark" | "light">
                      label={isZh ? "筛选配色" : "Filter themes"}
                      value={themeFilter}
                      options={[
                        { value: "all", label: isZh ? "全部" : "All" },
                        { value: "dark", label: isZh ? "深色" : "Dark" },
                        { value: "light", label: isZh ? "浅色" : "Light" },
                      ]}
                      onChange={setThemeFilter}
                    />
                  </div>
                  <div className="relative mb-2.5">
                    <Search
                      size={13}
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--nt-text-3)]"
                    />
                    <input
                      type="text"
                      value={themeQuery}
                      onChange={(e) => setThemeQuery(e.target.value)}
                      placeholder={isZh ? "搜索终端配色（如 Termius、Kanagawa、Everforest、Night Owl）..." : "Search themes (Termius, Kanagawa, Everforest, Night Owl)..."}
                      className="w-full rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] py-1.5 pl-8 pr-3 text-xs text-[var(--nt-text-1)] placeholder:text-[var(--nt-text-3)] focus:border-[var(--nt-sky-border)] focus:outline-none"
                    />
                  </div>
                  <div className="settings-palette-grid max-h-[296px] overflow-y-auto pr-1" role="group" aria-label={t.titleBar.terminalTheme}>
                    {filteredThemeIds.map((id) => {
                      const item = TERMINAL_THEMES[id];
                      const active = terminalTheme === id;
                      const fg = item.theme.foreground ?? "#e2e8f0";
                      return (
                        <button
                          key={id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setTerminalTheme(id)}
                          className="settings-palette-card"
                        >
                          <span
                            className="settings-palette-mini"
                            style={{ backgroundColor: item.theme.background }}
                            aria-hidden="true"
                          >
                            <span className="mini-row">
                              <span style={{ backgroundColor: item.theme.blue ?? item.swatch, width: "68%" }} />
                              <span style={{ backgroundColor: fg, opacity: 0.45, width: "22%" }} />
                            </span>
                            <span className="mini-row">
                              <span style={{ backgroundColor: fg, opacity: 0.72, width: "52%" }} />
                              <span style={{ backgroundColor: item.theme.yellow ?? item.swatch, width: "36%" }} />
                            </span>
                            <span className="mini-row">
                              <span style={{ backgroundColor: item.theme.green ?? item.swatch, width: "32%" }} />
                              <span style={{ backgroundColor: fg, opacity: 0.5, width: "34%" }} />
                              <span style={{ backgroundColor: item.theme.cursor ?? item.swatch, width: "8%" }} />
                            </span>
                          </span>
                          <span className="min-w-0 flex-1 text-left">
                            <span className="block truncate text-xs font-medium">{item.name}</span>
                            <span className="block text-[10px] text-[var(--nt-text-3)]">
                              {item.mode === "dark" ? (isZh ? "深色控制台" : "Dark") : (isZh ? "浅色控制台" : "Light")}
                            </span>
                          </span>
                          {active && <Check size={13} className="shrink-0 text-[var(--nt-sky-text)]" />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Typography & Console Style */}
                <div className="settings-group" role="group" aria-label={labels.customize}>
                  <Setting
                    name={isZh ? "终端字体" : "Font Family"}
                    help={isZh ? "选择清晰锐利的等宽编程字体，支持实时预览" : "Monospace font stack for terminal output"}
                  >
                    <div className="settings-pill-select-wrap">
                      <select
                        aria-label={isZh ? "终端字体" : "Font Family"}
                        value={preferences.fontFamily}
                        onChange={(e) => update({ fontFamily: e.target.value })}
                        className="settings-pill-select"
                      >
                        {TERMINAL_FONT_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <ChevronsUpDown size={13} className="settings-pill-chevron" aria-hidden="true" />
                    </div>
                  </Setting>
                  <Setting name={t.titleBar.fontSize}>
                    <div className="settings-range">
                      <input type="range" min={10} max={22} value={fontSize} aria-label={t.titleBar.fontSize}
                        onChange={(event) => setFontSize(Number(event.target.value))} />
                      <output>{fontSize}px</output>
                    </div>
                  </Setting>
                  <Setting
                    name={isZh ? "常规字重" : "Font Weight"}
                    help={isZh ? "控制普通命令与输出文字的粗细" : "Weight for regular terminal text"}
                  >
                    <Segmented<TerminalFontWeight>
                      label={isZh ? "常规字重" : "Font Weight"}
                      value={preferences.fontWeight}
                      options={FONT_WEIGHT_CHOICES.map((w) => ({
                        value: w,
                        label: w === 300 ? (isZh ? "细" : "300") : w === 400 ? (isZh ? "常规" : "400") : w === 500 ? (isZh ? "中等" : "500") : (isZh ? "半粗" : "600"),
                      }))}
                      onChange={(fontWeight) => update({ fontWeight })}
                    />
                  </Setting>
                  <Setting
                    name={isZh ? "加粗字重" : "Bold Weight"}
                    help={isZh ? "控制目录名、提示符与高亮关键字的加粗程度" : "Weight for bold ANSI text"}
                  >
                    <Segmented<TerminalBoldWeight>
                      label={isZh ? "加粗字重" : "Bold Weight"}
                      value={preferences.fontWeightBold}
                      options={BOLD_WEIGHT_CHOICES.map((w) => ({
                        value: w,
                        label: w === 600 ? (isZh ? "半粗" : "600") : w === 700 ? (isZh ? "加粗" : "700") : (isZh ? "特粗" : "800"),
                      }))}
                      onChange={(fontWeightBold) => update({ fontWeightBold })}
                    />
                  </Setting>
                  <Setting
                    name={isZh ? "加粗使用亮色" : "Bright Bold Colors"}
                    help={isZh ? "启用后 ANSI 加粗文字自动采用更通透的高亮配色" : "Render bold ANSI text with bright palette colors"}
                  >
                    <Switch
                      name={isZh ? "加粗使用亮色" : "Bright Bold Colors"}
                      checked={preferences.drawBoldInBrightColors}
                      onChange={(drawBoldInBrightColors) => update({ drawBoldInBrightColors })}
                    />
                  </Setting>
                  <Setting name={isZh ? "行高" : "Line Height"}>
                    <Segmented<TerminalLineHeight>
                      label={isZh ? "行高" : "Line Height"}
                      value={preferences.lineHeight}
                      options={LINE_HEIGHT_CHOICES.map((h) => ({ value: h, label: h.toFixed(2) }))}
                      onChange={(lineHeight) => update({ lineHeight })}
                    />
                  </Setting>
                  <Setting name={isZh ? "字符间距" : "Letter Spacing"}>
                    <Segmented<TerminalLetterSpacing>
                      label={isZh ? "字符间距" : "Letter Spacing"}
                      value={preferences.letterSpacing}
                      options={LETTER_SPACING_CHOICES.map((s) => ({ value: s, label: `${s}px` }))}
                      onChange={(letterSpacing) => update({ letterSpacing })}
                    />
                  </Setting>
                  <Setting name={isZh ? "终端内边距" : "Terminal Padding"}>
                    <Segmented<TerminalPaddingPreset>
                      label={isZh ? "终端内边距" : "Terminal Padding"}
                      value={preferences.terminalPadding}
                      options={[
                        { value: "compact", label: isZh ? "紧凑" : "Compact" },
                        { value: "comfortable", label: isZh ? "舒适" : "Normal" },
                        { value: "spacious", label: isZh ? "宽松" : "Spacious" },
                      ]}
                      onChange={(terminalPadding) => update({ terminalPadding })}
                    />
                  </Setting>
                  <Setting name={labels.history} help={labels.historyHelp}>
                    <Segmented<ScrollbackRows>
                      label={labels.history}
                      value={preferences.scrollback}
                      options={scrollbackOptions}
                      onChange={(scrollback) => update({ scrollback })}
                    />
                  </Setting>
                  <Setting name={labels.cursor}>
                    <Segmented<CursorShape>
                      label={labels.cursor}
                      value={preferences.cursor}
                      options={cursorOptions}
                      onChange={(cursor) => update({ cursor })}
                    />
                  </Setting>
                  <Setting name={labels.blink}>
                    <Switch name={labels.blink} checked={preferences.blink} onChange={(blink) => update({ blink })} />
                  </Setting>
                </div>

                <div className="settings-group">
                  <Setting name={t.terminalLogs.markers} help={t.terminalLogs.markersHelp}>
                    <Switch name={t.terminalLogs.markers} checked={highlightingEnabled} onChange={setHighlightingEnabled} />
                  </Setting>
                  <Setting name={labels.pasteGuard} help={labels.pasteHelp}>
                    <Switch name={labels.pasteGuard} checked={preferences.confirmMultilinePaste} onChange={(confirmMultilinePaste) => update({ confirmMultilinePaste })} />
                  </Setting>
                  <Setting name={labels.copyOnSelect} help={labels.copyOnSelectHelp}>
                    <Switch name={labels.copyOnSelect} checked={preferences.copyOnSelect} onChange={(copyOnSelect) => update({ copyOnSelect })} />
                  </Setting>
                  <Setting name={labels.rightClickPaste} help={labels.rightClickPasteHelp}>
                    <Switch name={labels.rightClickPaste} checked={preferences.rightClickPaste} onChange={(rightClickPaste) => update({ rightClickPaste })} />
                  </Setting>
                </div>
              </>
            )}

            {section === "connection" && (
              <>
                <div className="settings-group">
                  <Setting name={labels.sshAutoReconnect} help={labels.sshAutoReconnectHelp}>
                    <Switch name={labels.sshAutoReconnect} checked={preferences.sshAutoReconnect} onChange={(sshAutoReconnect) => update({ sshAutoReconnect })} />
                  </Setting>
                  <Setting name={labels.defaultView} help={labels.defaultViewHelp}>
                    <Segmented<WorkspaceViewMode>
                      label={labels.defaultView}
                      value={preferences.defaultView}
                      options={viewOptions}
                      onChange={(defaultView) => update({ defaultView })}
                    />
                  </Setting>
                  <Setting name={labels.showServerMetrics} help={labels.showServerMetricsHelp}>
                    <Switch name={labels.showServerMetrics} checked={preferences.showServerMetrics} onChange={(showServerMetrics) => update({ showServerMetrics })} />
                  </Setting>
                </div>
                <div className="settings-group" role="group" aria-label={labels.sshTimers}>
                  {ssh && <>
                    <Setting name={labels.timeout} help={labels.timeoutHelp}>
                      <Segmented<SshIntervalSeconds>
                        label={labels.timeout}
                        value={ssh.connectTimeoutSeconds}
                        options={intervalOptions}
                        disabled={sshBusy}
                        onChange={(value) => void updateSsh("connectTimeoutSeconds", value)}
                      />
                    </Setting>
                    <Setting name={appearance.keepalive} help={labels.keepaliveHelp}>
                      <Segmented<SshIntervalSeconds>
                        label={appearance.keepalive}
                        value={ssh.keepaliveSeconds}
                        options={intervalOptions}
                        disabled={sshBusy}
                        onChange={(value) => void updateSsh("keepaliveSeconds", value)}
                      />
                    </Setting>
                    <p className="px-3.5 py-2.5 text-xs text-[var(--nt-text-3)]">{labels.sshNext}</p>
                  </>}
                  {!ssh && !sshError && <p className="px-3.5 py-3 text-xs text-[var(--nt-text-3)]" role="status">{labels.loading}</p>}
                  {sshError && <div className="flex items-center gap-3 px-3.5 py-2 text-xs text-[var(--nt-rose-text)]" role="alert">
                    {sshError === "load" ? labels.loadError : labels.saveError}
                    {sshError === "load" && <button type="button" className="settings-action" onClick={() => void loadSsh()}>{labels.retry}</button>}
                  </div>}
                </div>
                <div className="settings-group">
                  <Setting name={labels.hostKeys} help={labels.hostKeysHelp}>
                    <Check size={16} aria-hidden="true" className="text-[var(--nt-emerald-text)]" />
                  </Setting>
                </div>
              </>
            )}

            {section === "appearance" && (
              <>
                {/* Visual 3-Way App Theme Cards */}
                <div className="settings-block">
                  <h4 className="mb-3 text-[13px] font-semibold">{t.titleBar.appTheme}</h4>
                  <div className="settings-theme-cards" role="group" aria-label={t.titleBar.appTheme}>
                    {(
                      [
                        { id: "dark", label: t.titleBar.themeDark, Icon: Moon, previewClass: "is-dark" },
                        { id: "light", label: t.titleBar.themeLight, Icon: Sun, previewClass: "is-light" },
                        { id: "system", label: t.titleBar.themeSystem, Icon: Monitor, previewClass: "is-system" },
                      ] as const
                    ).map(({ id, label, Icon, previewClass }) => {
                      const active = themePreference === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            setThemePreference(id as AppThemePreference);
                            syncTerminalThemeWithApp(useSettingsStore.getState().resolvedTheme);
                          }}
                          className="settings-theme-card"
                        >
                          <div className={`settings-theme-thumb ${previewClass}`}>
                            <span className="settings-theme-bar" />
                            <span className="settings-theme-body" />
                          </div>
                          <div className="mt-2 flex items-center justify-between gap-1.5">
                            <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
                              <Icon size={13} />
                              {label}
                            </span>
                            {active && <Check size={13} className="text-[var(--nt-sky-text)]" />}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="settings-block">
                  <h4 className="text-[13px] font-semibold">{appearance.background}</h4>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--nt-text-3)]">{appearance.backgroundHelp}</p>
                  {wallpaper && <div className="mt-3 h-29 rounded-lg border border-[var(--nt-border)] bg-cover bg-center"
                    role="img" aria-label={appearance.backgroundPreview}
                    style={{ backgroundImage: `linear-gradient(rgb(var(--nt-workbench-rgb) / ${1 - wallpaper.strength / 100}), rgb(var(--nt-workbench-rgb) / ${1 - wallpaper.strength / 100})), url("${wallpaper.dataUrl}")` }} />}
                  <input ref={imageInput} type="file" accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" hidden
                    onChange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; void selectWallpaper(file); }} />
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button type="button" className="settings-action" disabled={imageBusy} onClick={() => imageInput.current?.click()}>
                      <ImagePlus size={14} aria-hidden="true" />{imageBusy ? appearance.preparing : appearance.chooseImage}
                    </button>
                    {wallpaper && <button type="button" className="settings-action" disabled={imageBusy} onClick={() => changeWallpaper(clearWallpaper)}>
                      <Trash2 size={14} aria-hidden="true" />{appearance.removeImage}
                    </button>}
                  </div>
                  {wallpaper && <label className="settings-range mt-3 text-xs">
                    <span>{appearance.strength}</span>
                    <input type="range" min={8} max={48} value={wallpaper.strength} onChange={(event) => changeWallpaper(() => setWallpaperStrength(Number(event.target.value)))} />
                    <output>{wallpaper.strength}%</output>
                  </label>}
                  {imageError && <p className="mt-2 text-xs text-[var(--nt-rose-text)]" role="alert">{appearance.imageError}</p>}
                </div>
              </>
            )}

            {section === "files" && (
              <>
                <div className="settings-block">
                  <h4 className="text-[13px] font-semibold">{labels.localFolder}</h4>
                  <p className="mt-1 text-xs leading-relaxed text-[var(--nt-text-3)]">{labels.localFolderHelp}</p>
                  <div className="settings-folder" title={preferences.localFolder || labels.useHome}>{preferences.localFolder || labels.useHome}</div>
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button type="button" className="settings-action" onClick={() => void pickLocalFolder()}><Folder size={14} aria-hidden="true" />{labels.chooseFolder}</button>
                    {preferences.localFolder && <button type="button" className="settings-action" onClick={() => { update({ localFolder: "" }); setFolderError(false); }}>{labels.useHome}</button>}
                  </div>
                  {folderError && <p className="mt-2 text-xs text-[var(--nt-rose-text)]" role="alert">{labels.folderError}</p>}
                </div>
                <div className="settings-group">
                  <Setting name={labels.hidden} help={labels.hiddenHelp}>
                    <Switch name={labels.hidden} checked={preferences.showHiddenFiles} onChange={(showHiddenFiles) => update({ showHiddenFiles })} />
                  </Setting>
                  <Setting name={labels.queue} help={labels.queueHelp}>
                    <Switch name={labels.queue} checked={preferences.openTransferQueue} onChange={(openTransferQueue) => update({ openTransferQueue })} />
                  </Setting>
                </div>
              </>
            )}

            {section === "vault" && (
              <>
                {/* Built-in Ed25519 SSH Keypair Generator */}
                <div className="settings-block space-y-3">
                  <div>
                    <h4 className="flex items-center gap-2 text-[13px] font-semibold">
                      <KeyRound size={15} className="text-[var(--nt-sky-text)]" />
                      {isZh ? "内置 SSH 密钥生成 (Ed25519)" : "SSH Key Generator (Ed25519)"}
                    </h4>
                    <p className="mt-1 text-xs text-[var(--nt-text-3)]">
                      {isZh
                        ? "在 ~/.ssh 目录直接生成高强度 Ed25519 密钥对（私钥权限 0600），可一键复制公钥配置免密登录。"
                        : "Generate a modern Ed25519 keypair directly in ~/.ssh (0600 permissions) and copy the public key for passwordless login."}
                    </p>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <input
                      type="text"
                      value={keyName}
                      onChange={(e) => setKeyName(e.target.value)}
                      placeholder="id_ed25519_prod"
                      className="h-8 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 font-mono text-xs text-[var(--nt-text-1)]"
                    />
                    <input
                      type="password"
                      value={keyPass}
                      onChange={(e) => setKeyPass(e.target.value)}
                      placeholder={isZh ? "密钥口令（可选）" : "Key passphrase (optional)"}
                      className="h-8 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 text-xs text-[var(--nt-text-1)]"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <button type="button" className="settings-action" disabled={keyBusy || !keyName.trim()} onClick={() => void handleGenerateKey()}>
                      <KeyRound size={13} />
                      {keyBusy ? (isZh ? "生成中..." : "Generating...") : (isZh ? "生成 Ed25519 密钥" : "Generate Ed25519 Key")}
                    </button>
                  </div>
                  {keyError && <p className="text-xs text-[var(--nt-rose-text)]">{keyError}</p>}
                  {generatedKey && (
                    <div className="space-y-2 rounded-lg border border-[var(--nt-sky-border)] bg-[var(--nt-bg-input)] p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono text-[var(--nt-text-2)]">{generatedKey.privateKeyPath}</span>
                        <button
                          type="button"
                          className="settings-action"
                          onClick={() => {
                            void navigator.clipboard?.writeText(generatedKey.publicKey);
                            setKeyCopied(true);
                          }}
                        >
                          <Copy size={12} />
                          {keyCopied ? (isZh ? "已复制公钥" : "Copied") : (isZh ? "复制公钥" : "Copy Public Key")}
                        </button>
                      </div>
                      <code className="block break-all font-mono text-[11px] text-[var(--nt-text-3)]">
                        {generatedKey.publicKey}
                      </code>
                    </div>
                  )}
                </div>

                {/* Master-Password Encrypted Full-Vault Backup & Restore */}
                <div className="settings-block space-y-3">
                  <div>
                    <h4 className="flex items-center gap-2 text-[13px] font-semibold">
                      <Shield size={15} className="text-[var(--nt-emerald-text)]" />
                      {isZh ? "主密码加密全量备份与跨设备迁移" : "Encrypted Vault Backup & Migration"}
                    </h4>
                    <p className="mt-1 text-xs text-[var(--nt-text-3)]">
                      {isZh
                        ? "使用自定义主密码（AES-256-GCM）加密导出全部主机、目录树与已保存凭据，支持在 Mac 与 Windows 之间无损迁移。"
                        : "Export or restore all hosts, folders, and saved credentials encrypted with your master passphrase (AES-256-GCM) across Mac & Windows."}
                    </p>
                  </div>
                  <input
                    type="password"
                    value={backupPass}
                    onChange={(e) => setBackupPass(e.target.value)}
                    placeholder={isZh ? "输入主密码（至少 6 位，用于加密或解密备份文件）" : "Master passphrase (min 6 chars)"}
                    className="h-8 w-full rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-2.5 text-xs text-[var(--nt-text-1)]"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      className="settings-action"
                      disabled={backupBusy || backupPass.length < 6}
                      onClick={() => void handleExportBackup()}
                    >
                      <Download size={13} />
                      {isZh ? "导出加密备份" : "Export Encrypted Backup"}
                    </button>
                    <button
                      type="button"
                      className="settings-action"
                      disabled={backupBusy || backupPass.length < 6}
                      onClick={() => void handleImportBackup()}
                    >
                      <Upload size={13} />
                      {isZh ? "从备份恢复导入" : "Restore Encrypted Backup"}
                    </button>
                  </div>
                  {backupNotice && (
                    <p className={`text-xs ${backupNotice.error ? "text-[var(--nt-rose-text)]" : "text-[var(--nt-emerald-text)]"}`}>
                      {backupNotice.text}
                    </p>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
