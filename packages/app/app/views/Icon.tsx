import { Canvas, Path2D, token, type Tokens } from "nsh";

/** lucide 的线条图标（24×24 视框），按需加 */
const PATHS = {
  "chevron-right": ["m9 18 6-6-6-6"],
  "chevron-down": ["m6 9 6 6 6-6"],
  "chevron-left": ["m15 18-6-6 6-6"],
  /** 收起 / 展开右侧栏 */
  "panel-right": ["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "M15 3v18"],
  /** 弹出式选择框（macOS 的 pop-up button） */
  "chevrons-up-down": ["m7 15 5 5 5-5", "m7 9 5-5 5 5"],
  "arrow-up": ["m5 12 7-7 7 7", "M12 19V5"],
  /** 在外部打开 */
  "arrow-up-right": ["M7 7h10v10", "M7 17 17 7"],
  plus: ["M5 12h14", "M12 5v14"],
  paperclip: ["m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"],
  /** 侧边栏主页面：今日 / Meegle / 历史 */
  "list-todo": [
    "M4 5h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z",
    "m3 17 2 2 4-4",
    "M13 6h8",
    "M13 12h8",
    "M13 18h8",
  ],
  layers: [
    "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z",
    "m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65",
    "m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65",
  ],
  clock: ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0", "M12 6v6l4 2"],
  "refresh-cw": [
    "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8",
    "M21 3v5h-5",
    "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16",
    "M8 16H3v5",
  ],
  folder: [
    "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
  ],
  "folder-open": [
    "m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2",
  ],
  settings: [
    "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
    "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  ],
  search: ["M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0", "m21 21-4.3-4.3"],
  bell: ["M10.268 21a2 2 0 0 0 3.464 0", "M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"],
  check: ["M20 6 9 17l-5-5"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  minus: ["M5 12h14"],
  "arrow-up-to-line": ["M5 3h14", "m18 13-6-6-6 6", "M12 7v14"],
  "arrow-down-to-line": ["M12 17V3", "m6 11 6 6 6-6", "M19 21H5"],
  /** worktree 行首：没有 MR / 开着 / 草稿 / 已合并 / 已关闭 */
  "git-branch": ["M6 3v12", "M21 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0", "M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0", "M18 9a9 9 0 0 1-9 9"],
  "git-pull-request": ["M21 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0", "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0", "M13 6h3a2 2 0 0 1 2 2v7", "M6 9v12"],
  "git-pull-request-draft": ["M21 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0", "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0", "M18 6V5", "M18 11v-1", "M6 9v12"],
  "git-merge": ["M21 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0", "M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0", "M6 21V9a9 9 0 0 0 9 9"],
  "git-pull-request-closed": ["M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0", "M6 9v12", "m21 3-6 6", "m21 9-6-6", "M18 11.5V15", "M21 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0"],
  /** 分区说明的 ⓘ：悬停看这一栏装的是什么 */
  info: ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0", "M12 16v-4", "M12 8h.01"],
  /** 等你确认 */
  "triangle-alert": ["m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3", "M12 9v4", "M12 17h.01"],
  /** worktree 行内：有未提交改动（铅笔 + 个数） */
  pencil: ["M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z", "m15 5 4 4"],
  /** 等别人回话 */
  "message-circle": ["M7.9 20A9 9 0 1 0 4 16.1L2 22Z"],
  /** 待你跟进 */
  user: ["M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2", "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0"],
  /** 这一轮说完了、在等后台活（监听、后台命令）回来：不转圈 */
  hourglass: [
    "M5 22h14",
    "M5 2h14",
    "M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22",
    "M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2",
  ],
  /** 技术文档 */
  "file-text": ["M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", "M14 2v4a2 2 0 0 0 2 2h4", "M16 13H8", "M16 17H8"],
  /** 你自己开的终端 */
  terminal: ["m4 17 6-6-6-6", "M12 19h8"],
  /** 实心圆点（在跑） */
  dot: [],
  /** 空心圆（排队） */
  ring: [],
} as const;

export type IconName = keyof typeof PATHS;
export type IconColor = {
  [K in keyof Tokens]: Tokens[K] extends string ? K : never;
}[keyof Tokens];

const cache = new Map<string, Path2D>();
const path = (d: string) => {
  let p = cache.get(d);
  if (!p) cache.set(d, (p = new Path2D(d)));
  return p;
};

/** 线条图标：size 是边长（点），color 是主题 token 名，跟着明暗主题走 */
export function Icon(props: {
  name: IconName;
  size?: number;
  color?: IconColor;
  strokeWidth?: number;
  class?: string;
  testID?: string;
}) {
  const size = () => props.size ?? 14;
  return (
    <Canvas
      testID={props.testID}
      style={{ width: size(), height: size() }}
      class={props.class}
      draw={(cx, s) => {
        const c = token(props.color ?? "muted-foreground");
        cx.save();
        cx.scale(s.width / 24, s.height / 24);
        cx.strokeStyle = c;
        cx.fillStyle = c;
        cx.lineWidth = props.strokeWidth ?? 2;
        cx.lineCap = "round";
        cx.lineJoin = "round";
        if (props.name === "dot") {
          cx.beginPath();
          cx.arc(12, 12, 5, 0, Math.PI * 2);
          cx.fill();
        } else if (props.name === "ring") {
          cx.beginPath();
          cx.arc(12, 12, 6, 0, Math.PI * 2);
          cx.stroke();
        } else {
          for (const d of PATHS[props.name]) cx.stroke(path(d));
        }
        cx.restore();
      }}
    />
  );
}
