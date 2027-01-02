import type postgres from "postgres";
import { adminTools, businessTools, object, registry } from "./changes.ts";
import { connect, query } from "./database.ts";
import { runAction } from "./runtime.ts";
import { mcp } from "./mcp.ts";
import page from "./index.html" with { type: "text" };

const ACTION_TIMEOUT_MS = Number(Deno.env.get("ACTION_TIMEOUT_MS") ?? 1500);
if (!Number.isInteger(ACTION_TIMEOUT_MS) || ACTION_TIMEOUT_MS <= 0) {
  throw Error("ACTION_TIMEOUT_MS must be a positive integer");
}

export async function forge(
  sql: postgres.Sql,
  adminToken: string,
  businessToken: string,
  runtime: postgres.Sql,
) {
  const { app, validators, actions, admin } = await registry(sql);
  function resolve(name: string, input: unknown) {
    const action = actions.get(name);
    if (!action) throw Error("Unknown action: " + name);
    object(input);
    const check = validators.get(name)!;
    if (!check(input)) {
      throw Error(
        "Invalid input: " + check.errors?.map((e) => e.instancePath + " " + e.message).join(", "),
      );
    }
    return { code: action.code, input };
  }

  function exposedActions() {
    return Array.from(actions.values()).filter((a) => a.exposed).map((
      { op: _, exposed: __, code: ___, ...tool },
    ) => tool);
  }

  // A single instance serializes both changes and the full read/write cycle of an action.
  let tail = Promise.resolve();
  const { handle, notify, role } = mcp(
    adminToken,
    businessToken,
    (business) => business ? [...businessTools, ...exposedActions()] : adminTools,
    (business, name, args) => {
      const task = tail.then(async () => {
        if (!business) return await admin(name, args, notify);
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
        const mode = actions.get(action)?.annotations?.readOnlyHint === true
          ? "isolation level repeatable read, read only"
          : "";
        return await runtime.begin(mode, async (tx) => {
          await tx.unsafe(`set local statement_timeout = '${ACTION_TIMEOUT_MS}ms'`);
          const result = await runAction(
            action,
            input,
            resolve,
            (sql, params) => query(tx, sql, params),
          );
          // Detect aborted transactions even if action code caught a database error.
          await tx`select 1`;
          return result;
        });
      });
      tail = task.then(() => {}, () => {});
      return task;
    },
    () => app.instructions,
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
      probe ??= Promise.all([sql`select 1 from forge._changes limit 1`, runtime`select 1`]).then(
        () => true,
        () => false,
      )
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
  const [sql, runtime] = await connect(url);
  const handle = await forge(
    sql,
    Deno.env.get("ADMIN_TOKEN") ?? "",
    Deno.env.get("BUSINESS_TOKEN") ?? "",
    runtime,
  );
  Deno.serve({ port: Number(Deno.env.get("PORT") ?? 8787) }, handle);
}
