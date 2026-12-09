import { create } from "zustand";

const HIGHLIGHTING_KEY = "hopslate_terminal_log_highlighting";

function readHighlightingPreference(): boolean {
  try {
    return localStorage.getItem(HIGHLIGHTING_KEY) !== "off";
  } catch {
    return true;
  }
}

interface TerminalLogPreferences {
  highlightingEnabled: boolean;
  setHighlightingEnabled: (enabled: boolean) => void;
}

export const useTerminalLogPreferences = create<TerminalLogPreferences>((set) => ({
  highlightingEnabled: readHighlightingPreference(),
  setHighlightingEnabled: (enabled) => {
    set({ highlightingEnabled: enabled });
    try {
      localStorage.setItem(HIGHLIGHTING_KEY, enabled ? "on" : "off");
    } catch {
      // The setting remains active for this launch.
    }
  },
}));
