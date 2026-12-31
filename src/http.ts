import { InvalidInput, invokeAction } from "./actions.ts";
import { type Binding, getAction, listBindings } from "./db.ts";
import { fields, nameSchema, object } from "./parameters.ts";

export const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];

export function checkRoute(method: string, path: string, action: string, others: Binding[]) {
  if (!methods.includes(method)) throw new Error("Invalid HTTP method");
  const parts = path.slice(1).split("/");
  if (
    !path.startsWith("/") || parts[0].startsWith(":") ||
    ["functions", "mcp", "webhook"].includes(parts[0])
  ) throw new Error("Invalid or reserved HTTP path");
  const inputs = fields(getAction(action).parameters);
  const names = new Set<string>();
  for (const part of parts) {
    if (part.startsWith(":")) {
      const key = part.slice(1);
      if (
        !new RegExp(nameSchema.pattern).test(key) || names.has(key) ||
        typeof inputs.find((f) => f.key === key)?.type !== "string"
      ) throw new Error("Expected a distinct scalar action parameter for " + part);
      names.add(key);
    } else if (!/^[a-zA-Z0-9._~-]+$/.test(part) || part === "." || part === "..") {
      throw new Error("Invalid HTTP path segment");
    }
  }
  for (const b of others) {
    if (b.type !== "http" || b.method !== method) continue;
    const other = b.path.slice(1).split("/");
    if (
      other.length === parts.length &&
      parts.every((p, i) => p === other[i] || p.startsWith(":") || other[i].startsWith(":"))
    ) throw new Error("Route conflicts with " + b.name);
  }
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function resolve(method: string, url: URL, body: string) {
  const parts = url.pathname.split("/");
  for (const b of listBindings()) {
    if (b.type !== "http" || !b.enabled || b.method !== method) continue;
    const pattern = b.path.split("/");
    if (
      pattern.length !== parts.length ||
      !pattern.every((p, i) => p === parts[i] || (p.startsWith(":") && parts[i]))
    ) continue;
    let args: unknown = {};
    if (body) {
      try {
        args = JSON.parse(body);
      } catch {
        throw new HttpError(400, "Invalid JSON");
      }
    }
    if (!object(args)) throw new HttpError(400, "Expected a JSON object");
    const inputs = fields(getAction(b.action).parameters);
    const params = new URLSearchParams(url.search);
    pattern.forEach((p, i) => {
      if (!p.startsWith(":")) return;
      let value;
      try {
        value = decodeURIComponent(parts[i]);
      } catch {
        throw new HttpError(400, "Invalid path encoding");
      }
      params.append(p.slice(1), value);
    });
    const input = { ...args };
    for (const [key, value] of params) {
      if (Object.hasOwn(input, key)) throw new HttpError(400, "Duplicate input " + key);
      const type = inputs.find((f) => f.key === key)?.type;
      if (typeof type !== "string") throw new HttpError(400, "Unexpected scalar input " + key);
      if (type === "string") input[key] = value;
      else {
        try {
          input[key] = JSON.parse(value);
        } catch {
          throw new HttpError(400, "Expected " + type + " for " + key);
        }
      }
    }
    return { name: b.action, args: input };
  }
  throw new HttpError(404, "not found");
}

export async function handleHttp(req: Request, url: URL, token: string) {
  const headers = { "cache-control": "no-store", "content-type": "application/json" };
  try {
    if (req.headers.get("authorization") !== "Bearer " + token) {
      throw new HttpError(401, "unauthorized");
    }
    const body = await req.text();
    const result = await invokeAction(() => resolve(req.method, url, body));
    return new Response(result, { headers });
  } catch (error) {
    const status = error instanceof HttpError
      ? error.status
      : error instanceof InvalidInput
      ? 400
      : 500;
    return Response.json({ error: status === 500 ? "Action failed" : (error as Error).message }, {
      status,
      headers,
    });
  }
}
