import { Text, View, computed, effect, keymap, openUrl, signal, untracked } from 'nsh'
import { Button, Input } from 'nsh/base'
import type { Task, TaskDetail } from '../../../protocol/src/index'
import { getApi } from '../boot'
import { ActionButton } from './ActionButton'
import { canFinish, finishThings } from '../finishThing'
import { thingOfTask, thingTitle } from './TodayView'
import { formatRemind, needsCompact, promptTitle, reopenLabel, taskMeegle, taskStatusText } from '../format'
import { backTo, go, markFreshTask, route, takeFreshTask, viewedWorktree } from '../nav'
import { LinkText } from './LinkText'
import { activity, branches, decisions, mainTaskOf, meegleItems, setStories, state, storyDoneAt, storyOf, storyTitle, taskMrUrl, tasks, terminals, trackSidebar, upsertTasks } from '../store'
import { createTranscript } from '../transcript'
import { DiffPane, GitPanel, changesOf, watchChanges } from './ChangesView'
import { ChatView } from './ChatView'
import { ShellPanes } from './ShellPanes'
import { SkillSuggestList, createSkillSuggest } from './SkillSuggest'
import { AttachmentList, DropZone } from './AttachmentBar'
import { createAttachments, withAttachments } from '../attachments'
import { createSubmitKey } from '../submitKey'
import { closeDraft, draftModelOf, draftPaths, draftTextOf, openDraft, saveDraftModel, saveDraftText } from '../drafts'
import { ModelSelect } from './ModelPicker'
import { WorktreePicker, createWorktreeChoice, refreshWorktrees } from './WorktreePicker'
import { EmptyWorktreeTabs, WorktreeTabs, rememberViewed, shellsIn, shellsOf } from './WorktreeTabs'
import { Icon } from './Icon'
import { MarkTodo } from './MarkTodo'
import { SendButton, Toolbar } from './Chrome'

/** 任务在哪干：worktree（仓库、分支、路径，可在 Finder 打开）；没指定就显示目录。可以换个 worktree 接着干 */
function WorkspaceBar(props: { t: () => Task }) {
  const error = signal<string | null>(null)
  const open = async () => {
    const w = props.t().workspace
    if (!w) return
    error.set(null)
    await getApi()
      .openWorktree(w.path, 'finder')
      .catch((e: unknown) => error.set(`打开失败：${e instanceof Error ? e.message : String(e)}`))
  }
  const where = createWorktreeChoice({ choice: props.t().workspace?.path })
  const busy = signal(false)
  const moveError = signal<string | null>(null)
  /** 选了别的 worktree 就直接换过去：在那里另起任务，原任务收尾；新开分支要等填完分支名回车 */
  const move = async () => {
    const req = where.request()
    const s = props.t().status
    if (busy() || !req || !where.ready() || where.choice() === props.t().workspace?.path) return
    if (s === 'running' || s === 'queued') {
      where.reset()
      return moveError.set('它还在跑，等这一轮停下或先取消再换')
    }
    busy.set(true)
    moveError.set(null)
    try {
      const task = await getApi().handoffTask(props.t().id, req, null)
      void refreshWorktrees()
      go({ name: 'task', id: task.id })
    } catch (e) {
      where.reset()
      moveError.set(`换不过去：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      busy.set(false)
    }
  }
  effect(() => {
    where.choice()
    untracked(() => {
      if (!where.isNew()) void move()
    })
  })
  const picker = () => <WorktreePicker c={where} testID="task-move-worktree" branchTestID="task-move-branch" allowNone={false} disabled={busy()} loading={busy()} label={null} compact onSubmit={() => void move()} />
  return (
    <View class="gap-1">
      <If
        when={props.t().workspace}
        else={
          <View class="flex-row items-center gap-2">
            <Text testID="task-cwd" class="flex-1 text-xs text-muted-foreground line-clamp-1">
              {`目录 ${props.t().cwd}（没有指定 worktree）`}
            </Text>
            {picker()}
          </View>
        }
      >
        {(w) => (
          <View testID="task-workspace" class="flex-row flex-wrap items-center gap-x-2 gap-y-1.5">
            <Text class="min-w-40 flex-1 text-xs text-muted-foreground line-clamp-1">{w().path}</Text>
            <ActionButton testID="open-finder" onPress={open} class="rounded-md bg-control px-2 py-0.5 active:opacity-70">
              <Text class="text-xs text-foreground">Finder</Text>
            </ActionButton>
            {picker()}
          </View>
        )}
      </If>
      <If when={error() ?? moveError()}>{(e) => <Text class="text-xs text-destructive">{e()}</Text>}</If>
    </View>
  )
}

/** 在同一个 worktree 里另开一条对话：发出第一句就是在这里新派一条任务 */
export function NewChat(props: { path: string; onCancel: () => void }) {
  // 已经敲的字记在模块里：切走再回来还在
  const draft = signal(draftTextOf(props.path))
  effect(() => saveDraftText(props.path, draft()))
  // 没选过就不带，由 agentd 按默认模型跑
  const model = signal<string | null>(draftModelOf(props.path))
  const pickModel = (m: string) => {
    model.set(m)
    saveDraftModel(props.path, m)
  }
  const cancel = () => {
    closeDraft(props.path)
    props.onCancel()
  }
  const sending = signal(false)
  const error = signal<string | null>(null)
  const files = createAttachments()
  // 打「/」弹出可调起的 skill：还没有任务，按 worktree 列
  const skills = createSkillSuggest({ at: () => ({ path: props.path }), draft, setDraft: (v) => draft.set(v) })
  const key = createSubmitKey()
  const canSend = () => (!!draft().trim() || files.items().length > 0) && !sending() && !files.busy()
  const submit = async () => {
    if (!canSend()) return
    sending.set(true)
    error.set(null)
    try {
      const prompt = withAttachments(draft(), files.items())
      // 这个需求已经有主对话了：这条只是附属的，不影响需求状态，也不单独进今日 TODO
      const story = storyOf({ objectKey: null, workspace: { path: props.path, branch: branches().get(props.path)?.branch ?? null } as Task['workspace'] })
      const side = !!story && !!mainTaskOf(story)
      const task = await getApi().createTask(prompt, { path: props.path }, null, key.for(JSON.stringify([prompt, model()])), side, model())
      key.reset()
      closeDraft(props.path)
      upsertTasks([task])
      trackSidebar([task])
      markFreshTask(task.id)
      go({ name: 'task', id: task.id })
    } catch (e) {
      error.set(`开不了新对话：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      sending.set(false)
    }
  }
  return (
    <View testID="new-chat" class="flex-1 gap-3 px-5 pt-4 pb-5">
      <View class="flex-1 items-center justify-center gap-1">
        <Text class="text-base font-semibold text-foreground">新对话</Text>
        <Text class="text-xs text-muted-foreground line-clamp-1">{`在 ${props.path} 里开一个新的 claude`}</Text>
      </View>
      <DropZone a={files} class="gap-2">
        <SkillSuggestList s={skills} testID="new-chat-skills" />
        <View class="flex-row items-end gap-2">
          <Input
            testID="new-chat-input"
            autoFocus
            multiline
            submitBehavior="submit"
            value={draft()}
            onChange={({ value }) => draft.set(value)}
            onSubmit={() => void submit()}
            onPaste={(e) => void files.paste(e)}
            placeholder="说说要它干什么… · 回车发送，Shift+回车换行"
            class="max-h-40 min-h-9 flex-1 rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground"
          />
          <Button testID="new-chat-cancel" onPress={cancel} class="rounded-md bg-control px-4 py-2 active:opacity-70">
            <Text class="text-sm text-foreground">取消</Text>
          </Button>
          <SendButton testID="new-chat-send" disabled={!canSend()} busy={sending()} onPress={() => submit()} />
        </View>
        <AttachmentList a={files} testID="new-chat-files" />
        <ModelSelect testID="new-chat-model" current={() => model() ?? state()?.defaultModel ?? null} onPick={pickModel} disabled={sending} />
        <If when={error()}>{(e) => <Text class="text-xs text-destructive">{e()}</Text>}</If>
      </DropZone>
    </View>
  )
}

/** 还没有对话的 worktree：主区域直接是新对话页，右边照样有 git 栏 */
export function WorktreePage(props: { path: string; onCancel: () => void }) {
  const changes = changesOf(props.path)
  const picked = signal(false)
  const viewing = () => picked() && changes.selected() !== null
  watchChanges(() => changes, viewing)
  /** 正在看的终端页签；它被关掉就回到新对话 */
  const pickedShell = signal<string | null>(null)
  const shells = computed(() => shellsIn(props.path))
  const shell = () => (viewing() ? null : (shells().find((s) => s.id === pickedShell())?.id ?? null))
  const show = (id: string | null) => {
    picked.set(false)
    pickedShell.set(id)
  }
  // 从侧边栏、搜索又点到这个 worktree：看的是新对话，不停在终端、diff 上
  effect(() => {
    const r = route()
    if (r.name === 'worktree' && r.path === props.path) untracked(() => show(null))
  })
  return (
    <View class="flex-1 flex-row">
      <View selectable class="flex-1">
        <EmptyWorktreeTabs path={props.path} drafting={!viewing() && !shell()} onDraftSelect={() => show(null)} shell={shell()} onShellSelect={show} />
        <If when={viewing()}>
          <DiffPane c={changes} onClose={changes.close} />
        </If>
        <View class={`flex-1 ${shell() ? '' : 'hidden'}`}>
          <ShellPanes sessions={shells} current={shell} />
        </View>
        <View class={`flex-1 ${viewing() || shell() ? 'hidden' : ''}`}>
          <NewChat path={props.path} onCancel={props.onCancel} />
        </View>
      </View>
      <GitPanel
        c={changes}
        viewing={viewing()}
        onOpen={(key) => {
          changes.open(key)
          picked.set(true)
        }}
      />
    </View>
  )
}

export function TaskDetailView(props: { id: string }) {
  const detail = signal<TaskDetail | null>(null)
  const error = signal<string | null>(null)
  const tr = createTranscript(() => props.id)
  const { total: logTotal, live } = tr

  const load = () =>
    getApi()
      .task(props.id)
      .then((d) => {
        detail.set(d)
        logTotal.update((n) => Math.max(n, d.transcriptTotal))
      })
      .catch((e: unknown) => error.set(e instanceof Error ? e.message : String(e)))

  // 只订阅本任务：任务本身变化，或本任务有新流水（新动作），才重新拉详情
  const current = computed(() => tasks().get(props.id))
  const lastActivity = computed(() => activity().find((a) => a.taskId === props.id)?.id ?? null)
  effect(() => {
    current()
    lastActivity()
    untracked(() => void load())
  })

  // 不在跑了就清掉残留的半截输出
  effect(() => {
    const running = tasks().get(props.id)?.status === 'running'
    untracked(() => {
      if (!running) live.set('')
    })
  })

  const task = () => tasks().get(props.id) ?? detail()?.task ?? null
  // 记住这个 worktree 上次看的是哪条，从侧边栏点回来接着看
  effect(() => {
    const p = task()?.workspace?.path
    if (!p) return
    untracked(() => {
      rememberViewed(p, props.id)
      viewedWorktree.set({ taskId: props.id, path: p })
    })
  })
  /** 刚新开的会话：对话输入框一出现就拿到焦点 */
  const fresh = takeFreshTask(props.id)
  const workspacePath = () => task()?.workspace?.path ?? null
  /** 关联的 Meegle 需求 / 缺陷（修需求上的缺陷时两个都有）：在标题下各给一个一键跳转 */
  const meegle = computed(() => {
    const t = task()
    return t ? taskMeegle(t, meegleItems(), state()?.meegleBase) : []
  })
  /** 所在的需求；需求页的标题恒是需求名，点页签切对话时不变 */
  const story = computed(() => {
    const t = task()
    return t ? storyOf(t) : null
  })
  /** 正在看的就是这个需求的主对话 */
  const isMain = () => {
    const id = story()
    return !!id && mainTaskOf(id)?.id === props.id
  }
  /** 其次用 Meegle 上的：做的是缺陷就用缺陷标题，再是需求标题 */
  const meegleTitle = () => {
    const id = story()
    if (id) return storyTitle(id)
    const ms = meegle()
    return (ms.find((m) => m.kind === 'issue' && m.title) ?? ms.find((m) => m.title))?.title ?? null
  }
  /**
   * 在这个 worktree 里另开一条对话：页签栏出一个「新对话」草稿，下面换成输入框。
   * 草稿按 worktree 记在模块里（切到别的页签再回来还在），这里只记当前看的是不是它。
   */
  const hasDraft = computed(() => {
    const p = workspacePath()
    return !!p && draftPaths().has(p)
  })
  const viewingDraft = signal(false)
  /** 正在看的终端页签：终端和对话平级，看它时下面整块就是终端；它被关掉就回到对话 */
  const pickedShell = signal<string | null>(null)
  const shells = computed(() => {
    const t = task()
    return t ? shellsOf(t) : []
  })
  /** 右侧 git 栏里点开的 diff：和对话、终端平级的一个页签，同一个 worktree 的对话共用 */
  const changes = computed(() => {
    const p = workspacePath()
    return p ? changesOf(p) : null
  })
  const pickedDiff = signal(false)
  const viewingDiff = () => pickedDiff() && !!changes()?.selected()
  watchChanges(changes, viewingDiff)
  const showDiff = () => {
    viewingDraft.set(false)
    pickedShell.set(null)
    pickedDiff.set(true)
  }
  const shell = () => (viewingDraft() || viewingDiff() ? null : (shells().find((s) => s.id === pickedShell())?.id ?? null))
  const showShell = (id: string) => {
    viewingDraft.set(false)
    pickedDiff.set(false)
    pickedShell.set(id)
  }
  const showTask = () => {
    viewingDraft.set(false)
    pickedDiff.set(false)
    pickedShell.set(null)
  }
  // 从侧边栏、搜索又点到这条任务：看的是对话，不停在终端、diff 上
  effect(() => {
    const r = route()
    if (r.name === 'task' && r.id === props.id)
      untracked(() => {
        pickedShell.set(null)
        pickedDiff.set(false)
      })
  })
  const showDraft = () => {
    pickedDiff.set(false)
    viewingDraft.set(true)
  }
  const drafting = () => viewingDraft() && hasDraft()
  const startDraft = () => {
    const p = workspacePath()
    if (!p) return
    openDraft(p)
    showDraft()
  }
  const endDraft = () => {
    const p = workspacePath()
    if (p) closeDraft(p)
    viewingDraft.set(false)
  }
  /** ⌘T 开新对话（像终端开新页签；已有草稿就切过去）；没有 worktree 的任务开不了，就不占这个键 */
  effect(() => {
    if (!workspacePath()) return
    return keymap.bind('mod+t', startDraft, { when: 'always' })
  })
  /** 主区域被草稿、终端、diff 占着：对话藏起来，不重建 */
  const covered = () => drafting() || !!shell() || viewingDiff()
  const alive = () => (terminals().get(props.id) ?? detail()?.terminal ?? null)?.alive === true
  const running = () => task()?.status === 'running'
  const cancelError = signal<string | null>(null)
  const retryable = () => task()?.status === 'failed' || task()?.status === 'cancelled'
  const retrying = signal(false)
  const retry = async () => {
    if (retrying()) return
    retrying.set(true)
    cancelError.set(null)
    await getApi()
      .retryTask(props.id)
      .then((t) => upsertTasks([t]))
      .catch((e: unknown) => cancelError.set(`重新运行失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => retrying.set(false))
  }
  /** 这个对话所属的那件事都停下了：在这里也能「确认完成」；附属对话不代表整件事，不放 */
  const thing = () => {
    const t = task()
    if (!t || t.side) return null
    const x = thingOfTask(t.id, story())
    return x && canFinish(x) ? x : null
  }
  /** 找不到所属的事时的退路（待办以后才截止等），它留了事给你跟进：你确认都处理完了才记为「已完成」（顺带勾掉它记下的待办） */
  const finishable = () => task()?.status === 'waiting_you' && !thing()
  const finishing = signal(false)
  const finish = async () => {
    if (finishing()) return
    finishing.set(true)
    cancelError.set(null)
    await getApi()
      .finishWaiting(props.id)
      .then((t) => upsertTasks([t]))
      .catch((e: unknown) => cancelError.set(`标记完成失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => finishing.set(false))
  }

  /** 你确认过整个需求完成：能撤回；又有新活会自动恢复成没完成 */
  const storyDone = () => (story() ? storyDoneAt(story()!) : null)
  const reopeningStory = signal(false)
  const reopenStory = async () => {
    const id = story()
    if (!id || reopeningStory()) return
    reopeningStory.set(true)
    cancelError.set(null)
    await getApi()
      .reopenStory(id)
      .then((r) => setStories(r.stories))
      .catch((e: unknown) => cancelError.set(`撤回失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => reopeningStory.set(false))
  }
  /** 主对话跑完一轮不等于需求做完：别写「已完成」 */
  const statusText = (t: Task) => (isMain() && t.status === 'done' ? '这一轮做完了' : taskStatusText(t))

  /** 已完成的：撤回到你记为完成之前的状态（没记过的回到「待你处理」） */
  const reopenable = () => {
    const t = task()
    if (t?.status !== 'done' || !t.reviewedAt || storyDone()) return false
    // 需求按整件事确认、撤回；单条对话只有能退回「等待回复」「待你跟进」的才给
    return !story() || t.undoStatus === 'waiting_reply' || t.undoStatus === 'waiting_you'
  }
  const reopening = signal(false)
  const reopen = async () => {
    if (reopening()) return
    reopening.set(true)
    cancelError.set(null)
    await getApi()
      .reopenTask(props.id)
      .then((t) => upsertTasks([t]))
      .catch((e: unknown) => cancelError.set(`撤回失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => reopening.set(false))
  }

  /** 确认整件事完成 */
  const reviewing = signal(false)
  const markingTodo = signal(false)
  /** 刚标记好的提示；定了提醒的到点才进今日页，写明什么时候 */
  const todoMarked = signal<string | null>(null)
  const toggleMarkTodo = () => {
    todoMarked.set(null)
    markingTodo.set(!markingTodo())
  }
  const review = async () => {
    const x = thing()
    if (reviewing() || !x) return
    reviewing.set(true)
    cancelError.set(null)
    await finishThings([x], thingTitle(x))
      .catch((e: unknown) => cancelError.set(`标记失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => reviewing.set(false))
  }

  return (
    <View class="flex-1 flex-row">
      <View selectable class="flex-1">
        <If when={task()}>{(t) => <WorktreeTabs task={t} hasDraft={hasDraft()} drafting={drafting()} onNew={startDraft} onDraftSelect={showDraft} onTaskSelect={showTask} shell={shell()} onShellSelect={showShell} onDraftClose={endDraft} diff={changes()?.current()?.f.file ?? null} viewingDiff={viewingDiff()} onDiffSelect={showDiff} onDiffClose={() => changes()?.close()} />}</If>
        {/* 任务还没拉到：先占住工具栏，窗口顶上照样能拖 */}
        <If when={!task()}>
          <Toolbar />
        </If>
        <If when={drafting() ? workspacePath() : null}>
          {(p) => <NewChat path={p()} onCancel={() => viewingDraft.set(false)} />}
        </If>
        <If when={viewingDiff() ? changes() : null}>
          {(c) => <DiffPane c={c()} />}
        </If>
        <View class={`flex-1 ${shell() ? '' : 'hidden'}`}>
          <ShellPanes sessions={shells} current={shell} />
        </View>
        <View class={`gap-2 border-b border-border px-5 pt-4 pb-3 ${covered() ? 'hidden' : ''}`}>
          <Button testID="task-back" onPress={() => go(backTo())} class="-ml-1 flex-row items-center gap-0.5 self-start active:opacity-60">
            <Icon name="chevron-left" size={15} color="primary" strokeWidth={2.25} />
            <Text class="text-sm text-primary">{backTo().name === 'today' ? '返回今日' : '返回回溯'}</Text>
          </Button>
          <If when={error()}>{(e) => <Text class="text-sm text-destructive">加载失败：{e()}</Text>}</If>
          <If when={task()} else={<Text class="text-sm text-muted-foreground">加载中…</Text>}>
            {(t) => (
              <View class="gap-2">
                <LinkText testID="task-title" class="text-lg font-semibold text-foreground line-clamp-2" text={() => meegleTitle() ?? promptTitle(t().prompt)} mrUrl={taskMrUrl(props.id)} />
                <View class="flex-row flex-wrap items-center gap-x-3 gap-y-1.5">
                  <Each of={meegle()} key={(m) => m.id}>
                    {(m) => (
                      <Button testID={`task-meegle-${m().kind}`} onPress={() => void openUrl(m().url)} class="flex-row items-center gap-1 rounded-md bg-control px-2 py-0.5 active:opacity-70">
                        <Text class="text-xs text-primary">{`Meegle ${m().kind === 'issue' ? '缺陷' : '需求'} ${m().id}`}</Text>
                        <Icon name="arrow-up-right" size={11} color="primary" />
                      </Button>
                    )}
                  </Each>
                  <If when={storyDone()}>
                    <View class="flex-row items-center gap-2">
                      <Text testID="story-done" class="text-xs text-success-text">需求已完成</Text>
                      <ActionButton testID="story-reopen" disabled={reopeningStory()} onPress={reopenStory} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                        <Text class="text-xs text-foreground">撤回</Text>
                      </ActionButton>
                    </View>
                  </If>
                  <If when={finishable()}>
                    <ActionButton testID={`finish-${t().id}`} disabled={finishing()} onPress={finish} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                      <Text class="text-xs text-foreground">标记完成</Text>
                    </ActionButton>
                  </If>
                  <If when={!!thing()}>
                    <ActionButton testID={`review-${t().id}`} disabled={reviewing()} onPress={review} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                      <Text class="text-xs text-foreground">确认完成</Text>
                    </ActionButton>
                  </If>
                  <If when={reopenable()}>
                    <ActionButton testID={`reopen-${t().id}`} disabled={reopening()} onPress={reopen} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                      <Text class="text-xs text-foreground">{reopenLabel(t())}</Text>
                    </ActionButton>
                  </If>
                  <If when={retryable()}>
                    <ActionButton testID={`retry-${t().id}`} disabled={retrying()} onPress={retry} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                      <Text class="text-xs text-foreground">重新运行</Text>
                    </ActionButton>
                  </If>
                  <Button testID="mark-todo" onPress={toggleMarkTodo} class={`rounded-md px-2 py-0.5 active:opacity-70 ${markingTodo() ? 'bg-primary/15' : 'bg-control'}`}>
                    <Text class="text-xs text-foreground">标记待办</Text>
                  </Button>
                  <If when={todoMarked()}>
                    {(text) => <Text testID="mark-todo-done" class="text-xs text-success-text">{text()}</Text>}
                  </If>
                </View>
                <If when={markingTodo()}>
                  <MarkTodo
                    taskId={props.id}
                    title={meegleTitle() ?? promptTitle(t().prompt)}
                    onCancel={() => markingTodo.set(false)}
                    onDone={(at) => {
                      markingTodo.set(false)
                      todoMarked.set(at ? `已加待办，${formatRemind(at).text} 提醒你` : '已加入今日待办')
                    }}
                  />
                </If>
                <If when={cancelError()}>{(e) => <Text class="text-xs text-destructive">{e()}</Text>}</If>
                <WorkspaceBar t={t} />
              </View>
            )}
          </If>
        </View>
        {/* 对话一直挂着，切走只是藏起来：回来是原样，不重建不重拉 */}
        <View class={`flex-1 px-5 pt-3 pb-3 ${covered() ? 'hidden' : ''}`}>
          <ChatView task={task} statusText={statusText} taskId={props.id} tr={tr} running={running} undelivered={() => (running() || task()?.status === 'queued' || task()?.status === 'failed' || task()?.status === 'cancelled' ? (task()?.resumePrompt ?? null) : null)} compacting={() => task()?.status === 'queued' && (task()?.queuedFor ? task()?.queuedFor === 'compacting' : needsCompact(task()?.model, task()?.contextTokens))} alive={alive} pending={() => task()?.pendingConfirm ?? null} dialog={() => task()?.terminalDialog ?? null} background={() => task()?.waitingBackground ?? null} awaiting={() => decisions().some((d) => d.taskId === props.id)} visible={() => !covered()} autoFocus={fresh} />
        </View>
      </View>
      <Each of={changes() ? [changes()!] : []} key={(c) => c.path}>
        {(c) => (
          <GitPanel
            c={c()}
            viewing={viewingDiff()}
            onOpen={(key) => {
              c().open(key)
              showDiff()
            }}
          />
        )}
      </Each>
    </View>
  )
}
