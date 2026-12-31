export const scalarTypes = ["string", "integer", "number", "boolean"];

export function matchesScalar(type: string, value: unknown): boolean {
  switch (type) {
    case "integer":
      return Number.isSafeInteger(value);
    case "number":
      return Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    default:
      return false;
  }
}

export type DefaultField = { type: string; $default: string | number | boolean };

export function defaultSchemas(nullable = false) {
  return scalarTypes.map((type) => ({
    type: "object",
    required: ["type", "$default"],
    additionalProperties: false,
    properties: { type: { enum: nullable ? [type, type + "?"] : [type] }, $default: { type } },
  }));
}

export function validDefault(
  field: Record<string, unknown>,
  nullable = false,
): field is DefaultField {
  const { type, $default: value } = field;
  return Object.keys(field).length === 2 && typeof type === "string" &&
    matchesScalar(nullable ? type.replace(/\?$/, "") : type, value);
}
