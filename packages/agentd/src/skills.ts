import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parse } from "yaml";
import type { SkillEntry } from "@personal-agent/protocol";

/**
 * 列出 claude 在某个目录里能用 `/名字` 调起的 skill 和自定义命令：
 * 用户级 ~/.claude/{skills,commands}、项目级 <cwd>/.claude/{skills,commands}、
 * settings.json 里启用着的插件（名字带「插件名:」前缀）。同名时项目级盖过用户级。
 */
export async function listSkills(
  cwd: string | null,
  home = homedir(),
): Promise<SkillEntry[]> {
  const claude = join(home, ".claude");
  const out = new Map<string, SkillEntry>();
  const add = (list: SkillEntry[]) => {
    for (const s of list) out.set(s.name, s);
  };
  add(await fromSkillsDir(join(claude, "skills"), "user"));
  add(await fromCommandsDir(join(claude, "commands"), "user"));
  for (const p of await enabledPlugins(claude)) {
    add(await fromSkillsDir(join(p.path, "skills"), "plugin", p.name));
    add(await fromCommandsDir(join(p.path, "commands"), "plugin", p.name));
  }
  if (cwd && cwd !== home) {
    add(await fromSkillsDir(join(cwd, ".claude", "skills"), "project"));
    add(await fromCommandsDir(join(cwd, ".claude", "commands"), "project"));
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

type Source = SkillEntry["source"];

/** skills/<目录>/SKILL.md；目录可以是软链 */
async function fromSkillsDir(
  dir: string,
  source: Source,
  prefix?: string,
): Promise<SkillEntry[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const list = await Promise.all(
    names
      .filter((n) => !n.startsWith("."))
      .map(async (n) => {
        const text = await readFile(join(dir, n, "SKILL.md"), "utf8").catch(
          () => null,
        );
        if (text === null) return null;
        const fm = frontmatter(text);
        if (fm["user-invocable"] === false) return null;
        const name =
          typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : n;
        return entry(
          prefix ? `${prefix}:${name}` : name,
          fm.description,
          source,
        );
      }),
  );
  return list.filter((s): s is SkillEntry => s !== null);
}

/** commands/<名字>.md，子目录 a/b.md 调起名是 a:b */
async function fromCommandsDir(
  dir: string,
  source: Source,
  prefix?: string,
  sub: string[] = [],
): Promise<SkillEntry[]> {
  const ents = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: SkillEntry[] = [];
  for (const e of ents) {
    if (e.name.startsWith(".")) continue;
    const full = join(dir, e.name);
    const isDir =
      e.isDirectory() ||
      (e.isSymbolicLink() &&
        (await stat(full).catch(() => null))?.isDirectory());
    if (isDir) {
      if (sub.length < 2)
        out.push(
          ...(await fromCommandsDir(full, source, prefix, [...sub, e.name])),
        );
      continue;
    }
    if (!e.name.endsWith(".md")) continue;
    const text = await readFile(full, "utf8").catch(() => null);
    if (text === null) continue;
    const fm = frontmatter(text);
    const name = [
      ...(prefix ? [prefix] : []),
      ...sub,
      basename(e.name, ".md"),
    ].join(":");
    out.push(entry(name, fm.description ?? firstLine(text), source));
  }
  return out;
}

/** settings.json 的 enabledPlugins 里为 true 的插件，装在哪由 installed_plugins.json 说 */
async function enabledPlugins(
  claude: string,
): Promise<{ name: string; path: string }[]> {
  const settings = await readJson(join(claude, "settings.json"));
  const installed = await readJson(
    join(claude, "plugins", "installed_plugins.json"),
  );
  const enabled = (settings?.enabledPlugins ?? {}) as Record<string, unknown>;
  const plugins = (installed?.plugins ?? {}) as Record<
    string,
    { installPath?: string }[]
  >;
  const out: { name: string; path: string }[] = [];
  for (const [key, on] of Object.entries(enabled)) {
    if (on !== true) continue;
    const path = plugins[key]?.[0]?.installPath;
    if (!path) continue;
    const name = key.split("@")[0];
    out.push({ name, path });
  }
  return out;
}

function entry(name: string, description: unknown, source: Source): SkillEntry {
  const d =
    typeof description === "string"
      ? description.replace(/\s+/g, " ").trim()
      : "";
  return {
    name,
    description: d.length > 200 ? `${d.slice(0, 200)}…` : d,
    source,
  };
}

function frontmatter(text: string): Record<string, unknown> {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  try {
    const v = parse(m[1]);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    // 有的 description 里带冒号没加引号，yaml 解析不了：退回逐行抠
    const out: Record<string, unknown> = {};
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^(name|description):\s*(.*)$/);
      if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, "");
    }
    return out;
  }
}

function firstLine(text: string): string {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  return (
    body
      .split(/\r?\n/)
      .find((l) => l.trim() && !l.startsWith("#"))
      ?.trim() ?? ""
  );
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return null;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}
