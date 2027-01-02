import postgres from "postgres";
import { adminTools, businessTools, registry } from "./changes.ts";
import { database, object, schema, validate } from "./models.ts";
import { runAction } from "./runtime.ts";
import { mcp } from "./mcp.ts";

export async function forge(sql: postgres.Sql, adminToken: string, businessToken: string) {
  const { models, actions, admin } = await registry(sql);
  function resolve(name: string, input: unknown) {
    const action = actions.get(name);
    if (!action) throw Error("Unknown action: " + name);
    validate(action.parameters, input);
    return { code: action.code, input };
  }

  function exposedActions() {
    return Array.from(actions.values()).filter((a) => a.exposed).map((a) => ({
      name: a.name,
      description: a.description,
      inputSchema: schema(a.parameters),
    }));
  }

  // A single instance serializes both changes and the full read/write cycle of an action.
  let tail = Promise.resolve();
  const { handle, notify } = mcp(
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
        return await sql.begin((tx) => runAction(action, input, resolve, database(tx, models)));
      });
      tail = task.then(() => {}, () => {});
      return task;
    },
  );
  return handle;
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
