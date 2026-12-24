// 电脑是不是真醒着：合盖睡眠时 macOS 会反复短暂唤醒（DarkWake，几秒就睡回去），这时网络不稳，任务跑起来多半失败。
// 真醒着时系统能力里有 Graphics（锁屏、关显示器、合盖接外接屏也有），短暂唤醒时没有。
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** 解析 `pmset -g systemstate`；认不出输出时当作醒着，不因为它把任务卡住 */
export function parseAwake(out: string): boolean {
  const m = /Current System Capabilities are:(.*)/.exec(out);
  return !m || /\bGraphics\b/.test(m[1]);
}

export async function systemAwake(): Promise<boolean> {
  if (process.platform !== "darwin") return true;
  try {
    const { stdout } = await exec("/usr/bin/pmset", ["-g", "systemstate"], {
      timeout: 5000,
    });
    return parseAwake(stdout);
  } catch {
    return true;
  }
}
