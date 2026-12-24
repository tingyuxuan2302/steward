import { readFile } from 'fs/promises'
import { homedir } from 'os'

/** 读 agentd 的本地 token；不存在或读不到返回 null。 */
export async function loadToken(): Promise<string | null> {
  try {
    const t = (await readFile(`${homedir()}/.personal-agent/token`, 'utf8')).trim()
    return t || null
  } catch {
    return null
  }
}
