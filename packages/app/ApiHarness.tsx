// api.test.tsx 的入口：按下按钮调用一次接口，把结果写成文本。
import { Text, View, mount, signal } from 'nsh'
import { Button } from 'nsh/base'
import { ApiError, createApi } from './app/net/api'

function Harness() {
  const out = signal('ready')
  const api = createApi({ baseUrl: 'http://127.0.0.1:47615', token: 'tkn' })
  const run = () =>
    api
      .state()
      .then((s) => out.set(`ok:${s.paused}`))
      .catch((e: unknown) => out.set(e instanceof ApiError ? `err:${e.kind}` : 'err:other'))
  return (
    <View class="flex-1 p-4">
      <Button testID="run" onPress={run}>
        <Text>run</Text>
      </Button>
      <Text>{out()}</Text>
    </View>
  )
}
mount(Harness)
