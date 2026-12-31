import "./database.ts";
import { assertEquals } from "@std/assert";

Deno.test("function lifecycle and webhook execution", async () => {
  Deno.env.set("RUNHOOK_ADMIN_TOKEN", "");
  Deno.env.delete("RUNHOOK_MCP_TOKEN");
  Deno.env.delete("RUNHOOK_HTTP_TOKEN");

  const { handleRequest } = await import("../src/main.ts");

  const listResp = await handleRequest(new Request("http://local/functions"));
  assertEquals(listResp.status, 200);
  assertEquals(await listResp.json(), []);

  const createResp = await handleRequest(
    new Request("http://local/functions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "echo",
        description: "Echo the body",
        code: "export function run(ctx){ return { ok:true, body: ctx.body, hasDb: !!ctx.db }; }",
      }),
    }),
  );
  assertEquals(createResp.status, 201);
  const created = await createResp.json();
  assertEquals(created.name, "echo");
  assertEquals(created.description, "Echo the body");

  const getResp = await handleRequest(new Request("http://local/functions/echo"));
  assertEquals(getResp.status, 200);
  const fetched = await getResp.json();
  assertEquals(fetched.name, "echo");
  assertEquals(typeof fetched.code, "string");

  const updateResp = await handleRequest(
    new Request("http://local/functions/echo", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ description: "Updated" }),
    }),
  );
  assertEquals(updateResp.status, 200);
  const updated = await updateResp.json();
  assertEquals(updated.description, "Updated");

  const webhookResp = await handleRequest(
    new Request("http://local/webhook/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    }),
  );
  assertEquals(webhookResp.status, 200);
  const webhookBody = await webhookResp.json();
  assertEquals(webhookBody.ok, true);
  assertEquals(webhookBody.hasDb, false);
  assertEquals(webhookBody.body, '{"hello":"world"}');

  const deleteResp = await handleRequest(
    new Request("http://local/functions/echo", {
      method: "DELETE",
    }),
  );
  assertEquals(deleteResp.status, 200);
});
