import type { Invocation, WorkerMessage } from "./worker.ts";

const ACTION_TIMEOUT_MS = Number(Deno.env.get("ACTION_TIMEOUT_MS") ?? 1500);
if (!Number.isInteger(ACTION_TIMEOUT_MS) || ACTION_TIMEOUT_MS <= 0) {
  throw Error("ACTION_TIMEOUT_MS must be a positive integer");
}

type Resolve = (name: string, input: unknown) => { code: string; input: Record<string, unknown> };
type Database = (sql: string, params: unknown[]) => Promise<unknown>;

export async function checkCode(code: string): Promise<void> {
  await execute({ code });
}

export function runAction(
  name: string,
  input: Record<string, unknown>,
  resolve: Resolve,
  db: Database,
): Promise<unknown> {
  return execute({ name, input }, { resolve, db });
}

async function execute(invocation: Invocation, host?: { resolve: Resolve; db: Database }) {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), {
    type: "module",
    deno: { permissions: "none" },
  });
  const { port1, port2 } = new MessageChannel();
  const result = Promise.withResolvers<unknown>();
  const deadline = performance.now() + ACTION_TIMEOUT_MS;
  let active = true;
  const timeout = () => result.reject(new Error("execution timeout"));
  const timer = setTimeout(timeout, ACTION_TIMEOUT_MS);

  try {
    worker.onerror = (event) => {
      event.preventDefault();
      result.reject(new Error(event.message));
    };
    port1.onmessage = async ({ data }) => {
      if (!active) return;
      if (performance.now() >= deadline) return timeout();

      let message: WorkerMessage;
      try {
        message = JSON.parse(data);
        if (!message || typeof message !== "object") throw new Error("Invalid worker message");
      } catch (error) {
        return result.reject(error);
      }
      if ("result" in message) return result.resolve(message.result);
      if ("error" in message) return result.reject(new Error(message.error));

      let reply: string;
      try {
        if (!host) throw new Error("Host calls are unavailable during code validation");
        if ("name" in message) {
          if (typeof message.name !== "string") throw new Error("Invalid action name");
          reply = JSON.stringify({
            id: message.id,
            value: host.resolve(message.name, message.input),
          });
        } else {
          const value = await host.db(message.sql, message.params);
          reply = JSON.stringify({ id: message.id, value: value ?? null });
        }
      } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        reply = JSON.stringify({
          id: message.id,
          code,
          error: code
            ? "SQL error " + code
            : error instanceof Error
            ? error.message
            : String(error),
        });
      }
      if (active) port1.postMessage(reply);
    };
    worker.postMessage({ invocation: JSON.stringify(invocation), port: port2 }, [port2]);
    return await result.promise;
  } finally {
    active = false;
    clearTimeout(timer);
    port1.close();
    worker.terminate();
  }
}
