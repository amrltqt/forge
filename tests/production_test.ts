import "./database.ts";
import { assertEquals, assertThrows } from "@std/assert";

Deno.test("Production locks direct edits and backs up the committed database before a migration", async () => {
  const env = ["RUNHOOK_ENV", "RUNHOOK_ADMIN_TOKEN"];
  const initial = env.map((k) => Deno.env.get(k));
  try {
    Deno.env.set("RUNHOOK_ENV", "production");

    Deno.env.set("RUNHOOK_ADMIN_TOKEN", "production-test");
    const { configTool, edit } = await import("../src/config.ts");
    const { executeDb, modelDb } = await import("../src/models.ts");
    const { registryDb } = await import("../src/db.ts");
    assertEquals(registryDb, modelDb);
    const noop = () => {};
    assertThrows(() => edit("actions.delete", {}, () => "changed", noop));
    const publish = async (config: object) => {
      const preview = await configTool("config.validate", { config }, noop);
      if (!("plan" in preview)) throw Error("Missing plan");
      return configTool("config.apply", { config, plan: preview.plan }, noop);
    };
    const config = {
      version: 1,
      models: [{ name: "Item", fields: { qty: "integer" } }],
      actions: [],
      services: [],
      events: [],
      bindings: [],
      migrations: [],
    };
    await publish(config);
    const item = executeDb({ model: "Item", method: "create", args: [{ qty: 3 }] });
    if (!item || typeof item !== "object" || !("id" in item)) throw Error("Missing item");
    const result = await publish({
      ...config,
      models: [{ name: "Item", fields: { quantity: "integer" } }],
      migrations: [{
        name: "001_qty",
        model: "Item",
        code: "export const run=({record})=>({quantity:record.qty})",
      }],
    });
    if (!("backup" in result) || !result.backup) throw Error("Missing backup");
    const backup = result.backup;
    assertEquals(registryDb.prepare("SELECT qty FROM " + backup + '."Item"').get()?.qty, 3);
    assertEquals(
      registryDb.prepare("SELECT count(*) AS n FROM " + backup + ".migrations").get()?.n,
      0,
    );
    registryDb.exec("DROP SCHEMA " + backup + " CASCADE");
    assertEquals<unknown>(executeDb({ model: "Item", method: "get", args: [item.id] }), {
      id: item.id,
      quantity: 3,
    });
  } finally {
    env.forEach((k, i) => {
      const v = initial[i];
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    });
  }
});
