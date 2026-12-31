export const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  object_key TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  error TEXT,
  session_id TEXT,
  cwd TEXT NOT NULL,
  cost_usd REAL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  transcript_count INTEGER NOT NULL DEFAULT 0,
  resume_prompt TEXT,
  trigger TEXT
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
CREATE TABLE IF NOT EXISTS actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  tool TEXT NOT NULL,
  input_summary TEXT NOT NULL,
  input TEXT NOT NULL,
  output TEXT,
  output_truncated INTEGER NOT NULL,
  link TEXT,
  blocked INTEGER NOT NULL,
  block_reason TEXT,
  at TEXT NOT NULL,
  tool_use_id TEXT,
  status TEXT NOT NULL DEFAULT 'ok'
);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  task_id TEXT,
  text TEXT NOT NULL,
  link TEXT
);
CREATE TABLE IF NOT EXISTS events (
  source TEXT NOT NULL,
  key TEXT NOT NULL,
  payload TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (source, key)
);
CREATE TABLE IF NOT EXISTS cursors (
  source TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  question TEXT NOT NULL,
  context TEXT NOT NULL,
  suggestion TEXT,
  reply_target TEXT,
  status TEXT NOT NULL,
  answer TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE TABLE IF NOT EXISTS todos (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  title TEXT NOT NULL,
  detail TEXT,
  link TEXT,
  due TEXT,
  reply_target TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  done_at TEXT
);
CREATE TABLE IF NOT EXISTS object_worktrees (
  object_key TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reply_waits (
  object_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  sent_ts TEXT NOT NULL,
  at TEXT NOT NULL
);
-- 任务在等的审批：按业务 + 对象 key 盯，审批有结果了续这个任务。base_version 是登记时的版本（新建为空）
CREATE TABLE IF NOT EXISTS approval_waits (
  task_id TEXT NOT NULL,
  business TEXT NOT NULL,
  key TEXT NOT NULL,
  url TEXT,
  base_version INTEGER,
  at TEXT NOT NULL,
  PRIMARY KEY (task_id, business, key)
);
-- 任务提的 MR：盯合入和 deploys 里各环境的部署，有进展就续这个任务。
-- deploys / apps / item_ids / reported（已经告诉过它的失败和已部署环境）都是 JSON
CREATE TABLE IF NOT EXISTS mr_waits (
  task_id TEXT NOT NULL,
  url TEXT NOT NULL,
  deploys TEXT NOT NULL,
  apps TEXT NOT NULL,
  item_ids TEXT NOT NULL,
  reported TEXT NOT NULL DEFAULT '[]',
  at TEXT NOT NULL,
  PRIMARY KEY (task_id, url)
);
-- 见过的 Meegle 需求：名字，和你点「需求完成」的时间。undo 是完成之前各任务、待办的快照（JSON），撤回时照着恢复
CREATE TABLE IF NOT EXISTS stories (
  id TEXT PRIMARY KEY,
  title TEXT,
  done_at TEXT,
  undo TEXT
);
-- 学到的：你纠正过的做法（rule）、你答过同事的问题（answer）
CREATE TABLE IF NOT EXISTS learned (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL,
  origin TEXT NOT NULL,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
-- 等着提炼的信号；key 去重，同一张卡、同一句话只学一次。处理完只清 payload、留 key
CREATE TABLE IF NOT EXISTS learn_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  payload TEXT,
  due_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

/** 老库缺的列：[表, 列, 定义] */
export const MIGRATIONS: [string, string, string][] = [
  ['tasks', 'transcript_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['tasks', 'resume_prompt', 'TEXT'],
  ['tasks', 'trigger', 'TEXT'],
  ['actions', 'tool_use_id', 'TEXT'],
  ['actions', 'status', "TEXT NOT NULL DEFAULT 'ok'"],
  ['tasks', 'result', 'TEXT'],
  ['todos', 'work_task_id', 'TEXT'],
  ['decisions', 'workspace', 'TEXT'],
  ['tasks', 'workspace', 'TEXT'],
  ['decisions', 'open_questions', 'TEXT'],
  ['tasks', 'reply_target', 'TEXT'],
  ['tasks', 'model', 'TEXT'],
  ['tasks', 'waiting_for', 'TEXT'],
  ['activity', 'dismissed', 'INTEGER NOT NULL DEFAULT 0'],
  ['tasks', 'dismissed_at', 'TEXT'],
  ['tasks', 'live_cwd', 'TEXT'],
  ['tasks', 'pending_confirm', 'TEXT'],
  ['tasks', 'waiting_background', 'TEXT'],
  ['tasks', 'queued_for', 'TEXT'],
  ['tasks', 'context_tokens', 'INTEGER'],
  ['tasks', 'reviewed_at', 'TEXT'],
  /** 终端画面上等你回答的框（JSON）：agentd 重启时清空 */
  ['tasks', 'terminal_dialog', 'TEXT'],
  ['todos', 'release_watch', 'TEXT'],
  ['todos', 'remind_at', 'TEXT'],
  ['todos', 'reminded_at', 'TEXT'],
  /** 属于哪个 Meegle 需求：不能每次从说明里现认，说明会被整段改写 */
  ['todos', 'story_id', 'TEXT'],
  /** 最近一次是哪个任务、什么时候改写的 */
  ['todos', 'rewritten_by', 'TEXT'],
  ['todos', 'rewritten_at', 'TEXT'],
  /** 客户端给每份草稿起的幂等键：同一份草稿重发（上次其实建成了、只是没收到回应）不再新建一条 */
  ['tasks', 'client_id', 'TEXT'],
  /** 最近一次叫醒任务的那条消息（JSON）：重新排队时改写 */
  ['tasks', 'woken_by', 'TEXT'],
  /** 你手动记为完成之前的状态快照（JSON）：撤回完成时照着恢复；状态再变就清空 */
  ['tasks', 'undo_state', 'TEXT'],
  /** Slack 任务放开精简环境（待办交给它在原对话里接着做，要完整工具）：1 为放开 */
  ['tasks', 'full_env', 'INTEGER NOT NULL DEFAULT 0'],
  /** 需求页里另开的附属对话：1 为附属 */
  ['tasks', 'side', 'INTEGER NOT NULL DEFAULT 0'],
  /** Meegle 评论来的：回复发到哪个工作项、@ 谁（JSON） */
  ['tasks', 'comment_target', 'TEXT'],
  ['decisions', 'comment_target', 'TEXT'],
]

export const INDEXES = `
CREATE INDEX IF NOT EXISTS actions_task ON actions(task_id);
CREATE INDEX IF NOT EXISTS actions_tool_use ON actions(tool_use_id);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_client_id ON tasks(client_id) WHERE client_id IS NOT NULL;
`
