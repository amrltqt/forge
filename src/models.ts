import {
  type DefaultField,
  defaultSchemas,
  matchesScalar,
  scalarTypes as types,
  validDefault,
} from "./scalars.ts";
import { isDeepStrictEqual } from "node:util";
import { registryDb as db } from "./db.ts";

export { db as modelDb };
db.exec(`
  CREATE TABLE IF NOT EXISTS models (
    name TEXT PRIMARY KEY, fields TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
  );
`);

const identifier = { type: "string", pattern: "^[A-Za-z_][A-Za-z0-9_]{0,55}$" };

const rangeSchemas = ["integer", "number"].map((type) => ({
  type: "object",
  properties: {
    type: { enum: [type, type + "?"] },
    min: { type },
    max: { type },
    $default: { type },
  },
  required: ["type"],
  anyOf: [{ required: ["min"] }, { required: ["max"] }],
  additionalProperties: false,
}));

const byName = {
  type: "object",
  properties: { name: identifier },
  required: ["name"],
  additionalProperties: false,
};
export const modelTools = [
  {
    name: "models.records",
    description: "Read a page of records by model, or omit name to count records by active model.",
    inputSchema: {
      type: "object",
      properties: {
        name: identifier,
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "models.list",
    description: "List all model definitions available to actions via ctx.db.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "models.get",
    description: "Read a model definition. All records also have an immutable string id.",
    inputSchema: byName,
  },
  {
    name: "models.put",
    description:
      'Create a model or submit its full schema with additive changes. Use {type:"integer",min:1,$default:1}. Numeric min/max are inclusive and checked against defaults, stored records and all writes. Append ? to the type for nullable fields. Defaults can change without rewriting records. Only optional additions allowed when records exist. id is generated. Example: customerId: {references:"Customer",inverse:"quotes"} for ctx.db.Customer.related(id,"quotes").',
    inputSchema: {
      ...byName,
      required: ["name", "fields"],
      properties: {
        name: identifier,
        fields: {
          type: "object",
          minProperties: 1,
          maxProperties: 100,
          propertyNames: identifier,
          additionalProperties: {
            oneOf: [...rangeSchemas, ...defaultSchemas(true), {
              type: "string",
              enum: types.flatMap((t) => [t, t + "?"]),
            }, {
              type: "object",
              properties: {
                references: identifier,
                inverse: identifier,
                optional: { type: "boolean" },
              },
              required: ["references", "inverse"],
              additionalProperties: false,
            }],
          },
        },
      },
    },
  },
];

type Reference = { references: string; inverse: string; optional?: boolean };
type RangeField = { type: string; min?: number; max?: number; $default?: number };
type Field = string | Reference | DefaultField | RangeField;
type Fields = Record<string, Field>;
type Inverse = { model: string; field: string };

function reference(spec: Field): spec is Reference {
  return typeof spec !== "string" && "references" in spec;
}

function scalar(spec: string | DefaultField | RangeField) {
  return typeof spec === "string" ? spec : spec.type;
}

function optional(spec: Field) {
  return reference(spec) ? spec.optional === true : scalar(spec).endsWith("?");
}

// Defaults are creation policy. Existing values and nullability stay unchanged.
function sameField(a: Field, b: Field | undefined) {
  if (!b) return false;
  if (!reference(a)) return !reference(b) && scalar(a) === scalar(b);
  return reference(b) && a.references === b.references && a.inverse === b.inverse &&
    !!a.optional === !!b.optional;
}

// Derive reverse names from the owning field, never from pluralization.
function inverseIndex() {
  const index = new Map<string, Map<string, Inverse>>();
  for (const row of db.prepare("SELECT name,fields FROM models WHERE archived=0").all()) {
    const fields: Fields = JSON.parse(String(row.fields));
    for (const [field, spec] of Object.entries(fields)) {
      if (reference(spec)) {
        const edges = index.get(spec.references) ?? new Map<string, Inverse>();
        index.set(spec.references, edges);
        edges.set(spec.inverse, { model: String(row.name), field });
      }
    }
  }
  return index;
}

function describe(name: string, fields: Fields, index = inverseIndex()) {
  const edges = index.get(name);
  return edges?.size ? { name, fields, inverses: Object.fromEntries(edges) } : { name, fields };
}

function bounded(spec: Field): spec is RangeField {
  return typeof spec !== "string" && ("min" in spec || "max" in spec);
}

function checkBounds(key: string, spec: RangeField, value: number) {
  if (spec.min !== undefined && value < spec.min) throw new Error(key + " must be >= " + spec.min);
  if (spec.max !== undefined && value > spec.max) throw new Error(key + " must be <= " + spec.max);
}

function checkRangeDefinition(key: string, spec: Data) {
  const type = typeof spec.type === "string" ? spec.type.replace(/\?$/, "") : "";
  if (
    (type !== "integer" && type !== "number") ||
    Object.entries(spec).some(([k, v]) =>
      k !== "type" &&
      (!["min", "max", "$default"].includes(k) || !matchesScalar(type, v))
    )
  ) {
    throw new Error("Invalid numeric constraint for " + key);
  }
  const { min, max, $default: fallback } = spec as RangeField;
  if (min !== undefined && max !== undefined && min > max) {
    throw new Error("min exceeds max for " + key);
  }
  if (fallback !== undefined) checkBounds(key + " default", { type, min, max }, fallback);
}

function validateDefinition(name: string, fields: Data): asserts fields is Fields {
  checkStorageNames(name, fields);
  const index = inverseIndex();
  const reserved = index.get(name);
  const added = new Set<string>();
  for (const [key, spec] of Object.entries(fields)) {
    checkName(key);
    if (key === "id" || reserved?.has(key)) throw new Error("Reserved field " + key);
    if (typeof spec === "string" && types.includes(spec.replace(/\?$/, ""))) continue;
    if (object(spec) && ("min" in spec || "max" in spec)) {
      checkRangeDefinition(key, spec);
      continue;
    }
    if (object(spec) && Object.hasOwn(spec, "$default")) {
      if (!validDefault(spec, true)) throw new Error("Invalid default for " + key);
      continue;
    }
    if (
      !object(spec) || Object.keys(spec).some((k) =>
        !["references", "inverse", "optional"].includes(k)
      ) ||
      ("optional" in spec && typeof spec.optional !== "boolean")
    ) throw new Error("Invalid field " + key);
    const { references, inverse } = spec;
    checkName(references);
    checkName(inverse);
    const target = references === name ? fields : getFields(references);
    const edge = index.get(references)?.get(inverse);
    const label = references + "." + inverse;
    if (
      inverse === "id" || Object.hasOwn(target, inverse) || added.has(label) ||
      (edge && (edge.model !== name || edge.field !== key))
    ) throw new Error("Inverse name already used: " + label);
    added.add(label);
  }
}

type Data = Record<string, unknown>;
function object(value: unknown): value is Data {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}
function checkName(name: unknown): asserts name is string {
  if (
    typeof name !== "string" || !new RegExp(identifier.pattern).test(name) ||
    name in Object.prototype || name === "then"
  ) throw new Error("Invalid identifier");
}
function getFields(name: string): Fields {
  const row = db.prepare("SELECT fields FROM models WHERE archived=0 AND name=?").get(name);
  if (!row) throw new Error("Unknown model " + name);
  return JSON.parse(String(row.fields));
}

export function modelTool(tool: string, args: unknown) {
  if (!object(args)) throw new Error("Expected an object");
  if (tool === "models.records") {
    if (!Object.keys(args).length) {
      return db.prepare("SELECT name FROM models WHERE archived=0 ORDER BY name").all().map((
        { name },
      ) => ({ name, total: count(String(name)) }));
    }
    const { name, ...options } = args;
    checkName(name);
    const rows = findMany(name, getFields(name), {}, options);
    const total = count(name);
    return { rows, total };
  }
  const allowed = tool === "models.list"
    ? []
    : tool === "models.get"
    ? ["name"]
    : ["name", "fields"];
  if (Object.keys(args).some((key) => !allowed.includes(key))) {
    throw new Error("Unexpected model arguments");
  }
  if (tool === "models.list") {
    const index = inverseIndex();
    return db.prepare("SELECT name,fields FROM models WHERE archived=0 ORDER BY name").all().map((
      row,
    ) => describe(String(row.name), JSON.parse(String(row.fields)), index));
  }
  const { name, fields } = args;
  checkName(name);
  if (tool === "models.get") return describe(name, getFields(name));
  if (tool !== "models.put") throw new Error("Unknown model tool");
  if (!object(fields) || !Object.keys(fields).length || Object.keys(fields).length > 100) {
    throw new Error("Expected 1 to 100 fields");
  }
  return db.atomic("edit_model", () => {
    validateDefinition(name, fields);
    const existing = db.prepare("SELECT fields FROM models WHERE archived=0 AND name=?").get(name);
    const previous: Fields | undefined = existing ? JSON.parse(String(existing.fields)) : undefined;
    if (previous) {
      for (const [key, type] of Object.entries(previous)) {
        if (!sameField(type, fields[key])) throw new Error("Cannot remove or change " + key);
      }

      if (db.prepare("SELECT 1 FROM " + ident(name) + " LIMIT 1").get()) {
        for (const [key, type] of Object.entries(fields)) {
          if (!Object.hasOwn(previous, key) && !optional(type)) {
            throw new Error("New field must be optional: " + key);
          }
        }
      }
    }
    if (!existing && db.prepare("SELECT 1 FROM models WHERE name=?").get(name)) {
      throw Error("Restore archived model via configuration: " + name);
    }
    rebuild([{ name, fields, previous }]);
    db.prepare(
      "INSERT INTO models(name,fields) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET fields=excluded.fields",
    ).run(name, JSON.stringify(fields));
    const result = describe(name, fields);
    return result;
  });
}

function validate(
  fields: Fields,
  data: unknown,
  mode: "create" | "update" | "filter" | "copy",
): asserts data is Data {
  if (!object(data)) throw new Error("Expected a record object");
  for (const [key, value] of Object.entries(data)) {
    const spec = mode === "filter" && key === "id"
      ? "string"
      : Object.hasOwn(fields, key)
      ? fields[key]
      : undefined;
    if (!spec) throw new Error("Unknown or immutable field " + key);
    if (value === null && optional(spec)) continue;
    if (reference(spec)) {
      if (typeof value !== "string" || !value) throw new Error("Expected record id for " + key);
      if (
        mode !== "filter" && mode !== "copy" &&
        !db.prepare("SELECT 1 FROM " + ident(spec.references) + " WHERE id=?").get(value)
      ) {
        throw new Error("Unknown " + spec.references + " id for " + key);
      }
      continue;
    }
    const type = scalar(spec).replace(/\?$/, "");
    if (!matchesScalar(type, value)) throw new Error("Expected " + type + " for " + key);
    if (mode !== "filter" && bounded(spec) && typeof value === "number") {
      checkBounds(key, spec, value);
    }
  }
  if (mode === "create" || mode === "copy") {
    for (const [key, type] of Object.entries(fields)) {
      if (!optional(type) && !Object.hasOwn(data, key)) throw new Error("Missing field " + key);
    }
  }
}

function ident(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}

const internal = new Set([
  "models",
  "records",
  "functions",
  "actions",
  "bindings",
  "events",
  "emissions",
  "deliveries",
  "services",
  "mail_outbox",
  "instance_identity",
  "revisions",
  "migrations",
  "functions_id_unique",
  "mail_pending",
  "event_subscriptions",
  "deliveries_status",
]);

function checkStorageNames(name: string, fields: Data) {
  checkName(name);
  if (
    internal.has(name.toLowerCase()) || /^(pg_|sqlite_|_forge_|_next_)/i.test(name) ||
    db.prepare("SELECT 1 FROM models WHERE lower(name)=lower(?) AND name<>?").get(name, name)
  ) {
    throw Error("Reserved or conflicting PostgreSQL table name: " + name);
  }
  const names = new Set([
    "id",
    "_rowid_",
    "_forge_absent",
    "ctid",
    "oid",
    "xmin",
    "xmax",
    "cmin",
    "cmax",
    "tableoid",
  ]);
  for (const key of Object.keys(fields)) {
    checkName(key);
    if (names.has(key.toLowerCase())) {
      throw Error("Reserved or conflicting PostgreSQL column: " + key);
    }
    names.add(key.toLowerCase());
  }
}

function sqlValue(value: unknown) {
  return typeof value === "boolean" ? Number(value) : value as string | number | null;
}

function column(key: string, spec: Field) {
  const col = ident(key);
  const type = reference(spec) ? "string" : scalar(spec).replace(/\?$/, "");
  const parts = [
    col,
    type === "string"
      ? "TEXT"
      : type === "number"
      ? "DOUBLE PRECISION"
      : type === "integer"
      ? "NUMERIC"
      : "INTEGER",
  ];
  if (!optional(spec)) parts.push("NOT NULL");

  if (typeof spec === "object" && "$default" in spec) {
    const value = sqlValue(spec.$default);
    if (typeof value === "string" && value.includes("\0")) {
      throw Error("NUL in PostgreSQL default for " + key);
    }
    parts.push(
      "DEFAULT " +
        (typeof value === "string" ? "'" + value.replaceAll("'", "''") + "'" : String(value)),
    );
  }
  if (type === "boolean") parts.push("CHECK (" + col + " IN (0,1))");
  if (type === "integer") {
    parts.push(
      "CHECK (" + col + " = trunc(" + col + ") AND " + col +
        " BETWEEN -9007199254740991 AND 9007199254740991)",
    );
  }
  if (type === "number") parts.push("CHECK (abs(" + col + ") <= 1.7976931348623157e308)");
  if (bounded(spec)) {
    checkRangeDefinition(key, spec);
    if (spec.min !== undefined) parts.push("CHECK (" + col + " >= " + spec.min + ")");
    if (spec.max !== undefined) parts.push("CHECK (" + col + " <= " + spec.max + ")");
  }
  return parts.join(" ");
}

function createTable(table: string, fields: Fields) {
  const columns = [
    "id TEXT PRIMARY KEY NOT NULL",
    "_rowid_ BIGINT GENERATED ALWAYS AS IDENTITY",
    ...Object.entries(fields).map(([k, v]) => column(k, v)),
  ];
  if (Object.values(fields).some(optional)) columns.push("_forge_absent TEXT NOT NULL DEFAULT ''");
  db.exec("CREATE TABLE " + ident(table) + " (" + columns.join(", ") + ")");
}

function indexes(name: string, fields: Fields) {
  for (const [key, spec] of Object.entries(fields)) {
    if (reference(spec)) {
      db.exec("CREATE INDEX ON " + ident(name) + "(" + ident(key) + ")");
    }
  }
}

// SQL NULL matches both an omitted field and an explicit null in filters.
// Preserve the distinction in action results, snapshots and migration input.
function decode(row: Data, fields: Fields): Data & { id: string } {
  const result: Data & { id: string } = { id: String(row.id) };
  const absent = new Set(String(row._forge_absent ?? "").split(","));
  for (const [key, spec] of Object.entries(fields)) {
    const value = row[key];
    if (value === null && absent.has(key)) continue;
    result[key] = value !== null && !reference(spec) && scalar(spec).startsWith("boolean")
      ? Boolean(value)
      : value;
  }
  return result;
}

function writer(table: string, fields: Fields, update = false) {
  const keys = Object.keys(fields);
  const nullable = Object.values(fields).some(optional);
  const cols = keys.map(ident);
  if (nullable) cols.push("_forge_absent");
  const stmt = db.prepare(
    update
      ? "UPDATE " + ident(table) + " SET " + cols.map((c) => c + "=?").join(",") + " WHERE id=?"
      : "INSERT INTO " + ident(table) + " (" + [...cols, "id"].join(",") + ") VALUES (" +
        [...cols, "id"].map(() => "?").join(",") + ")",
  );
  return (id: string, data: Data) => {
    const values = keys.map((k) => sqlValue(data[k] ?? null));
    if (nullable) values.push(keys.filter((k) => !Object.hasOwn(data, k)).join(","));
    stmt.run(...values, id);
  };
}

function count(model: string) {
  return db.prepare("SELECT count(*) AS total FROM " + ident(model)).get()!.total;
}

function read(model: string, fields: Fields, id: string) {
  const row = db.prepare("SELECT * FROM " + ident(model) + " WHERE id=?").get(id);
  return row ? decode(row, fields) : null;
}

// Reattach inbound and outbound constraints after swapping all changed
// tables. PostgreSQL tracks dependencies by object identity, not table name.
function links(models: Map<string, Fields>, changed: Set<string>, drop: boolean) {
  for (const [name, fields] of models) {
    for (const [key, spec] of Object.entries(fields)) {
      if (!reference(spec) || (!changed.has(name) && !changed.has(spec.references))) continue;
      const constraint = ident("fk_" + key);
      db.exec(
        "ALTER TABLE " + ident(name) +
          (drop
            ? " DROP CONSTRAINT " + constraint
            : " ADD CONSTRAINT " + constraint + " FOREIGN KEY (" + ident(key) + ") REFERENCES " +
              ident(spec.references) + "(id)"),
      );
    }
  }
}

function copyRow(
  name: string,
  fields: Fields,
  insert: ReturnType<typeof writer>,
  id: string,
  data: unknown,
) {
  try {
    validate(fields, data, "copy");
    insert(id, data);
  } catch (error) {
    throw Error(name + "." + id + ": " + String(error));
  }
}

export function importModels(
  models: { name: string; fields: Fields; archived: number }[],
  rows: (name: string) => Iterable<{ id: string; data: unknown }>,
) {
  const graph = new Map<string, Fields>();
  for (const { name, fields, archived } of models) {
    checkStorageNames(name, fields);
    db.prepare("INSERT INTO models VALUES (?,?,?)").run(name, JSON.stringify(fields), archived);
    createTable(name, fields);
    graph.set(name, fields);
    const insert = writer(name, fields);
    for (const row of rows(name)) copyRow(name, fields, insert, row.id, row.data);
    indexes(name, fields);
  }
  links(graph, new Set(graph.keys()), false);
}

// Pending TypeScript hooks can return intermediate shapes that fit neither
// schema. Only their working rows live in temporary storage during install.
export function stageMigration(name: string) {
  checkName(name);
  db.exec(
    "CREATE TEMP TABLE IF NOT EXISTS _forge_stage(model TEXT,id TEXT,data TEXT,_rowid_ BIGINT GENERATED ALWAYS AS IDENTITY,PRIMARY KEY(model,id))",
  );
  const old = db.prepare("SELECT fields FROM models WHERE name=?").get(name);
  if (!old) return;
  const fields: Fields = JSON.parse(String(old.fields));
  const insert = db.prepare("INSERT INTO _forge_stage(model,id,data) VALUES (?,?,?)");
  for (const row of db.prepare("SELECT * FROM " + ident(name) + " ORDER BY _rowid_").all()) {
    const { id, ...data } = decode(row, fields);
    insert.run(name, id, JSON.stringify(data));
  }
}

type SchemaChange = { name: string; fields: Fields; previous?: Fields };
function rebuild(changes: SchemaChange[], staged = new Set<string>()) {
  const changed = changes.filter(({ name, fields, previous }) =>
    staged.has(name) || !isDeepStrictEqual(fields, previous)
  );
  if (!changed.length) return;
  const graph = new Map(
    db.prepare("SELECT name,fields FROM models").all().map(
      (row) => [String(row.name), JSON.parse(String(row.fields)) as Fields],
    ),
  );
  const names = new Set(changed.map((m) => m.name));
  for (const { name, previous } of changed) {
    if (previous) graph.set(name, previous);
    else graph.delete(name);
  }
  links(graph, names, true);
  for (const { name, fields } of changed) graph.set(name, fields);
  // Create all destinations before inserting, including cyclic relations.
  for (const { name, fields, previous } of changed) {
    createTable(previous ? "_next_" + name : name, fields);
  }
  for (const { name, fields, previous } of changed) {
    if (!previous) continue;
    const next = "_next_" + name;
    const insert = writer(next, fields);
    if (staged.has(name)) {
      for (
        const row of db.prepare("SELECT id,data FROM _forge_stage WHERE model=? ORDER BY _rowid_")
          .all(name)
      ) {
        copyRow(name, fields, insert, String(row.id), JSON.parse(String(row.data)));
      }
    } else {
      for (
        const row of db.prepare("SELECT * FROM " + ident(name) + " ORDER BY _rowid_").all()
      ) {
        const { id, ...data } = decode(row, previous);
        copyRow(name, fields, insert, id, data);
      }
    }
    db.exec(
      "DROP TABLE " + ident(name) + "; ALTER TABLE " + ident(next) + " RENAME TO " + ident(name),
    );
  }
  for (const { name, fields } of changed) indexes(name, fields);
  links(graph, names, false);
}

// Stage all names before validating relations, including mutually referencing models.
export function replaceModels(models: { name: string; fields: Data }[], staged: Set<string>) {
  const old = new Map(
    db.prepare("SELECT name,fields FROM models").all().map(
      (row) => [String(row.name), JSON.parse(String(row.fields)) as Fields],
    ),
  );
  db.exec("UPDATE models SET archived=1");
  for (const { name, fields } of models) {
    checkName(name);
    if (!object(fields) || !Object.keys(fields).length || Object.keys(fields).length > 100) {
      throw Error("Expected 1 to 100 fields");
    }
    db.prepare(
      "INSERT INTO models(name,fields) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET fields=excluded.fields,archived=0",
    ).run(name, JSON.stringify(fields));
  }
  const changes = models.map(({ name, fields }) => {
    validateDefinition(name, fields);
    return { name, fields, previous: old.get(name) };
  });
  rebuild(changes, staged);
  if (staged.size) db.exec("DROP TABLE pg_temp._forge_stage");
}

function findMany(model: string, fields: Fields, first: unknown, second: unknown) {
  const where = first === undefined ? {} : first;
  validate(fields, where, "filter");
  const options = second === undefined ? {} : second;
  if (!object(options) || Object.keys(options).some((k) => k !== "limit" && k !== "offset")) {
    throw new Error("Expected limit and offset");
  }
  const { limit = 100, offset = 0 } = options;
  if (
    typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
    typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0
  ) throw new Error("Invalid pagination");
  const clauses = Object.keys(where).map((key) => ident(key) + " IS NOT DISTINCT FROM ?");
  const predicate = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  return db.prepare(
    "SELECT * FROM " + ident(model) + predicate + " ORDER BY _rowid_ LIMIT ? OFFSET ?",
  )
    .all(...Object.values(where).map(sqlValue), limit, offset).map((row) => decode(row, fields));
}

export type ModelChange = {
  model: string;
  operation: "created" | "updated" | "deleted";
  before: Data | null;
  after: Data | null;
};
type OnChange = (change: ModelChange) => void;

// A caller may catch a failed write. Keep its change notification atomic with it.
function mutate<T>(write: () => T) {
  return db.atomic("record_change", write);
}

export function executeDb(request: unknown, onChange?: OnChange) {
  if (!object(request) || !Array.isArray(request.args)) throw new Error("Invalid database request");
  const { model, method, args } = request;
  checkName(model);
  const fields = getFields(model);
  const [first, second] = args;
  if (method === "create") {
    if (!object(first)) throw new Error("Expected a record object");
    const data = { ...first };
    for (const [key, spec] of Object.entries(fields)) {
      if (typeof spec !== "string" && "$default" in spec && !Object.hasOwn(data, key)) {
        data[key] = spec.$default;
      }
    }
    validate(fields, data, "create");
    const id = crypto.randomUUID();
    return mutate(() => {
      writer(model, fields)(id, data);
      const after = { id, ...data };
      onChange?.({ model, operation: "created", before: null, after });
      return after;
    });
  }
  if (method === "findMany") return findMany(model, fields, first, second);
  if (typeof first !== "string" || !first) throw new Error("Expected a record id");
  if (method === "get") return read(model, fields, first);
  if (method === "related") {
    checkName(second);
    const edge = inverseIndex().get(model)?.get(second);
    if (!edge) throw new Error("Unknown inverse " + model + "." + second);
    if (!read(model, fields, first)) throw new Error("Record not found");
    return findMany(edge.model, getFields(edge.model), { [edge.field]: first }, args[2]);
  }
  if (method === "delete") {
    for (const { model: source, field } of inverseIndex().get(model)?.values() ?? []) {
      if (
        db.prepare(
          "SELECT 1 FROM " + ident(source) + " WHERE " + ident(field) +
            " IS NOT DISTINCT FROM ? LIMIT 1",
        ).get(first)
      ) {
        throw new Error("Cannot delete " + model + ": referenced by " + source + "." + field);
      }
    }
    const before = read(model, fields, first);
    if (!before) return false;
    return mutate(() => {
      db.prepare("DELETE FROM " + ident(model) + " WHERE id=?").run(first);
      onChange?.({ model, operation: "deleted", before, after: null });
      return true;
    });
  }
  if (method === "update") {
    validate(fields, second, "update");
    const current = read(model, fields, first);
    if (!current) throw new Error("Record not found");
    const { id, ...data } = current;
    const updated = { ...data, ...second };
    if (Object.keys(second).every((key) => Object.hasOwn(data, key) && data[key] === second[key])) {
      return current;
    }
    return mutate(() => {
      writer(model, fields, true)(String(id), updated);
      const after = { id, ...updated };
      onChange?.({ model, operation: "updated", before: current, after });
      return after;
    });
  }
  throw new Error("Unknown database method");
}

// Keep one action at a time on this connection, including nested action calls.
let tail = Promise.resolve();
export function withModels<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(work);
  tail = result.then(() => {}, () => {});
  return result;
}
export async function transaction<T>(work: () => Promise<T>) {
  db.exec("BEGIN");
  try {
    const result = await work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
