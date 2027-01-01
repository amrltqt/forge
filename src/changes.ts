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
export const adminTools = [
  tool(
    "app.describe",
    "Read head, models and action signatures. Pass an action name for its source.",
    { name: text },
  ),
  tool("changes.list", "Read accepted changes in order, optionally after a change id.", {
    after: text,
  }),
  tool(
    "changes.push",
    "Apply one atomic change. Use head as parent (null initially). Supply full models, only add optional fields. Actions export async function run({input,db,actions}). Use await db.Model.create(data), get(id), findMany(filter) or actions.other(input). Set exposed:true to publish an MCP tool.",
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
