import { Storage, colorScheme, setColorScheme, setTheme, signal, type Theme } from "nsh";

/**
 * 外观设置：配色（整套主题 token）+ 外观模式（跟随系统 / 浅色 / 深色）。
 * 默认配色用 nsh.json 打包的 theme.json（setTheme(null) 还原），其余配色由下面的色板生成整套 token。
 * setTheme 是整套替换，所以生成时要写全 theme.json 里的每个 token（含自定义的 success / warning）。
 */

/** 一种外观下的色板：只定几个基色，其余 token 由 toVars 推出来 */
interface Swatch {
  bg: string;
  card: string;
  sidebar: string;
  /** 侧边栏选中行、分段控件底 */
  sidebarAccent: string;
  /** secondary / muted / accent 共用的浅底 */
  muted: string;
  fg: string;
  mutedFg: string;
  border: string;
  input: string;
  primary: string;
  primaryFg: string;
}

export interface Palette {
  name: string;
  label: string;
  desc: string;
  light: Swatch;
  dark: Swatch;
}

const SEMANTIC = {
  light: {
    destructive: "#c0453a",
    success: "#3f8a4a",
    "success-text": "#2f6e3a",
    warning: "#c88a2c",
    "warning-text": "#8a5b18",
    "warning-subtle": "#f6ebcf",
    merged: "#7c4dcc",
  },
  dark: {
    destructive: "#e07a6e",
    success: "#7db27d",
    "success-text": "#9ac994",
    warning: "#d6a24a",
    "warning-text": "#e0b768",
    "warning-subtle": "#2d2516",
    merged: "#a98be8",
  },
};

function toVars(s: Swatch, mode: "light" | "dark"): Record<string, string> {
  return {
    background: s.bg,
    foreground: s.fg,
    card: s.card,
    "card-foreground": s.fg,
    popover: s.card,
    "popover-foreground": s.fg,
    primary: s.primary,
    "primary-foreground": s.primaryFg,
    secondary: s.muted,
    "secondary-foreground": s.fg,
    muted: s.muted,
    "muted-foreground": s.mutedFg,
    accent: s.muted,
    "accent-foreground": s.fg,
    // 普通按钮的灰底：比 muted 更显一档，压在 muted 的分组行上也看得出是按钮
    control: mode === "light" ? s.sidebarAccent : s.input,
    // 分段控件选中的那段：两种外观下都比底色亮，看着是浮起来的
    segment: mode === "light" ? s.card : s.input,
    "destructive-foreground": "#ffffff",
    border: s.border,
    input: s.input,
    ring: s.mutedFg,
    sidebar: s.sidebar,
    "sidebar-foreground": s.fg,
    "sidebar-primary": s.primary,
    "sidebar-primary-foreground": s.primaryFg,
    "sidebar-accent": s.sidebarAccent,
    "sidebar-accent-foreground": s.fg,
    "sidebar-border": s.border,
    "sidebar-ring": s.mutedFg,
    ...SEMANTIC[mode],
  };
}

export const PALETTES: Palette[] = [
  {
    name: "default",
    label: "默认",
    desc: "macOS 系统配色，蓝色强调",
    light: {
      bg: "#ffffff",
      card: "#fafafb",
      sidebar: "#f3f3f5",
      sidebarAccent: "#e0e0e4",
      muted: "#f2f2f4",
      fg: "#1d1d1f",
      mutedFg: "#6e6e73",
      border: "#e3e3e6",
      input: "#d8d8dc",
      primary: "#0071e3",
      primaryFg: "#ffffff",
    },
    dark: {
      bg: "#1e1e20",
      card: "#262629",
      sidebar: "#28282b",
      sidebarAccent: "#424247",
      muted: "#313135",
      fg: "#f5f5f7",
      mutedFg: "#a1a1a6",
      border: "#38383c",
      input: "#48484d",
      primary: "#0a84ff",
      primaryFg: "#ffffff",
    },
  },
  {
    name: "paper",
    label: "纸张",
    desc: "暖米色纸面，去掉冷白光，久看不累",
    light: {
      bg: "#f4efe1",
      card: "#f9f5ea",
      sidebar: "#ece5d1",
      sidebarAccent: "#e0d7bf",
      muted: "#e9e2cd",
      fg: "#3a3830",
      mutedFg: "#7a7462",
      border: "#ddd3b9",
      input: "#d6ccb1",
      primary: "#4f6f52",
      primaryFg: "#f7f3e8",
    },
    dark: {
      bg: "#1e1c19",
      card: "#272420",
      sidebar: "#1a1916",
      sidebarAccent: "#2b2823",
      muted: "#312d27",
      fg: "#d8d1bf",
      mutedFg: "#998f7e",
      border: "#38332b",
      input: "#403a31",
      primary: "#a8c29f",
      primaryFg: "#1e1c19",
    },
  },
  {
    name: "bean",
    label: "豆沙绿",
    desc: "经典护眼绿底，柔和低刺激",
    light: {
      bg: "#dfe9d6",
      card: "#e8f0e1",
      sidebar: "#d4e0ca",
      sidebarAccent: "#c6d5ba",
      muted: "#d2dec7",
      fg: "#2e3a2c",
      mutedFg: "#62715b",
      border: "#c2d0b6",
      input: "#b9c8ac",
      primary: "#3e7a4a",
      primaryFg: "#f2f7ee",
    },
    dark: {
      bg: "#1a201b",
      card: "#222a23",
      sidebar: "#161b17",
      sidebarAccent: "#29322a",
      muted: "#2a332b",
      fg: "#cfdcc9",
      mutedFg: "#8c9c87",
      border: "#2f3930",
      input: "#374238",
      primary: "#8fc495",
      primaryFg: "#1a201b",
    },
  },
  {
    name: "mist",
    label: "雾蓝",
    desc: "北欧冷灰蓝，安静克制",
    light: {
      bg: "#eceff4",
      card: "#f4f6f9",
      sidebar: "#e3e8ef",
      sidebarAccent: "#d6dde8",
      muted: "#dfe5ee",
      fg: "#2e3440",
      mutedFg: "#67718a",
      border: "#d3dae5",
      input: "#c9d1de",
      primary: "#4c6a92",
      primaryFg: "#f4f6f9",
    },
    dark: {
      bg: "#2e3440",
      card: "#353c4a",
      sidebar: "#282d38",
      sidebarAccent: "#3b4252",
      muted: "#3b4252",
      fg: "#d8dee9",
      mutedFg: "#98a2b5",
      border: "#3e4555",
      input: "#464e5f",
      primary: "#88c0d0",
      primaryFg: "#2e3440",
    },
  },
  {
    name: "rose",
    label: "烟粉",
    desc: "低饱和的暖粉，温和不发腻",
    light: {
      bg: "#f7f0ef",
      card: "#fbf6f5",
      sidebar: "#f0e5e3",
      sidebarAccent: "#e7d7d4",
      muted: "#ede1de",
      fg: "#3d3132",
      mutedFg: "#85706f",
      border: "#e3d3d0",
      input: "#dac8c4",
      primary: "#a04f5c",
      primaryFg: "#fbf6f5",
    },
    dark: {
      bg: "#211b1c",
      card: "#2a2324",
      sidebar: "#1c1718",
      sidebarAccent: "#322a2b",
      muted: "#332a2b",
      fg: "#e2d4d3",
      mutedFg: "#a39190",
      border: "#3a3031",
      input: "#433839",
      primary: "#e3a0a8",
      primaryFg: "#211b1c",
    },
  },
  {
    name: "indigo",
    label: "靛青",
    desc: "干净的白底配靛蓝强调色，更有精神",
    light: {
      bg: "#f6f7fb",
      card: "#ffffff",
      sidebar: "#eef0f8",
      sidebarAccent: "#e1e5f4",
      muted: "#eceef6",
      fg: "#1c1f2e",
      mutedFg: "#6a6f85",
      border: "#e1e3ee",
      input: "#d7dae8",
      primary: "#4f46e5",
      primaryFg: "#ffffff",
    },
    dark: {
      bg: "#12131c",
      card: "#1b1d2a",
      sidebar: "#0f1018",
      sidebarAccent: "#232637",
      muted: "#232637",
      fg: "#e6e7f0",
      mutedFg: "#9195ab",
      border: "#272a3b",
      input: "#2f3246",
      primary: "#8b85ff",
      primaryFg: "#12131c",
    },
  },
];

function themeOf(p: Palette): Theme {
  return {
    cssVars: {
      theme: { radius: "0.625rem", "font-sans": "system-ui" },
      light: toVars(p.light, "light"),
      dark: toVars(p.dark, "dark"),
    },
  };
}

export type Appearance = "system" | "light" | "dark";

export const APPEARANCES: { name: Appearance; label: string }[] = [
  { name: "system", label: "跟随系统" },
  { name: "light", label: "浅色" },
  { name: "dark", label: "深色" },
];

export const paletteName = signal("default");
export const appearance = signal<Appearance>("system");

const PALETTE_KEY = "theme";
const APPEARANCE_KEY = "appearance";

function applyPalette(name: string) {
  const p = PALETTES.find((x) => x.name === name);
  if (!p) return;
  setTheme(p.name === "default" ? null : themeOf(p));
  paletteName.set(p.name);
}

function applyAppearance(a: Appearance) {
  setColorScheme(a);
  appearance.set(a);
}

/** 当前配色、当前外观下终端的背景和默认前景（终端框用 bg-background） */
export function terminalSurface(): { bg: string; fg: string } {
  const p = PALETTES.find((x) => x.name === paletteName()) ?? PALETTES[0];
  const s = colorScheme() === "dark" ? p.dark : p.light;
  return { bg: s.bg, fg: s.fg };
}

/** 切换配色并记住，下次启动沿用 */
export function choosePalette(name: string) {
  applyPalette(name);
  void Storage.setItem(PALETTE_KEY, name).catch(() => {});
}

export function chooseAppearance(a: Appearance) {
  applyAppearance(a);
  void Storage.setItem(APPEARANCE_KEY, a).catch(() => {});
}

/** 启动时恢复上次的外观设置；读不到就保持默认 */
export async function restoreTheme() {
  try {
    const p = await Storage.getItem(PALETTE_KEY);
    if (p) applyPalette(p === "eyecare" ? "paper" : p);
    const a = await Storage.getItem(APPEARANCE_KEY);
    if (a === "system" || a === "light" || a === "dark") applyAppearance(a);
  } catch {
    // 存储不可用时用默认外观
  }
}
