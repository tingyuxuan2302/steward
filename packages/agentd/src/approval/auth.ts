// 审批系统（config.yaml 的 approval.origin）的 MCP：标准 OAuth（自动注册客户端 + PKCE + refresh_token）。
// `agentd approval login` 在浏览器里登录一次，凭据存进 macOS 钥匙串；之后 agentd 用 refresh_token 自己续期。
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { approvalOrigin } from "./settings.js";
import { security, type SecurityExec } from "../slack/token.js";

const approvalMcp = () => `${approvalOrigin()}/mcp`;
/** 只要读：查审批单状态，不替你审批 */
const SCOPE = "mcp:read";
const SERVICE = "personal-agent.approval";
const ACCOUNT = "oauth";
const LOGIN_TIMEOUT_MS = 5 * 60_000;

export interface ApprovalCreds {
  clientId: string;
  accessToken: string;
  refreshToken: string | null;
  /** access token 过期时间（毫秒时间戳）；不知道为 null */
  expiresAt: number | null;
}

export async function readCreds(
  exec: SecurityExec = security,
): Promise<ApprovalCreds | null> {
  try {
    const raw = (
      await exec(["find-generic-password", "-a", ACCOUNT, "-s", SERVICE, "-w"])
    ).stdout.trim();
    return raw ? (JSON.parse(raw) as ApprovalCreds) : null;
  } catch {
    return null;
  }
}

export async function saveCreds(
  c: ApprovalCreds,
  exec: SecurityExec = security,
): Promise<void> {
  await exec([
    "add-generic-password",
    "-U",
    "-a",
    ACCOUNT,
    "-s",
    SERVICE,
    "-w",
    JSON.stringify(c),
  ]);
}

export async function deleteCreds(
  exec: SecurityExec = security,
): Promise<void> {
  await exec(["delete-generic-password", "-a", ACCOUNT, "-s", SERVICE]).catch(
    () => {},
  );
}

const b64url = (b: Buffer) => b.toString("base64url");

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

async function tokenRequest(
  body: Record<string, string>,
  doFetch: typeof fetch,
): Promise<TokenResponse> {
  const res = await doFetch(`${approvalOrigin()}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || !json.access_token)
    throw new Error(
      `审批系统换 token 失败：${json.error_description ?? json.error ?? `HTTP ${res.status}`}`,
    );
  return json;
}

const toCreds = (
  clientId: string,
  t: TokenResponse,
  prevRefresh: string | null = null,
): ApprovalCreds => ({
  clientId,
  accessToken: t.access_token,
  refreshToken: t.refresh_token ?? prevRefresh,
  expiresAt: t.expires_in ? Date.now() + t.expires_in * 1000 : null,
});

/** 浏览器登录：本机起一个回调端口，注册客户端，打开授权页，拿 code 换 token 存钥匙串 */
export async function login(
  opts: {
    open?: (url: string) => void;
    fetch?: typeof fetch;
    exec?: SecurityExec;
    log?: (s: string) => void;
  } = {},
): Promise<ApprovalCreds> {
  const doFetch = opts.fetch ?? fetch;
  const log = opts.log ?? console.log;
  const open = opts.open ?? ((url: string) => void execFile("open", [url]));
  const state = b64url(randomBytes(16));
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());

  let onCode!: (code: string) => void;
  let onFail!: (e: Error) => void;
  const gotCode = new Promise<string>((res, rej) => {
    onCode = res;
    onFail = rej;
  });
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const err = u.searchParams.get("error");
    const ok =
      !err &&
      u.searchParams.get("state") === state &&
      u.searchParams.get("code");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      ok
        ? "<p>personal-agent: approval login OK, you can close this page.</p>"
        : "<p>personal-agent: approval login failed.</p>",
    );
    if (ok) onCode(u.searchParams.get("code")!);
    else
      onFail(
        new Error(
          `授权没有完成：${u.searchParams.get("error_description") ?? err ?? "state 不匹配"}`,
        ),
      );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const timer = setTimeout(
    () => onFail(new Error("5 分钟内没有完成浏览器授权")),
    LOGIN_TIMEOUT_MS,
  );
  try {
    const reg = await doFetch(`${approvalOrigin()}/oauth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_name: "personal-agent agentd",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: SCOPE,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const client = (await reg.json().catch(() => ({}))) as {
      client_id?: string;
      error_description?: string;
    };
    if (!reg.ok || !client.client_id)
      throw new Error(
        `审批系统注册客户端失败：${client.error_description ?? `HTTP ${reg.status}`}`,
      );
    const auth = new URL(`${approvalOrigin()}/oauth/authorize`);
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: redirectUri,
      scope: SCOPE,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: approvalMcp(),
    }))
      auth.searchParams.set(k, v);
    log(`在浏览器里完成授权（没自动打开就手动打开）：\n${auth}`);
    open(auth.toString());
    const code = await gotCode;
    const t = await tokenRequest(
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: approvalMcp(),
      },
      doFetch,
    );
    const creds = toCreds(client.client_id, t);
    await saveCreds(creds, opts.exec);
    return creds;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/** 拿一个可用的 access token：快过期了先用 refresh_token 续，续完的新凭据写回钥匙串。没登录返回 null */
export async function accessToken(
  opts: { fetch?: typeof fetch; exec?: SecurityExec; now?: () => number } = {},
): Promise<string | null> {
  const c = await readCreds(opts.exec);
  if (!c) return null;
  const now = opts.now?.() ?? Date.now();
  if (c.expiresAt === null || c.expiresAt - now > 60_000) return c.accessToken;
  if (!c.refreshToken)
    throw new Error("审批系统登录已过期，重新运行 agentd approval login");
  const t = await tokenRequest(
    {
      grant_type: "refresh_token",
      refresh_token: c.refreshToken,
      client_id: c.clientId,
      resource: approvalMcp(),
    },
    opts.fetch ?? fetch,
  ).catch((e: Error) => {
    throw new Error(`${e.message}；重新运行 agentd approval login`);
  });
  const next = toCreds(c.clientId, t, c.refreshToken);
  await saveCreds(next, opts.exec);
  return next.accessToken;
}

/** MCP 回包可能是 JSON，也可能是 SSE（data: 行） */
function parseRpc(
  body: string,
): { result?: unknown; error?: { message?: string } } | null {
  const lines = body.trimStart().startsWith("{")
    ? [body]
    : body
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5));
  for (const l of lines) {
    const msg = JSON.parse(l) as {
      id?: unknown;
      result?: unknown;
      error?: { message?: string };
    };
    if (msg.result !== undefined || msg.error) return msg;
  }
  return null;
}

/** 调一次审批系统 MCP：先 initialize 拿会话，再发请求 */
export async function approvalRpc(
  method: string,
  params: Record<string, unknown> = {},
  opts: { fetch?: typeof fetch; exec?: SecurityExec } = {},
): Promise<unknown> {
  const doFetch = opts.fetch ?? fetch;
  const token = await accessToken(opts);
  if (!token) throw new Error("没有登录审批系统：运行 agentd approval login");
  let session: string | null = null;
  let id = 0;
  const send = async (
    m: string,
    p: Record<string, unknown>,
    notify = false,
  ) => {
    const res = await doFetch(approvalMcp(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
        ...(session ? { "Mcp-Session-Id": session } : {}),
      },
      body: JSON.stringify(
        notify
          ? { jsonrpc: "2.0", method: m, params: p }
          : { jsonrpc: "2.0", id: ++id, method: m, params: p },
      ),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401)
      throw new Error(
        "审批系统拒绝了凭据（401）：重新运行 agentd approval login",
      );
    if (!res.ok) throw new Error(`审批系统 MCP 返回 HTTP ${res.status}`);
    session = res.headers.get("mcp-session-id") ?? session;
    if (notify) return null;
    const msg = parseRpc(await res.text());
    if (!msg) throw new Error("审批系统 MCP 没有返回结果");
    if (msg.error)
      throw new Error(`审批系统 MCP：${msg.error.message ?? "调用失败"}`);
    return msg.result;
  };
  await send("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "personal-agent", version: "0.1.0" },
  });
  await send("notifications/initialized", {}, true);
  return send(method, params);
}
