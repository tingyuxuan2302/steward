import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { listSkills } from '../src/skills.js'

async function put(file: string, text: string) {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, text)
}

test('列出用户级、启用插件和项目级的 skill 与命令；项目级同名覆盖用户级', async () => {
  const home = await mkdtemp(join(tmpdir(), 'skills-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'skills-cwd-'))
  const c = join(home, '.claude')
  await put(join(c, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: >\n  用户级\n  的部署\n---\nbody')
  await put(join(c, 'skills', 'hidden', 'SKILL.md'), '---\nname: hidden\nuser-invocable: false\n---\n')
  await put(join(c, 'skills', 'broken', 'SKILL.md'), '---\nname: broken\ndescription: a: b: c\n---\n')
  await put(join(c, 'commands', 'git', 'pr.md'), '# 标题\n开个 PR\n')
  await put(join(c, 'settings.json'), JSON.stringify({ enabledPlugins: { 'on@m': true, 'off@m': false } }))
  await put(join(c, 'plugins', 'installed_plugins.json'), JSON.stringify({
    plugins: { 'on@m': [{ installPath: join(home, 'p-on') }], 'off@m': [{ installPath: join(home, 'p-off') }] },
  }))
  await put(join(home, 'p-on', 'skills', 'ship', 'SKILL.md'), '---\nname: ship\ndescription: 插件\n---\n')
  await put(join(home, 'p-off', 'skills', 'nope', 'SKILL.md'), '---\nname: nope\n---\n')
  await put(join(cwd, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: 项目级\n---\n')

  const list = await listSkills(cwd, home)
  expect(list.map((s) => s.name)).toEqual(['broken', 'deploy', 'git:pr', 'on:ship'])
  expect(list.find((s) => s.name === 'deploy')).toEqual({ name: 'deploy', description: '项目级', source: 'project' })
  expect(list.find((s) => s.name === 'git:pr')?.description).toBe('开个 PR')
  expect(list.find((s) => s.name === 'on:ship')?.source).toBe('plugin')

  // 不给目录只列用户级
  expect((await listSkills(null, home)).find((s) => s.name === 'deploy')?.description).toBe('用户级 的部署')
})

test('claude 自带的命令并进清单，同名以磁盘上的为准；问不到就只列磁盘上的', async () => {
  const home = await mkdtemp(join(tmpdir(), 'skills-home-'))
  await put(join(home, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: 我的\n---\n')
  const builtin = async () => [
    { name: 'goal', description: 'Set a goal', source: 'claude' as const },
    { name: 'deploy', description: '同名', source: 'claude' as const },
  ]
  const list = await listSkills(null, home, builtin)
  expect(list.map((s) => [s.name, s.source])).toEqual([['deploy', 'user'], ['goal', 'claude']])
  const failed = await listSkills(null, home, async () => { throw new Error('x') })
  expect(failed.map((s) => s.name)).toEqual(['deploy'])
})
