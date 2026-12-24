// 从你的纠正和回答里学：收信号（落库，重启不丢）→ 到点提炼 → 写进学到的条目。
import type { Decision, Learned, LearnedOrigin, ReplyTarget, Task } from "@personal-agent/protocol";
import type { Ledger, LearnSignal } from "../ledger/ledger.js";
import { shortId } from "./prompt.js";
import { distill, type Ask, type LearnOp, type Lesson } from "./distill.js";

/** 读 Slack 会话用到的能力 */
export interface ConversationReader {
  me: string;
  client: {
    replies(channel: string, ts: string, limit?: number): Promise<{ userId: string; text: string; ts: string }[]>;
    history(channel: string, limit?: number): Promise<{ userId: string; text: string; ts: string; threadTs?: string | null }[]>;
  };
}

export interface LearnerDeps {
  ledger: Ledger;
  ask: Ask;
  enabled: () => boolean;
  /** 没连上 Slack 时为 null */
  slack: () => ConversationReader | null;
  log?: (m: string) => void;
  now?: () => number;
}

/** 你在 Slack 亲自回：常常分几条发，等你说完再学 */
export const REPLIED_DELAY_MS = 3 * 60_000;
/** 它替你回了之后：隔这么久看一眼你有没有在后面更正 */
export const FOLLOW_UP_DELAY_MS = 60 * 60_000;
export const MAX_ATTEMPTS = 3;
const RETRY_MS = 5 * 60_000;
/** 太短的话（继续、好、不用了）没有可学的，不费一次调用 */
const MIN_CHAT = 6;

/** 模型、网络出错后的退避；第 n 次失败后等 n 倍 */
const backoff = (attempts: number) => attempts * RETRY_MS;

export class Learner {
  private running = false;
  private off: () => void;
  private now: () => number;

  constructor(private deps: LearnerDeps) {
    this.now = deps.now ?? Date.now;
    this.off = deps.ledger.onChange((m) => {
      if (m.type === "decision") this.onDecision(m.decision);
    });
  }

  stop(): void {
    this.off();
  }

  /** 你回答了一张卡：发送（可能改过）、指示、确认开发（可能改了方案）、或在 Slack 亲自回了 */
  private onDecision(d: Decision): void {
    const action = d.answer?.action;
    if (!this.deps.enabled() || !action) return;
    if (action !== "send" && action !== "instruct" && action !== "develop" && action !== "replied") return;
    this.deps.ledger.addLearnSignal(
      { kind: "decision", decisionId: d.id },
      `decision:${d.id}`,
      this.now() + (action === "replied" ? REPLIED_DELAY_MS : 0),
    );
  }

  /** 到点的信号逐条处理；返回处理掉几条。同一时间只跑一轮 */
  async tick(): Promise<number> {
    if (this.running) return 0;
    if (!this.deps.enabled()) {
      // 关着的时候不攒：重新打开后不该把这期间的一股脑学进来
      for (const s of this.deps.ledger.dueLearnSignals(this.now())) this.deps.ledger.finishLearnSignal(s.id);
      return 0;
    }
    this.running = true;
    let n = 0;
    try {
      for (const s of this.deps.ledger.dueLearnSignals(this.now())) {
        try {
          await this.handle(s);
          this.deps.ledger.finishLearnSignal(s.id);
          n++;
        } catch (e) {
          const attempts = s.attempts + 1;
          const why = e instanceof Error ? e.message : String(e);
          const give = attempts >= MAX_ATTEMPTS;
          this.deps.log?.(`[agentd] 学习信号 ${s.key} 第 ${attempts} 次没处理成${give ? "，放弃" : ""}：${why}`);
          if (give) this.deps.ledger.finishLearnSignal(s.id);
          else this.deps.ledger.retryLearnSignal(s.id, attempts, this.now() + backoff(attempts));
        }
      }
    } finally {
      this.running = false;
    }
    return n;
  }

  private async handle(s: LearnSignal): Promise<void> {
    const got = await this.lesson(s);
    if (!got || !got.lesson.user.trim()) return;
    const existing = this.deps.ledger.listLearned({ status: "active" });
    const ops = await distill(got.lesson, existing, this.deps.ask);
    this.apply(ops, existing, got.origin);
  }

  private apply(ops: LearnOp[], existing: Learned[], origin: LearnedOrigin): void {
    const { ledger } = this.deps;
    for (const o of ops) {
      if (o.op === "add") {
        ledger.addLearned({ kind: o.kind, title: o.title, body: o.body, origin });
        continue;
      }
      // 只认给模型看过的条目；编号对不上（它编的）就跳过
      const hit = existing.filter((e) => o.id.length >= 4 && e.id.startsWith(o.id));
      if (hit.length !== 1) {
        this.deps.log?.(`[agentd] 提炼结果指向不存在的条目 ${o.id}，跳过`);
        continue;
      }
      // 提炼要几秒，这期间条目可能已经变了：不拿旧内容盖新的
      const cur = ledger.getLearned(hit[0].id);
      if (!cur || cur.updatedAt !== hit[0].updatedAt || cur.status !== "active") continue;
      if (o.op === "update") ledger.updateLearned(cur.id, { title: o.title, body: o.body, origin });
      else ledger.updateLearned(cur.id, { status: "off" });
    }
  }

  private async lesson(s: LearnSignal): Promise<{ lesson: Lesson; origin: LearnedOrigin } | null> {
    const { ledger } = this.deps;
    const p = s.payload;
    if (p.kind === "decision") {
      const d = ledger.getDecision(p.decisionId);
      return d ? this.fromDecision(d) : null;
    }
    const task = ledger.getTask(p.taskId);
    if (!task) return null;
    const origin = originOf(task, task.trigger?.permalink ?? null);
    if (p.kind === "chat")
      return {
        origin,
        lesson: {
          what: "用户在对话里对助手说了一句话（可能是纠正，也可能只是接着派活）",
          background: [`任务：${cut(task.prompt, 1500)}`, p.before && `助手上一轮的回复：\n${cut(p.before, 3000)}`].filter(Boolean).join("\n\n"),
          user: p.text,
          allowAnswer: false,
        },
      };
    if (p.kind === "edit")
      return {
        origin,
        lesson: {
          what: "助手要以用户身份发一条消息，用户改了正文才让发",
          background: `助手原来写的：\n${p.before}`,
          user: `改成：\n${p.after}`,
          allowAnswer: false,
        },
      };
    // 它替你回了同事：看你后来有没有在同一个会话里更正或补充
    const mine = await this.ownMessages(p.target, p.sentTs);
    if (!mine.length) return null;
    return {
      origin,
      lesson: {
        what: "助手替用户回了同事之后，用户又亲自在同一个会话里说了话（可能是在更正助手，也可能是聊别的）",
        background: [`同事的消息：${task.wokenBy?.text ?? cut(task.prompt, 2000)}`, `助手替用户回的：${p.text}`].join("\n\n"),
        user: mine.join("\n"),
        allowAnswer: true,
      },
    };
  }

  private async fromDecision(d: Decision): Promise<{ lesson: Lesson; origin: LearnedOrigin } | null> {
    const a = d.answer;
    if (!a) return null;
    const task = this.deps.ledger.getTask(d.taskId);
    const slack = task?.source === "slack" && !d.workspace;
    const origin = originOf(task, d.replyTarget?.permalink ?? null, d.from);
    const background = [
      `助手交给用户决定的问题：${d.question}`,
      d.context && `背景（同事说了什么、助手查到什么）：\n${d.context}`,
      d.suggestion && `助手写的建议 / 草稿：\n${d.suggestion}`,
    ].filter(Boolean).join("\n\n");
    if (a.action === "develop") {
      // 问题的选项答案和原样确认的方案都只管这一次；改过方案才可能有可学的
      if (!a.text?.trim() || same(a.text, d.suggestion)) return null;
      return { origin, lesson: { what: "用户改了助手的开发方案才确认", background, user: `用户改后的方案：\n${a.text}`, allowAnswer: false } };
    }
    if (a.action === "send")
      return {
        origin,
        lesson: {
          what: same(a.text, d.suggestion) ? "用户原样发送了助手的草稿，回给同事" : "用户改了助手的草稿后，发给了同事",
          background,
          user: a.text ?? "",
          allowAnswer: slack,
        },
      };
    if (a.action === "instruct")
      return { origin, lesson: { what: "用户没有直接回同事，而是给了助手指示，让它接着做", background, user: a.text ?? "", allowAnswer: slack } };
    // 卡片上只存了开头一截，回会话里读你说的全部；读不到再用那一截
    const after = task?.source === "slack" && task.trigger?.ts ? task.trigger.ts : String(Date.parse(d.createdAt) / 1000);
    const full = d.replyTarget ? await this.ownMessages(d.replyTarget, after) : [];
    return {
      origin,
      lesson: {
        what: "助手拿不准、没有回同事，用户自己在 Slack 回了",
        background,
        user: full.length ? full.join("\n") : (a.text ?? ""),
        allowAnswer: slack,
      },
    };
  }

  /** 某个会话里、某条消息之后你亲自发的话（agentd 代发的不算），按时间先后 */
  private async ownMessages(t: Pick<ReplyTarget, "channel" | "threadTs">, afterTs: string): Promise<string[]> {
    const slack = this.deps.slack();
    // 没连上就抛：当成失败晚点重试，不能当作「你没说话」
    if (!slack) throw new Error("Slack 没连上，读不到会话");
    const list = t.threadTs ? await slack.client.replies(t.channel, t.threadTs, 50) : await slack.client.history(t.channel, 30);
    return list
      .filter((m) => m.userId === slack.me && Number(m.ts) > Number(afterTs) && m.text.trim() && !this.deps.ledger.isOwnPost(t.channel, m.ts))
      .sort((x, y) => Number(x.ts) - Number(y.ts))
      .slice(0, 10)
      .map((m) => m.text);
  }
}

/** 你在确认卡上改了正文后，agentd 替你打进终端的那段话的开头 */
export const EDITED_NOTE = "这条消息我改过了，原来那版不发。";

/** 你在对话里说的话值不值得看一眼：斜杠命令、系统塞进来的通知、agentd 代打的、太短的不看 */
export function worthLearning(text: string): boolean {
  const t = text.trim();
  return t.length >= MIN_CHAT && !t.startsWith("/") && !t.startsWith("<") && !t.startsWith(EDITED_NOTE);
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const same = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").replace(/\s+/g, " ").trim() === (b ?? "").replace(/\s+/g, " ").trim();
const originOf = (task: Task | null, link: string | null, from: string | null = task?.trigger?.userName ?? null): LearnedOrigin => ({
  taskId: task?.id ?? null,
  link,
  from,
});

/** recall_answer：取答案原文，顺手记一次使用 */
export function recallAnswer(ledger: Ledger, ids: string[]): string {
  const all = ledger.listLearned({ status: "active" }).filter((l) => l.kind === "answer");
  const out: string[] = [];
  for (const id of ids) {
    const hit = all.filter((l) => l.id.startsWith(id.replace(/[[\]\s]/g, "")));
    if (hit.length !== 1) {
      out.push(`[${id}] 没有这条，可能刚被用户删掉或停用，不要凭印象回答`);
      continue;
    }
    ledger.touchLearned(hit[0].id);
    out.push(`[${shortId(hit[0])}] 问：${hit[0].title}\n用户的答案（${hit[0].updatedAt.slice(0, 10)}）：${hit[0].body}`);
  }
  return out.join("\n\n");
}
