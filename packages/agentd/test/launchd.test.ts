import { expect, test } from 'vitest'
import { buildPlist, retrying, LABEL } from '../src/launchd.js'

test('plist carries label, program, PATH, HOME, KeepAlive and log paths', () => {
  const x = buildPlist({ nodePath: '/n/node', mainPath: '/r/dist/main.js', home: '/Users/u', path: '/opt/homebrew/bin:/usr/bin' })
  expect(LABEL).toBe('dev.personal-agent.agentd')
  expect(x).toContain('<string>dev.personal-agent.agentd</string>')
  expect(x).toMatch(/<string>\/n\/node<\/string>\s*<string>\/r\/dist\/main\.js<\/string>\s*<string>run<\/string>/)
  expect(x).toContain('<key>PATH</key>')
  expect(x).toContain('<string>/opt/homebrew/bin:/usr/bin</string>')
  expect(x).toContain('<key>HOME</key>')
  expect(x).toContain('<key>KeepAlive</key>')
  expect(x).toContain('<key>RunAtLoad</key>')
  // 不写的话 launchd 按默认档限资源，起子进程会卡住主线程
  expect(x).toMatch(/<key>ProcessType<\/key>\s*<string>Interactive<\/string>/)
  expect(x).toContain('/Users/u/.personal-agent/logs/agentd.err.log')
  expect(x).toContain('/Users/u/.personal-agent/logs/agentd.out.log')
})

test('plist escapes xml special characters', () => {
  expect(buildPlist({ nodePath: '/a&b/node', mainPath: '/m', home: '/h', path: '<p>' })).toContain('/a&amp;b/node')
})

test('旧进程还没退完时注册会失败：隔一会儿再试，一直不行才报错', async () => {
  let n = 0
  const flaky = async () => {
    if (++n < 3) throw new Error('Input/output error')
    return 'ok'
  }
  await expect(retrying(flaky, 5, 1)).resolves.toBe('ok')
  expect(n).toBe(3)
  await expect(retrying(async () => Promise.reject(new Error('坏了')), 2, 1)).rejects.toThrow('坏了')
})
