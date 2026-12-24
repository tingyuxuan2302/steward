// 审批系统的地址和兜底查询从 config.yaml 的 approval 读，启动时设一次；代码里不写死任何一家的域名。
import type { ApprovalConfig, ApprovalObjects } from "../config.js";

let current: ApprovalConfig = { origin: null, objects: null };

export function configureApproval(c: ApprovalConfig): void {
  current = c;
}

/** 审批系统地址；没配就报错，说清要在哪配 */
export function approvalOrigin(): string {
  if (!current.origin)
    throw new Error("没有配置审批系统：在 config.yaml 里填 approval.origin");
  return current.origin;
}

export const approvalObjects = (): ApprovalObjects | null => current.objects;

/** 给 agent 看的审批单链接样子 */
export const approvalLinkHint = (): string =>
  `${current.origin?.replace(/^https:\/\//, "") ?? "<审批系统>"}/dashboard/<ID>`;
