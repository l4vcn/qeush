import { create } from "zustand";
import type { WorkspaceViewMode } from "../types";

const STORAGE_KEY = "hopslate_client_preferences_v1";

export const SCROLLBACK_CHOICES = [2000, 5000, 10000, 30000] as const;
export type ScrollbackRows = typeof SCROLLBACK_CHOICES[number];
export type CursorShape = "block" | "bar" | "underline";
export type TerminalPreset = "everyday" | "logs" | "compact";

export type TerminalFontWeight = 300 | 400 | 500 | 600;
export type TerminalBoldWeight = 600 | 700 | 800;
export type TerminalLineHeight = 1.15 | 1.25 | 1.35 | 1.45;
export type TerminalLetterSpacing = 0 | 0.5 | 1;
export type TerminalPaddingPreset = "compact" | "comfortable" | "spacious";

export const FONT_WEIGHT_CHOICES: readonly TerminalFontWeight[] = [300, 400, 500, 600];
export const BOLD_WEIGHT_CHOICES: readonly TerminalBoldWeight[] = [600, 700, 800];
export const LINE_HEIGHT_CHOICES: readonly TerminalLineHeight[] = [1.15, 1.25, 1.35, 1.45];
export const LETTER_SPACING_CHOICES: readonly TerminalLetterSpacing[] = [0, 0.5, 1];
export const PADDING_PX_MAP: Record<TerminalPaddingPreset, number> = {
  compact: 6,
  comfortable: 12,
  spacious: 18,
};

export interface TerminalFontOption {
  id: string;
  label: string;
  cssFamily: string;
}

export const TERMINAL_FONT_OPTIONS: readonly TerminalFontOption[] = [
  {
    id: "jetbrains-mono",
    label: "JetBrains Mono",
    cssFamily: '"JetBrains Mono", "SF Mono", Menlo, "Cascadia Mono", Consolas, monospace',
  },
  {
    id: "sf-mono",
    label: "SF Mono",
    cssFamily: '"SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace',
  },
  {
    id: "cascadia-code",
    label: "Cascadia Code",
    cssFamily: '"Cascadia Code", "Cascadia Mono", "SF Mono", Consolas, monospace',
  },
  {
    id: "fira-code",
    label: "Fira Code",
    cssFamily: '"Fira Code", "JetBrains Mono", "SF Mono", Menlo, monospace',
  },
  {
    id: "menlo",
    label: "Menlo",
    cssFamily: 'Menlo, "SF Mono", Monaco, Consolas, monospace',
  },
  {
    id: "consolas",
    label: "Consolas",
    cssFamily: 'Consolas, "Cascadia Mono", "SF Mono", Menlo, monospace',
  },
  {
    id: "monaco",
    label: "Monaco",
    cssFamily: 'Monaco, Menlo, "SF Mono", Consolas, monospace',
  },
  {
    id: "system-mono",
    label: "System Mono",
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
  },
];

export function resolveTerminalFontFamily(id: string): string {
  return TERMINAL_FONT_OPTIONS.find((item) => item.id === id)?.cssFamily ?? TERMINAL_FONT_OPTIONS[0].cssFamily;
}

interface TerminalDisplay {
  scrollback: ScrollbackRows;
  cursor: CursorShape;
  blink: boolean;
}

export const TERMINAL_PRESETS: Record<TerminalPreset, TerminalDisplay> = {
  everyday: { scrollback: 10000, cursor: "block", blink: true },
  logs: { scrollback: 30000, cursor: "underline", blink: false },
  compact: { scrollback: 2000, cursor: "block", blink: false },
};

interface ClientPreferences extends TerminalDisplay {
  fontFamily: string;
  fontWeight: TerminalFontWeight;
  fontWeightBold: TerminalBoldWeight;
  drawBoldInBrightColors: boolean;
  lineHeight: TerminalLineHeight;
  letterSpacing: TerminalLetterSpacing;
  terminalPadding: TerminalPaddingPreset;
  confirmMultilinePaste: boolean;
  copyOnSelect: boolean;
  rightClickPaste: boolean;
  sshAutoReconnect: boolean;
  defaultView: WorkspaceViewMode;
  showServerMetrics: boolean;
  localFolder: string;
  showHiddenFiles: boolean;
  openTransferQueue: boolean;
}

const DEFAULTS: ClientPreferences = {
  ...TERMINAL_PRESETS.everyday,
  fontFamily: "jetbrains-mono",
  fontWeight: 400,
  fontWeightBold: 700,
  drawBoldInBrightColors: true,
  lineHeight: 1.25,
  letterSpacing: 0,
  terminalPadding: "comfortable",
  confirmMultilinePaste: true,
  copyOnSelect: false,
  rightClickPaste: false,
  sshAutoReconnect: true,
  defaultView: "split",
  showServerMetrics: true,
  localFolder: "",
  showHiddenFiles: false,
  openTransferQueue: true,
};

function validatedPreferences(value: unknown): ClientPreferences {
  if (!value || typeof value !== "object") return DEFAULTS;
  const source = value as Partial<ClientPreferences>;
  return {
    scrollback: SCROLLBACK_CHOICES.find((rows) => rows === source.scrollback) ?? DEFAULTS.scrollback,
    cursor: source.cursor === "bar" || source.cursor === "underline" ? source.cursor : DEFAULTS.cursor,
    blink: typeof source.blink === "boolean" ? source.blink : DEFAULTS.blink,
    fontFamily: TERMINAL_FONT_OPTIONS.some((item) => item.id === source.fontFamily)
      ? (source.fontFamily as string)
      : DEFAULTS.fontFamily,
    fontWeight: FONT_WEIGHT_CHOICES.find((w) => w === source.fontWeight) ?? DEFAULTS.fontWeight,
    fontWeightBold: BOLD_WEIGHT_CHOICES.find((w) => w === source.fontWeightBold) ?? DEFAULTS.fontWeightBold,
    drawBoldInBrightColors:
      typeof source.drawBoldInBrightColors === "boolean"
        ? source.drawBoldInBrightColors
        : DEFAULTS.drawBoldInBrightColors,
    lineHeight: LINE_HEIGHT_CHOICES.find((h) => h === source.lineHeight) ?? DEFAULTS.lineHeight,
    letterSpacing: LETTER_SPACING_CHOICES.find((s) => s === source.letterSpacing) ?? DEFAULTS.letterSpacing,
    terminalPadding:
      source.terminalPadding === "compact" || source.terminalPadding === "spacious"
        ? source.terminalPadding
        : DEFAULTS.terminalPadding,
    confirmMultilinePaste: typeof source.confirmMultilinePaste === "boolean" ? source.confirmMultilinePaste : DEFAULTS.confirmMultilinePaste,
    copyOnSelect: typeof source.copyOnSelect === "boolean" ? source.copyOnSelect : DEFAULTS.copyOnSelect,
    rightClickPaste: typeof source.rightClickPaste === "boolean" ? source.rightClickPaste : DEFAULTS.rightClickPaste,
    sshAutoReconnect: typeof source.sshAutoReconnect === "boolean" ? source.sshAutoReconnect : DEFAULTS.sshAutoReconnect,
    defaultView: source.defaultView === "terminal" || source.defaultView === "files" ? source.defaultView : DEFAULTS.defaultView,
    showServerMetrics: typeof source.showServerMetrics === "boolean" ? source.showServerMetrics : DEFAULTS.showServerMetrics,
    localFolder: typeof source.localFolder === "string" && source.localFolder.length <= 4096 && !source.localFolder.includes("\0") ? source.localFolder : "",
    showHiddenFiles: typeof source.showHiddenFiles === "boolean" ? source.showHiddenFiles : DEFAULTS.showHiddenFiles,
    openTransferQueue: typeof source.openTransferQueue === "boolean" ? source.openTransferQueue : DEFAULTS.openTransferQueue,
  };
}

function loadPreferences(): ClientPreferences {
  try {
    return validatedPreferences(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null"));
  } catch {
    return DEFAULTS;
  }
}

interface ClientPreferenceStore {
  preferences: ClientPreferences;
  update: (change: Partial<ClientPreferences>) => void;
}

export const useClientPreferences = create<ClientPreferenceStore>((set, get) => ({
  preferences: loadPreferences(),
  update: (change) => {
    const preferences = validatedPreferences({ ...get().preferences, ...change });
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences));
    } catch {
      // Keep the options usable for the current run if local storage is unavailable.
    }
    set({ preferences });
  },
}));
