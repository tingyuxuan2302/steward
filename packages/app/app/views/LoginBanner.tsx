import { Text, View, signal } from "nsh";
import { loginNeeded, type LoginNeeded } from "../store";
import { ActionButton } from "./ActionButton";
import { Icon } from "./Icon";
import { runInTerminal } from "./TerminalView";

/**
 * 外部服务登录失效时的常驻横幅：挂在主区域顶部，所有页面都看得到。
 * 登录失效后 agentd 拉不到新数据，界面上显示的是上一次的结果，不提示容易误以为「今天没更新」。
 * 「去登录」在终端页替你跑登录命令；登录成功后 agentd 下一轮（≤30 秒）拉取成功，横幅自己消失，不需要手动关。
 */
export function LoginBanner() {
  return (
    <If when={loginNeeded().length > 0}>
      <View
        testID="login-banner"
        class="gap-1.5 border-b border-border bg-warning-subtle px-5 py-2"
      >
        <Each of={loginNeeded()} key={(l) => l.key}>
          {(l) => <LoginRow l={l} />}
        </Each>
      </View>
    </If>
  );
}

function LoginRow(props: { l: () => LoginNeeded }) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  /** 在「终端」页开一个 shell 替你跑登录命令：浏览器授权、终端里的提示都在那边完成 */
  const login = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    await runInTerminal(props.l().cmd)
      .catch((e: unknown) =>
        error.set(`打开终端失败：${e instanceof Error ? e.message : String(e)}`),
      )
      .finally(() => busy.set(false));
  };
  return (
    <View
      testID={`login-banner-${props.l().key}`}
      class="flex-row items-center gap-2"
    >
      <Icon name="triangle-alert" size={14} color="warning-text" />
      <Text class="text-sm font-semibold text-warning-text">
        {props.l().name} 登录已失效
      </Text>
      <Text class="text-xs text-foreground">数据停在上次拉取的结果</Text>
      <ActionButton
        testID={`login-banner-go-${props.l().key}`}
        disabled={busy()}
        onPress={login}
        class="rounded-md bg-primary px-2.5 py-0.5 active:opacity-70 disabled:opacity-40"
      >
        <Text class="text-xs text-primary-foreground">
          {busy() ? "正在打开…" : "去登录"}
        </Text>
      </ActionButton>
      <Text
        testID={`login-banner-cmd-${props.l().key}`}
        class="font-mono text-xs text-muted-foreground"
      >
        {props.l().cmd}
      </Text>
      <If when={error()}>
        {(e) => <Text class="text-xs text-destructive">{e()}</Text>}
      </If>
    </View>
  );
}
