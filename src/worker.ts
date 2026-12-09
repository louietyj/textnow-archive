/**
 * Cloudflare Worker entry point.
 *
 *   POST /ingest/notification  A TextNow notification from the phone ({title, text, posted_at}).
 *                              INGEST_TOKEN: the phone holds it, so it can add notifications only.
 *   POST /ingest/batch         An import part ({kind: "har"|"ccpa"|"retract", ...}). ADMIN_TOKEN.
 *   POST /admin/rebuild        Replay the journal ({reset?, after_seq?, max?}). ADMIN_TOKEN.
 *   POST /mcp                  Read tools over stateless Streamable HTTP. MCP_AUTH_TOKEN.
 *
 * Every write goes to the append-only journal first (src/project.ts). A missing secret fails closed.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { hasToken } from "./core/auth.js";
import type { D1Like } from "./db.js";
import { buildServer } from "./mcp/server.js";
import { Archive } from "./project.js";
import { Reader } from "./read.js";

export interface Env {
  DB: D1Like;
  INGEST_TOKEN?: string;
  ADMIN_TOKEN?: string;
  MCP_AUTH_TOKEN?: string;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function authorized(request: Request, secret: string | undefined, name: string): Promise<Response | null> {
  if (!secret) return json({ error: "server_misconfigured", message: `${name} is not set` }, 500);
  if (!(await hasToken(request, secret))) return json({ error: "unauthorized" }, 401);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  return null;
}

async function handleNotification(request: Request, env: Env): Promise<Response> {
  const denied = await authorized(request, env.INGEST_TOKEN, "INGEST_TOKEN");
  if (denied) return denied;
  let body: { title?: unknown; text?: unknown; posted_at?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (typeof body.title !== "string" || typeof body.text !== "string"
      || (typeof body.posted_at !== "string" && typeof body.posted_at !== "number")) {
    return json({ error: "bad_request", message: "needs title, text, posted_at" }, 400);
  }
  // The phone can only add notifications: the journal entry is rebuilt from these fields alone.
  const payload = JSON.stringify({ kind: "notif", title: body.title, text: body.text, posted_at: body.posted_at });
  return json(await new Archive(env.DB).append(payload));
}

async function handleBatch(request: Request, env: Env): Promise<Response> {
  const denied = await authorized(request, env.ADMIN_TOKEN, "ADMIN_TOKEN");
  if (denied) return denied;
  const text = await request.text();
  try {
    const kind = (JSON.parse(text) as { kind?: unknown }).kind;
    if (kind !== "har" && kind !== "ccpa" && kind !== "retract") {
      return json({ error: "bad_request", message: "kind must be har, ccpa or retract" }, 400);
    }
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  return json(await new Archive(env.DB).append(text));
}

async function handleRebuild(request: Request, env: Env): Promise<Response> {
  const denied = await authorized(request, env.ADMIN_TOKEN, "ADMIN_TOKEN");
  if (denied) return denied;
  const body = (await request.json().catch(() => ({}))) as { reset?: boolean; after_seq?: number; max?: number };
  return json(await new Archive(env.DB).rebuild({ reset: body.reset, afterSeq: body.after_seq, max: body.max }));
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  if (!env.MCP_AUTH_TOKEN) return json({ error: "server_misconfigured", message: "MCP_AUTH_TOKEN is not set" }, 500);
  if (!(await hasToken(request, env.MCP_AUTH_TOKEN))) return json({ error: "unauthorized" }, 401);
  const server = buildServer(new Reader(env.DB));
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close().catch(() => undefined);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      switch (new URL(request.url).pathname) {
        case "/":
        case "/health":
          return new Response("ok\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
        case "/ingest/notification":
          return await handleNotification(request, env);
        case "/ingest/batch":
          return await handleBatch(request, env);
        case "/admin/rebuild":
          return await handleRebuild(request, env);
        case "/mcp":
          return await handleMcp(request, env);
        default:
          return json({ error: "not_found" }, 404);
      }
    } catch (error) {
      console.error("request failed", (error as Error).message);
      return json({ error: "internal", message: (error as Error).message }, 500);
    }
  },
};
