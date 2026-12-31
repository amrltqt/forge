import {
  checkSubscriber,
  drainDeliveries,
  emitEvent,
  emitModelChange,
  type EventContext,
} from "./events.ts";
import { transaction, withModels } from "./models.ts";
import {
  boundAction,
  deleteAction,
  getAction,
  listActions,
  listBindings,
  saveAction,
} from "./db.ts";
import { runFunction } from "./runtime.ts";

import {
  checkParameters,
  inputSchema,
  nameSchema,
  object,
  parameterDefinition,
  parameterMap,
  prepareInput,
} from "./parameters.ts";
const byName = {
  type: "object",
  properties: { name: nameSchema },
  required: ["name"],
  additionalProperties: false,
};

export function actionTools() {
  return [
    {
      name: "actions.put",
      description:
        "Create or replace a TypeScript action. New actions are private. Publish via bindings.put. Export async run({input, db, sql, actions}). Use await sql`SELECT ...` for read-only joins and aggregates on active models. Compose with await actions.other_name(args). Use models.list and server.about for ctx.db CRUD. Append ? to a field name or scalar type to allow omission. Nest maps and single-item lists, e.g. {lines:[{articleId:'string',quantity:{type:'integer',$default:1},discountPercent:{type:'number',$default:0}}]}. No network access.",
      inputSchema: {
        ...byName,
        definitions: { parameter: parameterDefinition },
        properties: {
          name: nameSchema,
          description: { type: "string" },
          code: { type: "string" },
          parameters: parameterMap,
        },
        required: ["name", "description", "code", "parameters"],
      },
    },
    {
      name: "actions.get",
      description: "Read an action including source by unprefixed name.",
      inputSchema: byName,
    },
    {
      name: "actions.delete",
      description: "Remove an action by unprefixed name.",
      inputSchema: byName,
    },
    {
      name: "actions.list",
      description: "List all actions including private ones, without source.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
  ];
}

export function businessTools() {
  const actions = new Map(listActions().map((action) => [action.name, action]));
  return listBindings().filter((binding) => binding.type === "mcp" && binding.enabled).map(
    (binding) => {
      const { description, parameters } = actions.get(binding.action)!;
      return {
        name: "action." + binding.name,
        description: binding.description ?? description,
        inputSchema: inputSchema(parameters),
      };
    },
  );
}

function validName(value: unknown) {
  return typeof value === "string" && new RegExp(nameSchema.pattern).test(value);
}
function resolveAction(name: string, args: unknown) {
  if (!object(args)) throw new Error("Expected an object");
  const { parameters, code } = getAction(name);
  return { code, input: prepareInput(parameters, args) };
}

export function callBusinessTool(tool: string, args: unknown) {
  if (!tool.startsWith("action.")) throw new Error("Unknown tool");
  return invokeAction(() => ({ name: boundAction(tool.slice("action.".length)), args }));
}

export class InvalidInput extends Error {}

function execute(
  name: string,
  args: unknown,
  event?: EventContext,
  chain: string[] = [],
  onEmit?: () => void,
) {
  let action;
  try {
    action = resolveAction(name, args);
  } catch (error) {
    throw new InvalidInput(error instanceof Error ? error.message : "Invalid input");
  }
  return runFunction(
    action.code,
    { name, input: action.input, event },
    crypto.randomUUID(),
    resolveAction,
    (name, input) => {
      const id = emitEvent(name, input, chain);
      onEmit?.();
      return id;
    },
    (change) => {
      if (emitModelChange(change, chain)) onEmit?.();
    },
  );
}

export function resumeDeliveries() {
  drainDeliveries(execute).catch((error) => console.error("Event dispatch failed", error));
}

// Resolve the live binding only after earlier admin operations have completed.
export async function invokeAction(resolve: () => { name: string; args: unknown }) {
  let emitted = false;
  const result = await withModels(() =>
    transaction(() => {
      const { name, args } = resolve();
      return execute(name, args, undefined, [], () => {
        emitted = true;
      });
    })
  );
  if (emitted) resumeDeliveries();
  return result.body;
}

export function callActionTool(tool: string, args: unknown, changed: () => void) {
  if (!object(args)) throw new Error("Expected an object");
  if (tool === "actions.list") return JSON.stringify(listActions());
  const { name, description, code, parameters } = args;
  if (typeof name !== "string" || !validName(name)) throw new Error("Invalid action name");
  if (tool === "actions.get") return JSON.stringify(getAction(name));
  const published = listBindings().some((b) => b.type === "mcp" && b.enabled && b.action === name);
  if (tool === "actions.delete") deleteAction(name);
  else if (tool === "actions.put") {
    if (
      typeof description !== "string" || typeof code !== "string" || !code.trim()
    ) {
      throw new Error("Expected description and TypeScript code");
    }
    checkParameters(parameters);
    for (const b of listBindings()) {
      if (b.type === "schedule" && b.action === name) prepareInput(parameters, b.input);
      if (b.type === "event" && b.action === name) {
        checkSubscriber(b.event, name, undefined, parameters);
      }
    }
    saveAction({ name, description, code, parameters });
  } else throw new Error("Unknown management tool");
  if (published) changed();
  return JSON.stringify({ name });
}
