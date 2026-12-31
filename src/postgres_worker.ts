/// <reference lib="deno.worker" />
import postgres from "postgres";

// A reserved session keeps transaction state, savepoints and temporary tables
// together. Never reconnect in the middle of an action.
let session: postgres.ReservedSql;
let closed = false;
self.onmessage = async ({ data: { buffer, url, query, params } }) => {
  const state = new Int32Array(buffer, 0, 2);
  const bytes = new Uint8Array(buffer, 8);
  let reply;
  try {
    if (url) {
      const pool = postgres(url, {
        max: 1,
        max_lifetime: null,
        idle_timeout: 0,
        connect_timeout: 8,
        prepare: false,
        onnotice: () => {},
        onclose: () => {
          closed = true;
          self.postMessage("disconnected");
        },
        types: { numeric: { to: 0, from: [20, 1700], serialize: String, parse: Number } },
      });
      session = await pool.reserve();
    }
    if (closed) throw Error("PostgreSQL connection lost. Restart Runhook.");
    const result = await session.unsafe(query, params);
    reply = JSON.stringify({ rows: result, changes: result.count }, (_, v) => {
      if (typeof v === "number" && !Number.isFinite(v)) throw Error("Non-finite SQL result");
      return v;
    });
  } catch (e) {
    reply = JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
  }
  const encoded = new TextEncoder().encode(reply);
  for (let offset = 0; offset < encoded.length; offset += bytes.length) {
    const chunk = encoded.subarray(offset, offset + bytes.length);
    bytes.set(chunk);
    state[1] = chunk.length;
    const more = offset + chunk.length < encoded.length;
    Atomics.store(state, 0, more ? 1 : 2);
    Atomics.notify(state, 0);
    if (more) Atomics.wait(state, 0, 1);
  }
};
