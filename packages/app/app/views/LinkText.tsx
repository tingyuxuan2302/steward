import { Text, openUrl } from 'nsh'
import { linkParts, type MrUrl } from '../links'

/** 原样显示的一段文字（不当 Markdown 解析），里面的网址和 MR 编号可点 */
export function LinkText(props: { text: () => string; mrUrl?: MrUrl; class?: string; testID?: string }) {
  return (
    <Text testID={props.testID} class={props.class}>
      <Each of={linkParts(props.text(), props.mrUrl)} key={(_, i) => i}>
        {(p) => (
          <If when={p().url} else={<Text>{p().text}</Text>}>
            {(url) => (
              <Text class="text-primary underline" role="link" onPress={() => void openUrl(url())}>
                {p().text}
              </Text>
            )}
          </If>
        )}
      </Each>
    </Text>
  )
}
