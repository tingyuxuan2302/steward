// Slack 用户 token 存在 macOS 钥匙串，不落文件、不进配置。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const SERVICE = 'personal-agent.slack'
const ACCOUNT = 'user-token'

export type SecurityExec = (args: string[]) => Promise<{ stdout: string }>

const run = promisify(execFile)
export const security: SecurityExec = async (args) => {
  const { stdout } = await run('security', args, { timeout: 10000 })
  return { stdout }
}

export async function saveSlackToken(token: string, exec: SecurityExec = security): Promise<void> {
  await exec(['add-generic-password', '-U', '-a', ACCOUNT, '-s', SERVICE, '-w', token])
}

export async function readSlackToken(exec: SecurityExec = security): Promise<string | null> {
  try {
    const t = (await exec(['find-generic-password', '-a', ACCOUNT, '-s', SERVICE, '-w'])).stdout.trim()
    return t || null
  } catch {
    return null
  }
}

export async function deleteSlackToken(exec: SecurityExec = security): Promise<void> {
  await exec(['delete-generic-password', '-a', ACCOUNT, '-s', SERVICE]).catch(() => {})
}
