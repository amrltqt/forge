const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
const url = Deno.env.get("RUNHOOK_TEST_DATABASE_URL");
if (!url) throw Error("Provide RUNHOOK_TEST_DATABASE_URL for a disposable PostgreSQL database");
Deno.env.set("RUNHOOK_DATABASE_URL", url);
Deno.env.set("RUNHOOK_SCHEMA", schema);
const { registryDb, closeDatabases } = await import("../src/db.ts");
globalThis.addEventListener("unload", () => {
  registryDb.exec("DROP SCHEMA " + schema + " CASCADE");
  closeDatabases();
});
