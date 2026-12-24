// 本机各仓库的 worktree 清单：给 agent 判断「这个会话说的是哪个分支上的功能」。
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  Task,
  Workspace,
  WorkspaceRequest,
  Worktree,
} from "@personal-agent/protocol";

/** 在 cwd 下跑 git，返回 stdout */
export type GitExec = (args: string[], cwd: string) => Promise<string>;

/** 拉远端、签出整个仓库（shop-console 一万多个文件）要几十秒，15 秒会被中途杀掉，留下半成品 worktree */
const SLOW_GIT_MS = 5 * 60_000;
const isSlowGit = (args: string[]) =>
  args[0] === "fetch" || (args[0] === "worktree" && args[1] === "add");

export const gitExec: GitExec = async (args, cwd) =>
  (
    await promisify(execFile)("git", args, {
      cwd,
      timeout: isSlowGit(args) ? SLOW_GIT_MS : 15_000,
      maxBuffer: 4 * 1024 * 1024,
    })
  ).stdout;

export type WorktreeInfo = Worktree;

/** 同时跑的 git 进程上限：几十个 worktree 一起 git status 会把磁盘和 agentd 主线程（spawn 是同步的）都挤满 */
export const GIT_CONCURRENCY = 4;

/** 按顺序映射，最多 limit 个同时进行 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

export const expandHome = (p: string) =>
  p === "~"
    ? homedir()
    : p.startsWith("~/")
      ? resolve(homedir(), p.slice(2))
      : resolve(p);

/** 解析 `git worktree list --porcelain` */
export function parseWorktreeList(
  out: string,
): { path: string; branch: string | null }[] {
  const list: { path: string; branch: string | null }[] = [];
  for (const block of out.split(/\n\s*\n/)) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.includes("bare")) continue;
    const ref = lines.find((l) => l.startsWith("branch "))?.slice(7) ?? null;
    list.push({ path, branch: ref ? ref.replace(/^refs\/heads\//, "") : null });
  }
  return list;
}

export const meegleIdOf = (branch: string | null): string | null =>
  branch?.match(/(?:^|[/-])m-(\d{6,})(?:-|$)/)?.[1] ?? null;

/** 提交说明里写到的需求号（m-<id>），按出现次数从多到少，去掉分支名自己的那个 */
export function meegleIdsInSubjects(
  subjects: string,
  own: string | null,
): string[] {
  const count = new Map<string, number>();
  for (const m of subjects.matchAll(/(?:^|[^A-Za-z0-9])m-(\d{6,})/g))
    if (m[1] !== own) count.set(m[1], (count.get(m[1]) ?? 0) + 1);
  return [...count].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

/** 只看分支自己的提交，翻太多没意义 */
const RELATED_LOG_LIMIT = 300;

const TEMP_ROOTS = [
  "/tmp/",
  "/private/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];
const inTemp = (p: string) => TEMP_ROOTS.some((r) => p.startsWith(r));

/** Claude Code 自己开的临时 worktree、其他会话在临时目录里开的 worktree（仓库本身不在临时目录时）都不算 */
export const isScratch = (path: string, repoPath: string) =>
  path.includes("/.claude/worktrees/") || (inTemp(path) && !inTemp(repoPath));

export async function listWorktrees(
  repos: string[],
  git: GitExec = gitExec,
): Promise<WorktreeInfo[]> {
  const result: WorktreeInfo[] = [];
  for (const raw of repos) {
    const repoPath = expandHome(raw);
    if (!existsSync(repoPath)) continue;
    let entries: { path: string; branch: string | null }[];
    try {
      entries = parseWorktreeList(
        await git(["worktree", "list", "--porcelain"], repoPath),
      );
    } catch {
      continue;
    }
    // 主分支：先比远端的，没有远端再比本地的
    const mainBranch = entries[0]?.branch ?? null;
    const items = await mapLimit(
      entries.filter(
        (e, i) =>
          i === 0 || (!isScratch(e.path, repoPath) && existsSync(e.path)),
      ),
      GIT_CONCURRENCY,
      async (e, i): Promise<WorktreeInfo> => {
        const ownLog = (base: string) =>
          git(
            [
              "log",
              "--format=%s",
              "-n",
              String(RELATED_LOG_LIMIT),
              "HEAD",
              "--not",
              base,
            ],
            e.path,
          );
        const ownSubjects =
          i === 0 || !mainBranch || !e.branch
            ? Promise.resolve("")
            : ownLog(`refs/remotes/origin/${mainBranch}`)
                .catch(() => ownLog(mainBranch))
                .catch(() => "");
        const [log, status, subjects] = await Promise.all([
          git(["log", "-1", "--format=%cI%x09%s"], e.path).catch(() => ""),
          git(["status", "--porcelain", "--untracked-files=all"], e.path).catch(
            () => "",
          ),
          ownSubjects,
        ]);
        const [at, ...subject] = log.trim().split("\t");
        const meegleId = meegleIdOf(e.branch);
        return {
          repo: basename(repoPath),
          repoPath,
          path: e.path,
          branch: e.branch,
          main: i === 0,
          meegleId,
          relatedMeegleIds: meegleIdsInSubjects(subjects, meegleId),
          lastCommitAt: at || null,
          lastSubject: subject.join("\t") || null,
          dirty: status.split("\n").filter((l) => l.trim()).length,
        };
      },
    );
    result.push(...items);
  }
  return result;
}

/**
 * 只列出各仓库现存的 worktree（路径 + 仓库名），不跑 log / status：侧边栏的行以它为准，
 * 跟有没有任务无关——worktree 不主动删就一直在。主仓本身也算一行，Claude Code 的临时 worktree 不算。
 */
export async function listWorktreePaths(
  repos: string[],
  git: GitExec = gitExec,
): Promise<{ path: string; repo: string }[]> {
  const out: { path: string; repo: string }[] = [];
  for (const raw of repos) {
    const repoPath = expandHome(raw);
    if (!existsSync(repoPath)) continue;
    try {
      const entries = parseWorktreeList(
        await git(["worktree", "list", "--porcelain"], repoPath),
      );
      for (const [i, e] of entries.entries())
        if (i === 0 || (!isScratch(e.path, repoPath) && existsSync(e.path)))
          out.push({ path: e.path, repo: basename(repoPath) });
    } catch {
      continue;
    }
  }
  return out;
}

/** 按关键词粗筛：任一词命中分支名、路径或最近提交说明即保留；没给词就全留 */
export function filterWorktrees(
  list: WorktreeInfo[],
  query?: string,
): WorktreeInfo[] {
  const words = (query ?? "")
    .toLowerCase()
    .split(/[\s,，]+/)
    .filter(Boolean);
  if (words.length === 0) return list;
  return list.filter((w) => {
    const hay =
      `${w.repo} ${w.branch ?? ""} ${w.path} ${w.lastSubject ?? ""} ${w.meegleId ?? ""}`.toLowerCase();
    return words.some((x) => hay.includes(x));
  });
}

/** 校验 agent 给的路径确实是某个仓库的 worktree（不接受随便一个目录） */
export async function findWorktree(
  repos: string[],
  path: string,
  git: GitExec = gitExec,
): Promise<WorktreeInfo | null> {
  const target = expandHome(path).replace(/\/+$/, "");
  return (
    (await listWorktrees(repos, git)).find((w) => w.path === target) ?? null
  );
}

/**
 * 某个目录（可能是 worktree 里的子目录）落在哪个 worktree 上：先找它所在 git 仓库的根，再核验是 config.yaml 里仓库的 worktree。
 * 不在仓库里、或者是别处的仓库，返回 null。
 */
export async function worktreeAt(
  repos: string[],
  dir: string,
  git: GitExec = gitExec,
): Promise<WorktreeInfo | null> {
  let top: string;
  try {
    top = (await git(["rev-parse", "--show-toplevel"], expandHome(dir))).trim();
  } catch {
    return null;
  }
  return top ? findWorktree(repos, top, git) : null;
}

/**
 * 任务里 claude cd 进了某个 worktree，要不要把任务挂过去（侧边栏、改动页、新开终端都跟着走）：
 * - 还没挂 worktree：挂上（原来的补挂逻辑）
 * - 进的是主仓：不挂（多半是去翻代码、建 worktree）
 * - 原来挂在主仓上：挂到这个 worktree（真正干活的地方）
 * - 这个 worktree 是任务开始后才建的（agent 自己 git worktree add 的）：挂过去
 * 其余（cd 进别的已有 worktree，比如去老仓翻代码）不动。
 *
 * 从默认目录起跑、中途补挂的任务（hints.adopted），挂的那个本来就是猜的（第一次 cd 去哪就挂哪），按更强的依据纠正：
 * - use_worktree 认定过的（hints.pinned）：只认它
 * - 任务明确指向某条 Meegle 需求（hints.meegleId）：只认这条需求的 worktree
 * - 都没有：在新 worktree 里连着干了几步活（hints.stayed，不是路过）就改挂
 * 2026-12-15：阿哲问商家导入的 Slack 任务先 cd 进 另一个需求的 worktree 看了一眼就被锁在那里，界面上两个需求混在一个任务里。
 */
/** 任务原话里只提到一条 Meegle 需求链接时它的 ID（缺陷号对不上 m-<需求号> 分支，不算；提示模板里的 m-xxxx 示例也不算） */
export function storyIdIn(text: string): string | null {
  const ids = new Set(
    [...text.matchAll(/\/story\/detail\/(\d+)(?!\d)/g)].map((m) => m[1]!),
  );
  return ids.size === 1 ? [...ids][0]! : null;
}

export interface MoveHints {
  adopted?: boolean;
  pinned?: string | null;
  meegleId?: string | null;
  stayed?: boolean;
}

/**
 * 一个任务的改挂依据。pinned 是会话 use_worktree 认定过的 worktree，stayed 是钩子连着几次都报在这个目录里。
 * adopted：任务带着 worktree 起跑时 cwd 就是它的 path，不一致说明是中途 cd 进去补挂的。
 */
export function moveHintsOf(
  task: Pick<Task, "cwd" | "workspace" | "objectKey" | "prompt">,
  pinned: string | null,
  stayed: boolean,
): MoveHints {
  return {
    adopted: !!task.workspace && task.workspace.path !== task.cwd,
    pinned,
    meegleId: task.objectKey?.match(/^meegle:(\d+)$/)?.[1] ?? storyIdIn(task.prompt),
    stayed,
  }
}

export function shouldMoveWorkspace(
  current: Workspace | null | undefined,
  next: WorktreeInfo,
  taskCreatedAt: string,
  bornAt: Date | null,
  hints: MoveHints = {},
): boolean {
  if (current?.path === next.path) return false;
  const bornDuringTask =
    bornAt !== null && bornAt.getTime() >= new Date(taskCreatedAt).getTime();
  const guessed = !current || hints.adopted === true;
  if (guessed && hints.pinned) return next.path === hints.pinned;
  if (guessed && hints.meegleId) {
    if (meegleIdOf(next.branch) === hints.meegleId)
      return meegleIdOf(current?.branch ?? null) !== hints.meegleId;
    if (meegleIdOf(current?.branch ?? null) === hints.meegleId) return false;
    return !next.main && bornDuringTask;
  }
  if (!current) return true;
  if (next.main) return false;
  if (current.path === current.repoPath) return true;
  if (hints.adopted && hints.stayed) return true;
  return bornDuringTask;
}

export function toWorkspace(w: WorktreeInfo): Workspace {
  return {
    path: w.path,
    repo: w.repo,
    repoPath: w.repoPath,
    branch: w.branch,
    exists: true,
  };
}

export const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

export function validBranch(branch: string): boolean {
  return (
    BRANCH_RE.test(branch) &&
    !branch.includes("..") &&
    !branch.startsWith("-") &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".lock")
  );
}

/** repo 可以是主仓目录名或路径，只认 config.yaml 的 repos 里有的 */
export function findRepo(repos: string[], repo: string): string | null {
  return (
    repos
      .map(expandHome)
      .find((r) => basename(r) === repo || r === expandHome(repo)) ?? null
  );
}

/**
 * 新 worktree 放哪：沿用这个仓库已有 worktree 最常见的上级目录（例如 ~/code/shop-console-wt），
 * 一个都没有时用「主仓旁边的 <仓库名>-wt」。目录名是分支名把 / 换成 -。
 */
export function newWorktreePath(
  repoPath: string,
  branch: string,
  existing: WorktreeInfo[],
): string {
  const counts = new Map<string, number>();
  for (const w of existing) {
    if (w.repoPath !== repoPath || w.main) continue;
    const parent = dirname(w.path);
    if (parent === dirname(repoPath)) continue; // 和主仓并排的不算约定目录
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  const parent =
    [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ??
    join(dirname(repoPath), `${basename(repoPath)}-wt`);
  return join(parent, worktreeDirName(repoPath, branch, existing));
}

/** 分支名去掉第一段类型前缀：feat/m-1-x → m-1-x；没有斜杠的原样返回 */
const stripType = (branch: string) =>
  branch.includes("/") ? branch.slice(branch.indexOf("/") + 1) : branch;

/**
 * 目录名跟这个仓库已有 worktree 的习惯走：shop-admin 是 feat/m-1-x → m-1-x（去掉类型前缀），
 * shop-console 是 feat/x → feat-x（斜杠换横杠）。两种都对不上或没有样本时按斜杠换横杠。
 */
export function worktreeDirName(
  repoPath: string,
  branch: string,
  existing: WorktreeInfo[],
): string {
  let strip = 0;
  let keep = 0;
  for (const w of existing) {
    if (w.repoPath !== repoPath || w.main || !w.branch?.includes("/")) continue;
    const name = basename(w.path);
    if (name === stripType(w.branch).replace(/\//g, "-")) strip++;
    else if (name === w.branch.replace(/\//g, "-")) keep++;
  }
  return (strip > keep ? stripType(branch) : branch).replace(/\//g, "-");
}

/** origin 的默认分支（origin/HEAD 指向的），取不到时依次试 main、master */
async function originDefault(repoPath: string, git: GitExec): Promise<string> {
  const head = (
    await git(
      ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
      repoPath,
    ).catch(() => "")
  ).trim();
  if (head) return head.replace(/^refs\/remotes\//, "");
  for (const b of ["main", "master"]) {
    const ok = await git(
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`],
      repoPath,
    ).then(
      () => true,
      () => false,
    );
    if (ok) return `origin/${b}`;
  }
  throw new Error(`找不到 ${basename(repoPath)} 的 origin 默认分支`);
}

/** agentd 自己开 worktree：先 fetch，再基于 origin 的默认分支新建分支。agent 不能自己开。 */
export async function createWorktree(
  repos: string[],
  repo: string,
  branch: string,
  git: GitExec = gitExec,
): Promise<WorktreeInfo> {
  const repoPath = findRepo(repos, repo);
  if (!repoPath) throw new Error(`仓库 ${repo} 不在 config.yaml 的 repos 里`);
  if (!validBranch(branch)) throw new Error(`分支名不合法：${branch}`);
  const existing = await listWorktrees(repos, git);
  if (existing.some((w) => w.repoPath === repoPath && w.branch === branch))
    throw new Error(`${branch} 已经有 worktree 了，直接选它`);
  const path = newWorktreePath(repoPath, branch, existing);
  if (existsSync(path)) throw new Error(`${path} 已经存在`);
  const branchExists = await git(
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    repoPath,
  ).then(
    () => true,
    () => false,
  );
  if (branchExists)
    throw new Error(
      `本地已有分支 ${branch}，但没有 worktree；先在终端里处理它`,
    );
  await git(["fetch", "origin"], repoPath);
  const base = await originDefault(repoPath, git);
  try {
    await git(
      ["worktree", "add", "--no-track", "-b", branch, path, base],
      repoPath,
    );
  } catch (e) {
    // 建到一半失败（超时、磁盘、hook）：目录和分支都是这次刚建的，清掉，下次能用同一个分支名重来
    await git(["worktree", "remove", "--force", path], repoPath).catch(
      () => {},
    );
    await rm(path, { recursive: true, force: true }).catch(() => {});
    await git(["worktree", "prune"], repoPath).catch(() => {});
    await git(["branch", "-D", branch], repoPath).catch(() => {});
    throw e;
  }
  const made = (await listWorktrees([repoPath], git)).find(
    (w) => w.path === path,
  );
  if (!made) throw new Error(`建好了 ${path}，但在 worktree 清单里找不到它`);
  return made;
}

/** 把派活请求变成确定的 workspace：已有的要核验是本机仓库的 worktree，新开的由 agentd 建好 */
export async function resolveWorkspace(
  repos: string[],
  req: WorkspaceRequest,
  git: GitExec = gitExec,
): Promise<Workspace> {
  if ("path" in req) {
    const w = await findWorktree(repos, req.path, git);
    if (!w) throw new Error(`${req.path} 不是 config.yaml 里仓库的 worktree`);
    return toWorkspace(w);
  }
  return toWorkspace(await createWorktree(repos, req.repo, req.branch, git));
}

/**
 * 派活落到一个 worktree：落成确定的 workspace（新开分支由 agentd 建）。
 * 同一个 worktree 可以同时跑多个任务，各开各的终端；提示词里会让它们只动自己相关的文件。
 */
export async function claimWorkspace(
  req: WorkspaceRequest,
  deps: { resolve: (req: WorkspaceRequest) => Promise<Workspace> },
): Promise<Workspace> {
  return deps.resolve(req);
}

/** 挪开待删的 worktree 目录的后缀：同目录下改名是瞬间的，真正的删除在后台慢慢做 */
const REMOVING = ".removing-";

/** 清掉同一目录下上次没删完的（agentd 中途重启留下的） */
async function sweepRemoving(dir: string): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const n of names)
    if (n.startsWith(".") && n.includes(REMOVING))
      void rm(join(dir, n), { recursive: true, force: true }).catch(() => {});
}

/**
 * 删掉一个 worktree（分支留着，以后还能再开）：
 * 目录还在：没 force 时先查有没有未提交改动（含未跟踪文件），有就拒删；再把目录改名挪开、prune 掉 git 里的登记，
 * 挪开的目录在后台删。不用 `git worktree remove`：它逐个文件删，装过依赖的 worktree（shop-console 八万多个文件）
 * 要几十秒，超时被杀会留下删了一半、登记还在的残骸。
 * 目录已经没了就只 prune。主仓本身不能删；不认识的目录不碰。
 */
export async function removeWorktree(
  repos: string[],
  path: string,
  opts: { force?: boolean } = {},
  git: GitExec = gitExec,
): Promise<void> {
  const target = expandHome(path).replace(/\/+$/, "");
  for (const raw of repos) {
    const repoPath = expandHome(raw);
    if (!existsSync(repoPath)) continue;
    if (target === repoPath) throw new Error("主仓本身不能删");
    let entries: { path: string; branch: string | null }[];
    try {
      entries = parseWorktreeList(
        await git(["worktree", "list", "--porcelain"], repoPath),
      );
    } catch {
      continue;
    }
    const i = entries.findIndex((e) => e.path === target);
    if (i === 0) throw new Error("主仓本身不能删");
    if (i < 0) continue;
    if (!existsSync(target)) {
      await git(["worktree", "prune"], repoPath);
      return;
    }
    if (!opts.force && (await git(["status", "--porcelain"], target)).trim())
      throw new Error("有未提交的改动，确认丢弃后再删");
    const trash = join(
      dirname(target),
      `.${basename(target)}${REMOVING}${Date.now()}`,
    );
    await rename(target, trash);
    await git(["worktree", "prune"], repoPath);
    void rm(trash, { recursive: true, force: true }).catch(() => {});
    void sweepRemoving(dirname(target));
    return;
  }
  // git 里没登记、目录也没了：已经删干净了，只剩侧边栏的记录
  if (existsSync(target))
    throw new Error(`${target} 不是 config.yaml 里仓库的 worktree`);
}

export type Run = (file: string, args: string[]) => Promise<void>;
const run: Run = async (file, args) => {
  await promisify(execFile)(file, args, { timeout: 20_000 });
};

/** 在 Finder 里打开一个 worktree；只认本机仓库的 worktree，不接受随便一个目录 */
export async function openWorktree(
  repos: string[],
  path: string,
  _app: "finder",
  git: GitExec = gitExec,
  exec: Run = run,
): Promise<void> {
  const w = await findWorktree(repos, path, git);
  if (!w) throw new Error(`${path} 不是 config.yaml 里仓库的 worktree`);
  await exec("open", [w.path]);
}
