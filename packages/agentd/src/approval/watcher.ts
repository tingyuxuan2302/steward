// 盯任务在等的审批：审批有了结果（通过，或有一项被驳回 / 撤回 / 退回），就接着那个任务的会话叫它继续。
//
// 首选按审批单查（审批系统 MCP 的 get_instance，要先 agentd approval login）：状态、谁批的、驳回意见都有。
// 查不了（没登录、接口出错）而登记时给了对象 key 的，退回看对象的样子（见 objects.ts）：
// - 还在审批中：pending；
// - 登记时是新建（没有版本）：有了版本是通过，对象不见了是驳回或撤回；
// - 登记时是改动 / 删除（有版本）：版本涨了是通过，对象不见了是删除通过，版本没变是驳回或撤回。
import type { Task } from "@personal-agent/protocol";
import type { ApprovalWait, Ledger } from "../ledger/ledger.js";
import type { ObjectItem, ObjectQuery } from "./objects.js";
import type { InstanceInfo, InstanceQuery } from "./instance.js";

/** approval_waits 里这个「业务」表示一张审批单，key 是审批单 ID */
export const INSTANCE = "approval.instance";

export type Verdict = "pending" | "approved" | "rejected";

export function judge(
  w: Pick<ApprovalWait, "baseVersion">,
  item: ObjectItem | undefined,
): Verdict {
  if (item?.pending) return "pending";
  if (w.baseVersion === null)
    return item?.baseVersion != null ? "approved" : "rejected";
  if (!item) return "approved";
  return (item.baseVersion ?? 0) > w.baseVersion ? "approved" : "rejected";
}

export function judgeInstance(i: Pick<InstanceInfo, "status">): Verdict {
  if (i.status === "pending" || i.status === "draft") return "pending";
  return i.status === "approved" ? "approved" : "rejected";
}

const STATUS_TEXT: Record<string, string> = {
  pending: "仍在审批中",
  approved: "已通过",
  rejected: "被驳回",
  withdrawn: "被撤回",
  returned: "被退回",
  terminated: "被终止",
};
const STATE_TEXT: Record<string, string> = {
  approved: "批准",
  rejected: "驳回",
  returned: "退回",
};

/** 一行结果：给 agent 看的 */
interface Line {
  verdict: Verdict;
  text: string;
}

export function instanceLine(w: ApprovalWait, i: InstanceInfo): Line {
  const name = `审批单${i.serial ? ` #${i.serial}` : ""}${i.flowName ? `（${i.flowName}）` : ""}`;
  const who = i.decisions
    .map(
      (d) =>
        `${d.who}${STATE_TEXT[d.state] ?? d.state}${d.opinion ? `：「${d.opinion}」` : ""}`,
    )
    .join("；");
  return {
    verdict: judgeInstance(i),
    text: `- ${name}：${STATUS_TEXT[i.status] ?? i.status}${who ? ` — ${who}` : ""}${w.url ? `\n  ${w.url}` : ""}`,
  };
}

function objectLine(w: ApprovalWait, item: ObjectItem | undefined): Line {
  const verdict = judge(w, item);
  const text = {
    approved: "已通过",
    rejected: "被驳回或撤回",
    pending: "仍在审批中",
  }[verdict];
  const sync =
    verdict === "approved" && item?.total
      ? `，已同步 ${item.synced}/${item.total} 个环境`
      : "";
  return { verdict, text: `- ${w.business} ${w.key}：${text}${sync}` };
}

/** 任务这一轮在跑、排队或等你拍板：先不打扰，下一轮再看 */
const BUSY = new Set<Task["status"]>(["queued", "running", "waiting_decision"]);

export interface ApprovalWatcherDeps {
  ledger: Ledger;
  instance: InstanceQuery;
  objects: ObjectQuery;
  enqueue: (t: Task) => void;
  log?: (msg: string) => void;
}

export class ApprovalWatcher {
  private busy = false;

  constructor(private deps: ApprovalWatcherDeps) {}

  async tick(): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    try {
      return await this.run();
    } finally {
      this.busy = false;
    }
  }

  private log(what: string, e: unknown) {
    this.deps.log?.(
      `[approval] ${what}失败：${e instanceof Error ? e.message : String(e)}`,
    );
  }

  /** 先按审批单；查不了再看对象状态。都查不了返回 null，下一轮再试 */
  private async check(waits: ApprovalWait[]): Promise<Line[] | null> {
    const inst = waits.filter((w) => w.business === INSTANCE);
    const fox = waits.filter((w) => w.business !== INSTANCE);
    if (inst.length) {
      try {
        const out: Line[] = [];
        for (const w of inst)
          out.push(instanceLine(w, await this.deps.instance(w.key)));
        return out;
      } catch (e) {
        this.log("查审批单", e);
        if (!fox.length) return null;
      }
    }
    const byBusiness = new Map<string, Map<string, ObjectItem>>();
    for (const business of new Set(fox.map((w) => w.business))) {
      try {
        byBusiness.set(
          business,
          await this.deps.objects(
            business,
            fox.filter((w) => w.business === business).map((w) => w.key),
          ),
        );
      } catch (e) {
        this.log(`查 ${business} 对象状态`, e);
        return null;
      }
    }
    const urls = [...new Set(waits.map((w) => w.url).filter(Boolean))];
    const lines = fox.map((w) =>
      objectLine(w, byBusiness.get(w.business)!.get(w.key)),
    );
    if (urls.length)
      lines.push({ verdict: "approved", text: `审批单：${urls.join(" ")}` });
    return lines;
  }

  private async run(): Promise<number> {
    const { ledger } = this.deps;
    const byTask = new Map<string, ApprovalWait[]>();
    for (const w of ledger.listApprovalWaits())
      byTask.set(w.taskId, [...(byTask.get(w.taskId) ?? []), w]);
    let n = 0;
    for (const [taskId, waits] of byTask) {
      const task = ledger.getTask(taskId);
      if (!task || task.status === "cancelled" || !task.sessionId) {
        ledger.clearApprovalWaits(taskId);
        continue;
      }
      if (BUSY.has(task.status)) continue;
      const lines = await this.check(waits);
      if (!lines) continue;
      const rejected = lines.some((l) => l.verdict === "rejected");
      // 全部有了结果再续；有一项被驳回就不用等其他的了
      if (!rejected && lines.some((l) => l.verdict === "pending")) continue;
      ledger.clearApprovalWaits(task.id);
      ledger.updateTask(task.id, { waitingFor: null });
      this.deps.enqueue(
        ledger.requeueWithPrompt(
          task.id,
          resumePrompt(lines, rejected),
          rejected ? "审批没通过，接着看怎么办" : "审批通过了，接着做",
        ),
      );
      n++;
    }
    return n;
  }
}

export function resumePrompt(lines: Line[], rejected: boolean): string {
  return [
    "你在等的审批有结果了：",
    ...lines.map((l) => l.text),
    "",
    rejected
      ? "有没通过的：按上面的审批意见判断要不要改了重提（重提后再次 wait_for_approval），定不了的用 request_decision 交给用户。已通过的部分照常接着做。"
      : "先核对一下现状（改动是否已同步到各环境），再接着做你之前说的「审批通过后要做的事」。",
  ].join("\n");
}
