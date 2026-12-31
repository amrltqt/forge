import "./database.ts";
import { assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";

Deno.test("Legacy records upgrade atomically to strict relational tables and survive schema changes", async () => {
  const dir = await Deno.makeTempDir();
  const path = dir + "/legacy.db";
  const { importSqlite } = await import("../scripts/import-sqlite.ts");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE models(name TEXT PRIMARY KEY,fields TEXT NOT NULL,archived INTEGER DEFAULT 0);
      CREATE TABLE records(model TEXT REFERENCES models(name),id TEXT,data TEXT,PRIMARY KEY(model,id));
    `);
    const put = legacy.prepare("INSERT INTO models VALUES (?,?,?)");
    const parent = { name: "string" };
    const line = {
      parentId: { references: "Parent", inverse: "lines" },
      quantity: { type: "integer", min: 1, $default: 1 },
      discount: { type: "number?", min: 0, max: 100, $default: 0 },
      approved: { type: "boolean", $default: false },
      select: { type: "string?", $default: "l'eau" },
    };
    put.run("Line", JSON.stringify(line), 0);
    put.run("Parent", JSON.stringify(parent), 0);
    put.run("Old", JSON.stringify(parent), 1);
    const insert = legacy.prepare("INSERT INTO records VALUES (?,?,?)");
    const data = { parentId: "p", quantity: 2, approved: true, discount: null };
    insert.run("Line", "z", JSON.stringify(data));
    insert.run("Old", "a", JSON.stringify({ name: "archive" }));
    // A broken link must leave the entire old database usable.
    assertThrows(() => importSqlite(path), Error, "foreign key");
    assertEquals(legacy.prepare("SELECT count(*) n FROM records").get()?.n, 2);
    assertEquals(
      legacy.prepare("SELECT name FROM sqlite_schema WHERE name='Line'").get(),
      undefined,
    );
    insert.run("Parent", "p", JSON.stringify({ name: "client" }));
    legacy.close();
    const { modelDb: db, executeDb, modelTool } = await import("../src/models.ts");
    assertEquals(importSqlite(path), { models: 3, records: 3 });
    assertEquals(importSqlite(path), "Already imported");
    assertEquals(db.prepare('SELECT name FROM "Old"').get()?.name, "archive");
    assertEquals(
      db.prepare(
        "SELECT count(*) n FROM pg_indexes WHERE schemaname=current_schema() AND tablename='Line'",
      ).get()?.n,
      2,
    );
    const related = () => executeDb({ model: "Parent", method: "related", args: ["p", "lines"] });
    assertEquals<unknown>(related(), [{ id: "z", ...data }]);
    db.exec(`INSERT INTO "Line"(id,"parentId") VALUES ('b','p')`);
    const expected = [{ id: "z", ...data }, {
      id: "b",
      parentId: "p",
      quantity: 1,
      discount: 0,
      approved: false,
      select: "l'eau",
    }];
    assertEquals<unknown>(related(), expected);
    for (
      const sql of [
        `DELETE FROM "Parent"`,
        `UPDATE "Line" SET "parentId"='missing'`,
        `UPDATE "Line" SET approved=2`,
        `UPDATE "Line" SET quantity=0`,
        `UPDATE "Line" SET quantity=1.5`,
        `UPDATE "Line" SET discount=101`,
        `UPDATE "Line" SET "parentId"=NULL`,
      ]
    ) {
      assertThrows(() => db.exec(sql));
    }
    const change = (name: string, fields: object) => modelTool("models.put", { name, fields });
    change("Parent", { ...parent, phone: "string?" });
    change("Line", { ...line, other: "boolean?" });
    assertEquals<unknown>(related(), expected);
    assertThrows(() =>
      change("Line", { ...line, other: "boolean?", quantity: { type: "integer", min: 3 } })
    );
    assertThrows(() => change("line", parent));
    assertThrows(() => change("Test", { a: "string", A: "integer" }));
    assertThrows(() => change("ACTIONS", parent));
    assertEquals<unknown>(related(), expected);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
