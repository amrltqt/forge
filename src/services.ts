import { staging } from "./environment.ts";
import { modelDb as db, withModels } from "./models.ts";
import { nameSchema, object } from "./parameters.ts";

// Only references are persistent. A Resend service can never select other host credentials.
const prefix = "RUNHOOK_SECRET_RESEND_";
const alias = /^[A-Z][A-Z0-9_]{0,55}$/;
const email = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const identifier = new RegExp(nameSchema.pattern);
const empty = { type: "object", properties: {}, additionalProperties: false };
const byName = { ...empty, properties: { name: nameSchema }, required: ["name"] };
const byId = { ...empty, properties: { id: { type: "string" } }, required: ["id"] };
export const serviceTools = [
  {
    name: "secrets.list",
    description:
      "List configured Resend secret aliases only. Provision RUNHOOK_SECRET_RESEND_<ALIAS> on the host. Never submit API keys via MCP.",
    inputSchema: empty,
  },
  {
    name: "services.list",
    description: "List configured services without credentials.",
    inputSchema: empty,
  },
  { name: "services.get", description: "Inspect a service by name.", inputSchema: byName },
  {
    name: "services.put",
    description:
      "Configure ctx.services.<name>.send({to,subject,text}). Use preview for local mail or resend with a secret alias from secrets.list. Only provide the alias.",
    inputSchema: {
      ...byName,
      properties: {
        name: nameSchema,
        type: { enum: ["email"] },
        provider: { enum: ["preview", "resend"] },
        from: { type: "string" },
        secret: { type: "string", pattern: alias.source },
        enabled: { type: "boolean", default: true },
      },
      required: ["name", "type", "provider", "from"],
      oneOf: [{ properties: { provider: { enum: ["resend"] } }, required: ["secret"] }, {
        properties: { provider: { enum: ["preview"] }, secret: false },
      }],
    },
  },
  {
    name: "services.delete",
    description: "Remove a service. Pending sends must finish first.",
    inputSchema: byName,
  },
  {
    name: "services.messages",
    description:
      "Inspect the latest 100 mail statuses, optionally filtered by service name. Includes content for previews only.",
    inputSchema: { ...empty, properties: byName.properties },
  },
  {
    name: "services.retry",
    description: "Retry a failed email by outbox id with its original idempotency key.",
    inputSchema: byId,
  },
];

db.exec(`
 CREATE TABLE IF NOT EXISTS services(name TEXT PRIMARY KEY, config TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS mail_outbox(
 _seq BIGINT GENERATED ALWAYS AS IDENTITY, id TEXT PRIMARY KEY, service TEXT NOT NULL, provider TEXT NOT NULL, sender TEXT NOT NULL,
 secret TEXT, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,
 "createdAt" TEXT NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,error TEXT
 );
 CREATE INDEX IF NOT EXISTS mail_pending ON mail_outbox(status);
`);
type Service = {
  type: "email";
  name: string;
  provider: "preview" | "resend";
  from: string;
  secret?: string;
  enabled: boolean;
};
function service(name: unknown): Service {
  if (typeof name !== "string") throw new Error("Invalid service");
  const row = db.prepare("SELECT config FROM services WHERE name=?").get(name);
  if (!row) throw new Error("Unknown service");
  return JSON.parse(String(row.config));
}
function apiKey(secret: unknown) {
  if (typeof secret !== "string" || !alias.test(secret)) {
    throw new Error("Expected a Resend secret alias");
  }
  const key = Deno.env.get(prefix + secret);
  if (!key?.trim()) throw new Error("Resend secret unavailable");
  return key;
}
function requireAdminToken() {
  if (!(Deno.env.get("RUNHOOK_ADMIN_TOKEN") ?? Deno.env.get("RUNNHOOK_ADMIN_TOKEN"))) {
    throw new Error("Configure admin authentication before using services");
  }
}
export function serviceTool(tool: string, args: unknown) {
  requireAdminToken();
  const schema = serviceTools.find((t) => t.name === tool)?.inputSchema;
  if (
    !schema || !object(args) || Object.keys(args).some((k) => !Object.hasOwn(schema.properties, k))
  ) throw new Error("Invalid service arguments");
  const { name, provider, from, secret, enabled = true, id } = args;
  if (tool === "secrets.list") {
    return Object.keys(Deno.env.toObject()).filter((k) =>
      k.startsWith(prefix) && Deno.env.get(k)?.trim()
    ).map((k) => k.slice(prefix.length)).filter((k) => alias.test(k)).sort();
  }
  if (tool === "services.list") {
    return db.prepare("SELECT config FROM services ORDER BY name").all().map((row) =>
      JSON.parse(String(row.config))
    );
  }
  if (tool === "services.messages") {
    if (name !== undefined && typeof name !== "string") throw new Error("Invalid service name");
    return db.prepare(`SELECT id,service,provider,status,"createdAt",attempts,error,
     CASE WHEN status='preview' THEN recipient END AS "to",
     CASE WHEN status='preview' THEN subject END AS subject,
     CASE WHEN status='preview' THEN body END AS text
     FROM mail_outbox WHERE (?::text IS NULL OR service=?) ORDER BY _seq DESC LIMIT 100`).all(
      name ?? null,
      name ?? null,
    );
  }
  if (tool === "services.retry") {
    if (typeof id !== "string") throw new Error("Expected mail id");
    const row = db.prepare("SELECT * FROM mail_outbox WHERE id=? AND status='failed'").get(id);
    if (!row) throw new Error("Expected failed mail id");
    checkSender(row);
    db.prepare("UPDATE mail_outbox SET status='pending',error=NULL WHERE id=?").run(id);
    resumeMail();
    return { id, status: "pending" };
  }
  if (typeof name !== "string" || !identifier.test(name) || name === "then") {
    throw new Error("Invalid service name");
  }
  if (tool === "services.get") return service(name);
  if (db.prepare("SELECT 1 FROM mail_outbox WHERE service=? AND status='pending'").get(name)) {
    throw new Error("Service has pending messages");
  }
  if (tool === "services.delete") {
    if (!db.prepare("DELETE FROM services WHERE name=?").run(name).changes) {
      throw new Error("Unknown service");
    }
    return { name };
  }
  if (
    tool !== "services.put" || args.type !== "email" || typeof enabled !== "boolean" ||
    typeof from !== "string" || !email.test(from) ||
    !["preview", "resend"].includes(String(provider))
  ) throw new Error("Invalid email service");
  if (provider === "resend") {
    if (typeof secret !== "string" || !alias.test(secret)) {
      throw new Error("Expected a Resend secret alias");
    }
    if (!staging) apiKey(secret);
  } else if (provider !== "preview" || secret !== undefined) {
    throw new Error("Invalid preview service");
  }
  const config = { name, type: "email", provider, from, secret, enabled };
  db.prepare(
    "INSERT INTO services VALUES(?,?) ON CONFLICT(name) DO UPDATE SET config=excluded.config",
  ).run(name, JSON.stringify(config));
  return config;
}

export function sendMail(name: unknown, input: unknown) {
  requireAdminToken();
  const config = service(name);
  if (!config.enabled) throw new Error("Service disabled");
  if (!object(input) || Object.keys(input).some((k) => !["to", "subject", "text"].includes(k))) {
    throw new Error("Expected to, subject and text");
  }
  const { to, subject, text } = input;
  if (
    typeof to !== "string" || !email.test(to) || to.length > 254 || typeof subject !== "string" ||
    !subject.trim() || subject.length > 998 || /[\r\n]/.test(subject) || typeof text !== "string" ||
    !text.trim() || text.length > 100000
  ) throw new Error("Invalid mail fields");
  const id = crypto.randomUUID();
  const status = staging || config.provider === "preview" ? "preview" : "pending";
  db.prepare(
    `INSERT INTO mail_outbox(id,service,provider,sender,secret,recipient,subject,body,"createdAt",status) VALUES(?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    config.name,
    config.provider,
    config.from,
    config.secret ?? null,
    to,
    subject,
    text,
    new Date().toISOString(),
    status,
  );
  // withModels queues the outbox read behind the caller's commit or rollback.
  if (status === "pending") resumeMail();
  return { id, status };
}

function checkSender(row: Record<string, unknown>) {
  requireAdminToken();
  if (staging) throw new Error("Staging only supports previews");
  const config = service(row.service);
  if (
    !config.enabled || config.provider !== "resend" || row.provider !== "resend" ||
    config.secret !== row.secret || config.from !== row.sender
  ) throw new Error("Original service unavailable");
  return apiKey(config.secret);
}

async function deliver(row: Record<string, unknown>) {
  try {
    const key = checkSender(row);
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        "Authorization": "Bearer " + key,
        "Content-Type": "application/json",
        "Idempotency-Key": String(row.id),
      },
      body: JSON.stringify({
        from: row.sender,
        to: [row.recipient],
        subject: row.subject,
        text: row.body,
      }),
    });
    await response.body?.cancel();
    return response.ok ? null : "Resend HTTP " + response.status;
  } catch {
    // Network exceptions and provider responses may contain credentials.
    return "Email delivery failed";
  }
}

let draining = false;
export function resumeMail() {
  if (draining) return;
  draining = true;
  drain().catch(() => {
    draining = false;
    console.error("Mail outbox unavailable");
  });
}
async function drain() {
  for (;;) {
    const row = await withModels(() => {
      const pending = db.prepare(
        "SELECT * FROM mail_outbox WHERE status='pending' ORDER BY _seq LIMIT 1",
      ).get();
      if (!pending) draining = false;
      return Promise.resolve(pending);
    });
    if (!row) return;
    const error = await deliver(row);
    await withModels(() => {
      db.prepare("UPDATE mail_outbox SET status=?,error=?,attempts=attempts+1 WHERE id=?").run(
        error ? "failed" : "accepted",
        error,
        row.id,
      );
      return Promise.resolve();
    });
  }
}
