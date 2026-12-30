import { Image, View, signal } from "nsh";
import { userAvatar } from "../avatar";
import { Icon } from "./Icon";

/** 你的头像：上传过就用那张图（居中裁成圆），没有或图坏了用人像图标 */
export function UserAvatar(props: { size: number; testID?: string }) {
  const broken = signal<string | null>(null);
  const src = () => (userAvatar() === broken() ? null : userAvatar());
  return (
    <View
      testID={props.testID}
      accessibilityLabel="你"
      class="shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary"
      style={{ width: props.size, height: props.size }}
    >
      <If when={src()} else={<Icon name="user" size={Math.round(props.size * 0.57)} color="primary-foreground" strokeWidth={2.25} />}>
        {(s) => (
          <Image
            testID={props.testID ? `${props.testID}-image` : undefined}
            src={s()}
            style={{ width: props.size, height: props.size, objectFit: "cover" }}
            onError={() => broken.set(userAvatar())}
          />
        )}
      </If>
    </View>
  );
}
