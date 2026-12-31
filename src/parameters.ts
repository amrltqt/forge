import {
  type DefaultField,
  defaultSchemas,
  matchesScalar,
  scalarTypes,
  validDefault,
} from "./scalars.ts";

export interface Parameters {
  [key: string]: Parameter | DefaultField;
}
type Parameter = string | Parameters | [Parameter];

const namePattern = "^[a-zA-Z_][a-zA-Z0-9_]{0,55}";
export const nameSchema = { type: "string", pattern: namePattern + "$" };
const fieldName = { type: "string", pattern: namePattern + "[?]?$" };
const identifier = new RegExp(fieldName.pattern);
const reference = { $ref: "#/definitions/parameter" };
export const parameterMap = {
  type: "object",
  propertyNames: fieldName,
  additionalProperties: {
    anyOf: [
      reference,
      { type: "string", enum: scalarTypes.map((type) => type + "?") },
      ...defaultSchemas(),
    ],
  },
};
export const parameterDefinition = {
  anyOf: [
    { type: "string", enum: scalarTypes },
    parameterMap,
    { type: "array", minItems: 1, maxItems: 1, items: reference },
  ],
};

export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
}

// Keep the declaration intact for actions.get. Both schema generation and
// validation use the same normalized keys and types.
// $ is reserved in field names, so ordinary objects named type/default stay valid.
function hasDefault(child: Parameter | DefaultField): child is DefaultField {
  return object(child) && Object.hasOwn(child, "$default");
}

export function fields(spec: Parameters) {
  return Object.entries(spec).map(([name, child]) => {
    if (hasDefault(child)) {
      return { key: name.replace(/\?$/, ""), optional: true, type: child.type, declaration: child };
    }
    const suffix = typeof child === "string" && child.endsWith("?");
    return {
      key: name.replace(/\?$/, ""),
      optional: name.endsWith("?") || suffix,
      type: suffix ? child.slice(0, -1) : child,
    };
  });
}

export function checkParameters(value: unknown): asserts value is Parameters {
  if (!object(value)) throw new Error("Expected a parameter map");
  function check(spec: unknown, path: string, depth: number) {
    if (depth > 32) throw new Error("Parameter nesting exceeds 32 at " + path);
    if (object(spec)) {
      const keys = new Set<string>();
      for (const name of Object.keys(spec)) {
        if (!identifier.test(name)) {
          throw new Error("Invalid parameter name at " + path + "." + name);
        }
      }
      for (const { key, type, declaration } of fields(spec as Parameters)) {
        if (declaration && !validDefault(declaration)) {
          throw new Error("Invalid default at " + path + "." + key);
        }
        if (keys.has(key)) throw new Error("Duplicate parameter at " + path + "." + key);
        keys.add(key);
        check(type, path + "." + key, depth + 1);
      }
    } else if (Array.isArray(spec) && spec.length === 1) {
      check(spec[0], path + "[]", depth + 1);
    } else if (typeof spec !== "string" || !scalarTypes.includes(spec)) {
      throw new Error("Expected scalar type, object or [item] at " + path);
    }
  }
  check(value, "parameters", 0);
}

export function inputSchema(spec: Parameter): object {
  if (typeof spec === "string") return { type: spec };
  if (Array.isArray(spec)) return { type: "array", items: inputSchema(spec[0]) };
  const entries = fields(spec);
  return {
    type: "object",
    additionalProperties: false,
    required: entries.filter((field) => !field.optional).map((field) => field.key),
    properties: Object.fromEntries(
      entries.map((
        { key, type, declaration },
      ) => [key, declaration ? { type, default: declaration.$default } : inputSchema(type)]),
    ),
  };
}

export function prepareInput(spec: Parameter, value: unknown, path = "input"): unknown {
  if (typeof spec === "string") {
    if (!matchesScalar(spec, value)) throw new Error("Expected " + spec + " for " + path);
    return value;
  } else if (Array.isArray(spec)) {
    if (!Array.isArray(value)) throw new Error("Expected array for " + path);
    return Array.from(value, (item, i) => prepareInput(spec[0], item, path + "[" + i + "]"));
  } else {
    if (!object(value)) throw new Error("Expected object for " + path);
    const entries = fields(spec);
    const result: Record<string, unknown> = Object.create(null);
    for (const { key, optional, type, declaration } of entries) {
      if (!Object.hasOwn(value, key)) {
        if (declaration) result[key] = declaration.$default;
        if (optional) continue;
        throw new Error("Missing " + path + "." + key);
      }
      result[key] = prepareInput(type, value[key], path + "." + key);
    }
    const allowed = new Set(entries.map((field) => field.key));
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) {
        throw new Error("Unexpected parameters at " + path + "." + key);
      }
    }
    return result;
  }
}
