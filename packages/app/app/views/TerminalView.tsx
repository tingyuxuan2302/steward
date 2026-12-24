import { signal } from "nsh";
import { getApi } from "../boot";
import { go } from "../nav";
import { upsertTerminalSessions } from "../store";
import { TerminalTabs } from "./TerminalTabs";

/** 别处替你开好的终端（比如重新登录），进终端页时切到它 */
const terminalPick = signal<string | null>(null);

/** 开一个不挂任务的 shell、自动执行 command，并跳到终端页看着它跑 */
export async function runInTerminal(command: string): Promise<void> {
  const s = await getApi().openTerminal({ command });
  upsertTerminalSessions([s]);
  terminalPick.set(s.id);
  go({ name: "terminal" });
}

/** 终端页：不挂任务的 shell，在家目录开；agentd 重启前一直在，切走再回来接着用 */
export function TerminalView() {
  return <TerminalTabs pick={terminalPick} />;
}
