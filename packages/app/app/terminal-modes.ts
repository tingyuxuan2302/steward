// 跟踪终端程序打开的模式：claude 用备用屏幕全屏绘制、自己管历史，滚轮要变成鼠标事件发给它，它自己滚。

/** 程序当前要的鼠标上报方式 */
export interface TermModes {
  /** 备用屏幕（?1049 / ?1047 / ?47）：没有回滚区，历史在程序自己手里 */
  altScreen: boolean
  /** 鼠标上报（?1000 / ?1002 / ?1003）：滚轮要发给程序 */
  mouse: boolean
  /** SGR 编码（?1006）；没有时用老的 X10 编码 */
  sgr: boolean
}

const MODE_RE = /\x1b\[\?([\d;]+)([hl])/g
/** 一段输出可能在转义序列中间断开：留下末尾这么多字符和下一段拼着看 */
const CARRY = 24

export function createModeTracker() {
  const modes: TermModes = { altScreen: false, mouse: false, sgr: false }
  const mouseOn = new Set<number>()
  let carry = ''
  return {
    modes: () => ({ ...modes }),
    /** 整段回放前：从头算起 */
    reset() {
      modes.altScreen = false
      modes.mouse = false
      modes.sgr = false
      mouseOn.clear()
      carry = ''
    },
    feed(data: string) {
      const text = carry + data
      // 上一段留下的部分已经看过了：只认结束位置落在新数据里的序列，免得重复处理
      for (const m of text.matchAll(MODE_RE)) {
        if (m.index! + m[0].length <= carry.length) continue
        const on = m[2] === 'h'
        for (const n of m[1].split(';').map(Number)) {
          if (n === 1049 || n === 1047 || n === 47) modes.altScreen = on
          else if (n === 1000 || n === 1002 || n === 1003) on ? mouseOn.add(n) : mouseOn.delete(n)
          else if (n === 1006) modes.sgr = on
        }
      }
      // 程序退出（比如 claude 结束）会关掉这些；进程重启后的输出从新的状态开始
      modes.mouse = mouseOn.size > 0
      carry = text.slice(-CARRY)
    },
  }
}

/**
 * 滚轮换成发给程序的鼠标事件：每行一次，往上是按钮 64、往下 65。
 * col / row 从 1 开始。
 */
export function wheelReport(up: boolean, col: number, row: number, sgr: boolean): string {
  const button = up ? 64 : 65
  if (sgr) return `\x1b[<${button};${col};${row}M`
  // X10：每个数加 32 编成一个字符，坐标最大 223
  const enc = (n: number) => String.fromCharCode(Math.min(n, 223) + 32)
  return `\x1b[M${enc(button)}${enc(col)}${enc(row)}`
}
