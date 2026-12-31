import { type Expr, type OrderByStatement, parse, type Statement } from "pgsql-ast-parser";
import { modelDb as db } from "./models.ts";
import { schema } from "./postgres.ts";

const functions = new Set(
  `abs avg ceil ceiling coalesce concat concat_ws count date dense_rank first_value floor greatest lag last_value
lead least length lower ltrim max min mod nth_value ntile nullif percent_rank pow power rank replace round row_number rtrim sign sqrt string_agg substr substring sum trim upper`
    .split(/\s+/),
);
function deny(): never {
  throw Error("Expected a read-only query on active model fields");
}
function quote(name: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) deny();
  return '"' + name + '"';
}

// Compile a positive subset of the AST. Never forward the supplied SQL.
// Project only business columns, including for whole-row and star reads.
function compile(statement: Statement, params: unknown[], query: string) {
  const models = new Map<string, string>();
  const fields = new Map<string, string>();
  const exact = new Set<string>();
  for (const row of db.prepare("SELECT name,fields FROM models WHERE archived=0").all()) {
    const name = String(row.name);
    const columns = ["id", ...Object.keys(JSON.parse(String(row.fields)))];
    for (const c of columns) {
      fields.set(c.toLowerCase(), c);
      exact.add(c);
    }
    models.set(
      name.toLowerCase(),
      "(SELECT " + columns.map(quote).join(",") + " FROM " + quote(schema) + "." + quote(name) +
        ")",
    );
  }
  // The parser folds unquoted names. Keep the spelling used by existing
  // TypeScript actions for aliases and camelCase fields.
  function spelling(node: { name: string; _location?: { start: number; end: number } | null }) {
    const end = node._location?.end;
    const raw = end ? query.slice(end - node.name.length, end) : "";
    return raw.toLowerCase() === node.name ? raw : node.name;
  }
  function order(items?: OrderByStatement[] | null) {
    return items?.length
      ? " ORDER BY " +
        items.map((o) =>
          expr(o.by) + (o.order === "DESC" ? " DESC" : " ASC") +
          (o.nulls === "FIRST" ? " NULLS FIRST" : o.nulls === "LAST" ? " NULLS LAST" : "")
        ).join(",")
      : "";
  }
  function expr(e: Expr): string {
    switch (e.type) {
      case "ref": {
        if (e.table?.schema) deny();
        const raw = spelling(e);
        const key = exact.has(raw) ? raw : fields.get(e.name.toLowerCase()) ?? raw;
        return (e.table ? quote(e.table.name) + "." : "") + (e.name === "*" ? "*" : quote(key));
      }
      case "integer":
      case "numeric":
        return String(Number(e.value));
      case "string":
        return "$" + params.push(e.value);
      case "boolean":
        return e.value ? "TRUE" : "FALSE";
      case "null":
        return "NULL";
      case "parameter":
        if (!/^\$[1-9]\d*$/.test(e.name)) deny();
        return e.name;
      case "binary": {
        if (
          e.opSchema ||
          ![
            "=",
            "<>",
            "!=",
            "<",
            ">",
            "<=",
            ">=",
            "+",
            "-",
            "*",
            "/",
            "%",
            "||",
            "LIKE",
            "NOT LIKE",
            "ILIKE",
            "AND",
            "OR",
            "IN",
            "NOT IN",
          ].includes(e.op)
        ) deny();
        return "(" + expr(e.left) + " " + e.op + " " + expr(e.right) + ")";
      }
      case "list":
        return "(" + e.expressions.map(expr).join(",") + ")";
      case "unary": {
        if (["IS NULL", "IS NOT NULL", "IS TRUE", "IS FALSE"].includes(e.op)) {
          return "(" + expr(e.operand) + " " + e.op + ")";
        }
        if (["+", "-", "NOT"].includes(e.op)) return "(" + e.op + " " + expr(e.operand) + ")";
        return deny();
      }
      case "case":
        return "(CASE " + (e.value ? expr(e.value) : "") +
          e.whens.map((w) => " WHEN " + expr(w.when) + " THEN " + expr(w.value)).join("") +
          (e.else ? " ELSE " + expr(e.else) : "") + " END)";
      case "call": {
        const name = e.function.name.toLowerCase();
        if (e.function.schema || !functions.has(name) || e.orderBy || e.withinGroup) deny();
        let out = name + "(" + (e.distinct === "distinct" ? "DISTINCT " : "") +
          e.args.map(expr).join(",") + ")";
        if (e.filter) out += " FILTER (WHERE " + expr(e.filter) + ")";
        if (e.over) {
          out += " OVER (" +
            (e.over.partitionBy ? "PARTITION BY " + e.over.partitionBy.map(expr).join(",") : "") +
            order(e.over.orderBy) + ")";
        }
        return out;
      }
      case "cast": {
        if (
          !("name" in e.to) || e.to.schema ||
          !["text", "numeric", "integer", "bigint", "date", "timestamp", "boolean"].includes(
            e.to.name,
          )
        ) deny();
        return "(" + expr(e.operand) + "::" + e.to.name + ")";
      }
      case "select":
        return "(" + select(e) + ")";
      default:
        deny();
    }
  }
  const ctes = new Set<string>();
  function select(s: Statement): string {
    if (s.type === "with") {
      const previous = new Set(ctes);
      const binds = s.bind.map((b) => {
        const body = select(b.statement);
        ctes.add(b.alias.name);
        return quote(b.alias.name) + " AS (" + body + ")";
      });
      const result = "WITH " + binds.join(",") + " " + select(s.in);
      ctes.clear();
      for (const key of previous) ctes.add(key);
      return result;
    }
    if (s.type === "union" || s.type === "union all") {
      return "(" + select(s.left) + ") " + s.type + " (" + select(s.right) + ")";
    }
    if (s.type !== "select" || !s.columns || s.for || Array.isArray(s.distinct)) deny();
    let sql = "SELECT " + (s.distinct === "distinct" ? "DISTINCT " : "") +
      s.columns.map((c) =>
        expr(c.expr) +
        (c.alias ? " AS " + quote(spelling(c.alias)) : "")
      ).join(",");
    for (const [i, t] of (s.from ?? []).entries()) {
      const join = t.join;
      sql += join ? " " + join.type + " " : i ? "," : " FROM ";
      if (t.type === "table") {
        const n = t.name.name;
        if (t.name.schema || t.name.columnNames) deny();
        const source = ctes.has(n) ? quote(n) : models.get(n.toLowerCase());
        if (!source) deny();
        sql += source + " AS " + quote(t.name.alias ?? n);
      } else if (t.type === "statement") {
        sql += "(" + select(t.statement) + ") AS " + quote(t.alias);
      } else deny();
      if (join?.on) sql += " ON " + expr(join.on);
      if (join?.using) {
        sql += " USING (" + join.using.map((k) =>
          quote(fields.get(k.name.toLowerCase()) ?? k.name)
        ).join(",") + ")";
      }
    }
    if (s.where) sql += " WHERE " + expr(s.where);
    if (s.groupBy) sql += " GROUP BY " + s.groupBy.map(expr).join(",");
    if (s.having) sql += " HAVING " + expr(s.having);
    sql += order(s.orderBy);
    if (s.limit?.limit) sql += " LIMIT " + expr(s.limit.limit);
    if (s.limit?.offset) sql += " OFFSET " + expr(s.limit.offset);
    return sql;
  }
  return select(statement);
}

export function executeSql(parts: unknown, values: unknown) {
  if (
    !Array.isArray(parts) || !Array.isArray(values) || parts.length !== values.length + 1 ||
    !parts.every((p) => typeof p === "string") || values.length > 500
  ) deny();
  const params: unknown[] = [];
  let query = parts[0];
  for (const [i, v] of values.entries()) {
    if (v !== null && typeof v !== "string" && typeof v !== "boolean" && !Number.isFinite(v)) {
      deny();
    }
    query += (v === null ? " NULL " : "$" + params.push(typeof v === "boolean" ? Number(v) : v)) +
      parts[i + 1];
  }
  if (query.length > 65536 || !/^\s*(select|with)\b/i.test(query) || query.includes("\0")) deny();
  const parsed = parse(query, { locationTracking: true });
  if (parsed.length !== 1) deny();
  const sql = compile(parsed[0], params, query);
  return db.atomic("read_sql", () => {
    db.exec("SET LOCAL statement_timeout='1200ms'");
    const rows = db.query("SELECT * FROM (" + sql + ") AS result LIMIT 501", params).rows;
    db.exec("SET LOCAL statement_timeout='15s'");
    if (rows.length > 500) throw Error("SQL result exceeds 500 rows. Use LIMIT and OFFSET.");
    if (JSON.stringify(rows).length > 1024 * 1024) throw Error("SQL result too large");
    return rows;
  });
}
