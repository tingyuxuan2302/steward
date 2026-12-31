import { Text, View, effect, openUrl, signal } from 'nsh'
import { Button, Input } from 'nsh/base'
import { ASK_OPTION, HOLD_OPTION, type Decision, type OpenQuestion } from '../../../protocol/src/index'
import { createAttachments, withAttachments } from '../attachments'
import { getApi } from '../boot'
import { ActionButton } from './ActionButton'
import { formatRemind, guessRemindAt } from '../format'
import { go } from '../nav'
import { AttachmentList, DropZone } from './AttachmentBar'
import { MarkdownBlock } from './MarkdownBlock'
import { LinkText } from './LinkText'
import type { MrUrl } from '../links'
import { decisionDrafts, decisionSubmits, dropDecision, setDecisionSubmit, taskMrUrl, upsertTodo } from '../store'
import { RemindPicker } from './RemindPicker'
import { WorktreePicker, createWorktreeChoice, newChoice, refreshWorktrees } from './WorktreePicker'

/** 阻塞项的回答拼成给它的指示：选了「先什么都不做」就只交代你的指示，否则让它按回答去解决、拿到接口后重新提案 */
export function blockerInstruction(qs: OpenQuestion[], answers: string[], hold: string): string {
  const picked = qs.map((q, i) => ({ q, a: answers[i]?.trim() ?? '' })).filter((x) => x.q.blocking)
  if (picked.some((x) => x.a === HOLD_OPTION)) return `先什么都不要做：不改文件、不去要文档、不重新提案。按我的指示来：${hold.trim()}`
  return [
    '开发前的阻塞，我是这样定的：',
    ...picked.map((x) => `- ${x.q.question}\n  我的决定：${x.a}`),
    '照这个去解决；拿到具体接口（接口文档、接口名或模板 ID）并读完后，重新 propose_dev：plan 按真实接口补全，再把要我拍板的问题放进 openQuestions。还拿不到就再用 blockers 告诉我卡在哪。',
  ].join('\n')
}

/**
 * 开发卡片上「作为指示让它继续」：方案正文后面附上卡片问题的回答。
 * 以前只发正文，问题框里填的（比如「问下小九」）被悄悄丢掉，它只看到原样的方案，就当你认可、替你按推荐项定了
 */
export function instructWithAnswers(plan: string, qs: OpenQuestion[], answers: string[]): string {
  if (!qs.length) return plan
  return [
    plan.trim(),
    '',
    '卡片上的问题，我的回答（没回答的别替我按推荐定，原样留在 openQuestions 里再问我）：',
    ...qs.map((q, i) => `- ${q.question}\n  我的回答：${answers[i]?.trim() || '（还没回答）'}`),
  ].join('\n')
}

/** 有问题选了「先问 XX」：先别开工，去来源会话里问清楚，等对方回了再把答案并进方案重提 */
export function askInstruction(plan: string, qs: OpenQuestion[], answers: string[], who: string): string {
  const all = qs.map((q, i) => ({ q, a: answers[i]?.trim() ?? '' }))
  const ask = all.filter((x) => x.a === ASK_OPTION)
  const decided = all.filter((x) => x.a && x.a !== ASK_OPTION)
  const open = all.filter((x) => !x.a)
  return [
    `先别开工，也先别重新提案。卡片上这些问题我要先问${who}：`,
    ...ask.map((x) => `- ${x.q.question}${x.q.options.length ? `（候选：${x.q.options.join(' / ')}）` : ''}`),
    `用 reply_slack 在来源会话里问${who}，一条消息把这些问题问清楚，口语化、带上候选项方便对方直接挑；发完调用 wait_for_reply 等回复，然后结束本轮。`,
    `${who}回了以后，把答案并进方案重新 propose_dev，问过的问题不要再列。`,
    ...(decided.length ? ['', '其余问题我已经定了：', ...decided.map((x) => `- ${x.q.question}\n  我的决定：${x.a}`)] : []),
    ...(open.length ? ['', '这些我还没回答，别替我按推荐定，重新提案时原样留在 openQuestions：', ...open.map((x) => `- ${x.q.question}`)] : []),
    '',
    `当前方案（供参考）：\n${plan.trim()}`,
  ].join('\n')
}

/** 背景超过约 6 行（按字数或换行粗估）才给展开按钮 */
function isLongContext(c: string): boolean {
  return c.length > 240 || c.split('\n').length > 6
}

/** 一条待你决定：背景、原消息、它的建议，三种答法。今日页里点开就地作答。 */
/** embedded：嵌在任务对话里，不再给「任务详情」跳转，左边不留展开箭头的缩进 */
export function DecisionCard(props: { d: () => Decision; embedded?: boolean; mrUrl?: MrUrl }) {
  const id = props.d().id
  const saved = decisionDrafts.get(id)
  const draft = signal(saved?.text ?? props.d().suggestion ?? '')
  // 附件：拖到卡片上或在输入框里粘贴，路径跟着指示 / 方案一起交给它
  const files = createAttachments()
  const hasFiles = () => files.items().length > 0
  // 背景默认收到 6 行，长了给「展开全文」
  const ctxOpen = signal(false)
  // 开发提案：默认是 agent 提议的 worktree（已有的，或要新开的分支），可以换
  const proposed = props.d().workspace
  const where = createWorktreeChoice(
    proposed ? (proposed.exists ? { choice: proposed.path } : { choice: newChoice(proposed.repoPath), branch: proposed.branch ?? '' }) : {},
  )
  /** 你换了位置才告诉 agentd；没换就按提案走（新开的分支也由提案里那条建） */
  const override = () => {
    const req = where.request()
    if (!proposed || !req) return null
    if ('path' in req) return proposed.exists && req.path === proposed.path ? null : req
    return !proposed.exists && req.repo === proposed.repoPath && req.branch === (proposed.branch ?? '') ? null : req
  }
  // 开发提案附带的问题：确认开发前逐条回答（老版本 agentd 没有这个字段）
  const questions = () => props.d().openQuestions ?? []
  const openAnswers = signal<string[]>(saved?.answers ?? questions().map(() => ''))
  const setOpenAnswer = (i: number, v: string) => openAnswers.set(openAnswers().map((a, j) => (j === i ? v : a)))
  const unanswered = () => questions().filter((_, i) => !openAnswers()[i]?.trim()).length
  // 「先问 XX」：只有来源是 Slack 会话才能让它去问（reply_slack 只能回来源会话）
  const who = () => props.d().from ?? '对方'
  const canAsk = () => props.d().replyTarget !== null
  const asking = () => questions().some((q, i) => !q.blocking && openAnswers()[i] === ASK_OPTION)
  // 开发被卡住（没接口文档、文档打不开等）：只答阻塞项，答完让它去解决；要你拍板的问题等它拿到接口再列
  const blocked = () => questions().some((q) => q.blocking)
  const holding = () => questions().some((q, i) => q.blocking && openAnswers()[i] === HOLD_OPTION)
  const holdText = signal(saved?.hold ?? '')
  effect(() => void decisionDrafts.set(id, { text: draft(), answers: openAnswers(), hold: holdText() }))
  const blockersReady = () =>
    questions().every((q, i) => !q.blocking || !!openAnswers()[i]?.trim()) && (!holding() || !!holdText().trim())
  const submit = () => decisionSubmits().get(id)
  const submitting = () => submit()?.action ?? null
  // 加定时待办只跟这张卡片自己有关，留在本地
  const reminding = signal(false)
  const remindError = signal<string | null>(null)
  const busy = () => reminding() || submitting() !== null
  const error = () => remindError() ?? submit()?.error ?? null
  const answer = async (action: 'send' | 'instruct' | 'dismiss' | 'develop', text = draft().trim()) => {
    if (busy()) return
    // 忽略不带内容；发到 Slack 的回复不能带本机路径（有附件时按钮已禁用）
    if (action === 'instruct' || action === 'develop') text = withAttachments(text, files.items())
    const moved = action === 'develop' ? override() : null
    remindError.set(null)
    setDecisionSubmit(id, { action, creating: action === 'develop' && (moved ? !('path' in moved) : !proposed?.exists) })
    try {
      await getApi().answerDecision(
        id,
        action,
        action === 'dismiss' ? null : text,
        moved,
        action === 'develop' && questions().length ? openAnswers().map((a) => a.trim()) : undefined,
      )
      dropDecision(id, action === 'instruct' || action === 'develop' ? { action, text } : undefined)
      setDecisionSubmit(id, null)
      if (action === 'develop') void refreshWorktrees()
    } catch (e) {
      setDecisionSubmit(id, { action: null, error: e instanceof Error ? e.message : String(e) })
    }
  }
  // 定时待办：这件事要到某个时间再办（比如约好下周一发布），记成待办、到点提醒；上下文里写了时间就先填上
  const remindOpen = signal(false)
  const remindTitle = signal(props.d().question)
  const remindAt = signal<string | null>(
    // 开发提案的 suggestion 是整篇方案，里面的日期多是排期，不拿来猜
    guessRemindAt([props.d().question, proposed ? null : props.d().suggestion, props.d().context], new Date(props.d().createdAt)),
  )
  const remindDone = signal<string | null>(null)
  const addRemind = async () => {
    const at = remindAt()
    if (busy() || !at || !remindTitle().trim()) return
    reminding.set(true)
    remindError.set(null)
    try {
      const t = await getApi().createTodo({
        title: remindTitle().trim(),
        detail: props.d().context || null,
        decisionId: id,
        remindAt: new Date(at).toISOString(),
      })
      upsertTodo(t)
      remindDone.set(t.remindAt ?? null)
      remindOpen.set(false)
    } catch (e) {
      remindError.set(e instanceof Error ? e.message : String(e))
    } finally {
      reminding.set(false)
    }
  }
  const ws = () => props.d().workspace
  const canSend = () => (props.d().replyTarget !== null || !!props.d().commentTarget) && !ws()
  return (
    <DropZone a={files} class={`gap-3 rounded-md px-4 pb-4 ${props.embedded ? '' : 'pl-10'}`}>
      <If when={ws()}>
        {(w) => (
          <View testID={`decision-workspace-${id}`} class="gap-1.5 rounded-md bg-muted px-3 py-2">
            <WorktreePicker c={where} testID={`decision-worktree-${id}`} branchTestID={`decision-branch-${id}`} allowNone={false} disabled={busy()} label="在哪开发" />
            <Text class="text-xs text-muted-foreground">
              {override() ? '你换了位置，确认后在你选的这里开发' : w().exists ? `它提议在已有 worktree 开发：${w().path}` : `它提议新开 worktree：${w().path}`}
            </Text>
          </View>
        )}
      </If>
      <If when={props.d().context}>
        {(c) => (
          <View class="gap-1">
            <LinkText testID={`decision-context-${id}`} class={`text-sm text-muted-foreground ${ctxOpen() ? '' : 'line-clamp-6'}`} text={c} mrUrl={props.mrUrl ?? taskMrUrl(props.d().taskId)} />
            <If when={isLongContext(c())}>
              <Button onPress={() => ctxOpen.set(!ctxOpen())} class="self-start active:opacity-60" testID={`decision-context-toggle-${id}`}>
                <Text class="text-xs text-primary">{ctxOpen() ? '收起' : '展开全文'}</Text>
              </Button>
            </If>
          </View>
        )}
      </If>
      <View class="flex-row gap-4">
        <If when={props.d().replyTarget?.permalink ?? props.d().commentTarget?.url}>
          {(link) => (
            <Button onPress={() => void openUrl(link())} class="active:opacity-60">
              <Text class="text-xs text-primary">原消息</Text>
            </Button>
          )}
        </If>
        <If when={!props.embedded}>
          <Button onPress={() => go({ name: 'task', id: props.d().taskId })} class="active:opacity-60">
            <Text class="text-xs text-primary">任务详情</Text>
          </Button>
        </If>
      </View>
      <MarkdownBlock
        text={draft}
        testID={`decision-preview-${id}`}
        class="rounded-md border border-border px-3 py-2"
        edit={{
          onChange: (v) => draft.set(v),
          onPaste: (e) => void files.paste(e),
          inputTestID: `decision-text-${id}`,
          placeholder: ws() ? '开发方案，可以改过再确认' : canSend() ? '要发出的回复，或给它的指示' : '给它的指示',
        }}
      />
      <AttachmentList a={files} testID={`decision-files-${id}`} />
      <If when={canSend() && hasFiles()}>
        <Text testID={`decision-files-hint-${id}`} class="text-xs text-muted-foreground">
          附件只能交给它看，不能随回复一起发出去；要直接发回复，先移除附件
        </Text>
      </If>
      <If when={ws() && questions().length > 0}>
        <View testID={`decision-open-${id}`} class="gap-2 rounded-md border border-border px-3 py-2">
          <Text class={`text-xs ${blocked() ? 'text-destructive' : 'text-muted-foreground'}`}>
            {blocked() ? '开发前卡住了，先定怎么解决；要你拍板的问题等它拿到接口后再列' : '它还要你一并定下这些，确认开发前逐条回答，答案会交给开发任务'}
          </Text>
          <Each of={questions()} key="index">
            {(q, idx) => (
              <If when={!blocked() || q().blocking}>
              <View class="gap-1.5">
                <Text class="text-sm text-foreground">{`${idx() + 1}. ${q().question}`}</Text>
                <If when={q().options.length > 0 || (canAsk() && !q().blocking)}>
                  <View class="flex-row flex-wrap gap-2">
                    <Each of={q().options} key="index">
                      {(opt, oi) => (
                        <Button
                          testID={`decision-open-${id}-${idx()}-opt-${oi()}`}
                          disabled={busy()}
                          onPress={() => setOpenAnswer(idx(), opt())}
                          class={`rounded-md px-2.5 py-1 active:opacity-70 ${openAnswers()[idx()] === opt() ? 'bg-primary' : 'bg-control'}`}
                        >
                          <Text class={`text-xs ${openAnswers()[idx()] === opt() ? 'text-primary-foreground' : 'text-foreground'}`}>{opt()}</Text>
                        </Button>
                      )}
                    </Each>
                    <If when={canAsk() && !q().blocking}>
                      <Button
                        testID={`decision-open-${id}-${idx()}-ask`}
                        disabled={busy()}
                        onPress={() => setOpenAnswer(idx(), openAnswers()[idx()] === ASK_OPTION ? '' : ASK_OPTION)}
                        class={`rounded-md px-2.5 py-1 active:opacity-70 ${openAnswers()[idx()] === ASK_OPTION ? 'bg-primary' : 'bg-control'}`}
                      >
                        <Text class={`text-xs ${openAnswers()[idx()] === ASK_OPTION ? 'text-primary-foreground' : 'text-muted-foreground'}`}>{`拿不准，先问${who()}`}</Text>
                      </Button>
                    </If>
                  </View>
                </If>
                <If when={!(q().blocking && openAnswers()[idx()] === HOLD_OPTION) && openAnswers()[idx()] !== ASK_OPTION}>
                <Input
                  testID={`decision-open-${id}-${idx()}`}
                  value={openAnswers()[idx()] ?? ''}
                  onChange={({ value }) => setOpenAnswer(idx(), value)}
                  placeholder={q().options.length ? '选一个再改，或直接自己写' : '写一句你的决定'}
                  class="rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground"
                />
                </If>
                <If when={q().blocking && openAnswers()[idx()] === HOLD_OPTION}>
                  <Input
                    testID={`decision-hold-${id}`}
                    value={holdText()}
                    onChange={({ value }) => holdText.set(value)}
                    placeholder="你想让它先做什么"
                    class="rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground"
                  />
                </If>
              </View>
              </If>
            )}
          </Each>
        </View>
      </If>
      <If when={remindOpen()}>
        <View testID={`decision-remind-${id}`} class="gap-2 rounded-md border border-border px-3 py-2">
          <Text class="text-xs text-muted-foreground">
            {remindAt() ? '记成待办，到点弹通知提醒你；时间是从上下文里认出来的，可以改' : '记成待办，到点弹通知提醒你；选个时间'}
          </Text>
          <View class="flex-row items-center gap-2">
            <Input
              testID={`decision-remind-title-${id}`}
              value={remindTitle()}
              onChange={({ value }) => remindTitle.set(value)}
              placeholder="待办内容"
              class="flex-1 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            />
            <RemindPicker value={remindAt()} onChange={(v) => remindAt.set(v)} testID={`decision-remind-at-${id}`} disabled={busy()} />
            <ActionButton
              testID={`decision-remind-add-${id}`}
              disabled={busy() || !remindAt() || !remindTitle().trim()}
              onPress={() => addRemind()}
              class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40"
            >
              <Text class="text-sm text-primary-foreground">加入待办</Text>
            </ActionButton>
          </View>
        </View>
      </If>
      <If when={remindDone()}>
        {(at) => <Text testID={`decision-remind-done-${id}`} class="text-xs text-muted-foreground">{`已加待办，${formatRemind(at()).text} 提醒你`}</Text>}
      </If>
      <If when={error()}>{(e) => <Text class="text-xs text-destructive">{e()}</Text>}</If>
      <If when={ws() && !blocked() && asking()}>
        <Text testID={`decision-ask-hint-${id}`} class="text-xs text-muted-foreground">
          {`它会在原会话里问${who()}，任务转到「在等别人回复」；${who()}回了它再按答案重新提方案，不会先开工`}
        </Text>
      </If>
      <If when={ws() && !blocked() && !asking() && unanswered() > 0}>
        <Text testID={`decision-unanswered-hint-${id}`} class="text-xs text-muted-foreground">
          {canAsk()
            ? `答案要填在上面每个问题下面，写进方案正文不算；拿不准要问${who()}就点「先问${who()}」。「作为指示让它继续」不会开工，只是让它按你的话改方案重新提`
            : '答案要填在上面每个问题下面，写进方案正文不算；「作为指示让它继续」不会开工，只是让它按你的话改方案重新提'}
        </Text>
      </If>
      <View class="flex-row gap-2">
        <If when={ws() && blocked()}>
          <ActionButton
            testID={`decision-unblock-${id}`}
            loading={submitting() === 'instruct'}
            disabled={busy() || files.busy() || !blockersReady()}
            onPress={() => answer('instruct', blockerInstruction(questions(), openAnswers(), holdText()))}
            class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40"
          >
            <Text class="text-sm text-primary-foreground">{holding() ? '先不动，按我的指示来' : '按这个去解决阻塞'}</Text>
          </ActionButton>
        </If>
        <If when={ws() && !blocked() && asking()}>
          <ActionButton
            testID={`decision-ask-${id}`}
            loading={submitting() === 'instruct'}
            disabled={busy() || files.busy()}
            onPress={() => answer('instruct', askInstruction(draft(), questions(), openAnswers(), who()))}
            class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40"
          >
            <Text class="text-sm text-primary-foreground">{`去问${who()}，回了再提方案`}</Text>
          </ActionButton>
        </If>
        <If when={ws() && !blocked() && !asking()}>
          <ActionButton
            testID={`decision-develop-${id}`}
            loading={submitting() === 'develop'}
            disabled={busy() || files.busy() || !draft().trim() || !where.ready() || unanswered() > 0}
            onPress={() => answer('develop')}
            class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40"
          >
            <Text class="text-sm text-primary-foreground">{unanswered() > 0 ? `还有 ${unanswered()} 个问题没回答` : submitting() !== 'develop' ? '确认在这里开发' : submit()?.creating ? '正在新开 worktree…' : '正在开工…'}</Text>
          </ActionButton>
        </If>
        <If when={!(ws() && (blocked() || asking()))}>
          <ActionButton
            testID={`decision-instruct-${id}`}
            loading={submitting() === 'instruct'}
            disabled={busy() || files.busy() || (!draft().trim() && !hasFiles())}
            onPress={() => answer('instruct', ws() ? instructWithAnswers(draft(), questions(), openAnswers()) : draft().trim())}
            class={ws()
              ? 'rounded-md bg-control px-3 py-1.5 active:opacity-70 disabled:opacity-40'
              : 'rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40'}
          >
            <Text class={`text-sm ${ws() ? 'text-foreground' : 'text-primary-foreground'}`}>作为指示让它继续</Text>
          </ActionButton>
        </If>
        <If when={canSend()}>
          <ActionButton
            testID={`decision-send-${id}`}
            loading={submitting() === 'send'}
            disabled={busy() || files.busy() || hasFiles() || !draft().trim()}
            onPress={() => answer('send')}
            class="rounded-md bg-control px-3 py-1.5 active:opacity-70 disabled:opacity-40"
          >
            <Text class="text-sm text-foreground">{props.d().commentTarget ? '发到 Meegle 评论区' : '发送这段回复'}</Text>
          </ActionButton>
        </If>
        <Button
          testID={`decision-remind-toggle-${id}`}
          disabled={busy()}
          onPress={() => remindOpen.set(!remindOpen())}
          class={`rounded-md px-3 py-1.5 active:opacity-70 disabled:opacity-40 ${remindOpen() ? 'bg-primary/15' : 'bg-control'}`}
        >
          <Text class="text-sm text-foreground">{remindDone() ? '再加一条定时待办' : '定时待办'}</Text>
        </Button>
        <ActionButton
          testID={`decision-dismiss-${id}`}
          loading={submitting() === 'dismiss'}
          disabled={busy()}
          onPress={() => answer('dismiss')}
          class="rounded-md px-3 py-1.5 active:bg-muted disabled:opacity-40"
        >
          <Text class="text-sm text-muted-foreground">忽略</Text>
        </ActionButton>
      </View>
    </DropZone>
  )
}
