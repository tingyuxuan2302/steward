import type { JSX } from "nsh";
import { Canvas, View } from "nsh";
import { UserAvatar } from "./UserAvatar";

/** 对话里的两方：Claude 在左，你在右 */
export type ChatSide = "claude" | "user";

/** Claude 的头像：陶土色圆底 + 白色放射线 */
function ClaudeMark() {
  return (
    <Canvas
      style={{ width: 16, height: 16 }}
      draw={(cx, s) => {
        cx.save();
        cx.scale(s.width / 24, s.height / 24);
        cx.strokeStyle = "#ffffff";
        cx.lineWidth = 2.4;
        cx.lineCap = "round";
        for (let i = 0; i < 10; i++) {
          const a = (i * Math.PI) / 5 - Math.PI / 2;
          cx.beginPath();
          cx.moveTo(12 + Math.cos(a) * 3, 12 + Math.sin(a) * 3);
          cx.lineTo(12 + Math.cos(a) * 10, 12 + Math.sin(a) * 10);
          cx.stroke();
        }
        cx.restore();
      }}
    />
  );
}

/** 头像占的那一列；同一方连着说时只有第一条带头像，后面的留空对齐 */
function Avatar(props: { side: ChatSide; shown: boolean; testID: string }) {
  return (
    <View class="h-7 w-7 shrink-0">
      <If when={props.shown}>
        <If
          when={props.side === "user"}
          else={
            <View testID={props.testID} accessibilityLabel="Claude" class="h-7 w-7 items-center justify-center rounded-full bg-[#d97757]">
              <ClaudeMark />
            </View>
          }
        >
          <UserAvatar size={28} testID={props.testID} />
        </If>
      </If>
    </View>
  );
}

/** 聊天里的一行：头像 + 内容，另一侧空出一个头像的宽度 */
export function ChatRow(props: {
  side: ChatSide;
  /** 这一方连着说的第一条 */
  head: boolean;
  id: string;
  /** 这一行的高度（量好、变高时报） */
  onHeight?: (height: number) => void;
  children?: JSX.Element;
}) {
  return (
    <View
      testID={`chat-row-${props.id}`}
      class={`gap-2 self-stretch ${props.side === "user" ? "flex-row-reverse pl-9" : "flex-row pr-9"}`}
      onLayout={(e) => {
        const { height } = e.bounds.size;
        if (height > 0) props.onHeight?.(height);
      }}
    >
      <Avatar side={props.side} shown={props.head} testID={`chat-avatar-${props.side}-${props.id}`} />
      <View class={`min-h-7 min-w-0 flex-1 justify-center gap-1 ${props.side === "user" ? "items-end" : "items-start"}`}>
        {props.children}
      </View>
    </View>
  );
}
