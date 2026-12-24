// 续跑时打进 claude 会话的固定说明，以及把「上一轮没送到的话」并进去的办法。

/** agentd 重启后续跑被打断的任务 */
export const RESUME_NOTE =
  "（agentd 刚重启过，你上一步可能没做完、命令结果也可能没拿到。先看一眼现状——文件、git status、刚才命令的产物——确认做到哪了，再接着把任务做完；之前放在后台跑的命令、监听、子任务都随重启停了，不会再有通知，还需要就重新起；已经对外做过的动作不要重复。）";

/** 被打断时有一张 MCP 确认表单还没答：卡片留在对话里，要 claude 重新提交才能接着答 */
export const RESUME_FORM_NOTE = `${RESUME_NOTE}

（重启时你有一次 MCP 工具调用正停在确认表单上，我还没答，不是拒绝；表单还在对话里等我。先只读查一下确认那次没有生效，再用一模一样的参数重新调用一次，我会在原来那张表单上答。）`;

/** 出错或中断的任务「重新运行」 */
export const RETRY_NOTE =
  "（上一轮出错或中断了，我让你重新跑一遍。先看一眼现状——文件、git status、上次命令的产物——确认做到哪了，再接着把任务做完；已经对外做过的动作不要重复。）";

const NOTES = [RESUME_NOTE, RESUME_FORM_NOTE, RETRY_NOTE];

/** 并在说明后面的分隔：后面是上一轮本该交给会话、但会话没起来没送到的话 */
export const UNDELIVERED_MARK =
  "（下面这段是上一轮本该交给你的话，会话没起来、没送到，现在一并处理：）";

/**
 * 续跑说明 + 还没送到会话的话（任务上留着的 resumePrompt）。
 * resumePrompt 只在 claude 真收到后才清，还留着就说明没送到；它自己也可能是上次拼过的、或者只是一句说明，别越拼越长。
 */
export function withUndelivered(note: string, pending: string | null): string {
  let rest = pending?.trim() ?? "";
  const i = rest.indexOf(UNDELIVERED_MARK);
  if (i >= 0) rest = rest.slice(i + UNDELIVERED_MARK.length).trim();
  else if (NOTES.includes(rest)) rest = "";
  return rest ? `${note}\n\n${UNDELIVERED_MARK}\n\n${rest}` : note;
}
