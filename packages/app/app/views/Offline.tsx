import { Text, View } from 'nsh'
import { Button, TitleBar } from 'nsh/base'
import { retry } from '../boot'
import { connection } from '../store'
import { TOOLBAR_HEIGHT } from './Chrome'

const COPY = {
  connecting: { title: '正在连接 agentd…', body: '' },
  no_token: { title: '找不到 ~/.personal-agent/token', body: '请先运行 agentd install（或 agentd run）生成 token。' },
  offline: { title: 'agentd 未运行', body: '请运行 agentd install 或 agentd run，然后重试。' },
  unauthorized: { title: 'token 无效', body: 'token 与 agentd 不一致，请重启客户端。' },
} as const

export function Offline() {
  const copy = () => COPY[connection() as keyof typeof COPY] ?? COPY.offline
  return (
    <View class="absolute inset-0 items-center justify-center bg-background/90 gap-3 p-8">
      <TitleBar class="absolute inset-x-0 top-0" style={{ height: TOOLBAR_HEIGHT }} />
      <Text class="text-base font-semibold text-foreground">{copy().title}</Text>
      <If when={copy().body}>{(b) => <Text class="text-sm text-muted-foreground">{b()}</Text>}</If>
      <If when={connection() !== 'connecting'}>
        <Button testID="retry" onPress={retry} class="rounded-md bg-control px-4 py-2 active:opacity-70">
          <Text class="text-sm text-foreground">重试</Text>
        </Button>
      </If>
    </View>
  )
}
