import { isDeepStrictEqual } from "node:util";
import type postgres from "postgres";
import { Ajv, type ValidateFunction } from "ajv";
import { migrate } from "./database.ts";
import { checkCode } from "./runtime.ts";

export type Data = Record<string, unknown>;

export function object(value: unknown, allowed?: string[]): asserts value is Data {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Error("Expected an object");
  }
  for (const key of Object.keys(value)) {
    if (allowed && !allowed.includes(key)) throw Error("Unexpected field: " + key);
  }
}

export function identifier(name: unknown): asserts name is string {
  if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,55}$/.test(name) || name === "then") {
    throw Error("Invalid name: " + String(name));
  }
}

type Migration = { op: "sql.migrate"; sql: string };
type Instructions = { op: "app.instructions"; text: string };
const ajv = new Ajv({
  strict: false,
  validateFormats: false,
  ownProperties: true,
  addUsedSchema: false,
});
type Action = {
  op: "action.put";
  name: string;
  inputSchema: Data;
  outputSchema?: Data;
  annotations?: Data;
  _meta?: Data;
  description: string;
  code: string;
  exposed?: boolean;
};
type Operation = Migration | Instructions | Action;
type Change = { id: string; parent: string | null; operations: Operation[] };

const text = { type: "string" };

function tool(name: string, description: string, properties: Data, required: string[] = []) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  };
}
const operation = {
  oneOf: [
    {
      type: "object",
      required: ["op", "sql"],
      additionalProperties: false,
      properties: { op: { const: "sql.migrate" }, sql: text },
    },
    {
      type: "object",
      required: ["op", "text"],
      additionalProperties: false,
      properties: { op: { const: "app.instructions" }, text },
    },
    {
      type: "object",
      required: ["op", "name", "description", "inputSchema", "code"],
      additionalProperties: false,
      properties: {
        op: { const: "action.put" },
        name: text,
        description: text,
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        annotations: { type: "object" },
        _meta: { type: "object" },
        code: text,
        exposed: { type: "boolean" },
      },
    },
  ],
};
// Included in the first inspection so an agent can build an app without the repository.
const guide = {
  workflow:
    "Submit {id, parent: head, operations} to changes.push. Use a new id per change. Operations run in order, all or none. An identical retry is safe. On a stale parent, read app.describe and reconcile before retrying.",
  migrations:
    "sql.migrate takes sql, a PostgreSQL script. Use for tables, indexes, functions and constraints. No transaction commands. app.instructions takes text for MCP clients.",
  actions:
    "action.put replaces name, description, inputSchema (JSON Schema object), code and exposed (default false). Optional outputSchema, annotations and _meta. Use letters first, then letters, digits or underscores, up to 56 characters.",
  runtime:
    "Export async function run({input,db,actions}) in self-contained TypeScript. Await every call. Nested actions.other(input) share a transaction and 1.5 s deadline. Throw to roll back. No network, filesystem or environment.",
  db:
    "await db.query(sql, params = []) returns rows. One SELECT, WITH, INSERT, UPDATE, DELETE, MERGE, LOCK or VALUES statement. Bind all values as $1, $2 etc. Pass strings, numbers, booleans or null. Use RETURNING for writes. NUMERIC values are strings.",
  example: [
    {
      op: "sql.migrate",
      sql:
        "create table tasks (id bigint generated always as identity primary key, title text not null)",
    },
    {
      op: "action.put",
      name: "add_task",
      description: "Create a task",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" } },
        required: ["title"],
        additionalProperties: false,
      },
      exposed: true,
      code:
        'export async function run({db,input}) { const [row]=await db.query("insert into tasks(title) values ($1) returning *",[input.title]); return row; }',
    },
  ],
  use:
    'After publishing, call actions.list on Forge Business, then actions.run with {"name":"add_task","input":{"title":"Call back"}}. These tools work immediately even if the client caches its tool list.',
};

export const businessTools = [
  tool(
    "actions.list",
    "Discover live exposed actions and their input schemas. Call after changes.push even if no new tools appear. Use actions.run to invoke them.",
    {},
  ),
  tool(
    "actions.run",
    "Run one exposed action by its exact name from actions.list. Pass its arguments in input. Works immediately after publication without refreshing the client.",
    {
      name: text,
      input: { type: "object", additionalProperties: true },
    },
    ["name"],
  ),
];

export const adminTools = [
  tool(
    "app.describe",
    "Start here. Read the current application, head, instructions, action signatures and complete Forge authoring guide with examples. No repository needed. Pass name for a single action's source.",
    { name: text },
  ),
  tool("changes.list", "Read accepted changes in order, optionally after a change id.", {
    after: text,
  }),
  tool(
    "changes.push",
    "Apply one atomic change. Read app.describe first for head and the TypeScript API. Use head as parent (null initially). Set exposed:true for business actions. Immediately use Forge Business actions.list and actions.run to discover and call them.",
    {
      id: text,
      parent: { type: ["string", "null"] },
      operations: { type: "array", minItems: 1, items: operation },
    },
    ["id", "parent", "operations"],
  ),
];

function validateOperation(value: unknown): asserts value is Operation {
  object(value);
  if (value.op === "sql.migrate") {
    object(value, ["op", "sql"]);
  } else if (value.op === "app.instructions") {
    object(value, ["op", "text"]);
    if (typeof value.text !== "string") throw Error("Expected instructions");
  } else if (value.op === "action.put") {
    identifier(value.name);
    // Codex normalizes dots in MCP tool names to underscores.
    if (value.name === "actions_list" || value.name === "actions_run") {
      throw Error("Reserved action name");
    }
    object(value, [
      "op",
      "name",
      "description",
      "inputSchema",
      "code",
      "exposed",
      "outputSchema",
      "annotations",
      "_meta",
    ]);
    object(value.inputSchema);
    if (value.inputSchema.type !== "object" || value.inputSchema.$async) {
      throw Error("Expected object inputSchema");
    }
    for (const key of ["outputSchema", "annotations", "_meta"]) {
      if (key in value) object(value[key]);
    }
    if (
      typeof value.description !== "string" || typeof value.code !== "string" ||
      ("exposed" in value && typeof value.exposed !== "boolean")
    ) throw Error("Invalid action definition");
  } else throw Error("Unknown operation");
}

export async function registry(sql: postgres.Sql) {
  await sql`create schema if not exists forge`;
  await sql`create table if not exists forge._changes (
    position bigint generated always as identity primary key,
    id text unique not null, parent text unique nulls not distinct, operations jsonb not null
  )`;
  const history = Array.from(
    await sql<Change[]>`select id,parent,operations from forge._changes order by position`,
  );
  const validators = new Map<string, ValidateFunction>();
  const app = { instructions: "" };
  const actions = new Map<string, Action>();
  // Fold accepted definitions in order. Never run DDL or user code on startup.
  function remember(op: Operation) {
    if (op.op === "app.instructions") app.instructions = op.text;
    if (op.op === "action.put") {
      validators.set(op.name, ajv.compile(op.inputSchema));
      actions.set(op.name, op);
    }
  }
  for (const change of history) change.operations.forEach(remember);

  async function admin(name: string, args: unknown, notify: () => void) {
    const head = history.at(-1)?.id ?? null;
    if (name === "app.describe") {
      object(args, ["name"]);
      if ("name" in args) {
        identifier(args.name);
        const action = actions.get(args.name);
        if (!action) throw Error("Unknown action");
        return action;
      }
      return {
        head,
        ...app,
        actions: Array.from(actions.values(), ({ code: _, op: __, ...signature }) => signature),
        guide,
      };
    }
    if (name === "changes.list") {
      object(args, ["after"]);
      if (!("after" in args)) return history.slice();
      const position = history.findIndex((c) => c.id === args.after);
      if (position < 0) throw Error("Unknown change");
      return history.slice(position + 1);
    }
    if (name !== "changes.push") throw Error("Unknown admin tool");
    object(args, ["id", "parent", "operations"]);
    const { id, parent, operations } = args;
    if (typeof id !== "string" || !id.trim() || !Array.isArray(operations) || !operations.length) {
      throw Error("Expected id and non-empty operations");
    }
    const previous = history.find((c) => c.id === id);
    if (previous) {
      if (!isDeepStrictEqual(previous, args)) throw Error("Change id already used");
      return { id };
    }
    if ((parent !== null && typeof parent !== "string") || parent !== head) {
      throw Error("Stale parent, expected " + head);
    }

    await sql.begin(async (tx) => {
      for (const [index, op] of operations.entries()) {
        try {
          validateOperation(op);
          if (op.op === "sql.migrate") await migrate(tx, op.sql);
          if (op.op === "action.put") {
            ajv.compile(op.inputSchema);
            await checkCode(op.code);
          }
        } catch (error) {
          throw Error(
            "operations[" + index + "]: " +
              (error instanceof Error ? error.message : String(error)),
          );
        }
      }
      await tx`insert into forge._changes(id,parent,operations) values (${id},${parent},${
        tx.json(operations)
      })`;
    });
    history.push({ id, parent, operations });
    const changed = operations.some((op) =>
      op.op === "action.put" && (op.exposed || actions.get(op.name)?.exposed)
    );
    operations.forEach(remember);
    if (changed) notify();
    return { id };
  }
  return { app, validators, actions, admin };
}
