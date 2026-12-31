/// <reference no-default-lib="true" />
/// <reference lib="deno.worker" />
type WorkerRequest = {
  id: string;
  code: string;
  ctx: Record<string, unknown>;
  port?: MessagePort;
  mode: "action" | "webhook" | "migration" | "check";
};

type WorkerResponse = {
  id: string;
  ok: boolean;
  response?: {
    status: number;
    headers: Record<string, string>;
    body: string;
  };
  error?: string;
  errorStack?: string;
};

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { id, code, ctx } = event.data;
  try {
    const result = event.data.mode === "check"
      ? await checkCode(ctx.sources as string[])
      : event.data.mode === "migration"
      ? await migrate(code, ctx.records as unknown[])
      : event.data.port
      ? await runAction(code, ctx.name as string, ctx.input, event.data.port, ctx.event)
      : await evaluate(code, ctx);
    const response = event.data.mode !== "webhook"
      ? { status: 200, headers: {}, body: JSON.stringify(result ?? null) }
      : await normalizeResponse(result);
    const message: WorkerResponse = { id, ok: true, response };
    self.postMessage(message);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const errorStack = err instanceof Error ? err.stack : undefined;
    const message: WorkerResponse = { id, ok: false, error, errorStack };
    self.postMessage(message);
  }
};

async function loadRun(code: string) {
  const blob = new Blob([code], { type: "application/typescript" });
  const url = URL.createObjectURL(blob);
  try {
    const mod = await import(url);
    const run = mod.run ?? mod.default;
    if (typeof run !== "function") throw new Error("run() not found (export function run)");
    return run;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function evaluate(code: string, ctx: unknown) {
  return await (await loadRun(code))(ctx);
}
async function checkCode(sources: string[]) {
  for (const source of sources) await loadRun(source);
}
async function migrate(code: string, records: unknown[]) {
  const run = await loadRun(code);
  const output = [];
  for (const record of records) output.push(await run({ record }));
  return output;
}

// Keep the entire call tree inside one worker, deadline and transaction.
function runAction(code: string, name: string, input: unknown, port: MessagePort, event: unknown) {
  const request = hostClient(port);
  const db = databaseClient(request);
  async function sql(parts: TemplateStringsArray, ...values: unknown[]) {
    if (!Array.isArray(parts) || !Object.hasOwn(parts, "raw")) {
      throw Error("Use ctx.sql as a tagged template");
    }
    return await request({ sql: [...parts], values });
  }
  const schedule = event && typeof event === "object" && "scheduledAt" in event ? event : undefined;
  const services = new Proxy(Object.create(null), {
    get(_, name) {
      if (typeof name !== "string" || name === "then") return;
      return { send: (input: unknown) => request({ service: name, input }) };
    },
  });
  const events = { emit: (name: string, input: unknown = {}) => request({ emit: name, input }) };
  function invoke(source: string, input: unknown, path: string[]): Promise<unknown> {
    async function call(action: string, args: unknown = {}) {
      const chain = [...path, action];
      try {
        if (typeof action !== "string") throw new Error("Expected action name");
        if (path.includes(action)) throw new Error("Action cycle: " + chain.join(" -> "));
        if (chain.length > 16) throw new Error("Action depth exceeds 16");
        const child = await request({ action, input: args }) as { code: string; input: unknown };
        const result = await invoke(child.code, child.input, chain);
        return JSON.parse(JSON.stringify(result ?? null));
      } catch (error) {
        throw new Error(action + ": " + (error instanceof Error ? error.message : String(error)));
      }
    }
    const actions = new Proxy((name: string, args?: unknown) => call(name, args), {
      get(_, key) {
        if (typeof key !== "string" || key === "then") return;
        return (args?: unknown) => call(key, args);
      },
    });
    return evaluate(source, {
      name: path.at(-1),
      input,
      db,
      sql,
      actions,
      events,
      event,
      schedule,
      services,
    });
  }
  return invoke(code, input, [name]);
}

async function normalizeResponse(result: unknown): Promise<{
  status: number;
  headers: Record<string, string>;
  body: string;
}> {
  if (result instanceof Response) {
    const headers = headersToObject(result.headers);
    const body = await result.text();
    return { status: result.status, headers, body };
  }

  if (result && typeof result === "object" && "status" in result) {
    const status = typeof (result as any).status === "number" ? (result as any).status : 200;
    const headers = typeof (result as any).headers === "object" && (result as any).headers
      ? (result as any).headers
      : {};
    const body = await normalizeBody((result as any).body, headers);
    return { status, headers, body };
  }

  const headers: Record<string, string> = {};
  const body = await normalizeBody(result, headers);
  return { status: 200, headers, body };
}

async function normalizeBody(value: unknown, headers: Record<string, string>): Promise<string> {
  if (typeof value === "string") return value;
  if (value === undefined) return "";

  if (!headers["content-type"]) {
    headers["content-type"] = "application/json";
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function headersToObject(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((v, k) => (out[k] = v));
  return out;
}

// Only action workers receive this port. Validation and SQL stay in the host.
function hostClient(port: MessagePort) {
  let sequence = 0;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (reason: Error) => void }
  >();
  port.onmessage = ({ data }) => {
    const call = pending.get(data.id);
    if (!call) return;
    pending.delete(data.id);
    if (data.error) call.reject(new Error(data.error));
    else call.resolve(data.value);
  };
  return (payload: object) => {
    const id = ++sequence;
    return new Promise<unknown>((resolve, reject) => {
      port.postMessage({ id, ...payload });
      pending.set(id, { resolve, reject });
    });
  };
}

function databaseClient(request: ReturnType<typeof hostClient>) {
  return new Proxy(Object.create(null), {
    get(_, model) {
      if (typeof model !== "string" || model === "then") return;
      function call(method: string, ...args: unknown[]) {
        return request({ model, method, args });
      }
      return {
        create: (data: unknown) => call("create", data),
        get: (id: string) => call("get", id),
        update: (id: string, data: unknown) => call("update", id, data),
        delete: (id: string) => call("delete", id),
        related: (id: string, inverse: string, options?: unknown) =>
          call("related", id, inverse, options),
        findMany: (filter?: unknown, options?: unknown) => call("findMany", filter, options),
      };
    },
  });
}
