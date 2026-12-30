import { Scroll, Text, View, colorScheme, signal, type Component } from 'nsh';
import { Button } from "nsh/base";
import {
  APPEARANCES,
  PALETTES,
  appearance,
  chooseAppearance,
  choosePalette,
  paletteName,
  type Palette,
} from "../theme";
import { clearUserAvatar, pickUserAvatar, userAvatar } from "../avatar";
import { hiddenRepos, unhideRepo } from "../hiddenRepos";
import { Segmented, Toolbar } from "./Chrome";
import { UserAvatar } from "./UserAvatar";

/** 配色缩略图：画一个迷你窗口（侧边栏 + 选中行 + 正文两行 + 主色按钮），跟着当前明暗显示对应那一套 */
function Preview(props: { p: () => Palette }) {
  const s = () => (colorScheme() === "dark" ? props.p().dark : props.p().light);
  return (
    <View
      class="h-24 flex-row overflow-hidden rounded-md border"
      style={{ backgroundColor: s().bg, borderColor: s().border }}
    >
      <View
        class="w-1/3 gap-1.5 p-2"
        style={{
          backgroundColor: s().sidebar,
          borderRightWidth: 1,
          borderColor: s().border,
        }}
      >
        <View
          class="h-2 w-3/4 rounded-sm"
          style={{ backgroundColor: s().fg, opacity: 0.7 }}
        />
        <View
          class="h-3 rounded-sm"
          style={{ backgroundColor: s().sidebarAccent }}
        />
        <View
          class="h-2 w-2/3 rounded-sm"
          style={{ backgroundColor: s().mutedFg, opacity: 0.6 }}
        />
        <View
          class="h-2 w-1/2 rounded-sm"
          style={{ backgroundColor: s().mutedFg, opacity: 0.6 }}
        />
      </View>
      <View class="flex-1 gap-1.5 p-2.5">
        <View
          class="h-2.5 w-1/2 rounded-sm"
          style={{ backgroundColor: s().fg }}
        />
        <View
          class="gap-1 rounded-sm p-1.5"
          style={{
            backgroundColor: s().card,
            borderWidth: 1,
            borderColor: s().border,
          }}
        >
          <View
            class="h-1.5 w-full rounded-sm"
            style={{ backgroundColor: s().mutedFg, opacity: 0.5 }}
          />
          <View
            class="h-1.5 w-2/3 rounded-sm"
            style={{ backgroundColor: s().mutedFg, opacity: 0.5 }}
          />
        </View>
        <View
          class="h-3.5 w-12 rounded-sm"
          style={{ backgroundColor: s().primary }}
        />
      </View>
    </View>
  );
}

function PaletteCard(props: { p: () => Palette }) {
  const on = () => paletteName() === props.p().name;
  return (
    <Button
      testID={`palette-${props.p().name}`}
      selected={on()}
      onPress={() => choosePalette(props.p().name)}
      class={`w-56 gap-2 rounded-lg border-2 p-2 ${on() ? "border-primary" : "border-transparent hover:border-border"}`}
    >
      <Preview p={props.p} />
      <View class="gap-0.5 px-0.5">
        <Text
          class={`text-sm ${on() ? "font-semibold text-foreground" : "text-foreground"}`}
        >
          {props.p().label}
        </Text>
        <Text class="text-xs text-muted-foreground line-clamp-1">
          {props.p().desc}
        </Text>
      </View>
    </Button>
  );
}

function Section(props: {
  title: string;
  hint?: string;
  children: ReturnType<Component>;
}) {
  return (
    <View class="gap-3">
      <View class="gap-0.5">
        <Text class="text-sm font-semibold text-foreground">{props.title}</Text>
        <If when={props.hint}>
          {(h) => <Text class="text-xs text-muted-foreground">{h()}</Text>}
        </If>
      </View>
      {props.children}
    </View>
  );
}

/** 你的头像：预览 + 上传 / 恢复默认 */
function AvatarSetting() {
  const busy = signal(false);
  const error = signal<string | null>(null);
  const run = async (what: string, f: () => Promise<void>) => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await f();
    } catch (e) {
      error.set(`${what}失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      busy.set(false);
    }
  };
  return (
    <View class="gap-2">
      <View class="flex-row items-center gap-3">
        <UserAvatar size={56} testID="settings-avatar" />
        <Button
          testID="avatar-upload"
          disabled={busy()}
          onPress={() => void run("上传", pickUserAvatar)}
          class="rounded-md bg-control px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-foreground">{userAvatar() ? "更换图片" : "上传图片"}</Text>
        </Button>
        <If when={userAvatar()}>
          <Button
            testID="avatar-reset"
            disabled={busy()}
            onPress={() => void run("恢复默认", clearUserAvatar)}
            class="rounded-md bg-control px-3 py-1 active:opacity-70 disabled:opacity-40"
          >
            <Text class="text-sm text-foreground">恢复默认</Text>
          </Button>
        </If>
      </View>
      <If when={error()}>
        {(e) => <Text testID="avatar-error" class="text-xs text-destructive">{e()}</Text>}
      </If>
    </View>
  );
}

export function SettingsView() {
  return (
    <View class="flex-1">
    <Toolbar title="设置" />
    <Scroll testID="settings" class="flex-1">
      <View class="gap-8 px-6 py-5">
        <Section title="我的头像" hint="显示在对话里你说的话旁边，只存在这台电脑上">
          <AvatarSetting />
        </Section>
        <Section title="外观模式" hint="浅色 / 深色，或跟着系统切换">
          <Segmented
            class="w-80"
            testID="appearance-"
            options={APPEARANCES.map((a) => ({ key: a.name, label: a.label }))}
            value={appearance()}
            onChange={chooseAppearance}
          />
        </Section>
        <Section
          title="配色"
          hint="每套配色都有浅色和深色两版，预览显示当前外观下的样子"
        >
          <View class="flex-row flex-wrap gap-3">
            <Each of={PALETTES} key={(p) => p.name}>
              {(p) => <PaletteCard p={p} />}
            </Each>
          </View>
        </Section>
        <If when={hiddenRepos().size > 0}>
          <Section
            title="侧边栏移除的项目"
            hint="只是不在侧边栏显示，Slack、Meegle 照常会用；有新任务落在里面会自动回来"
          >
            <View testID="hidden-repos" class="w-80 gap-1">
              <Each of={[...hiddenRepos().keys()]} key={(r) => r}>
                {(r) => (
                  <View class="flex-row items-center gap-2 rounded-md border border-border px-3 py-1.5">
                    <Text class="flex-1 text-sm text-foreground line-clamp-1">{r()}</Text>
                    <Button
                      testID={`unhide-repo-${r()}`}
                      onPress={() => unhideRepo(r())}
                      class="rounded px-2 py-0.5 hover:bg-muted"
                    >
                      <Text class="text-xs text-primary">放回侧边栏</Text>
                    </Button>
                  </View>
                )}
              </Each>
            </View>
          </Section>
        </If>
      </View>
    </Scroll>
    </View>
  );
}
