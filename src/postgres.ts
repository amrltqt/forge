// The registry and model validators are synchronous. Keep socket I/O in a
// dedicated worker and stream replies in chunks through a bounded mailbox.
type Row = Record<string, unknown>;
export const databaseUrl = Deno.env.get("RUNHOOK_DATABASE_URL");
if (!databaseUrl) throw Error("Set RUNHOOK_DATABASE_URL to a dedicated PostgreSQL database");
export const schema = Deno.env.get("RUNHOOK_SCHEMA") ?? "public";
if (!/^[a-z][a-z0-9_]{0,50}$/.test(schema)) throw Error("Invalid RUNHOOK_SCHEMA");
export class Database {
  private worker = new Worker(new URL("./postgres_worker.ts", import.meta.url), { type: "module" });
  private buffer = new SharedArrayBuffer(256 * 1024 + 8);
  private first = true;
  isTransaction = false;
  constructor() {
    // The supervisor restarts both sessions together. Continuing with a new
    // session could commit the remainder of an interrupted transaction.
    this.worker.onmessage = () => {
      console.error("PostgreSQL connection lost. Restarting is required.");
      Deno.exit(1);
    };
    this.exec(
      `SET search_path = "${schema}"; SET statement_timeout='15s'; SET lock_timeout='5s'; SET standard_conforming_strings=on`,
    );
    if (schema !== "public") this.exec(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  }
  close() {
    this.worker.terminate();
  }
  query(query: string, params: unknown[] = []): { rows: Row[]; changes: number } {
    const state = new Int32Array(this.buffer, 0, 2);
    Atomics.store(state, 0, 0);
    this.worker.postMessage({
      buffer: this.buffer,
      url: this.first ? databaseUrl : undefined,
      query,
      params,
    });
    this.first = false;
    const decoder = new TextDecoder();
    let reply = "";
    for (;;) {
      if (Atomics.wait(state, 0, 0, 30000) === "timed-out") {
        this.close();
        throw Error("PostgreSQL worker timed out");
      }
      const more = Atomics.load(state, 0) === 1;
      reply += decoder.decode(new Uint8Array(this.buffer, 8, state[1]), { stream: more });
      if (!more) break;
      Atomics.store(state, 0, 0);
      Atomics.notify(state, 0);
    }
    const result = JSON.parse(reply);
    if (result.error) throw Error(result.error);
    return result;
  }
  exec(query: string) {
    this.query(query);
    if (query === "BEGIN") this.isTransaction = true;
    if (query === "COMMIT" || query === "ROLLBACK") this.isTransaction = false;
  }
  prepare(template: string) {
    let n = 0;
    const query = template.replaceAll("?", () => "$" + (++n));
    const run = (...params: unknown[]) => this.query(query, params);
    const all = (...params: unknown[]) => run(...params).rows;
    return { run, all, get: (...params: unknown[]) => all(...params)[0] as Row | undefined };
  }
  atomic<T>(name: string, work: () => T) {
    const nested = this.isTransaction;
    this.exec(nested ? "SAVEPOINT " + name : "BEGIN");
    try {
      const result = work();
      this.exec(nested ? "RELEASE " + name : "COMMIT");
      return result;
    } catch (error) {
      this.exec(nested ? "ROLLBACK TO " + name + "; RELEASE " + name : "ROLLBACK");
      throw error;
    }
  }
}
