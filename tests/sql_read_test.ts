import "./database.ts";
import { assertEquals, assertThrows } from "@std/assert";

Deno.test("SQL scope follows active models and releases PostgreSQL savepoints after errors", async () => {
  const { modelDb, modelTool } = await import("../src/models.ts");
  const { executeSql } = await import("../src/sql.ts");
  const sql = (query: string) => executeSql([query], []);
  modelTool("models.put", { name: "Sale", fields: { amount: "integer", memo: "string?" } });
  modelDb.exec(`
   WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<501)
   INSERT INTO "Sale"(id,amount) SELECT CAST(i AS TEXT),i FROM n;
  `);
  assertEquals(sql("SELECT SUM(amount) AS totalCents FROM Sale ORDER BY totalCents"), [{
    totalCents: 125751,
  }]);
  assertThrows(() => sql("SELECT * FROM Sale"), Error, "500 rows");
  assertEquals(sql("SELECT * FROM Sale LIMIT 500").length, 500);
  assertEquals(sql("SELECT COUNT(*) AS n FROM Sale")[0].n, 501);
  assertEquals(sql("SELECT * FROM Sale LIMIT 1")[0]._forge_absent, undefined);
  assertEquals(
    executeSql(["SELECT COUNT(*) AS n FROM Sale WHERE id=", ""], ["1' OR 1=1 --"])[0].n,
    0,
  );
  assertThrows(() => sql("WITH x AS (SELECT * FROM Sale) DELETE FROM Sale RETURNING id"));
  assertThrows(() => sql("SELECT amount FROM Sale UNION ALL SELECT id FROM functions"));
  assertThrows(() =>
    sql(
      "WITH RECURSIVE x(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM x WHERE n<10) SELECT n FROM x",
    )
  );
  for (
    const q of [
      "SELECT * FROM pg_catalog.pg_class",
      "SELECT * FROM information_schema.tables",
      "SELECT _rowid_ FROM Sale",
      "SELECT _forge_absent FROM Sale",
      "SELECT set_config('search_path', 'public', false)",
      "SELECT pg_sleep(1)",
      "WITH x AS (DELETE FROM Sale RETURNING id) SELECT * FROM x",
      "SELECT * FROM Sale FOR UPDATE",
      "SELECT * FROM Sale; SELECT * FROM actions",
    ]
  ) assertThrows(() => sql(q));
  await (await import("../src/models.ts")).transaction(async () => {
    assertThrows(() => sql("SELECT 1 / 0"));
    assertEquals(sql("SELECT sum(amount) AS n FROM Sale")[0].n, 125751);
  });
  modelDb.exec("UPDATE models SET archived=1 WHERE name='Sale'");
  assertThrows(() => sql("SELECT COUNT(*) AS n FROM Sale"));
  assertThrows(() => sql("SELECT * FROM Sale"));
  assertEquals(modelDb.prepare('SELECT COUNT(*) AS n FROM "Sale"').get()?.n, 501);
});
