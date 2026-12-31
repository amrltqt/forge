// Offline, one-way migration. SQLite is never used by the running server.
import { DatabaseSync } from "node:sqlite";
import "../src/config.ts";
import { closeDatabases, registryDb as db } from "../src/db.ts";
import { importModels } from "../src/models.ts";

const tables = [
  "functions",
  "actions",
  "bindings",
  "services",
  "mail_outbox",
  "events",
  "emissions",
  "deliveries",
  "revisions",
  "migrations",
  "instance_identity",
];
function quote(name: string) {
  return '"' + name.replaceAll('"', '""') + '"';
}

export function importSqlite(path: string) {
  if (
    db.prepare("SELECT to_regclass('_forge_import') AS marker").get()?.marker &&
    db.prepare("SELECT 1 FROM _forge_import").get()
  ) return "Already imported";
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec("BEGIN");
    const names = new Set(
      source.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((row) =>
        String(row.name)
      ),
    );
    if (!names.has("models") && !names.has("functions")) throw Error("Not a Runhook database");
    return db.atomic("legacy_import", () => {
      db.exec(
        "CREATE TABLE IF NOT EXISTS _forge_import (singleton int PRIMARY KEY, imported_at timestamptz DEFAULT now())",
      );
      if (db.prepare("SELECT 1 FROM _forge_import").get()) return "Already imported";
      for (const table of ["models", ...tables]) {
        if (
          table !== "instance_identity" && db.prepare("SELECT 1 FROM " + table + " LIMIT 1").get()
        ) throw Error("Refusing to merge into nonempty database: " + table);
      }
      const models = names.has("models")
        ? source.prepare("SELECT * FROM models").all().map((r) => ({
          name: String(r.name),
          fields: JSON.parse(String(r.fields)),
          archived: Number(r.archived ?? 0),
        }))
        : [];
      let records = 0;
      const legacy = names.has("records");
      importModels(models, function* (name) {
        const fields = models.find((m) => m.name === name)!.fields;
        const stmt = source.prepare(
          legacy
            ? "SELECT * FROM records WHERE model=? ORDER BY rowid"
            : "SELECT * FROM " + quote(name) + " ORDER BY _rowid_",
        );
        for (const row of stmt.iterate(...legacy ? [name] : [])) {
          const absent = String(row._forge_absent ?? "").split(",");
          const data = legacy ? JSON.parse(String(row.data)) : Object.fromEntries(
            Object.entries(row).filter(([k, v]) =>
              k !== "id" && k !== "_forge_absent" && !(v === null && absent.includes(k))
            ).map(([k, v]) => {
              const type = fields[k]?.type ?? fields[k];
              return [k, v !== null && String(type).startsWith("boolean") ? Boolean(v) : v];
            }),
          );
          records++;
          yield { id: String(row.id), data };
        }
      });
      if (legacy && records !== source.prepare("SELECT count(*) n FROM records").get()?.n) {
        throw Error("Unmapped records");
      }
      for (const table of tables) {
        const old = table === "bindings" && !names.has(table) ? "mcp_bindings" : table;
        if (!names.has(old)) continue;
        if (table === "instance_identity") db.exec("DELETE FROM instance_identity");
        for (const row of source.prepare("SELECT * FROM " + old + " ORDER BY rowid").iterate()) {
          if (old === "mcp_bindings") row.type = "mcp";
          if (table === "functions") {
            row.id ||= crypto.randomUUID();
            row.description ??= "";
          }
          const cols = Object.keys(row);
          db.prepare(
            "INSERT INTO " + table + "(" + cols.map(quote).join(",") + ") VALUES (" + cols.map(() =>
              "?"
            ).join(",") + ")",
          ).run(...Object.values(row));
        }
        if (
          db.prepare("SELECT count(*) n FROM " + table).get()?.n !==
            source.prepare("SELECT count(*) n FROM " + old).get()?.n
        ) throw Error("Count mismatch: " + table);
      }
      const next = Number(db.prepare("SELECT coalesce(max(id),0)+1 n FROM revisions").get()?.n);
      db.exec("ALTER TABLE revisions ALTER COLUMN id RESTART WITH " + next);
      db.exec("INSERT INTO _forge_import(singleton) VALUES(1)");
      return { models: models.length, records };
    });
  } finally {
    source.close();
  }
}
if (import.meta.main) {
  try {
    console.log(importSqlite(Deno.args[0]));
  } finally {
    closeDatabases();
  }
}
