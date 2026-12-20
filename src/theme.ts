// BRUTE palettes. Default: deep red, deep yellow, deep black, deep blue, dark green.
export interface Palette {
  red: string;
  redDark: string;
  yellow: string;
  yellowDark: string;
  black: string;
  blue: string;
  blueDark: string;
  green: string;
  greenDark: string;
  paper: string;
  dim: string;
}

export interface Theme {
  name: string;
  label: string;
  /** Skeuomorphic skin: bevelled panels, soft shadows, LED dots, pill keycaps. */
  skeuo: boolean;
  colors: Palette;
}

const BRUTE: Palette = {
  red: "#C1121F",
  redDark: "#7A0B13",
  yellow: "#F2B705",
  yellowDark: "#A67C00",
  black: "#0A0A0A",
  blue: "#1D4ED8",
  blueDark: "#12308F",
  green: "#15803D",
  greenDark: "#0B4F25",
  paper: "#F5F0E1",
  dim: "#8A8577",
};

export const THEMES: Record<string, Theme> = {
  brute: { name: "brute", label: "Neubrutalist: flat colour blocks, hard offset shadows", skeuo: false, colors: BRUTE },
  skeuo: {
    name: "skeuo",
    label: "Brutal + skeuomorphic: bevelled hardware panels, soft shadows, LEDs, pill keys",
    skeuo: true,
    colors: { ...BRUTE, red: "#D1242F", redDark: "#6F0F16", yellow: "#F6C000", yellowDark: "#8C6A00", black: "#0E0C0A", blue: "#2459E0", blueDark: "#10286B", green: "#1E7A45", greenDark: "#0A3D22", paper: "#F1EBDD", dim: "#9A9384" },
  },
  paper: {
    name: "paper",
    label: "For light terminals: dark ink, deep colours",
    skeuo: false,
    colors: { red: "#B3121C", redDark: "#6E0A10", yellow: "#9A6B00", yellowDark: "#5E4200", black: "#FFFFFF", blue: "#1D4ED8", blueDark: "#12308F", green: "#166534", greenDark: "#0B3D20", paper: "#1B1B1B", dim: "#6B6558" },
  },
  mono: {
    name: "mono",
    label: "High contrast: white, orange and blue only (easier on colour-blind eyes)",
    skeuo: false,
    colors: { red: "#FF7A00", redDark: "#A34D00", yellow: "#FFFFFF", yellowDark: "#B8B8B8", black: "#000000", blue: "#4DA3FF", blueDark: "#1F6FBF", green: "#4DA3FF", greenDark: "#1F6FBF", paper: "#FFFFFF", dim: "#A0A0A0" },
  },
};

export const THEME_NAMES = Object.keys(THEMES);

/** The live palette. Components read it at render time, so changing theme and re-rendering restyles everything. */
export const C: Palette = { ...BRUTE };
let current: Theme = THEMES.brute;

export function setTheme(name: string): boolean {
  const t = THEMES[name.toLowerCase()];
  if (!t) return false;
  current = t;
  Object.assign(C, t.colors);
  return true;
}

export const currentTheme = (): Theme => current;

/** Lighten (amt > 0) or darken (amt < 0) a #rrggbb colour. */
export function shade(hex: string, amt: number): string {
  const n = parseInt(hex.slice(1), 16);
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(amt >= 0 ? v + (255 - v) * amt : v * (1 + amt))));
  const r = ch((n >> 16) & 255);
  const g = ch((n >> 8) & 255);
  const b = ch(n & 255);
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
}

/** Light edge (top/left) and dark edge (bottom/right) for a bevelled panel. */
export const bevel = (color: string) => ({ hi: shade(color, 0.4), lo: shade(color, -0.45) });

/** Apply the theme saved in settings (call once at startup). */
export function applyTheme(name: string | undefined): void {
  if (name) setTheme(name);
}
