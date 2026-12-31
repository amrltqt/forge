import { scheduleOptions } from "./schedules.ts";
import { checkSubscriber, eventName } from "./events.ts";
import { checkRoute, methods } from "./http.ts";
import { type Binding, deleteBinding, listBindings, saveBinding } from "./db.ts";
import { nameSchema, object } from "./parameters.ts";

const byName = {
  type: "object",
  properties: { name: nameSchema },
  required: ["name"],
  additionalProperties: false,
};
const properties = {
  name: nameSchema,
  type: { type: "string", enum: ["mcp", "http", "event", "schedule"] },
  action: nameSchema,
  event: eventName,
  cron: {
    type: "string",
    description: "Five numeric fields: minute hour day month weekday. Example: 0 8 * * 1-5",
  },
  timezone: { type: "string", default: "UTC", description: "IANA timezone such as Europe/Paris" },
  input: { type: "object", description: "Fixed action arguments for each scheduled run." },
  method: { type: "string", enum: methods },
  path: { type: "string", description: "Absolute path, e.g. /customers/:customerId/quotes" },
  description: { type: "string" },
  enabled: { type: "boolean", default: true },
};
const options: Record<string, string[]> = {
  mcp: [],
  http: ["method", "path"],
  event: ["event"],
  schedule: ["cron", "timezone", "input"],
};
const specific = Object.values(options).flat();
export const bindingTools = [
  {
    name: "bindings.put",
    description:
      "Create or replace a binding. Expose action.<name> on the business MCP using the target action's parameters and, by default, description. Use unprefixed names. For type schedule provide cron, optional timezone (UTC) and input. Read nextRunAt via bindings.get. For type event provide event (e.g. quote.accepted). Explicit events supply ctx.input. For model.Quote.updated and other automatic model events use parameters {} and read ctx.event.before and ctx.event.after. For type http provide method and path. Path and query scalars plus a JSON object body supply action inputs. Requires RUNHOOK_HTTP_TOKEN. Set enabled:false to hide it.",
    inputSchema: {
      ...byName,
      properties,
      required: ["name", "type", "action"],
      oneOf: Object.entries(options).map(([type, keys]) => ({
        properties: {
          type: { enum: [type] },
          ...Object.fromEntries(
            specific.filter((key) => !keys.includes(key)).map((key) => [key, false]),
          ),
        },
        required: type === "schedule" ? ["cron"] : keys,
      })),
    },
  },
  {
    name: "bindings.list",
    description: "List all bindings, including disabled ones.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  { name: "bindings.get", description: "Read a binding by unprefixed name.", inputSchema: byName },
  {
    name: "bindings.delete",
    description: "Unpublish a binding without deleting its action.",
    inputSchema: byName,
  },
];

export function bindingTool(tool: string, args: unknown, changed: () => void) {
  if (!object(args)) throw new Error("Expected an object");
  if (tool === "bindings.list") return listBindings();
  const { name, action, description, enabled = true } = args;
  const valid = new RegExp(nameSchema.pattern);
  if (typeof name !== "string" || !valid.test(name)) throw new Error("Invalid binding name");
  const bindings = listBindings();
  const existing = bindings.find((b) => b.name === name);
  if (tool === "bindings.put") {
    if (
      typeof action !== "string" || !valid.test(action) ||
      typeof enabled !== "boolean" ||
      (description !== undefined && typeof description !== "string") ||
      Object.keys(args).some((key) => !Object.hasOwn(properties, key))
    ) throw new Error("Invalid binding");
    const common = { name, action, description, enabled };
    const { type, method, path, event } = args;
    let binding: Binding;
    if (
      typeof type !== "string" || !Object.hasOwn(options, type) ||
      specific.some((key) => Object.hasOwn(args, key) && !options[type].includes(key))
    ) throw new Error("Invalid binding options");
    if (type === "schedule") {
      binding = { ...common, type, ...scheduleOptions(action, args, enabled) };
    } else if (type === "event" && typeof event === "string") {
      checkSubscriber(event, action);
      binding = { ...common, type, event };
    } else if (type === "http" && typeof method === "string" && typeof path === "string") {
      checkRoute(method, path, action, bindings.filter((b) => b.name !== name));
      binding = { ...common, type, method, path };
    } else if (type === "mcp") {
      binding = { ...common, type };
    } else throw new Error("Missing binding options");
    saveBinding(binding);
    if ((type === "mcp" && enabled) || (existing?.type === "mcp" && existing.enabled)) changed();
    return binding;
  }
  if (!existing) throw new Error("Unknown binding");
  if (tool === "bindings.get") return existing;
  if (tool !== "bindings.delete") throw new Error("Unknown management tool");
  deleteBinding(name);
  if (existing.type === "mcp" && existing.enabled) changed();
  return { name };
}
