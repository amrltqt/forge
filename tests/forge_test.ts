import "./database.ts";
import { assertEquals } from "@std/assert";
import { forgeHandler } from "../scripts/ui.js";

Deno.test("Forge reviews staging, rejects stale releases and publishes only the validated config", async () => {
  const previous = Deno.env.toObject();
  try {
    Deno.env.set("RUNHOOK_ENV", "production");

    Deno.env.set("RUNHOOK_ADMIN_TOKEN", "local-test");
    const { configTool } = await import("../src/config.ts");
    const prod = (name: string, args = {}) => configTool(name, args, () => {});
    const staging = {
      environment: "staging",
      revision: 5,
      config: {
        version: 1,
        models: [{ name: "Client", fields: { name: "string" } }],
        actions: [],
        events: [],
        bindings: [],
        services: [],
        migrations: [],
      },
    };
    const origin = "http://127.0.0.1:18792";
    const handle = forgeHandler((env: string) => ({
      call: env === "production" ? prod : (name: string) => {
        assertEquals(name, "config.export");
        return staging;
      },
      close: () => {},
    }), origin);
    const post = (body: object, from = origin) =>
      handle(
        new Request(origin + "/api", {
          method: "POST",
          headers: {
            host: "127.0.0.1:18792",
            origin: from,
            "content-type": "application/json",
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify(body),
        }),
      );
    assertEquals((await post({ action: "compare" }, "http://other")).status, 403);
    assertEquals((await post({ action: "config.apply" })).status, 400);
    const review = await (await post({ action: "compare" })).json();
    assertEquals(review.changes.models.added, ["Client"]);
    const request = { source: 5, target: review.production.revision, action: "validate" };
    const { plan } = await (await post(request)).json();
    assertEquals(typeof plan, "string");
    const apply = { ...request, action: "apply", plan, message: "Client" };
    staging.revision++;
    assertEquals((await post(apply)).status, 400);
    assertEquals((await post({ ...apply, source: 6, plan: "bad" })).status, 400);
    assertEquals((await post({ ...apply, source: 6, plan: undefined })).status, 400);
    assertEquals((await post({ ...apply, source: 6 })).status, 200);
    assertEquals((await post({ ...apply, source: 6 })).status, 400);
    assertEquals(
      (await (await post({ action: "compare" })).json()).production.config,
      staging.config,
    );
  } finally {
    for (const key of ["RUNHOOK_ENV", "RUNHOOK_ADMIN_TOKEN"]) {
      if (previous[key] === undefined) Deno.env.delete(key);
      else Deno.env.set(key, previous[key]);
    }
  }
});
