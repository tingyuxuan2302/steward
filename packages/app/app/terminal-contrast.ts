// 终端的 16 色和前景色的对比度修正：16 色用 macOS 自带终端的；其中的浅色、以及 claude 按暗色主题输出的灰字，
// 在浅色背景（尤其纸张、豆沙绿这类暖底）上几乎看不见。写进终端前改写 SGR 序列里的前景色，
// 把对比度不够的颜色往深（浅底）或往浅（深底）推，直到够得着最低对比度；dim 改成显式的混色，同样设下限。

type RGB = [number, number, number];

export interface Surface {
  /** 终端背景 */
  bg: string;
  /** 默认前景 */
  fg: string;
}

/** 普通文字的最低对比度（WCAG AA） */
const MIN_CONTRAST = 4.5;
/** dim 文字：仍比正文淡，但要读得清 */
const MIN_CONTRAST_DIM = 3.5;
/** dim 往背景混多少 */
const DIM_MIX = 0.4;

/** macOS 自带终端「Clear Light / Clear Dark」的 16 色：前 8 个普通色，后 8 个亮色 */
const ANSI_LIGHT = [
  "#2d3840", "#b45648", "#6caa71", "#c4ac62", "#5685a8", "#ad64be", "#69c6c9", "#c1c8cc",
  "#506573", "#df6c5a", "#79be7e", "#e5c872", "#49a2e1", "#d389e5", "#77e1e5", "#d8e1e7",
];
const ANSI_DARK = [
  "#35424c", "#b45648", "#6caa71", "#c4ac62", "#6d96b4", "#bd7bcd", "#7ccbcd", "#dee5eb",
  "#465c6d", "#df6c5a", "#79be7e", "#e5c872", "#67b5ed", "#d389e5", "#84dde0", "#e5eff5",
];

/** 这个背景该用哪套 16 色；终端组件的 palette 和下面的前景改写要用同一套 */
export function ansiFor(bg: string): string[] {
  return luminance(parseHex(bg)) > 0.5 ? ANSI_LIGHT : ANSI_DARK;
}

function xterm256(n: number, ansi: string[]): RGB | null {
  if (!Number.isInteger(n) || n < 0 || n > 255) return null;
  if (n < 16) return parseHex(ansi[n]);
  if (n < 232) {
    const i = n - 16;
    const v = (c: number) => (c === 0 ? 0 : 55 + c * 40);
    return [v(Math.floor(i / 36)), v(Math.floor(i / 6) % 6), v(i % 6)];
  }
  const g = 8 + (n - 232) * 10;
  return [g, g, g];
}

export function parseHex(hex: string): RGB {
  const h = hex.replace("#", "");
  const full =
    h.length === 3
      ? h
          .split("")
          .map((c) => c + c)
          .join("")
      : h.slice(0, 6);
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance([r, g, b]: RGB): number {
  const ch = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

export function contrast(a: RGB, b: RGB): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t)) as RGB;
}

/** 对比度不够时往黑（浅底）或往白（深底）推，直到够 */
export function ensureContrast(fg: RGB, bg: RGB, min: number): RGB {
  if (contrast(fg, bg) >= min) return fg;
  const target: RGB = luminance(bg) > 0.5 ? [0, 0, 0] : [255, 255, 255];
  for (let t = 0.05; t < 1; t += 0.05) {
    const c = mix(fg, target, t);
    if (contrast(c, bg) >= min) return c;
  }
  return target;
}

const SGR_RE = /\x1b\[([\d;:]*)m/g;
/** 一段输出末尾可能是半截 SGR：留着和下一段拼 */
const PARTIAL_RE = /\x1b(\[[\d;:]*)?$/;

interface State {
  fg: RGB | null;
  bg: RGB | null;
  dim: boolean;
  inverse: boolean;
}

/** 读 38 / 48 / 58 的扩展颜色：返回颜色和多吃掉的参数个数 */
function extColor(
  tokens: string[],
  i: number,
  ansi: string[],
): { color: RGB | null; used: number } {
  const t = tokens[i];
  if (t.includes(":")) {
    const p = t.split(":");
    if (p[1] === "5") return { color: xterm256(Number(p[2]), ansi), used: 0 };
    if (p[1] === "2") {
      // 38:2:<色彩空间>:r:g:b 或 38:2:r:g:b
      const rgb = p.length >= 6 ? p.slice(3, 6) : p.slice(2, 5);
      return { color: toRgb(rgb), used: 0 };
    }
    return { color: null, used: 0 };
  }
  if (tokens[i + 1] === "5")
    return { color: xterm256(Number(tokens[i + 2]), ansi), used: 2 };
  if (tokens[i + 1] === "2")
    return { color: toRgb(tokens.slice(i + 2, i + 5)), used: 4 };
  return { color: null, used: 0 };
}

function toRgb(parts: string[]): RGB | null {
  if (parts.length < 3) return null;
  const v = parts.map((x) => Number(x || 0));
  if (v.some((x) => !Number.isFinite(x) || x < 0 || x > 255)) return null;
  return [v[0], v[1], v[2]];
}

export function createContrastFilter(surface: () => Surface) {
  const state: State = { fg: null, bg: null, dim: false, inverse: false };
  let carry = "";

  const fgTokens = (): string[] => {
    const s = surface();
    const bg = state.bg ?? parseHex(s.bg);
    // 反显时前景当背景用：不动它
    if (state.inverse)
      return state.fg ? ["38", "2", ...state.fg.map(String)] : ["39"];
    if (!state.fg && !state.dim) return ["39"];
    let c = state.fg ?? parseHex(s.fg);
    if (state.dim)
      c = ensureContrast(mix(c, bg, DIM_MIX), bg, MIN_CONTRAST_DIM);
    else c = ensureContrast(c, bg, MIN_CONTRAST);
    return ["38", "2", ...c.map(String)];
  };

  const rewrite = (params: string): string => {
    const tokens = params === "" ? ["0"] : params.split(";");
    const kept: string[] = [];
    const ansi = ansiFor(surface().bg);
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      const head = t.split(":")[0];
      const n = head === "" ? 0 : Number(head);
      if (n === 0 && !t.includes(":")) {
        state.fg = null;
        state.bg = null;
        state.dim = false;
        state.inverse = false;
        kept.push("0");
      } else if (n === 2 && !t.includes(":")) {
        state.dim = true;
      } else if (n === 22) {
        state.dim = false;
        kept.push(t);
      } else if (n === 7) {
        state.inverse = true;
        kept.push(t);
      } else if (n === 27) {
        state.inverse = false;
        kept.push(t);
      } else if (n >= 30 && n <= 37) {
        state.fg = parseHex(ansi[n - 30]);
      } else if (n >= 90 && n <= 97) {
        state.fg = parseHex(ansi[n - 90 + 8]);
      } else if (n === 39) {
        state.fg = null;
      } else if (n === 38) {
        const { color, used } = extColor(tokens, i, ansi);
        state.fg = color;
        i += used;
      } else if (n >= 40 && n <= 47) {
        state.bg = parseHex(ansi[n - 40]);
        kept.push(t);
      } else if (n >= 100 && n <= 107) {
        state.bg = parseHex(ansi[n - 100 + 8]);
        kept.push(t);
      } else if (n === 49) {
        state.bg = null;
        kept.push(t);
      } else if (n === 48 || n === 58) {
        const { color, used } = extColor(tokens, i, ansi);
        if (n === 48) state.bg = color;
        kept.push(...tokens.slice(i, i + used + 1));
        i += used;
      } else {
        kept.push(t);
      }
    }
    return `\x1b[${[...kept, ...fgTokens()].join(";")}m`;
  };

  return {
    /** 整段回放前：从头算起 */
    reset() {
      state.fg = null;
      state.bg = null;
      state.dim = false;
      state.inverse = false;
      carry = "";
    },
    feed(data: string): string {
      let text = carry + data;
      carry = "";
      const partial = PARTIAL_RE.exec(text);
      if (partial) {
        carry = partial[0];
        text = text.slice(0, partial.index);
      }
      return text.replace(SGR_RE, (_, p: string) => rewrite(p));
    },
  };
}
