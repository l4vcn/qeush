import { create } from "zustand";
import {
  detectSystemLocale,
  translations,
  type ResolvedLocale,
} from "../i18n";
import type { AppThemePreference, ResolvedAppTheme } from "../types";

const LOCALE_STORAGE_KEY = "nexusterm_locale_pref";
const THEME_STORAGE_KEY = "nexusterm_theme_pref";

function loadLocale(): ResolvedLocale {
  const initial = detectSystemLocale();
  try {
    const val = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (val === "zh" || val === "en") return val;
    localStorage.setItem(LOCALE_STORAGE_KEY, initial);
  } catch {
    // Leave the language usable when local storage is unavailable.
  }
  return initial;
}

function loadSavedThemePreference(): AppThemePreference {
  try {
    const val = localStorage.getItem(THEME_STORAGE_KEY);
    if (val === "dark" || val === "light" || val === "system") return val;
  } catch {
    // ignore
  }
  return "dark";
}

export function detectSystemTheme(): ResolvedAppTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "dark";
  }
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function resolveTheme(pref: AppThemePreference, sys: ResolvedAppTheme): ResolvedAppTheme {
  return pref === "system" ? sys : pref;
}

function applyDocumentTheme(theme: ResolvedAppTheme) {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

interface SettingsState {
  resolvedLocale: ResolvedLocale;
  themePreference: AppThemePreference;
  systemTheme: ResolvedAppTheme;
  resolvedTheme: ResolvedAppTheme;
  setLocale: (locale: ResolvedLocale) => void;
  setThemePreference: (pref: AppThemePreference) => void;
  refreshSystemTheme: () => void;
}

const initialLocale = loadLocale();
const initialThemePref = loadSavedThemePreference();
const initialSysTheme = detectSystemTheme();
const initialResolvedTheme = resolveTheme(initialThemePref, initialSysTheme);

applyDocumentTheme(initialResolvedTheme);
if (typeof document !== "undefined") document.documentElement.lang = initialLocale;

export const useSettingsStore = create<SettingsState>((set, get) => ({
  resolvedLocale: initialLocale,

  themePreference: initialThemePref,
  systemTheme: initialSysTheme,
  resolvedTheme: initialResolvedTheme,

  setLocale: (locale) => {
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      // ignore
    }
    if (typeof document !== "undefined") document.documentElement.lang = locale;
    set({ resolvedLocale: locale });
  },

  setThemePreference: (pref) => {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, pref);
    } catch {
      // ignore
    }
    const sys = detectSystemTheme();
    const nextResolved = resolveTheme(pref, sys);
    applyDocumentTheme(nextResolved);
    set({
      themePreference: pref,
      systemTheme: sys,
      resolvedTheme: nextResolved,
    });
  },

  refreshSystemTheme: () => {
    const sys = detectSystemTheme();
    const pref = get().themePreference;
    const nextResolved = resolveTheme(pref, sys);
    applyDocumentTheme(nextResolved);
    set({
      systemTheme: sys,
      resolvedTheme: nextResolved,
    });
  },
}));

export function useT() {
  const locale = useSettingsStore((s) => s.resolvedLocale);
  return translations[locale];
}
