import "./database.ts";
import { assertEquals } from "@std/assert";
import { readBundle } from "../scripts/bundle.js";

Deno.test("Staging runs the Git bundle with production mail configuration in preview", async () => {
  const env = ["RUNHOOK_ENV", "RUNHOOK_ADMIN_TOKEN"];
  const initial = env.map((k) => Deno.env.get(k));
  const original = globalThis.fetch;
  let requests = 0;
  try {
    Deno.env.set("RUNHOOK_ENV", "staging");

    Deno.env.set("RUNHOOK_ADMIN_TOKEN", "staging-test");
    globalThis.fetch = () => {
      requests++;
      throw Error("Network forbidden");
    };
    const { configTool } = await import("../src/config.ts");
    const { sendMail, serviceTool } = await import("../src/services.ts");
    const { callBusinessTool } = await import("../src/actions.ts");
    const config = await readBundle("apps/plomberie");
    const mail = config.services.find((s: { name: string }) => s.name === "mail");
    Object.assign(mail, { provider: "resend", secret: "PRODUCTION" });
    const preview = await configTool("config.validate", { config }, () => {});
    if (!("plan" in preview)) throw Error("Missing plan");
    await configTool("config.apply", { config, plan: preview.plan }, () => {});
    assertEquals(JSON.parse(await callBusinessTool("action.catalog", {})), []);
    assertEquals(
      sendMail("mail", { to: "test@example.org", subject: "Reminder", text: "Preview only" })
        .status,
      "preview",
    );
    assertEquals(requests, 0);
    assertEquals(
      (serviceTool("services.get", { name: "mail" }) as { provider: string }).provider,
      "resend",
    );
    const exported = await configTool("config.export", {}, () => {});
    if (!("config" in exported)) throw Error("Expected config");
    assertEquals(exported.config, config);
  } finally {
    globalThis.fetch = original;
    env.forEach((k, i) => {
      const v = initial[i];
      if (v === undefined) Deno.env.delete(k);
      else Deno.env.set(k, v);
    });
  }
});
