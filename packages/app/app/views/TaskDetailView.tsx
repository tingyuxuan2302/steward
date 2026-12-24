import { Text, View, computed, effect, keymap, openUrl, signal, untracked } from 'nsh'
import { Button, Dialog, Input } from 'nsh/base'
import type { Task, TaskDetail } from '../../../protocol/src/index'
import { getApi } from '../boot'
import { awaitingReview, needsCompact, promptTitle, reopenLabel, taskMeegle, taskStatusText } from '../format'
import { backTo, go, markFreshTask, route, takeFreshTask } from '../nav'
import { activity, branches, decisions, mainTaskOf, meegleItems, setStories, state, storyDoneAt, storyOf, storyTasks, storyTitle, tasks, terminals, trackSidebar, upsertTasks } from '../store'
import { createTranscript } from '../transcript'
import { DiffPane, GitPanel, GitPanelToggle, changesOf, watchChanges } from './ChangesView'
import { ChatView } from './ChatView'
import { ShellPanes } from './ShellPanes'
import { TerminalBar, TerminalPane } from './TerminalPane'
import { AttachmentList, DropZone } from './AttachmentBar'
import { createAttachments, withAttachments } from '../attachments'
import { createSubmitKey } from '../submitKey'
import { closeDraft, draftPaths, draftTextOf, openDraft, saveDraftText } from '../drafts'
import { WorktreePicker, createWorktreeChoice, refreshWorktrees } from './WorktreePicker'
import { WorktreeTabs, rememberViewed, shellsOf } from './WorktreeTabs'
import { Icon } from './Icon'
import { SendButton, Toolbar } from './Chrome'

/** 任务在哪干：worktree（仓库、分支、路径，可在 Finder 打开）；没指定就显示目录。可以换个 worktree 接着干 */
function WorkspaceBar(props: { t: () => Task }) {
  const error = signal<string | null>(null)
  const open = () => {
    const w = props.t().workspace
    if (!w) return
    error.set(null)
    getApi()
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
  const picker = () => <WorktreePicker c={where} testID="task-move-worktree" branchTestID="task-move-branch" allowNone={false} disabled={busy()} label={null} compact onSubmit={() => void move()} />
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
            <Button testID="open-finder" onPress={open} class="rounded-md bg-control px-2 py-0.5 active:opacity-70">
              <Text class="text-xs text-foreground">Finder</Text>
            </Button>
            {picker()}
          </View>
        )}
      </If>
      <If when={error() ?? moveError()}>{(e) => <Text class="text-xs text-destructive">{e()}</Text>}</If>
    </View>
  )
}

/** 对话页拉出来的终端抽屉：从底部滑出 claude 的终端，能看画面、直接按键；Esc / 点遮罩 / ✕ 关掉 */
function TerminalDrawer(props: { id: string; hasTerminal: () => boolean; running: () => boolean; onClose: () => void }) {
  return (
    <Dialog
      testID="terminal-drawer"
      open
      animation="slide"
      accessibilityLabel="终端画面"
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={({ open }) => !open && props.onClose()}
      backdropTestID="terminal-drawer-backdrop"
      backdropClass="bg-black/40"
      class="mt-auto h-[75%] w-full overflow-hidden rounded-t-xl bg-background"
    >
      <If
        when={props.hasTerminal()}
        else={
          <View>
            <TerminalBar onDismiss={props.onClose} />
            <Text class="px-3 py-3 text-sm text-muted-foreground">这条任务没有在终端里跑过</Text>
          </View>
        }
      >
        <View class="flex-1">
          <TerminalPane id={props.id} kind="claude" running={props.running} onDismiss={props.onClose} />
        </View>
      </If>
    </Dialog>
  )
}

/** 在同一个 worktree 里另开一条对话：发出第一句就是在这里新派一条任务 */
export function NewChat(props: { path: string; onCancel: () => void }) {
  // 已经敲的字记在模块里：切走再回来还在
  const draft = signal(draftTextOf(props.path))
  effect(() => saveDraftText(props.path, draft()))
  const cancel = () => {
    closeDraft(props.path)
    props.onCancel()
  }
  const sending = signal(false)
  const error = signal<string | null>(null)
  const files = createAttachments()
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
      const task = await getApi().createTask(prompt, { path: props.path }, null, key.for(prompt), side)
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
          <SendButton testID="new-chat-send" disabled={!canSend()} busy={sending()} onPress={() => void submit()} />
        </View>
        <AttachmentList a={files} testID="new-chat-files" />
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
  return (
    <View class="flex-1 flex-row">
      <View selectable class="flex-1">
        <Toolbar>
          <View class="flex-1" />
          <GitPanelToggle path={props.path} />
        </Toolbar>
        <If when={viewing()}>
          <DiffPane c={changes} onClose={changes.close} />
        </If>
        <View class={`flex-1 ${viewing() ? 'hidden' : ''}`}>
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
    if (p) untracked(() => rememberViewed(p, props.id))
  })
  /** 这个任务的 claude 跑过终端（runner: terminal） */
  const hasTerminal = () => (terminals().get(props.id) ?? detail()?.terminal ?? null) !== null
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
  /** 对话页拉出来的终端抽屉：临时看一眼 claude 的终端画面，看完关掉 */
  const drawer = signal(false)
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
  const retry = () => {
    if (retrying()) return
    retrying.set(true)
    cancelError.set(null)
    void getApi()
      .retryTask(props.id)
      .then((t) => upsertTasks([t]))
      .catch((e: unknown) => cancelError.set(`重新运行失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => retrying.set(false))
  }
  /** 它留了事给你跟进：你确认都处理完了才记为「已完成」（顺带勾掉它记下的待办） */
  const finishable = () => task()?.status === 'waiting_you' && !isMain()
  const finishing = signal(false)
  const finish = () => {
    if (finishing()) return
    finishing.set(true)
    cancelError.set(null)
    void getApi()
      .finishWaiting(props.id)
      .then((t) => upsertTasks([t]))
      .catch((e: unknown) => cancelError.set(`标记完成失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => finishing.set(false))
  }

  /** 需求完成只由你点：相关的卡片、待办、在等的一起收掉，可以撤回 */
  const storyDone = () => (story() ? storyDoneAt(story()!) : null)
  const storyBusy = () => {
    const id = story()
    return !!id && storyTasks(id).open.some((t) => t.status === 'queued' || t.status === 'running')
  }
  const closing = signal(false)
  const storyNote = signal<string | null>(null)
  const toggleStory = (done: boolean) => {
    const id = story()
    if (!id || closing()) return
    closing.set(true)
    cancelError.set(null)
    storyNote.set(null)
    void (done ? getApi().finishStory(id) : getApi().reopenStory(id))
      .then((r) => {
        setStories(r.stories)
        if (done && r.kept > 0) storyNote.set(`还有 ${r.kept} 条没到点的提醒留着，到点照样提醒你`)
      })
      .catch((e: unknown) => cancelError.set(`${done ? '标记需求完成' : '撤回'}失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => closing.set(false))
  }
  /** 主对话跑完一轮不等于需求做完：别写「已完成」 */
  const statusText = (t: Task) => (isMain() && t.status === 'done' && !awaitingReview(t) ? '这一轮做完了' : taskStatusText(t))

  /** 已完成的：撤回到你记为完成之前的状态（没记过的回到「待你处理」） */
  const reopenable = () => task()?.status === 'done' && !!task()?.reviewedAt && !storyDone()
  const reopening = signal(false)
  const reopen = () => {
    if (reopening()) return
    reopening.set(true)
    cancelError.set(null)
    void getApi()
      .reopenTask(props.id)
      .then((t) => upsertTasks([t]))
      .catch((e: unknown) => cancelError.set(`撤回失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => reopening.set(false))
  }

  /** 做完了等你确认：你点了才进「已完成」 */
  const reviewing = signal(false)
  // 标题下那排链接和按钮：一个都没有时整排收起，不留空隙
  const hasHeaderActions = () => {
    const t = task()
    return !!t && (meegle().length > 0 || !!story() || finishable() || awaitingReview(t) || reopenable() || retryable())
  }
  const review = () => {
    if (reviewing()) return
    reviewing.set(true)
    cancelError.set(null)
    void getApi()
      .reviewTasks([props.id])
      .then(upsertTasks)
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
                <Text testID="task-title" class="text-lg font-semibold text-foreground line-clamp-2">
                  {meegleTitle() ?? promptTitle(t().prompt)}
                </Text>
                <View class={`flex-row flex-wrap items-center gap-x-3 gap-y-1.5 ${hasHeaderActions() ? '' : 'hidden'}`}>
                  <Each of={meegle()} key={(m) => m.id}>
                    {(m) => (
                      <Button testID={`task-meegle-${m().kind}`} onPress={() => void openUrl(m().url)} class="flex-row items-center gap-1 rounded-md bg-control px-2 py-0.5 active:opacity-70">
                        <Text class="text-xs text-primary">{`Meegle ${m().kind === 'issue' ? '缺陷' : '需求'} ${m().id}`}</Text>
                        <Icon name="arrow-up-right" size={11} color="primary" />
                      </Button>
                    )}
                  </Each>
                  <If when={story() && !storyDone()}>
                    <Button testID="story-finish" disabled={closing() || storyBusy()} onPress={() => toggleStory(true)} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                      <Text class="text-xs text-foreground">需求完成</Text>
                    </Button>
                  </If>
                  <If when={storyDone()}>
                    <View class="flex-row items-center gap-2">
                      <Text testID="story-done" class="text-xs text-success-text">需求已完成</Text>
                      <Button testID="story-reopen" disabled={closing()} onPress={() => toggleStory(false)} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                        <Text class="text-xs text-foreground">撤回</Text>
                      </Button>
                    </View>
                  </If>
                  <If when={finishable()}>
                    <Button testID={`finish-${t().id}`} disabled={finishing()} onPress={finish} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                      <Text class="text-xs text-foreground">标记完成</Text>
                    </Button>
                  </If>
                  <If when={awaitingReview(t())}>
                    <Button testID={`review-${t().id}`} disabled={reviewing()} onPress={review} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                      <Text class="text-xs text-foreground">确认完成</Text>
                    </Button>
                  </If>
                  <If when={reopenable()}>
                    <Button testID={`reopen-${t().id}`} disabled={reopening()} onPress={reopen} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                      <Text class="text-xs text-foreground">{reopenLabel(t())}</Text>
                    </Button>
                  </If>
                  <If when={retryable()}>
                    <Button testID={`retry-${t().id}`} disabled={retrying()} onPress={retry} class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40">
                      <Text class="text-xs text-foreground">重新运行</Text>
                    </Button>
                  </If>
                </View>
                <If when={storyNote()}>{(n) => <Text class="text-xs text-muted-foreground">{n()}</Text>}</If>
                <If when={cancelError()}>{(e) => <Text class="text-xs text-destructive">{e()}</Text>}</If>
                <WorkspaceBar t={t} />
              </View>
            )}
          </If>
        </View>
        {/* 对话一直挂着，切走只是藏起来：回来是原样，不重建不重拉 */}
        <View class={`flex-1 px-5 pt-3 pb-3 ${covered() ? 'hidden' : ''}`}>
          <ChatView task={task} statusText={statusText} taskId={props.id} tr={tr} running={running} undelivered={() => (running() || task()?.status === 'queued' ? (task()?.resumePrompt ?? null) : null)} compacting={() => task()?.status === 'queued' && needsCompact(task()?.model, task()?.contextTokens)} alive={alive} pending={() => task()?.pendingConfirm ?? null} dialog={() => task()?.terminalDialog ?? null} background={() => task()?.waitingBackground ?? null} awaiting={() => decisions().some((d) => d.taskId === props.id)} onShowTerminal={() => drawer.set(true)} visible={() => !covered() && !drawer()} autoFocus={fresh} />
        </View>
        <If when={drawer()}>
          <TerminalDrawer id={props.id} hasTerminal={hasTerminal} running={running} onClose={() => drawer.set(false)} />
        </If>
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
