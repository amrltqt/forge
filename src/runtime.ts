import type { Invocation, WorkerMessage } from "./worker.ts";

type Resolve = (name: string, input: unknown) => { code: string; input: Record<string, unknown> };
type Database = (model: string, method: string, args: unknown[]) => Promise<unknown>;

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
  const deadline = performance.now() + 1500;
  let active = true;
  const timeout = () => result.reject(new Error("execution timeout"));
  const timer = setTimeout(timeout, 1500);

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
          const { model, method, args } = message;
          if (
            typeof model !== "string" || !["get", "create", "findMany"].includes(method) ||
            !Array.isArray(args)
          ) throw new Error("Invalid db call");
          const value = await host.db(model, method, args);
          reply = JSON.stringify({ id: message.id, value: value ?? null });
        }
      } catch (error) {
        reply = JSON.stringify({
          id: message.id,
          error: error instanceof Error ? error.message : String(error),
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
