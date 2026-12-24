import { expect, test } from 'vitest'
import { buildPlist, LABEL } from '../src/launchd.js'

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
  expect(x).toContain('/Users/u/.personal-agent/logs/agentd.err.log')
  expect(x).toContain('/Users/u/.personal-agent/logs/agentd.out.log')
})

test('plist escapes xml special characters', () => {
  expect(buildPlist({ nodePath: '/a&b/node', mainPath: '/m', home: '/h', path: '<p>' })).toContain('/a&amp;b/node')
})
