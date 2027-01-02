import postgres from "postgres";
import { adminTools, businessTools, registry } from "./changes.ts";
import { database, object, schema, validate } from "./models.ts";
import { runAction } from "./runtime.ts";
import { mcp } from "./mcp.ts";
import page from "./index.html" with { type: "text" };

type Extension = {
  instructions: string;
  snapshotReads?: string[];
  tools: { name: string; inputSchema: object; outputSchema: object; annotations?: object }[];
  validate(name: string, input: unknown): Record<string, unknown>;
  call(tx: postgres.TransactionSql, name: string, input: unknown): Promise<unknown>;
};

export async function forge(
  sql: postgres.Sql,
  adminToken: string,
  businessToken: string,
  extension?: Extension,
) {
  const contracts = new Map(extension?.tools.map((tool) => [tool.name, tool]));
  const { models, actions, admin } = await registry(sql);
  function resolve(name: string, input: unknown) {
    const action = actions.get(name);
    if (!action) throw Error("Unknown action: " + name);
    if (extension && contracts.has(name)) {
      return { code: action.code, input: extension.validate(name, input) };
    }
    validate(action.parameters, input);
    return { code: action.code, input };
  }

  function exposedActions() {
    return Array.from(actions.values()).filter((a) => a.exposed).map((a) => ({
      ...contracts.get(a.name),
      name: a.name,
      description: a.description,
      inputSchema: contracts.get(a.name)?.inputSchema ?? schema(a.parameters),
    }));
  }

  // A single instance serializes both changes and the full read/write cycle of an action.
  let tail = Promise.resolve();
  const { handle, notify, role } = mcp(
    adminToken,
    businessToken,
    (business) => business ? [...businessTools, ...exposedActions()] : adminTools,
    (business, name, args) => {
      const task = tail.then(async () => {
        if (!business) {
          const result = await admin(name, args, notify);
          if (extension && name === "app.describe" && !("op" in result)) {
            return {
              ...result,
              native: extension.tools,
              nativeGuide:
                "Call await native(name, input) in run({native, input}). Native calls share the transaction. Actions matching a native name use its input schema in place of parameters.",
            };
          }
          return result;
        }
        if (name === "actions.list") {
          object(args, []);
          return exposedActions();
        }
        let action = name;
        let input = args;
        if (name === "actions.run") {
          object(args, ["name", "input"]);
          if (typeof args.name !== "string") throw Error("Expected action name");
          action = args.name;
          input = args.input === undefined ? {} : args.input;
        }
        if (!actions.get(action)?.exposed) throw Error("Unknown tool");
        object(input);
        const isolation = extension?.snapshotReads?.includes(action)
          ? "isolation level repeatable read, read only"
          : "";
        return await sql.begin(isolation, (tx) => {
          const db = database(tx, models);
          return runAction(action, input, resolve, (model, method, args) => {
            if (model === "" && extension && contracts.has(method)) {
              return extension.call(tx, method, extension.validate(method, args[0]));
            }
            return db(model, method, args);
          });
        });
      });
      tail = task.then(() => {}, () => {});
      return task;
    },
    extension?.instructions,
  );
  // Share an outstanding probe if PostgreSQL is slow or unreachable.
  let probe: Promise<boolean> | undefined;
  const headers = { "cache-control": "no-store" };
  return async (req: Request) => {
    const url = new URL(req.url);
    if (url.pathname === "/health") {
      if (req.method !== "GET") {
        return new Response(null, { status: 405, headers: { allow: "GET" } });
      }
      probe ??= sql`select 1 from _changes limit 1`.then(() => true, () => false)
        .finally(() => probe = undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<false>((resolve) => timer = setTimeout(resolve, 3000, false));
      const ok = await Promise.race([probe, timeout]);
      clearTimeout(timer);
      return new Response(null, { status: ok ? 200 : 503, headers });
    }
    if (url.pathname !== "/") return handle(req, url);
    if (req.method === "GET") {
      const nonce = crypto.randomUUID();
      return new Response(page.replaceAll("__NONCE__", nonce), {
        headers: {
          ...headers,
          "content-type": "text/html; charset=utf-8",
          "referrer-policy": "no-referrer",
          "content-security-policy":
            `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        },
      });
    }
    if (req.method !== "POST") {
      return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
    }
    const access = role(req);
    if (!access) {
      return new Response(null, {
        status: 401,
        headers: { ...headers, "www-authenticate": "Bearer" },
      });
    }
    const path = access === "business" ? "/mcp" : "/admin/mcp";
    return Response.json({ name: "forge_" + access, path, sse: "/sse" + path }, { headers });
  };
}

if (import.meta.main) {
  const url = Deno.env.get("DATABASE_URL");
  if (!url) throw Error("Set DATABASE_URL");
  const sql = postgres(url, { max: 1, prepare: false, onnotice() {} });
  const handle = await forge(
    sql,
    Deno.env.get("ADMIN_TOKEN") ?? "",
    Deno.env.get("BUSINESS_TOKEN") ?? "",
  );
  Deno.serve({ port: 8787 }, handle);
}
