import { isDeepStrictEqual } from "node:util";
import type postgres from "postgres";
import { type Data, type Fields, fields, identifier, object, putModel } from "./models.ts";
import { checkCode } from "./runtime.ts";

type Model = { op: "model.put"; name: string; fields: Fields };
type Action = {
  op: "action.put";
  name: string;
  parameters: Fields;
  description: string;
  code: string;
  exposed?: boolean;
};
type Operation = Model | Action;
type Change = { id: string; parent: string | null; operations: Operation[] };

const text = { type: "string" };
const scalar = { enum: ["string", "integer", "string?", "integer?"] };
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
      required: ["op", "name", "fields"],
      additionalProperties: false,
      properties: {
        op: { const: "model.put" },
        name: text,
        fields: {
          type: "object",
          additionalProperties: {
            anyOf: [scalar, {
              type: "object",
              required: ["references"],
              properties: { references: text },
              additionalProperties: false,
            }],
          },
        },
      },
    },
    {
      type: "object",
      required: ["op", "name", "description", "parameters", "code"],
      additionalProperties: false,
      properties: {
        op: { const: "action.put" },
        name: text,
        description: text,
        parameters: { type: "object", additionalProperties: scalar },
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
  models:
    'model.put takes name and the full fields map. Forge generates a string id. Types: string, integer (32-bit), string?, integer? or {"references":"Model"} for a required foreign key to an existing model. Only optional fields can be added later. Omitted optional columns read as null.',
  actions:
    "action.put replaces name, description, parameters, code and exposed (default false). Parameters use the same scalar types, no references. Omit optional inputs. Use letters first, then letters, digits or underscores, up to 56 characters. Avoid then, actions_list and actions_run.",
  runtime:
    "Export async function run({input, db, actions}) in self-contained TypeScript. Return JSON. Await every call. Nested actions.other(input) share a transaction and 1.5 s deadline. Throw to roll back. No network, filesystem, environment or raw SQL. Use new Date().toISOString() for UTC.",
  db: {
    "db.Model.create(data)": "Insert and return the row including id.",
    "db.Model.get(id)": "Return one row or null.",
    "db.Model.update(id, patch)":
      "Change only supplied fields and return the row. Omit id from patch. Missing row throws.",
    "db.Model.findMany(filter?)": "Return rows matching all field equalities. No guaranteed order.",
    "db.Model.search(field, text, filter?)":
      'Literal substring on a string column in PostgreSQL, ignoring case and accents. Optional equality filter. Example: await db.Note.search("body", input.query, {clientId: input.clientId}).',
  },
  example: [
    { op: "model.put", name: "Task", fields: { title: "string" } },
    {
      op: "action.put",
      name: "add_task",
      description: "Create a task",
      parameters: { title: "string" },
      exposed: true,
      code: "export async function run({ db, input }) { return await db.Task.create(input); }",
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
    "Start here. Read the current application, head, models, action signatures and complete Forge authoring guide with examples. No repository needed. Pass name for a single action's source.",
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
  identifier(value.name);
  if (value.op === "model.put") {
    object(value, ["op", "name", "fields"]);
    fields(value.fields, true);
  } else if (value.op === "action.put") {
    // Codex normalizes dots in MCP tool names to underscores.
    if (value.name === "actions_list" || value.name === "actions_run") {
      throw Error("Reserved action name");
    }
    object(value, ["op", "name", "description", "parameters", "code", "exposed"]);
    fields(value.parameters);
    if (
      typeof value.description !== "string" || typeof value.code !== "string" ||
      ("exposed" in value && typeof value.exposed !== "boolean")
    ) throw Error("Invalid action definition");
  } else throw Error("Unknown operation");
}

export async function registry(sql: postgres.Sql) {
  await sql`create table if not exists _changes (
    position bigint generated always as identity primary key,
    id text unique not null, parent text unique nulls not distinct, operations jsonb not null
  )`;
  const history = Array.from(
    await sql<Change[]>`select id,parent,operations from _changes order by position`,
  );
  const models = new Map<string, Fields>();
  const actions = new Map<string, Action>();
  // Fold accepted definitions in order. Never run DDL or user code on startup.
  function remember(op: Operation) {
    if (op.op === "model.put") models.set(op.name, op.fields);
    else actions.set(op.name, op);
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
        models: Object.fromEntries(models),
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
    const next = new Map(models);
    await sql.begin(async (tx) => {
      for (const [index, op] of operations.entries()) {
        try {
          validateOperation(op);
          if (op.op === "model.put") await putModel(tx, next, op.name, op.fields);
          else await checkCode(op.code);
        } catch (error) {
          throw Error(
            "operations[" + index + "]: " +
              (error instanceof Error ? error.message : String(error)),
          );
        }
      }
      await tx`insert into _changes(id,parent,operations) values (${id},${parent},${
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
  return { models, actions, admin };
}
