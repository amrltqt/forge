import type postgres from "postgres";
import { isDeepStrictEqual } from "node:util";

type Field = "string" | "integer" | "string?" | "integer?" | { references: string };
export type Fields = Record<string, Field>;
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

export function fields(spec: unknown, model = false): asserts spec is Fields {
  object(spec);
  for (const [key, type] of Object.entries(spec)) {
    identifier(key);
    if (model && key === "id") throw Error("id is generated");
    if (typeof type === "string" && /^(string|integer)\??$/.test(type)) continue;
    if (!model) throw Error("Invalid parameter: " + key);
    object(type, ["references"]);
    identifier(type.references);
  }
}

function optional(type: Field) {
  return typeof type === "string" && type.endsWith("?");
}
function kind(type: Field) {
  return typeof type === "string" && type.startsWith("integer") ? "integer" : "string";
}

export function schema(spec: Fields) {
  const properties = Object.fromEntries(
    Object.entries(spec).map(([key, type]) => [key, { type: kind(type) }]),
  );
  return {
    type: "object",
    properties,
    required: Object.keys(spec).filter((k) => !optional(spec[k])),
    additionalProperties: false,
  };
}

export function validate(spec: Fields, values: unknown, partial = false): asserts values is Data {
  object(values, Object.keys(spec));
  for (const [key, type] of Object.entries(spec)) {
    if (!Object.hasOwn(values, key)) {
      if (partial || optional(type)) continue;
      throw Error("Missing " + key);
    }
    const value = values[key];
    if (kind(type) === "integer" ? !Number.isSafeInteger(value) : typeof value !== "string") {
      throw Error("Expected " + kind(type) + " for " + key);
    }
  }
}

export async function putModel(
  tx: postgres.TransactionSql,
  models: Map<string, Fields>,
  name: string,
  next: Fields,
) {
  const previous = models.get(name);
  if (!previous) {
    await tx`create table ${tx(name)} (id text primary key default gen_random_uuid()::text)`;
  } else {
    for (const [key, type] of Object.entries(previous)) {
      if (!isDeepStrictEqual(type, next[key])) throw Error("Cannot change or remove " + key);
    }
  }
  for (const [key, type] of Object.entries(next)) {
    if (previous && Object.hasOwn(previous, key)) continue;
    if (previous && !optional(type)) throw Error("New field must be optional: " + key);
    if (typeof type === "object") {
      if (type.references !== name && !models.has(type.references)) {
        throw Error("Unknown model: " + type.references);
      }
      await tx`alter table ${tx(name)} add column ${tx(key)} text not null references ${
        tx(type.references)
      }(id)`;
    } else {
      const dataType = kind(type) === "integer" ? tx`integer` : tx`text`;
      await tx`alter table ${tx(name)} add column ${tx(key)} ${dataType} ${
        optional(type) ? tx`null` : tx`not null`
      }`;
    }
  }
  models.set(name, next);
}

export function database(tx: postgres.TransactionSql, models: Map<string, Fields>) {
  return async (name: string, method: string, args: unknown[]) => {
    const spec = models.get(name);
    if (!spec) throw Error("Unknown model: " + name);
    const [arg, second] = args;
    if (method === "get") {
      if (typeof arg !== "string") throw Error("Expected id");
      const [row] = await tx`select * from ${tx(name)} where id=${arg}`;
      return row ?? null;
    }
    if (method === "create") {
      validate(spec, arg);
      const values = Object.keys(arg).length
        ? tx(arg as Record<string, string | number>)
        : tx`default values`;
      const [row] = await tx`insert into ${tx(name)} ${values} returning *`;
      return row;
    }
    if (method === "update") {
      if (typeof arg !== "string") throw Error("Expected id");
      validate(spec, second, true);
      if (!Object.keys(second).length) throw Error("Empty patch");
      const patch = second as Record<string, string | number>;
      const [row] = await tx`update ${tx(name)} set ${tx(patch)} where id=${arg} returning *`;
      if (!row) throw Error("Unknown record in " + name);
      return row;
    }
    if (method !== "findMany" && method !== "search") throw Error("Unknown db method");
    const filter = method === "search" ? args[2] : arg;
    const conditions = filter === undefined ? {} : filter;
    validate({ id: "string", ...spec }, conditions, true);
    let where = tx`true`;
    for (const [key, value] of Object.entries(conditions)) {
      where = tx`${where} and ${tx(key)}=${value as string | number}`;
    }
    if (method === "search") {
      if (typeof arg !== "string" || (spec[arg] !== "string" && spec[arg] !== "string?")) {
        throw Error("Expected a text field");
      }
      if (typeof second !== "string") throw Error("Expected search text");
      // Decompose accented characters and strip combining marks on both sides.
      // strpos keeps % and _ literal, unlike LIKE.
      const marks = "[\u0300-\u036f]";
      const query = second.normalize("NFD").replace(new RegExp(marks, "g"), "");
      if (!query.trim()) throw Error("Expected search text");
      const column = tx`lower(regexp_replace(normalize(${tx(arg)}, NFD), ${marks}, '', 'g'))`;
      where = tx`${where} and strpos(${column}, lower(${query})) > 0`;
    }
    return await tx`select * from ${tx(name)} where ${where}`;
  };
}
