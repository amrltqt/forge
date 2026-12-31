import { executeSql } from "./sql.ts";
import { staging } from "./environment.ts";
import { sendMail } from "./services.ts";
import { executeDb, type ModelChange } from "./models.ts";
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

const timeoutMs = Number(Deno.env.get("RUNHOOK_TIMEOUT_MS") ?? "1500");
const netAllowlist = (Deno.env.get("RUNHOOK_NET_ALLOWLIST") ?? "")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);
export async function runFunction(
  code: string,
  ctx: unknown,
  requestId: string,
  resolveAction?: (name: string, input: unknown) => { code: string; input: unknown },
  emit?: (name: string, input: unknown) => string,
  onChange?: (change: ModelChange) => void,
  isolated?: "check" | "migration",
): Promise<{
  status: number;
  headers: Record<string, string>;
  body: string;
}> {
  const mode = isolated ?? (resolveAction ? "action" : "webhook");
  const worker = new Worker(new URL("./worker.ts", import.meta.url).href, {
    type: "module",
    deno: {
      permissions: {
        net: staging || mode !== "webhook" ? false : netAllowlist.length > 0 ? netAllowlist : true,
        read: false,
        write: false,
        env: false,
        run: false,
        ffi: false,
      },
    },
  });

  const channel = resolveAction ? new MessageChannel() : undefined;
  if (channel && resolveAction) {
    channel.port1.onmessage = ({ data }) => {
      try {
        const value = Object.hasOwn(data, "sql")
          ? executeSql(data.sql, data.values)
          : Object.hasOwn(data, "service")
          ? sendMail(data.service, data.input)
          : Object.hasOwn(data, "emit") && emit
          ? emit(data.emit, data.input)
          : data.action !== undefined
          ? resolveAction(data.action, data.input)
          : executeDb(data, onChange);
        channel.port1.postMessage({ id: data.id, value });
      } catch (error) {
        channel.port1.postMessage({
          id: data?.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
  }
  const result = await new Promise<WorkerResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error("execution timeout"));
    }, timeoutMs);

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      if (event.data?.id !== requestId) return;
      clearTimeout(timer);
      resolve(event.data);
    };

    worker.onerror = (event) => {
      event.preventDefault();
      clearTimeout(timer);
      reject(new Error(event.message));
    };

    worker.postMessage(
      { id: requestId, code, ctx, mode, port: channel?.port2 },
      channel ? [channel.port2] : [],
    );
  }).finally(() => {
    channel?.port1.close();
    worker.terminate();
  });

  if (!result.ok) {
    const err = new Error(result.error || "execution error");
    if (result.errorStack) {
      err.stack = result.errorStack;
    }
    throw err;
  }
  if (!result.response) throw new Error("empty response");
  return result.response;
}
