import { configTool, configTools, edit } from "./config.ts";
import { environment, production } from "./environment.ts";
import { serviceTool, serviceTools } from "./services.ts";
import { eventTool, eventTools } from "./events.ts";
import { bindingTool, bindingTools } from "./bindings.ts";
import { modelTool, modelTools, withModels } from "./models.ts";
import {
  actionTools,
  businessTools,
  callActionTool,
  callBusinessTool,
  resumeDeliveries,
} from "./actions.ts";
import {
  deleteFunction,
  getFunction,
  insertFunction,
  listFunctions,
  updateFunction,
} from "./db.ts";

const MCP_PROTOCOL_VERSION = "2024-11-05";
const MCP_SERVER_NAME = "runhook";
const MCP_SERVER_VERSION = "0.1.0";

type McpSession = {
  business: boolean;
  id: string;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  pingTimer: ReturnType<typeof setInterval>;
  baseUrl: string;
};

type McpConfig = {
  hostname: string;
  port: number;
};

const mcpSessions = new Map<string, McpSession>();
const textEncoder = new TextEncoder();
let mcpConfig: McpConfig = { hostname: "0.0.0.0", port: 8787 };

export function initMcp(config: McpConfig) {
  mcpConfig = config;
}

export function handleMcpSse(req: Request, business: boolean): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const id = crypto.randomUUID();
  const baseUrl = deriveBaseUrl(req);

  const session: McpSession = {
    business,
    id,
    writer,
    pingTimer: setInterval(() => {
      sendSseEvent(writer, "ping", JSON.stringify({ ts: Date.now() }));
    }, 15000),
    baseUrl,
  };

  mcpSessions.set(id, session);

  const endpointUrl = new URL(business ? "/mcp/business/messages" : "/mcp/messages", baseUrl);
  endpointUrl.searchParams.set("session", id);
  sendSseEvent(writer, "endpoint", endpointUrl.toString());

  req.signal.addEventListener("abort", () => {
    cleanupMcpSession(id);
  });

  return new Response(readable, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

export async function handleMcpMessages(req: Request, business: boolean): Promise<Response> {
  const url = new URL(req.url);
  const sessionId = url.searchParams.get("session");
  if (!sessionId || mcpSessions.get(sessionId)?.business !== business) {
    return jsonResponse({ error: "invalid session" }, 404);
  }

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    const error = jsonRpcError(null, -32700, "Parse error");
    sendMcpMessage(sessionId, error);
    return jsonResponse({ ok: false }, 202);
  }

  const messages = Array.isArray(payload) ? payload : [payload];
  for (const message of messages) {
    const responses = await handleMcpMessage(message, sessionId, business);
    for (const response of responses) {
      if (response) sendMcpMessage(sessionId, response);
    }
  }

  return jsonResponse({ ok: true }, 202);
}

async function handleMcpMessage(message: any, sessionId: string, business: boolean) {
  if (!message || typeof message !== "object") {
    return [jsonRpcError(null, -32600, "Invalid Request")];
  }

  const { jsonrpc, id, method, params } = message;
  if (jsonrpc !== "2.0") {
    return [jsonRpcError(id ?? null, -32600, "Invalid Request")];
  }

  if (method === "initialize") {
    return [{
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        serverInfo: {
          name: business ? "runhook-business" : MCP_SERVER_NAME,
          version: MCP_SERVER_VERSION,
        },
        capabilities: {
          tools: { listChanged: true },
        },
      },
    }];
  }

  if (method === "notifications/initialized") {
    return [];
  }

  if (method === "tools/list") {
    return [{
      jsonrpc: "2.0",
      id,
      result: {
        tools: business ? await withModels(() => Promise.resolve(businessTools())) : [
          ...configTools,
          ...bindingTools,
          ...serviceTools,
          ...eventTools,
          ...modelTools,
          ...actionTools(),
          {
            name: "server.info",
            description: "Get server endpoints for this instance.",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "server.about",
            description: "Describe Runhook behavior and execution contract.",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "functions.list",
            description: "List all functions (flat list).",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "functions.create",
            description: "Create a new function (fails if it already exists).",
            inputSchema: {
              type: "object",
              properties: {
                name: { type: "string" },
                description: { type: "string" },
                code: { type: "string" },
              },
              required: ["name", "code"],
            },
          },
          {
            name: "functions.get",
            description: "Get the full function source by name.",
            inputSchema: {
              type: "object",
              properties: {
                name: { type: "string" },
              },
              required: ["name"],
            },
          },
          {
            name: "functions.update",
            description: "Update an existing function (fails if missing).",
            inputSchema: {
              type: "object",
              properties: {
                name: { type: "string" },
                description: { type: "string" },
                code: { type: "string" },
              },
              required: ["name"],
            },
          },
          {
            name: "functions.delete",
            description: "Delete a function by name.",
            inputSchema: {
              type: "object",
              properties: {
                name: { type: "string" },
              },
              required: ["name"],
            },
          },
        ].filter((t) =>
          !production ||
          !/^(?:(?:actions|bindings|services|events|models)\.(?:put|delete)|functions\.(?:create|update|delete))$/
            .test(t.name)
        ),
      },
    }];
  }

  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (typeof name !== "string") {
      return [jsonRpcError(id ?? null, -32602, "Invalid params")];
    }

    try {
      const result = (
        text: string,
      ) => [{ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }];
      if (business) {
        return result(await callBusinessTool(name, args));
      }
      if (name.startsWith("config.") || name.startsWith("revisions.")) {
        return result(
          JSON.stringify(await withModels(() => configTool(name, args, notifyBusiness))),
        );
      }
      if (
        production && ["functions.create", "functions.update", "functions.delete"].includes(name)
      ) throw new Error("Production configuration is locked");
      if (/^(services|secrets|events|models|bindings|actions)\./.test(name)) {
        function invoke(changed: () => void) {
          if (name.startsWith("actions.")) return callActionTool(name, args, changed);
          if (name.startsWith("bindings.")) return JSON.stringify(bindingTool(name, args, changed));
          if (name.startsWith("events.")) return JSON.stringify(eventTool(name, args));
          if (name.startsWith("models.")) return JSON.stringify(modelTool(name, args));
          return JSON.stringify(serviceTool(name, args));
        }
        const value = await withModels(() =>
          Promise.resolve(
            /\.(put|delete)$/.test(name)
              ? edit(name, args, invoke, notifyBusiness)
              : invoke(notifyBusiness),
          )
        );
        if (name === "events.retry") resumeDeliveries();
        return result(value);
      }
      if (name === "server.info") {
        return [handleToolServerInfo(id, sessionId)];
      }
      if (name === "server.about") {
        return [handleToolServerAbout(id, sessionId)];
      }
      if (name === "functions.list") {
        return [handleToolList(id)];
      }
      if (name === "functions.create") {
        return [handleToolCreate(id, sessionId, args)];
      }
      if (name === "functions.get") {
        return [handleToolGet(id, args)];
      }
      if (name === "functions.update") {
        return [handleToolUpdate(id, sessionId, args)];
      }
      if (name === "functions.delete") {
        return [handleToolDelete(id, sessionId, args)];
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return [{
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: message }],
        },
      }];
    }

    return [jsonRpcError(id ?? null, -32601, "Method not found")];
  }

  if (method === "ping") {
    return [{ jsonrpc: "2.0", id, result: {} }];
  }

  return [jsonRpcError(id ?? null, -32601, "Method not found")];
}

function handleToolServerInfo(id: any, sessionId: string) {
  const session = mcpSessions.get(sessionId);
  const baseUrl = session?.baseUrl ?? `http://${mcpConfig.hostname}:${mcpConfig.port}`;
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          baseUrl,
          mcp: {
            businessSse: new URL("/mcp/business/sse", baseUrl).toString(),
            sse: new URL("/mcp/sse", baseUrl).toString(),
            messages: new URL("/mcp/messages", baseUrl).toString(),
          },
          rest: {
            functions: new URL("/functions", baseUrl).toString(),
          },
          webhook: {
            base: new URL("/webhook/", baseUrl).toString(),
          },
        }),
      }],
    },
  };
}

function handleToolServerAbout(id: any, sessionId: string) {
  const baseUrl = getSessionBaseUrl(sessionId);
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{
        type: "text",
        text: JSON.stringify(buildAbout(baseUrl)),
      }],
    },
  };
}

function handleToolCreate(id: any, sessionId: string, args: any) {
  if (!args?.name || !args?.code) {
    return jsonRpcError(id ?? null, -32602, "name and code required");
  }
  if (getFunction(args.name)) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: "function already exists" }],
      },
    };
  }
  const description = typeof args.description === "string" ? args.description : "";
  const row = insertFunction(args.name, description, args.code);
  const baseUrl = getSessionBaseUrl(sessionId);
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          ...row,
          url: new URL(`/webhook/${encodeURIComponent(row.name)}`, baseUrl).toString(),
        }),
      }],
    },
  };
}

function handleToolList(id: any) {
  const items = listFunctions();
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(items) }],
    },
  };
}

function handleToolGet(id: any, args: any) {
  if (!args?.name) {
    return jsonRpcError(id ?? null, -32602, "name required");
  }
  const row = getFunction(args.name);
  if (!row) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: "function not found" }],
      },
    };
  }
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: JSON.stringify(row) }],
    },
  };
}

function handleToolUpdate(id: any, sessionId: string, args: any) {
  if (!args?.name) {
    return jsonRpcError(id ?? null, -32602, "name required");
  }
  const existing = getFunction(args.name);
  if (!existing) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: "function not found" }],
      },
    };
  }
  const hasCode = typeof args.code === "string";
  const hasDescription = typeof args.description === "string";
  if (!hasCode && !hasDescription) {
    return jsonRpcError(id ?? null, -32602, "code or description required");
  }
  const nextCode = hasCode ? args.code : existing.code;
  const nextDescription = hasDescription ? args.description : existing.description;
  const row = updateFunction(args.name, nextDescription, nextCode);
  const baseUrl = getSessionBaseUrl(sessionId);
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          ...row,
          url: new URL(`/webhook/${encodeURIComponent(row.name)}`, baseUrl).toString(),
        }),
      }],
    },
  };
}

function handleToolDelete(id: any, sessionId: string, args: any) {
  if (!args?.name) {
    return jsonRpcError(id ?? null, -32602, "name required");
  }
  const removed = deleteFunction(args.name);
  if (!removed) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: "function not found" }],
      },
    };
  }
  const baseUrl = getSessionBaseUrl(sessionId);
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{
        type: "text",
        text: JSON.stringify({
          ok: true,
          url: new URL(`/webhook/${encodeURIComponent(args.name)}`, baseUrl).toString(),
        }),
      }],
    },
  };
}

function jsonRpcError(id: any, code: number, message: string) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  };
}

function notifyBusiness() {
  for (const session of mcpSessions.values()) {
    if (session.business) {
      sendMcpMessage(session.id, { jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    }
  }
}

function sendMcpMessage(sessionId: string, message: any) {
  const session = mcpSessions.get(sessionId);
  if (!session) return;
  sendSseEvent(session.writer, "message", JSON.stringify(message));
}

function sendSseEvent(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  event: string,
  data: string,
) {
  const payload = `event: ${event}\ndata: ${data}\n\n`;
  writer.write(textEncoder.encode(payload));
}

function cleanupMcpSession(id: string) {
  const session = mcpSessions.get(id);
  if (!session) return;
  clearInterval(session.pingTimer);
  try {
    session.writer.close();
  } catch {
    // ignore
  }
  mcpSessions.delete(id);
}

function deriveBaseUrl(req: Request): string {
  const url = new URL(req.url);
  const xfProto = req.headers.get("x-forwarded-proto");
  const xfHost = req.headers.get("x-forwarded-host");
  if (xfProto && xfHost) {
    return `${xfProto}://${xfHost}`;
  }
  return url.origin;
}

function getSessionBaseUrl(sessionId: string): string {
  const session = mcpSessions.get(sessionId);
  return session?.baseUrl ?? `http://${mcpConfig.hostname}:${mcpConfig.port}`;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function buildAbout(baseUrl: string) {
  return {
    name: "runhook",
    version: MCP_SERVER_VERSION,
    description:
      "Runhook executes user-defined TypeScript/JavaScript functions via Deno workers in response to webhooks.",
    endpoints: {
      functions: new URL("/functions", baseUrl).toString(),
      webhook: new URL("/webhook/{name}", baseUrl).toString(),
      mcp: {
        businessSse: new URL("/mcp/business/sse", baseUrl).toString(),
        sse: new URL("/mcp/sse", baseUrl).toString(),
        messages: new URL("/mcp/messages", baseUrl).toString(),
      },
    },
    auth: {
      adminHeader: "Authorization: Bearer <RUNHOOK_ADMIN_TOKEN> or x-admin-token",
      protects: ["/functions*", "/mcp/sse", "/mcp/messages"],
      http: "HTTP action routes require Bearer <RUNHOOK_HTTP_TOKEN>",
      business: "/mcp/business/* requires Bearer <RUNHOOK_MCP_TOKEN>",
    },
    configuration: {
      environment,
      workflow:
        "Export config.export.config, inspect config.diff and run config.validate on the target. Supply the returned plan with the same config to config.apply. Production requires full publication. revisions.restore previews first and publishes with plan. Migration items are {name,model,code} with export function run({record}) returning all fields except id.",
    },
    actions: {
      services:
        'Admin only. Use services.put {"name":"mail","type":"email","provider":"preview","from":"quotes@example.org"} or provider "resend" with secret alias from secrets.list. Never submit API keys. await ctx.services.mail.send({to,subject,text}) returns {id,status} for the transactional outbox. Check services.messages and retry failures via services.retry.',
      schedules:
        'Use bindings.put {"name":"morning","type":"schedule","action":"follow_up","cron":"0 8 * * *","timezone":"Europe/Paris","input":{}}. Numeric five-field cron. Default UTC. bindings.get shows nextRunAt in UTC. ctx.schedule provides scheduledAt, timezone, binding, deliveryId and attempt. Inspect events.deliveries by binding and retry failures with events.retry. After downtime one overdue execution runs.',
      modelEvents:
        'events.list includes model.<Model>.created, updated and deleted. Subscribe with bindings.put {"name":"audit","type":"event","event":"model.Quote.updated","action":"record_quote_status"}. Use parameters {} and read ctx.event.model, operation, before and after. Creation has before:null, deletion after:null. Only actual changes emit.',
      events:
        'Define events.put with name and parameters. await ctx.events.emit("quote.accepted", payload) returns an event id. Subscribe via bindings.put {"name":"invoice","type":"event","event":"quote.accepted","action":"issue_invoice"}. Each handler receives ctx.input and ctx.event {id,name,deliveryId,binding,attempt} asynchronously after commit. Inspect events.deliveries and use events.retry with failed delivery id.',
      entrypoint:
        "export async function run({name, input, db, sql, actions, events, event, services}) { ... }",
      parameters:
        'actions.put accepts nested objects and arrays described by one item, e.g. {"lines":[{"articleId":"string","quantity":{"type":"integer","$default":1},"discountPercent":{"type":"number","$default":0}}]}. Scalars: string, integer, number, boolean. Append ? to a field name or scalar type to allow omission (not null). Scalar $default applies only when omitted. No extra fields. Max depth 32.',
      publication:
        'Actions are private by default. Use bindings.put with {"name":"quote","type":"mcp","action":"create_quote"} to publish action.quote on the business MCP only. For HTTP use bindings.put with {"name":"quotes_api","type":"http","action":"customer_quotes","method":"GET","path":"/customers/:customerId/quotes"}. Use distinct names to expose both. Routes are inactive without RUNHOOK_HTTP_TOKEN.',
      composition:
        'Use await actions.create_quote(args) or await actions("create_quote", args) with unprefixed action names from actions.list. Same parameter checks, transaction and timeout. Returns JSON values. No cycles, max depth 16.',
      schema:
        'models.list, models.get, models.put. Scalar types ending in ? are optional and nullable. Numeric min/max are inclusive and checked on create, update and schema changes. Use {type:"integer",min:1,$default:1} to fill omitted fields on ctx.db.Model.create only. Updating defaults leaves existing records unchanged. Use {references: "Customer", inverse: "quotes"} for a required customerId field, optional: true for a nullable link. models.get lists inverses.',
      sql:
        "Use await ctx.sql`SELECT status, COUNT(*) AS n FROM Quote WHERE customerId = ${ctx.input.customerId} GROUP BY status`. Interpolations bind scalar values only. One read-only SELECT or non-recursive WITH on active models. Returns at most 500 rows as objects. Use aliases and LIMIT/OFFSET. Shares the ctx.db transaction.",
      database:
        'await db.Model.create(data), get(id), update(id, patch), delete(id), findMany(equalityFilter = {}, {limit:100, offset:0}). Customer.related(id, "quotes", {limit:100, offset:0}) returns linked records. Max limit 500. Uncaught errors roll back the action.',
    },
    execution: {
      entrypoint: "export function run(ctx) { ... }",
      context: {
        name: "string",
        url: "string",
        path: "string",
        method: "string",
        headers: "Record<string,string>",
        rawHeaders: "[string,string][]",
        body: "string",
        json: "unknown | null",
        query: "Record<string,string>",
        now: "ISO string",
      },
      returnTypes: [
        "Response",
        "{ status, headers, body }",
        "string",
        "JSON-serializable object",
      ],
    },
  };
}
