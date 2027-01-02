/// <reference lib="deno.worker" />

type ResolveRequest = { name: string; input: unknown };
type DatabaseRequest = { model: string; method: string; args: unknown[] };
export type Invocation = { code: string } | ResolveRequest;
export type WorkerMessage =
  | { result: unknown }
  | { error: string }
  | ({ id: number } & (ResolveRequest | DatabaseRequest));

async function loadRun(code: string) {
  const url = URL.createObjectURL(new Blob([code], { type: "application/typescript" }));
  try {
    const { run } = await import(url);
    if (typeof run !== "function") throw new Error("run() not found (export function run)");
    return run;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const { parse, stringify } = JSON;
self.addEventListener("message", async ({ data }: MessageEvent) => {
  const port: MessagePort = data.port;
  const send = port.postMessage.bind(port);
  const invocation: Invocation = parse(data.invocation);
  try {
    let result: unknown = null;
    if ("code" in invocation) {
      await loadRun(invocation.code);
    } else {
      result = await runAction(invocation, port, send);
    }
    send(stringify({ result: result ?? null }));
  } catch (error) {
    send(stringify({ error: error instanceof Error ? error.message : String(error) }));
  }
}, { once: true });

function runAction(
  invocation: ResolveRequest,
  port: MessagePort,
  send: (message: string) => void,
) {
  let sequence = 0;
  const pending = new Map<number, PromiseWithResolvers<unknown>>();
  port.onmessage = ({ data }) => {
    const reply = parse(data);
    const call = pending.get(reply.id);
    pending.delete(reply.id);
    if ("error" in reply) call?.reject(new Error(reply.error));
    else call?.resolve(reply.value);
  };

  function request(payload: ResolveRequest | DatabaseRequest) {
    const id = ++sequence;
    const message = stringify({ id, ...payload });
    const call = Promise.withResolvers<unknown>();
    pending.set(id, call);
    send(message);
    return call.promise;
  }

  const db = new Proxy(Object.create(null), {
    get(_, model) {
      if (typeof model !== "string" || model === "then") return;
      const call = (method: string, ...args: unknown[]) => request({ model, method, args });
      return {
        get: (id: unknown) => call("get", id),
        create: (data: unknown) => call("create", data),
        update: (id: string, patch: unknown) => call("update", id, patch),
        search: (field: string, text: string, filter = {}) => call("search", field, text, filter),
        findMany: (filter?: unknown) =>
          filter === undefined ? call("findMany") : call("findMany", filter),
      };
    },
  });

  async function invoke(name: string, input: unknown, path: string[]): Promise<unknown> {
    const chain = [...path, name];
    if (path.includes(name)) throw new Error("Action cycle: " + chain.join(" -> "));
    if (chain.length > 16) throw new Error("Action depth exceeds 16");

    const action = await request({ name, input }) as { code: string; input: unknown };
    const actions = new Proxy(Object.create(null), {
      get(_, name) {
        if (typeof name !== "string" || name === "then") return;
        return (input: unknown = {}) => invoke(name, input, chain);
      },
    });
    const native = (name: string, input: unknown) =>
      request({ model: "", method: name, args: [input] });
    const run = await loadRun(action.code);
    return parse(stringify((await run({ input: action.input, db, actions, native })) ?? null));
  }

  return invoke(invocation.name, invocation.input, []);
}
