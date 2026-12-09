const navPlatform =
  typeof navigator !== "undefined"
    ? `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`
    : "";

export const IS_MAC = /mac/i.test(navPlatform);
export const IS_WINDOWS = /win/i.test(navPlatform);

export const LOCAL_SHELL_SUBTITLE = IS_WINDOWS
  ? "PowerShell / CMD"
  : IS_MAC
    ? "macOS zsh / bash"
    : "Linux bash / zsh";

export const SHORTCUTS = {
  palette: IS_MAC ? "⌘K" : "Ctrl+Shift+K",
  local: IS_MAC ? "⌘T" : "Ctrl+Shift+T",
  splitRight: IS_MAC ? "⌘D" : "Ctrl+Shift+D",
  splitDown: IS_MAC ? "⌘⇧D" : "Ctrl+Alt+D",
} as const;
