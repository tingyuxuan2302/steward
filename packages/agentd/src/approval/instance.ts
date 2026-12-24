// 按审批单 ID 查审批系统里的状态（get_instance）。链接形如 https://<审批系统>/dashboard/<ID>#detail。
import { approvalRpc } from "./auth.js";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** 审批单链接（或直接给的 ID）里的审批单 ID；认不出返回 null */
export function instanceIdOf(urlOrId: string): string | null {
  const s = urlOrId.trim();
  const m =
    /\/dashboard\/([0-9a-f-]{36})/i.exec(s) ??
    (UUID.test(s) && s.length === 36 ? [s, s] : null);
  return m ? m[1].toLowerCase() : null;
}

export interface Decision {
  node: string;
  who: string;
  /** approved / rejected / returned … */
  state: string;
  opinion: string | null;
  at: string | null;
}

export interface InstanceInfo {
  id: string;
  /** INSTANCE_STATUS_ 后面那段，小写：pending、approved、rejected、withdrawn、returned … */
  status: string;
  flowName: string | null;
  serial: string | null;
  /** 审批人的处理（跳过的不算） */
  decisions: Decision[];
}

export type InstanceQuery = (id: string) => Promise<InstanceInfo>;

interface RawInstance {
  instance?: { id?: string; status?: string; serialNumber?: string };
  flowName?: string;
  timeline?: {
    nodeType?: string;
    nodeName?: string;
    participants?: {
      name?: string;
      role?: string;
      state?: string;
      opinion?: string;
      actedAt?: string;
    }[];
  }[];
}

export function parseInstance(raw: RawInstance): InstanceInfo {
  const inst = raw.instance;
  if (!inst?.id || !inst.status) throw new Error("审批系统没有返回审批单");
  const decisions: Decision[] = [];
  for (const n of raw.timeline ?? []) {
    if (n.nodeType === "start") continue;
    for (const p of n.participants ?? []) {
      if (
        p.role === "submitter" ||
        !p.state ||
        ["skipped", "pending", "waiting"].includes(p.state)
      )
        continue;
      decisions.push({
        node: n.nodeName ?? "",
        who: p.name ?? "",
        state: p.state,
        opinion: p.opinion?.trim() || null,
        at: p.actedAt ?? null,
      });
    }
  }
  return {
    id: inst.id,
    status: inst.status.replace(/^INSTANCE_STATUS_/, "").toLowerCase(),
    flowName: raw.flowName ?? null,
    serial: inst.serialNumber ?? null,
    decisions,
  };
}

/** 工具结果：优先 structuredContent，没有就解析文本 */
function toolJson(r: unknown): unknown {
  const res = r as {
    structuredContent?: unknown;
    content?: { text?: string }[];
    isError?: boolean;
  };
  const text = res.content?.map((c) => c.text ?? "").join("") ?? "";
  if (res.isError) throw new Error(`审批系统：${text || "调用失败"}`);
  return res.structuredContent ?? JSON.parse(text);
}

export const approvalInstance: InstanceQuery = async (id) =>
  parseInstance(
    toolJson(
      await approvalRpc("tools/call", {
        name: "get_instance",
        arguments: { instance_id: id },
      }),
    ) as RawInstance,
  );
