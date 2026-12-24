import { execFile } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const LABEL = 'dev.personal-agent.agentd'

export interface PlistOptions {
  nodePath: string
  mainPath: string
  home: string
  path: string
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function buildPlist(o: PlistOptions): string {
  const logs = join(o.home, '.personal-agent', 'logs')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(o.nodePath)}</string>
    <string>${esc(o.mainPath)}</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${esc(o.path)}</string>
    <key>HOME</key>
    <string>${esc(o.home)}</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${esc(o.home)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${esc(join(logs, 'agentd.out.log'))}</string>
  <key>StandardErrorPath</key>
  <string>${esc(join(logs, 'agentd.err.log'))}</string>
</dict>
</plist>
`
}

const run = promisify(execFile)
const plistPath = (home: string) => join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`)
const domain = () => `gui/${process.getuid?.() ?? 501}`

export async function installLaunchd(o: PlistOptions): Promise<string> {
  await mkdir(join(o.home, 'Library', 'LaunchAgents'), { recursive: true })
  await mkdir(join(o.home, '.personal-agent', 'logs'), { recursive: true })
  const file = plistPath(o.home)
  await run('launchctl', ['bootout', `${domain()}/${LABEL}`]).catch(() => {})
  await writeFile(file, buildPlist(o))
  await run('launchctl', ['bootstrap', domain(), file])
  return file
}

export async function uninstallLaunchd(home: string): Promise<void> {
  await run('launchctl', ['bootout', `${domain()}/${LABEL}`]).catch(() => {})
  await rm(plistPath(home), { force: true })
}
