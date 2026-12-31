import "./database.ts";
import { assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";

Deno.test("Native SQLite import retains missing fields, explicit null, revisions and job state", async () => {
  const path = await Deno.makeTempFile();
  const { importSqlite } = await import("../scripts/import-sqlite.ts");
  const { executeDb, modelDb: db } = await import("../src/models.ts");
  try {
    const source = new DatabaseSync(path);
    source.exec(`
 CREATE TABLE models(name TEXT,fields TEXT,archived INTEGER);
 INSERT INTO models VALUES ('Client','{"name":"string","open":"boolean","memo":"string?"}',0);
 CREATE TABLE Client(id TEXT,name TEXT,open INTEGER,memo TEXT,_forge_absent TEXT);
 INSERT INTO Client VALUES ('z','Léa',1,NULL,'memo'),('a','Samir',0,NULL,'');
 CREATE TABLE revisions(id INTEGER,createdAt TEXT,message TEXT,snapshot TEXT);
 INSERT INTO revisions VALUES(52,'then','old','{}');
 CREATE TABLE emissions(id TEXT,event TEXT,payload TEXT,chain TEXT,createdAt TEXT,snapshot TEXT);
 INSERT INTO emissions VALUES ('e','invoiced','{}','[]','then',NULL);
 CREATE TABLE deliveries(id TEXT,eventId TEXT,binding TEXT,action TEXT,status TEXT,attempts INTEGER,error TEXT);
 INSERT INTO deliveries VALUES ('d','e','mail','send','failed',2,'offline');
 `);
    source.close();
    db.exec("INSERT INTO functions VALUES ('i','local','','','now')");
    assertThrows(() => importSqlite(path), Error, "nonempty");
    db.exec("DELETE FROM functions");
    assertEquals(importSqlite(path), { models: 1, records: 2 });
    assertEquals<unknown>(executeDb({ model: "Client", method: "findMany", args: [] }), [{
      id: "z",
      name: "Léa",
      open: true,
    }, { id: "a", name: "Samir", open: false, memo: null }]);
    assertEquals(
      db.prepare("SELECT attempts FROM deliveries WHERE status='failed'").get()?.attempts,
      2,
    );
    assertEquals(
      db.prepare(
        `INSERT INTO revisions("createdAt",message,snapshot) VALUES('now','new','{}') RETURNING id`,
      ).get()?.id,
      53,
    );
    assertEquals(importSqlite(path), "Already imported");
  } finally {
    await Deno.remove(path);
  }
});
