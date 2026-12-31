import { production } from "./environment.ts";
import { resumeMail } from "./services.ts";
import { startScheduler } from "./schedules.ts";
import { resumeDeliveries } from "./actions.ts";
import { handleHttp } from "./http.ts";
import { runFunction } from "./runtime.ts";
import {
  deleteFunction,
  getFunction,
  insertFunction,
  listFunctions,
  updateFunction,
} from "./db.ts";
import { handleMcpMessages, handleMcpSse, initMcp } from "./mcp.ts";

type ExecContext = {
  name: string;
  url: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  rawHeaders: Array<[string, string]>;
  body: string;
  json: unknown | null;
  query: Record<string, string>;
  now: string;
};

const hostname = Deno.env.get("RUNHOOK_HOST") ?? "0.0.0.0";
const port = Number(Deno.env.get("RUNHOOK_PORT") ?? "8787");
const adminToken = Deno.env.get("RUNHOOK_ADMIN_TOKEN") ?? Deno.env.get("RUNNHOOK_ADMIN_TOKEN") ??
  "";

const businessToken = Deno.env.get("RUNHOOK_MCP_TOKEN");
if (businessToken && (!adminToken || businessToken === adminToken)) {
  throw new Error("Set a distinct RUNHOOK_ADMIN_TOKEN when using RUNHOOK_MCP_TOKEN");
}
const httpToken = Deno.env.get("RUNHOOK_HTTP_TOKEN");
if (httpToken && (!adminToken || httpToken === adminToken || httpToken === businessToken)) {
  throw new Error("HTTP requires an admin token and a distinct RUNHOOK_HTTP_TOKEN");
}
initMcp({ hostname, port });
const textDecoder = new TextDecoder();

if (import.meta.main) {
  resumeDeliveries();
  startScheduler();
  resumeMail();
  Deno.serve({
    hostname,
    port,
    onListen({ hostname, port }) {
      console.log(`Listening on http://${hostname}:${port}`);
    },
  }, (req) => handleRequest(req));
}

export async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === "/functions" || path.startsWith("/functions/")) {
    if (production && req.method !== "GET") {
      return jsonResponse({ error: "Production configuration is locked" }, 403);
    }
    return handleFunctions(req, path);
  }

  if (path.startsWith("/webhook/")) {
    return handleWebhook(req, url, path);
  }

  if (path.startsWith("/mcp/")) {
    return handleMcp(req, path);
  }

  if (httpToken) return handleHttp(req, url, httpToken);
  return jsonResponse({ error: "not found" }, 404);
}

async function handleFunctions(req: Request, path: string): Promise<Response> {
  const auth = requireAdmin(req);
  if (auth) return auth;

  if (req.method === "GET" && path === "/functions") {
    return jsonResponse(listFunctions());
  }

  if (req.method === "POST" && path === "/functions") {
    const body = await readJson(req);
    if (!body?.name || !body?.code) {
      return jsonResponse({ error: "name and code required" }, 400);
    }
    if (getFunction(body.name)) {
      return jsonResponse({ error: "function already exists" }, 409);
    }
    const description = typeof body.description === "string" ? body.description : "";
    const row = insertFunction(body.name, description, body.code);
    return jsonResponse(row, 201);
  }

  if (path.startsWith("/functions/")) {
    const name = decodeURIComponent(path.slice("/functions/".length));
    if (!name) return jsonResponse({ error: "missing name" }, 400);

    if (req.method === "GET") {
      const row = getFunction(name);
      if (!row) return jsonResponse({ error: "not found" }, 404);
      return jsonResponse(row);
    }

    if (req.method === "PUT") {
      const body = await readJson(req);
      const existing = getFunction(name);
      if (!existing) return jsonResponse({ error: "not found" }, 404);
      const hasCode = typeof body?.code === "string";
      const hasDescription = typeof body?.description === "string";
      if (!hasCode && !hasDescription) {
        return jsonResponse({ error: "code or description required" }, 400);
      }
      const nextCode = hasCode ? body.code : existing.code;
      const nextDescription = hasDescription ? body.description : existing.description;
      const row = updateFunction(name, nextDescription, nextCode);
      return jsonResponse(row);
    }

    if (req.method === "DELETE") {
      const removed = deleteFunction(name);
      if (!removed) return jsonResponse({ error: "not found" }, 404);
      return jsonResponse({ ok: true });
    }
  }

  return jsonResponse({ error: "not found" }, 404);
}

async function handleWebhook(req: Request, url: URL, path: string): Promise<Response> {
  if (req.method !== "POST") {
    return jsonResponse({ error: "not found" }, 404);
  }

  const name = decodeURIComponent(path.slice("/webhook/".length));
  if (!name) return jsonResponse({ error: "missing name" }, 400);

  const func = getFunction(name);
  if (!func) return jsonResponse({ error: "function not found" }, 404);

  const bodyBytes = new Uint8Array(await req.arrayBuffer());
  const bodyText = textDecoder.decode(bodyBytes);
  const headers: Record<string, string> = {};
  const rawHeaders: Array<[string, string]> = [];
  req.headers.forEach((v, k) => {
    headers[k] = v;
    rawHeaders.push([k, v]);
  });

  const json = parseJsonIfPossible(bodyText, req.headers.get("content-type") ?? "");
  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => (query[k] = v));

  const ctx: ExecContext = {
    name,
    url: req.url,
    path,
    method: req.method,
    headers,
    rawHeaders,
    body: bodyText,
    json,
    query,
    now: new Date().toISOString(),
  };

  const requestId = crypto.randomUUID();

  try {
    const response = await runFunction(func.code, ctx, requestId);
    const headers = new Headers(response.headers);
    headers.set("x-runhook-request-id", requestId);
    return new Response(response.body, {
      status: response.status,
      headers,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    console.error("function execution failed", {
      requestId,
      name,
      error: message,
      stack,
    });
    const resp = jsonResponse({ error: message, requestId }, 500);
    resp.headers.set("x-runhook-request-id", requestId);
    return resp;
  }
}

function handleMcp(req: Request, path: string): Response | Promise<Response> {
  const business = path.startsWith("/mcp/business/");
  const prefix = business ? "/mcp/business" : "/mcp";
  if (business) {
    if (!businessToken || req.headers.get("authorization") !== "Bearer " + businessToken) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }
  } else {
    const auth = requireAdmin(req);
    if (auth) return auth;
  }
  if (req.method === "GET" && path === prefix + "/sse") return handleMcpSse(req, business);
  if (req.method === "POST" && path === prefix + "/messages") {
    return handleMcpMessages(req, business);
  }

  return jsonResponse({ error: "not found" }, 404);
}

function parseJsonIfPossible(body: string, contentType: string): unknown | null {
  if (!body) return null;
  if (!contentType.toLowerCase().includes("application/json")) return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

async function readJson(req: Request): Promise<any | null> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requireAdmin(req: Request): Response | null {
  if (!adminToken) return null;

  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : "";
  const headerToken = req.headers.get("x-admin-token") ?? "";

  if (bearer === adminToken || headerToken === adminToken) return null;

  return new Response(JSON.stringify({ error: "unauthorized" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
}
