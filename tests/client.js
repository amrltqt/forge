import { strict as assert } from "node:assert";
export async function connect(origin, path, token) {
  if (!token) throw Error("Missing token");
  const headers = { authorization: "Bearer " + token };
  const stream = await fetch(origin + path, { headers, redirect: "error" });
  assert.equal(stream.status, 200);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "", seq = 0, changes = 0;
  async function event(type) {
    for (;;) {
      while (!buffer.includes("\n\n")) {
        const { done, value } = await reader.read();
        if (done) throw Error("SSE disconnected");
        buffer += value;
      }
      const boundary = buffer.indexOf("\n\n");
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      if (frame.startsWith("event: " + type + "\n")) return frame.split("\ndata: ")[1];
    }
  }
  const endpoint = new URL(await event("endpoint"), origin);
  assert.equal(endpoint.origin, origin);
  async function rpc(method, params = {}, notify = false) {
    const id = notify ? undefined : ++seq;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      redirect: "error",
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
    });
    await response.text();
    assert.equal(response.status, 202);
    if (notify) return;
    for (;;) {
      const message = JSON.parse(await event("message"));
      if (message.method === "notifications/tools/list_changed") {
        changes++;
        continue;
      }
      assert.equal(message.id, id);
      if (message.error) throw Error(message.error.message);
      return message.result;
    }
  }
  async function call(name, args = {}) {
    const result = await rpc("tools/call", { name, arguments: args });
    const text = result.content[0].text;
    if (result.isError) throw Error(name + ": " + text);
    return JSON.parse(text);
  }
  const tools = async () => (await rpc("tools/list")).tools.map((t) => t.name);
  const hello = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "forge", version: "1" },
  });
  await rpc("notifications/initialized", {}, true);
  return { call, tools, hello, changes: () => changes, close: () => reader.cancel() };
}
