import type { ITheme } from "@xterm/xterm";
import { create } from "zustand";

const IMAGE_KEY = "hopslate_wallpaper_image";
const STRENGTH_KEY = "hopslate_wallpaper_strength";
const SIDEBAR_KEY = "hopslate_sidebar_ratio";
const MAX_INPUT_BYTES = 12 * 1024 * 1024;
const MAX_STORED_LENGTH = 850_000;
const DEFAULT_STRENGTH = 26;
const MAX_DIMENSION = 1600;

interface Wallpaper {
  dataUrl: string;
  strength: number;
}

function isStoredImage(value: string) {
  return value.length <= MAX_STORED_LENGTH && /^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(value);
}

function constrainStrength(value: number) {
  return Math.min(48, Math.max(8, Math.round(Number.isFinite(value) ? value : DEFAULT_STRENGTH)));
}

function savedWallpaper(): Wallpaper | null {
  try {
    const dataUrl = localStorage.getItem(IMAGE_KEY);
    if (!dataUrl || !isStoredImage(dataUrl)) return null;
    return { dataUrl, strength: constrainStrength(Number(localStorage.getItem(STRENGTH_KEY) ?? DEFAULT_STRENGTH)) };
  } catch {
    return null;
  }
}

interface AppearanceState {
  wallpaper: Wallpaper | null;
  sidebarRatio: number;
  setSidebarRatio: (ratio: number, persist: boolean) => void;
  setWallpaper: (dataUrl: string) => void;
  setWallpaperStrength: (strength: number) => void;
  clearWallpaper: () => void;
}

const DEFAULT_SIDEBAR_RATIO = 0.185;

function constrainSidebarRatio(value: number) {
  return Number.isFinite(value) ? Math.min(0.65, Math.max(0.04, value)) : DEFAULT_SIDEBAR_RATIO;
}

function savedSidebarRatio() {
  try {
    const saved = localStorage.getItem(SIDEBAR_KEY);
    return saved === null ? DEFAULT_SIDEBAR_RATIO : constrainSidebarRatio(Number(saved));
  } catch {
    return DEFAULT_SIDEBAR_RATIO;
  }
}

export function sidebarDimensions(viewport: number, ratio: number) {
  const min = 220;
  const max = Math.max(min, Math.min(460, Math.floor(viewport * 0.44)));
  return { min, max, width: Math.min(max, Math.max(min, Math.round(viewport * ratio))) };
}

export const useAppearanceStore = create<AppearanceState>((set, get) => ({
  wallpaper: savedWallpaper(),
  sidebarRatio: savedSidebarRatio(),
  setSidebarRatio: (ratio, persist) => {
    const next = constrainSidebarRatio(ratio);
    set({ sidebarRatio: next });
    if (persist) {
      try { localStorage.setItem(SIDEBAR_KEY, String(next)); } catch { /* keep the live value */ }
    }
  },
  setWallpaper: (dataUrl) => {
    if (!isStoredImage(dataUrl)) throw new Error("Invalid workspace wallpaper");
    localStorage.setItem(IMAGE_KEY, dataUrl);
    set({ wallpaper: { dataUrl, strength: get().wallpaper?.strength ?? DEFAULT_STRENGTH } });
  },
  setWallpaperStrength: (value) => {
    const wallpaper = get().wallpaper;
    if (!wallpaper) return;
    const strength = constrainStrength(value);
    localStorage.setItem(STRENGTH_KEY, String(strength));
    set({ wallpaper: { ...wallpaper, strength } });
  },
  clearWallpaper: () => {
    localStorage.removeItem(IMAGE_KEY);
    localStorage.removeItem(STRENGTH_KEY);
    set({ wallpaper: null });
  },
}));

function readImage(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Unable to read wallpaper"));
    reader.onload = () => {
      const image = new Image();
      image.onerror = () => reject(new Error("Unable to decode wallpaper"));
      image.onload = () => resolve(image);
      image.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export async function prepareWallpaper(file: File): Promise<string> {
  if (file.size < 12 || file.size > MAX_INPUT_BYTES) throw new Error("Wallpaper must be under 12 MiB");
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((value, index) => bytes[index] === value);
  const webp = String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8)) === "WEBP";
  const mime = jpeg ? "image/jpeg" : png ? "image/png" : webp ? "image/webp" : null;
  if (!mime) throw new Error("Unsupported wallpaper image format");

  const image = await readImage(file.slice(0, file.size, mime));
  const width = image.naturalWidth;
  const height = image.naturalHeight;
  if (!width || !height || width * height > 40_000_000) throw new Error("Wallpaper dimensions are too large");
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Image processing is unavailable");

  for (const maxSize of [MAX_DIMENSION, 1100, 760]) {
    const scale = Math.min(1, maxSize / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    context.fillStyle = "#101419";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
    if (isStoredImage(dataUrl)) return dataUrl;
  }
  throw new Error("Unable to create a small wallpaper image");
}

export function terminalWallpaperTheme(theme: ITheme, strength: number): ITheme {
  const background = theme.background;
  if (!strength || !background || !/^#[a-f0-9]{6}$/i.test(background)) return theme;
  const red = parseInt(background.slice(1, 3), 16);
  const green = parseInt(background.slice(3, 5), 16);
  const blue = parseInt(background.slice(5, 7), 16);
  return { ...theme, background: `rgba(${red}, ${green}, ${blue}, ${1 - constrainStrength(strength) / 100})` };
}
