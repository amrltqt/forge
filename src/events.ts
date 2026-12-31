import { type Binding, eventSubscribers, getAction, listBindings } from "./db.ts";
import { type ModelChange, modelDb as db, transaction, withModels } from "./models.ts";
import {
  checkParameters,
  fields,
  object,
  parameterDefinition,
  parameterMap,
  type Parameters,
  prepareInput,
} from "./parameters.ts";

// Outbox and handler effects share the record connection, including rollback.
db.exec(`
 CREATE TABLE IF NOT EXISTS events(name TEXT PRIMARY KEY, description TEXT NOT NULL, parameters TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS emissions(id TEXT PRIMARY KEY,event TEXT NOT NULL,payload TEXT NOT NULL,chain TEXT NOT NULL,"createdAt" TEXT NOT NULL,snapshot TEXT);
 CREATE TABLE IF NOT EXISTS deliveries(_seq BIGINT GENERATED ALWAYS AS IDENTITY,id TEXT PRIMARY KEY,"eventId" TEXT NOT NULL REFERENCES emissions(id),binding TEXT NOT NULL,action TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,error TEXT);
 CREATE INDEX IF NOT EXISTS deliveries_status ON deliveries(status);
`);

export const eventName = {
  type: "string",
  pattern: "^[a-zA-Z_][a-zA-Z0-9_]*(\\.[a-zA-Z_][a-zA-Z0-9_]*)*$",
  maxLength: 128,
};
const empty = { type: "object", properties: {}, additionalProperties: false };
const byName = { ...empty, properties: { name: eventName }, required: ["name"] };
export const eventTools = [
  {
    name: "events.put",
    description:
      "Define a business event. Use action parameter syntax. Emit inside actions with await ctx.events.emit(name, payload).",
    inputSchema: {
      ...byName,
      definitions: { parameter: parameterDefinition },
      properties: { name: eventName, description: { type: "string" }, parameters: parameterMap },
      required: ["name", "parameters"],
    },
  },
  {
    name: "events.list",
    description:
      "List explicit events and read-only model.<Model>.created, updated and deleted events. Bind handlers with parameters {} and read ctx.event.before and ctx.event.after.",
    inputSchema: empty,
  },
  { name: "events.get", description: "Read an event definition.", inputSchema: byName },
  {
    name: "events.delete",
    description: "Delete a definition after removing its bindings.",
    inputSchema: byName,
  },
  {
    name: "events.deliveries",
    description:
      "Inspect the latest 100 deliveries, including schedules, optionally filtered by binding, eventId or status.",
    inputSchema: {
      ...empty,
      properties: {
        binding: { type: "string" },
        eventId: { type: "string" },
        status: { enum: ["pending", "succeeded", "failed"] },
      },
    },
  },
  {
    name: "events.retry",
    description: "Requeue one failed delivery by its stable id.",
    inputSchema: { ...empty, properties: { id: { type: "string" } }, required: ["id"] },
  },
];

const operations = ["created", "updated", "deleted"] as const;
const modelPattern = /^model\.([a-zA-Z_][a-zA-Z0-9_]*)\.(created|updated|deleted)$/;
function automatic(model: string, operation: string) {
  return {
    name: "model." + model + "." + operation,
    model,
    operation,
    automatic: true,
    description:
      "Read ctx.event.before and ctx.event.after (null when absent). Bind an action accepting {}.",
    parameters: {} as Parameters,
  };
}

function definition(name: string) {
  const row = db.prepare("SELECT * FROM events WHERE name=?").get(name);
  if (!row) {
    const match = modelPattern.exec(name);
    if (!match) throw new Error("Unknown event " + name);
    if (!db.prepare("SELECT 1 FROM models WHERE archived=0 AND name=?").get(match[1])) {
      throw new Error("Unknown model " + match[1]);
    }
    return automatic(match[1], match[2]);
  }
  return {
    name,
    description: String(row.description),
    parameters: JSON.parse(String(row.parameters)) as Parameters,
  };
}

// Every normalized payload must be accepted by the subscriber, including omissions.
type Spec = Parameters | string | unknown[];
function compatible(source: Spec, target: Spec): boolean {
  if (typeof source === "string" || typeof target === "string") {
    return source === target || source === "integer" && target === "number";
  }
  if (Array.isArray(source) || Array.isArray(target)) {
    return Array.isArray(source) && Array.isArray(target) &&
      compatible(source[0] as Spec, target[0] as Spec);
  }
  const from = fields(source), to = fields(target);
  return from.every((f) => {
    const t = to.find((t) => t.key === f.key);
    return t && (t.optional || !f.optional || !!f.declaration) && compatible(f.type, t.type);
  }) && to.every((t) => t.optional || from.some((f) => f.key === t.key));
}
export function checkSubscriber(
  event: string,
  action: string,
  source = definition(event).parameters,
  target = getAction(action).parameters,
) {
  if (!compatible(source, target)) {
    throw new Error("Incompatible parameters for " + event + " -> " + action);
  }
}

export function eventTool(tool: string, args: unknown) {
  if (!object(args)) throw new Error("Expected an object");
  if (tool === "events.list") {
    const explicit = db.prepare("SELECT name FROM events ORDER BY name").all().map((row) =>
      definition(String(row.name))
    );
    const taken = new Set(explicit.map((e) => e.name));
    const generated = db.prepare("SELECT name FROM models WHERE archived=0 ORDER BY name").all()
      .flatMap((row) => operations.map((op) => automatic(String(row.name), op))).filter((e) =>
        !taken.has(e.name)
      );
    return [...explicit, ...generated];
  }
  if (tool === "events.deliveries") {
    const { binding = null, eventId = null, status = null } = args;
    if (
      binding !== null && typeof binding !== "string" ||
      eventId !== null && typeof eventId !== "string" ||
      status !== null && typeof status !== "string"
    ) throw new Error("Invalid filter");
    return db.prepare(
      `SELECT d.id,d."eventId",d.binding,d.action,d.status,d.attempts,d.error,e.event,e."createdAt",e.snapshot::jsonb->>'scheduledAt' AS "scheduledAt" FROM deliveries d JOIN emissions e ON e.id=d."eventId"
      WHERE (?::text IS NULL OR d."eventId"=?) AND (?::text IS NULL OR d.status=?) AND (?::text IS NULL OR d.binding=?) ORDER BY d._seq DESC LIMIT 100`,
    ).all(eventId, eventId, status, status, binding, binding);
  }
  if (tool === "events.retry") {
    if (
      typeof args.id !== "string" ||
      !db.prepare(
        "UPDATE deliveries SET status='pending',error=NULL WHERE id=? AND status='failed'",
      ).run(args.id).changes
    ) throw new Error("Expected failed delivery id");
    return { id: args.id, status: "pending" };
  }
  const { name, description = "", parameters } = args;
  if (typeof name !== "string" || name.length > 128 || !new RegExp(eventName.pattern).test(name)) {
    throw new Error("Invalid event name");
  }
  if (tool === "events.get") return definition(name);
  // Preserve explicit events from older installations until their owner removes them.
  if (modelPattern.test(name) && !db.prepare("SELECT 1 FROM events WHERE name=?").get(name)) {
    throw new Error("Automatic model events are read-only");
  }
  const subscribers = listBindings().filter((b) => b.type === "event" && b.event === name);
  if (tool === "events.put") {
    if (typeof description !== "string") throw new Error("Invalid description");
    checkParameters(parameters);
    for (const b of subscribers) checkSubscriber(name, b.action, parameters);
    db.prepare(
      `INSERT INTO events VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET description=excluded.description,parameters=excluded.parameters`,
    ).run(name, description, JSON.stringify(parameters));
    return { name };
  }
  if (tool !== "events.delete") throw new Error("Unknown event tool");
  if (subscribers.length) throw new Error("Remove event bindings first");
  if (!db.prepare("DELETE FROM events WHERE name=?").run(name).changes) {
    throw new Error("Unknown event");
  }
  return { name };
}

export function emitEvent(name: string, input: unknown, chain: string[]) {
  if (typeof name !== "string") throw new Error("Expected event name");
  const spec = definition(name);
  if ("automatic" in spec) throw new Error("Cannot emit an automatic model event");
  return enqueue(name, prepareInput(spec.parameters, input), chain)!;
}

export function emitModelChange(change: ModelChange, chain: string[]) {
  const name = "model." + change.model + "." + change.operation;
  return enqueue(name, {}, chain, change);
}

function enqueue(name: string, payload: unknown, chain: string[], change?: ModelChange) {
  const subscribers = eventSubscribers(name);
  if (
    change && (!subscribers.length || db.prepare("SELECT 1 FROM events WHERE name=?").get(name))
  ) return;
  if (chain.includes(name) || chain.length >= 16) {
    throw new Error("Event cycle or depth exceeded at " + name);
  }
  return persistEmission(crypto.randomUUID(), name, payload, [...chain, name], subscribers, change);
}

export function enqueueSchedule(
  binding: Extract<Binding, { type: "schedule" }>,
  scheduledAt: string,
) {
  // If the process stops after enqueue but before advancing the binding, replay is safe.
  const id = "schedule:" + binding.name + ":" + scheduledAt;
  if (db.prepare("SELECT 1 FROM emissions WHERE id=?").get(id)) return;
  persistEmission(id, "schedule." + binding.name, binding.input, [], [binding], {
    scheduledAt,
    timezone: binding.timezone,
  });
}

function persistEmission(
  id: string,
  name: string,
  payload: unknown,
  chain: string[],
  subscribers: { name: string; action: string }[],
  snapshot?: ModelChange | { scheduledAt: string; timezone: string },
) {
  db.exec("SAVEPOINT emit_event");
  try {
    db.prepare(
      `INSERT INTO emissions(id,event,payload,chain,"createdAt",snapshot) VALUES(?,?,?,?,?,?)`,
    ).run(
      id,
      name,
      JSON.stringify(payload),
      JSON.stringify(chain),
      new Date().toISOString(),
      snapshot ? JSON.stringify(snapshot) : null,
    );
    for (const b of subscribers) {
      db.prepare(`INSERT INTO deliveries(id,"eventId",binding,action) VALUES(?,?,?,?)`).run(
        crypto.randomUUID(),
        id,
        b.name,
        b.action,
      );
    }
    db.exec("RELEASE emit_event");
  } catch (error) {
    db.exec("ROLLBACK TO emit_event; RELEASE emit_event");
    throw error;
  }
  return id;
}

export type EventContext = Partial<ModelChange> & {
  scheduledAt?: string;
  timezone?: string;
  id: string;
  name: string;
  deliveryId: string;
  binding: string;
  attempt: number;
};
type Handler = (
  action: string,
  input: unknown,
  event: EventContext,
  chain: string[],
) => Promise<unknown>;

async function deliverOne(run: Handler) {
  const row = db.prepare(
    `SELECT d.*,e.event,e.payload,e.chain,e.snapshot FROM deliveries d JOIN emissions e ON e.id=d."eventId"
 WHERE d.status='pending' ORDER BY d._seq LIMIT 1`,
  ).get();
  if (!row) return false;
  const event: EventContext = {
    ...(row.snapshot === null ? {} : JSON.parse(String(row.snapshot))),
    id: String(row.eventId),
    name: String(row.event),
    deliveryId: String(row.id),
    binding: String(row.binding),
    attempt: Number(row.attempts) + 1,
  };
  try {
    await transaction(async () => {
      await run(
        String(row.action),
        JSON.parse(String(row.payload)),
        event,
        JSON.parse(String(row.chain)),
      );
      db.prepare("UPDATE deliveries SET status='succeeded',attempts=attempts+1 WHERE id=?").run(
        event.deliveryId,
      );
    });
  } catch (error) {
    db.prepare("UPDATE deliveries SET status='failed',attempts=attempts+1,error=? WHERE id=?").run(
      error instanceof Error ? error.message : String(error),
      event.deliveryId,
    );
  }
  return true;
}

// Yield the serialized model connection between subscribers.
export async function drainDeliveries(run: Handler) {
  while (await withModels(() => deliverOne(run))) { /* also drain chained events */ }
}
