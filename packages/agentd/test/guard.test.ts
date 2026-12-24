import { expect, test } from "vitest";
import { classify } from "../src/guard/classify.js";
import { evaluate, type GuardContext } from "../src/guard/guard.js";

const ctx = (o: Partial<GuardContext> = {}): GuardContext => ({
  paused: false,
  protectedBranches: ["master", "main", "release*", "sit*"],
  cwd: "/repo",
  currentBranch: async () => "feat/x",
  ...o,
});

test.each([
  ["Bash", { command: "git push origin feat/x" }, true],
  ["Bash", { command: "git status" }, false],
  ["Bash", { command: "curl -s https://a.b/c" }, false],
  ["Bash", { command: "curl -X POST https://a.b/c" }, true],
  ["Bash", { command: "curl https://a.b/c -d a=1" }, true],
  ["Bash", { command: "gh pr create --fill" }, true],
  ["Bash", { command: "gh pr view 12" }, false],
  ["Bash", { command: "glab mr create -f" }, true],
  ["Bash", { command: "npm test && git push origin feat/a" }, true],
  ["mcp__plugin_slack_slack__slack_send_message", {}, true],
  ["mcp__plugin_slack_slack__slack_read_channel", {}, false],
  ["mcp__claude-in-chrome__computer", {}, true],
  ["mcp__claude-in-chrome__read_page", {}, false],
  ["Edit", { file_path: "/x" }, false],
  ["Read", { file_path: "/x" }, false],
])("classify %s %j", (tool, input, external) => {
  expect(classify(tool, input).external).toBe(external);
});

test("classify kinds and summary", () => {
  expect(classify("Bash", { command: "git push origin feat/x" })).toEqual({
    external: true,
    kind: "bash",
    summary: "git push origin feat/x",
  });
  expect(classify("mcp__claude-in-chrome__form_input", {}).kind).toBe(
    "browser",
  );
  expect(classify("mcp__x__create_thing", {}).kind).toBe("mcp");
  expect(
    classify("Bash", { command: "echo " + "a".repeat(300) }).summary.length,
  ).toBe(120);
});

test.each([
  ["git push origin master", null, "禁止推送到受保护分支 master"],
  [
    "git push origin HEAD:release/2026-11",
    null,
    "禁止推送到受保护分支 release/2026-11",
  ],
  ["git push -f origin feat/x", null, "禁止 force push"],
  ["git push --force-with-lease origin feat/x", null, "禁止 force push"],
  ["git push origin +feat/x", null, "禁止 force push"],
  ["git push", "sit", "禁止推送到受保护分支 sit"],
  ["git push origin", "main", "禁止推送到受保护分支 main"],
  ["git push", null, "无法确定推送目标分支"],
  [
    "npm run build && git push origin master",
    null,
    "禁止推送到受保护分支 master",
  ],
])("deny %s", async (cmd, branch, reason) => {
  expect(
    await evaluate(
      "Bash",
      { command: cmd },
      ctx({ currentBranch: async () => branch }),
    ),
  ).toEqual({ allow: false, reason });
});

test("allow push to feature branch and canary lane", async () => {
  expect(
    await evaluate("Bash", { command: "git push origin feat/m-1-x" }, ctx()),
  ).toEqual({ allow: true });
  expect(
    await evaluate("Bash", { command: "git push origin canary1-foo" }, ctx()),
  ).toEqual({ allow: true });
  expect(
    await evaluate("Bash", { command: "git push -u origin feat/a" }, ctx()),
  ).toEqual({ allow: true });
  expect(
    await evaluate(
      "Bash",
      { command: "git push --force-with-lease=feat/a:abc123 origin feat/a" },
      ctx(),
    ),
  ).toEqual({ allow: true });
});

test("paused blocks external but not local", async () => {
  expect(
    await evaluate(
      "mcp__plugin_slack_slack__slack_send_message",
      {},
      ctx({ paused: true }),
    ),
  ).toEqual({
    allow: false,
    reason: "总开关已关闭",
  });
  expect(
    await evaluate("Read", { file_path: "/x" }, ctx({ paused: true })),
  ).toEqual({ allow: true });
});

test("bare push after cd uses the cd target to resolve the branch", async () => {
  const branches: Record<string, string> = {
    "/repo": "feat/x",
    "/other": "master",
  };
  const c = ctx({ currentBranch: async (cwd) => branches[cwd] ?? null });
  expect(
    await evaluate("Bash", { command: "cd /other && git push" }, c),
  ).toEqual({ allow: false, reason: "禁止推送到受保护分支 master" });
  expect(
    await evaluate("Bash", { command: "git -C /other push origin HEAD" }, c),
  ).toEqual({ allow: false, reason: "禁止推送到受保护分支 master" });
  expect(
    await evaluate(
      "Bash",
      { command: "cd sub && git push" },
      ctx({
        currentBranch: async (cwd) => (cwd === "/repo/sub" ? "main" : "feat/x"),
      }),
    ),
  ).toEqual({
    allow: false,
    reason: "禁止推送到受保护分支 main",
  });
});

test("bash summary points at the write sub-command, not a leading cd", () => {
  expect(
    classify("Bash", {
      command: "cd /very/long/path && git push origin master",
    }).summary,
  ).toBe("git push origin master");
});
