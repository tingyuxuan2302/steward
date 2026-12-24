import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface Paths {
  root: string
  config: string
  token: string
  ledger: string
  transcripts: string
  logs: string
  /** 聊天框上传的附件，每个一个子目录 */
  attachments: string
}

export function resolvePaths(home: string): Paths {
  const root = join(home, '.personal-agent')
  return {
    root,
    config: join(root, 'config.yaml'),
    token: join(root, 'token'),
    ledger: join(root, 'ledger.sqlite'),
    transcripts: join(root, 'transcripts'),
    logs: join(root, 'logs'),
    attachments: join(root, 'attachments'),
  }
}

export async function ensureDataDir(p: Paths): Promise<void> {
  await mkdir(p.root, { recursive: true, mode: 0o700 })
  await mkdir(p.transcripts, { recursive: true })
  await mkdir(p.logs, { recursive: true })
  await mkdir(p.attachments, { recursive: true })
  try {
    await writeFile(p.token, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  await chmod(p.token, 0o600)
}

export async function readToken(p: Paths): Promise<string> {
  return (await readFile(p.token, 'utf8')).trim()
}
