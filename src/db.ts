import type { Parameters } from "./parameters.ts";
import { Database, schema } from "./postgres.ts";

export type FunctionRow = {
  id: string;
  name: string;
  description: string;
  code: string;
  updated_at: string;
};

export type FunctionSummary = Pick<
  FunctionRow,
  "id" | "name" | "description" | "updated_at"
>;

const legacy = new Database();
const CROCKFORD32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

legacy.exec(`
  CREATE TABLE IF NOT EXISTS functions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    code TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )
`);

export function insertFunction(name: string, description: string, code: string): FunctionRow {
  const id = ulid();
  const updated_at = new Date().toISOString();
  const stmt = legacy.prepare(
    `INSERT INTO functions (id, name, description, code, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  stmt.run(id, name, description, code, updated_at);
  return { id, name, description, code, updated_at };
}

export function updateFunction(
  name: string,
  description: string,
  code: string,
): FunctionRow {
  const updated_at = new Date().toISOString();
  const stmt = legacy.prepare(
    `UPDATE functions
     SET description = ?, code = ?, updated_at = ?
     WHERE name = ?`,
  );
  stmt.run(description, code, updated_at, name);
  const row = getFunction(name);
  if (!row) {
    throw new Error("function not found");
  }
  return row;
}

export function getFunction(name: string): FunctionRow | null {
  const stmt = legacy.prepare(
    `SELECT id, name, description, code, updated_at FROM functions WHERE name = ? LIMIT 1`,
  );
  const row = stmt.get(name) as FunctionRow | undefined;
  return row ?? null;
}

export function listFunctions(): Array<FunctionSummary> {
  const stmt = legacy.prepare(
    `SELECT id, name, description, updated_at FROM functions ORDER BY updated_at DESC`,
  );
  const rows = stmt.all() as Array<FunctionSummary>;
  return rows;
}

export function deleteFunction(name: string): boolean {
  const stmt = legacy.prepare(`DELETE FROM functions WHERE name = ?`);
  const result = stmt.run(name);
  return result.changes > 0;
}

function ulid(): string {
  const time = Date.now();
  let timePart = "";
  let value = time;
  for (let i = 0; i < 10; i += 1) {
    timePart = CROCKFORD32[value % 32] + timePart;
    value = Math.floor(value / 32);
  }

  const rand = new Uint8Array(16);
  crypto.getRandomValues(rand);
  let randPart = "";
  for (const b of rand) {
    randPart += CROCKFORD32[b & 31];
  }

  return timePart + randPart;
}

// Snapshot every table before running a production data migration. The
// snapshot schema commits only if the publication itself succeeds.
export function backupProduction(revision: number) {
  const backup = "backup_" + revision + "_" + crypto.randomUUID().replaceAll("-", "");
  registryDb.exec("CREATE SCHEMA " + backup);
  for (
    const { tablename } of registryDb.prepare("SELECT tablename FROM pg_tables WHERE schemaname=?")
      .all(schema)
  ) {
    const table = '"' + String(tablename).replaceAll('"', '""') + '"';
    registryDb.exec("CREATE TABLE " + backup + "." + table + ' AS TABLE "' + schema + '".' + table);
  }
  return backup;
}
export function closeDatabases() {
  legacy.close();
  registryDb.close();
}
export const registryDb = new Database();
const db = registryDb;

// Separate namespace: publishing an action must never create a public webhook.
db.exec(`CREATE TABLE IF NOT EXISTS actions (
  name TEXT PRIMARY KEY, description TEXT NOT NULL, parameters TEXT NOT NULL, code TEXT NOT NULL
)`);

export type Action = {
  name: string;
  description: string;
  parameters: Parameters;
  code: string;
};

export function saveAction(action: Action) {
  db.prepare(`INSERT INTO actions VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET description=excluded.description,
    parameters=excluded.parameters, code=excluded.code`)
    .run(action.name, action.description, JSON.stringify(action.parameters), action.code);
}

export function getAction(name: string): Action {
  const row = db.prepare("SELECT * FROM actions WHERE name=?").get(name);
  if (!row) throw new Error("Unknown action");
  return {
    name,
    description: String(row.description),
    parameters: JSON.parse(String(row.parameters)),
    code: String(row.code),
  };
}

export function listActions() {
  return db.prepare("SELECT name, description, parameters FROM actions ORDER BY name").all()
    .map((row) => ({
      name: String(row.name),
      description: String(row.description),
      parameters: JSON.parse(String(row.parameters)) as Action["parameters"],
    }));
}

export function deleteAction(name: string) {
  if (!db.prepare("DELETE FROM actions WHERE name=?").run(name).changes) {
    throw new Error("Unknown action");
  }
}

db.exec(`
  CREATE TABLE IF NOT EXISTS bindings (
    name TEXT PRIMARY KEY,
    action TEXT NOT NULL REFERENCES actions(name) ON DELETE CASCADE,
    description TEXT,
    enabled INTEGER NOT NULL,
    type TEXT NOT NULL,
    method TEXT,
    path TEXT, event TEXT, schedule TEXT,
    UNIQUE(method, path)
  )`);
db.exec(
  "CREATE INDEX IF NOT EXISTS event_subscriptions ON bindings(event) WHERE type='event' AND enabled=1",
);
export function eventSubscribers(name: string) {
  return db.prepare(
    "SELECT name,action FROM bindings WHERE type='event' AND enabled=1 AND event=? ORDER BY name",
  ).all(name).map((row) => ({ name: String(row.name), action: String(row.action) }));
}

export type Schedule = {
  cron: string;
  timezone: string;
  input: Record<string, unknown>;
  nextRunAt: string | null;
};

export type Binding =
  & {
    name: string;
    action: string;
    description?: string;
    enabled: boolean;
  }
  & (({ type: "schedule" } & Schedule) | { type: "mcp" } | { type: "event"; event: string } | {
    type: "http";
    method: string;
    path: string;
  });

export function saveBinding(binding: Binding) {
  getAction(binding.action);
  const http = binding.type === "http" ? binding : null;
  db.prepare(
    `INSERT INTO bindings (name, action, description, enabled,type,method,path,event,schedule) VALUES (?, ?, ?, ?,?,?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET action=excluded.action, type=excluded.type,
    method=excluded.method,path=excluded.path,event=excluded.event,schedule=excluded.schedule,
    description=excluded.description, enabled=excluded.enabled`,
  )
    .run(
      binding.name,
      binding.action,
      binding.description ?? null,
      Number(binding.enabled),
      binding.type,
      http?.method ?? null,
      http?.path ?? null,
      binding.type === "event" ? binding.event : null,
      binding.type === "schedule"
        ? JSON.stringify({
          cron: binding.cron,
          timezone: binding.timezone,
          input: binding.input,
          nextRunAt: binding.nextRunAt,
        })
        : null,
    );
}

export function listBindings(): Binding[] {
  return db.prepare("SELECT * FROM bindings ORDER BY name").all().map((row): Binding => ({
    ...(row.type === "schedule"
      ? { type: "schedule", ...JSON.parse(String(row.schedule)) as Schedule }
      : row.type === "http"
      ? { type: "http", method: String(row.method), path: String(row.path) }
      : row.type === "event"
      ? { type: "event", event: String(row.event) }
      : { type: "mcp" }),
    name: String(row.name),
    action: String(row.action),
    ...(row.description === null ? {} : { description: String(row.description) }),
    enabled: Boolean(row.enabled),
  }));
}

export function deleteBinding(name: string) {
  if (!db.prepare("DELETE FROM bindings WHERE name=?").run(name).changes) {
    throw new Error("Unknown binding");
  }
}

export function boundAction(name: string) {
  const row = db.prepare("SELECT action FROM bindings WHERE type='mcp' AND name=? AND enabled=1")
    .get(name);
  if (!row) throw new Error("Unknown tool");
  return String(row.action);
}
