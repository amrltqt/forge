const PROTOCOL_VERSION = "2024-11-05";
const encoder = new TextEncoder();
const toolsChanged = event(
  "message",
  JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/tools/list_changed",
  }),
);

type RpcId = string | number | null;
type Session = {
  business: boolean;
  send: (frame: string) => boolean;
};

function rpcError(id: RpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function rpcResult(id: RpcId, result: object) {
  return { jsonrpc: "2.0", id, result };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function event(name: string, data: string): string {
  return `event: ${name}\ndata: ${data}\n\n`;
}

export function mcp(
  adminToken: string,
  businessToken: string,
  tools: (business: boolean) => object[],
  call: (business: boolean, name: string, args: unknown) => Promise<unknown>,
  instructions: () => string,
) {
  if (!adminToken || !businessToken || adminToken === businessToken) {
    throw new Error("MCP requires two distinct, non-empty Bearer tokens");
  }

  const sessions = new Map<string, Session>();

  function openSse(signal: AbortSignal, business: boolean, endpoint?: string): Response {
    if (signal.aborted) return new Response(null, { status: 408 });

    const id = crypto.randomUUID();
    let closeSession: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const cleanup = () => {
          sessions.delete(id);
          clearInterval(heartbeat);
          signal.removeEventListener("abort", abort);
        };
        const abort = () => {
          cleanup();
          controller.close();
        };
        const send = (frame: string) => {
          if (!sessions.has(id)) return false;
          if ((controller.desiredSize ?? 0) <= 0) {
            cleanup();
            controller.error(new Error("MCP SSE client is too slow"));
            return false;
          }
          controller.enqueue(encoder.encode(frame));
          return true;
        };
        const heartbeat = setInterval(() => send(": keep-alive\n\n"), 15_000);
        closeSession = cleanup;
        sessions.set(id, { business, send });
        signal.addEventListener("abort", abort, { once: true });
        send(endpoint ? event("endpoint", `${endpoint}?session=${id}`) : ": connected\n\n");
      },
      cancel() {
        closeSession();
      },
    }, { highWaterMark: 32 });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
      },
    });
  }

  async function dispatch(message: unknown, business: boolean, streamable = false) {
    if (!isRecord(message)) return rpcError(null, -32600, "Invalid Request");
    const { jsonrpc, id, method, params } = message;
    if (
      jsonrpc !== "2.0" || typeof method !== "string" ||
      (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number")
    ) {
      return rpcError(null, -32600, "Invalid Request");
    }
    if (id === undefined) return;

    switch (method) {
      case "initialize":
        return rpcResult(id, {
          protocolVersion: streamable
            ? (isRecord(params) && params.protocolVersion === "2025-11-25"
              ? "2025-11-25"
              : "2025-06-18")
            : PROTOCOL_VERSION,
          instructions: business ? instructions() || undefined : undefined,
          serverInfo: { name: business ? "forge-business" : "forge-admin", version: "0.3.0" },
          capabilities: { tools: { listChanged: business } },
        });
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        try {
          return rpcResult(id, { tools: tools(business) });
        } catch {
          return rpcError(id, -32603, "Internal error");
        }
      case "tools/call": {
        if (!isRecord(params) || typeof params.name !== "string" || !params.name) {
          return rpcError(id, -32602, "Invalid params");
        }
        try {
          const { arguments: args = {} } = params;
          const value = await call(business, params.name, args);
          const tool = tools(business).find((t) => "name" in t && t.name === params.name);
          const structuredContent = tool && "outputSchema" in tool
            ? (Array.isArray(value) ? { result: value } : value)
            : undefined;
          return rpcResult(id, {
            structuredContent,
            content: [{ type: "text", text: JSON.stringify(value) ?? "null" }],
          });
        } catch (error) {
          const text = error instanceof Error
            ? error.message
            : typeof error === "string"
            ? error
            : "Tool execution failed";
          return rpcResult(id, { isError: true, content: [{ type: "text", text }] });
        }
      }
      default:
        return rpcError(id, -32601, "Method not found");
    }
  }

  function role(req: Request) {
    const bearer = /^Bearer +([^\s]+)$/i.exec(req.headers.get("authorization") ?? "");
    if (bearer?.[1] === businessToken) return "business";
    if (bearer?.[1] === adminToken) return "admin";
  }

  async function handle(req: Request, url: URL): Promise<Response> {
    const route = /^(\/sse)?(\/admin)?\/mcp$/.exec(url.pathname.replace(/\/$/, ""));
    if (!route) return new Response(null, { status: 404 });

    const [, sse, admin] = route;
    const business = !admin;
    if (role(req) !== (business ? "business" : "admin")) {
      return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
    }

    if (req.method === "GET" && (sse || business)) {
      return openSse(req.signal, business, sse ? url.pathname.replace(/\/$/, "") : undefined);
    }
    if (req.method !== "POST") {
      const allow = sse || business ? "GET, POST" : "POST";
      return new Response(null, { status: 405, headers: { allow } });
    }

    // Stateless Streamable HTTP clients receive each reply on the POST itself.
    if (!sse) {
      let payload: unknown;
      try {
        payload = await req.json();
      } catch {
        return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 });
      }
      const reply = await dispatch(payload, business, true);
      return reply ? Response.json(reply) : new Response(null, { status: 202 });
    }

    const id = url.searchParams.get("session");
    if (!id) return new Response(null, { status: 404 });
    const session = sessions.get(id);
    if (!session || session.business !== business) return new Response(null, { status: 404 });

    let payload: unknown;
    try {
      payload = await req.json();
    } catch {
      session.send(event("message", JSON.stringify(rpcError(null, -32700, "Parse error"))));
      return new Response(null, { status: 202 });
    }
    if (!sessions.has(id)) return new Response(null, { status: 404 });

    if (Array.isArray(payload) && payload.length > 0) {
      const responses = [];
      for (const message of payload) {
        if (!sessions.has(id)) break;
        const response = await dispatch(message, business);
        if (response) responses.push(response);
      }
      if (responses.length) session.send(event("message", JSON.stringify(responses)));
    } else {
      const response = await dispatch(payload, business);
      if (response) session.send(event("message", JSON.stringify(response)));
    }
    return new Response(null, { status: 202 });
  }

  function notify(): void {
    for (const session of sessions.values()) {
      if (session.business) session.send(toolsChanged);
    }
  }

  return { handle, notify, role };
}
