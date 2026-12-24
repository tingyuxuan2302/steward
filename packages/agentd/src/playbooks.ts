// 剧本：~/.personal-agent/playbooks/*.yaml，按文件名顺序，第一个匹配的生效。
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'

const schema = z
  .object({
    id: z.string().min(1),
    trigger: z.object({
      source: z.literal('slack'),
      /** 是否处理私信（默认是） */
      dm: z.boolean().optional(),
      /** 是否处理频道里 @我（默认是） */
      mention: z.boolean().optional(),
    }),
    /** 覆盖默认模型 */
    model: z.string().min(1).optional(),
    /** 任务的工作目录，支持 ~ */
    cwd: z.string().min(1).optional(),
    /** 交给 agent 的话，支持 {{text}} {{userName}} {{where}} {{permalink}} {{thread}} {{channelName}} {{isDm}} */
    prompt: z.string().min(1),
  })
  .strict()

export type Playbook = z.infer<typeof schema>

export async function loadPlaybooks(dir: string): Promise<{ playbooks: Playbook[]; errors: string[] }> {
  let names: string[]
  try {
    names = (await readdir(dir)).filter((n) => /\.ya?ml$/.test(n)).sort()
  } catch {
    return { playbooks: [], errors: [] }
  }
  const playbooks: Playbook[] = []
  const errors: string[] = []
  for (const name of names) {
    try {
      const r = schema.safeParse(parse(await readFile(join(dir, name), 'utf8')))
      if (r.success) {
        const cwd = r.data.cwd?.replace(/^~(?=\/|$)/, homedir())
        playbooks.push({ ...r.data, ...(cwd ? { cwd } : {}) })
      } else {
        const i = r.error.issues[0]
        errors.push(`${name}: ${i.path.join('.') || '(根)'} ${i.message}`)
      }
    } catch (e) {
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return { playbooks, errors }
}

export function renderPrompt(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => vars[k] ?? '')
}
