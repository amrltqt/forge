import { connect } from "./client.js";
import { readBundle, writeBundle } from "./bundle.js";
const root = "target/forge";
const ports = { staging: 18790, production: 18791 };
const [command = "start", env, arg, plan, message] = Deno.args;
function origin(target) {
  if (!Object.hasOwn(ports, target)) throw Error("Choose staging or production");
  return "http://127.0.0.1:" + ports[target];
}
function key() {
  return crypto.randomUUID() + crypto.randomUUID();
}
async function settings(target) {
  origin(target);
  const file = root + "/" + target + ".env";
  const text = await Deno.readTextFile(file);
  return Object.fromEntries(
    text.trim().split("\n").filter((line) => line && !line.startsWith("#")).map((line) => {
      const index = line.indexOf("=");
      if (index < 1) throw Error("Expected KEY=value in " + file);
      return [line.slice(0, index), line.slice(index + 1)];
    }),
  );
}
async function start(target, fresh) {
  const url = origin(target);
  await Deno.mkdir(root, { recursive: true, mode: 0o700 });
  const file = root + "/" + target + ".env";
  try {
    await Deno.writeTextFile(
      file,
      ["ADMIN", "MCP", "HTTP"].map((name) => "RUNHOOK_" + name + "_TOKEN=" + key()).join("\n") +
        "\n",
      { mode: 0o600, createNew: true },
    );
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  }
  const tokens = await settings(target);
  if (!tokens.RUNHOOK_ADMIN_TOKEN || !tokens.RUNHOOK_MCP_TOKEN || !tokens.RUNHOOK_HTTP_TOKEN) {
    throw Error("Missing credentials in " + file);
  }
  const docker = Deno.env.get("RUNHOOK_DOCKER") === "1";
  const urlFor = async (name) =>
    docker
      ? (await Deno.readTextFile("/credentials/" + name)).trim()
      : Deno.env.get("RUNHOOK_" + name.toUpperCase() + "_DATABASE_URL");
  const database = await urlFor(target);
  if (!database) throw Error("Provide RUNHOOK_" + target.toUpperCase() + "_DATABASE_URL");
  const other = await urlFor(target === "staging" ? "production" : "staging");
  if (
    other &&
    new URL(other).host + new URL(other).pathname ===
      new URL(database).host + new URL(database).pathname
  ) throw Error("Use separate staging and production databases");
  const childEnv = {
    HOME: Deno.env.get("HOME") ?? "",
    PATH: Deno.env.get("PATH") ?? "",
    ...(Deno.env.has("DENO_DIR") ? { DENO_DIR: Deno.env.get("DENO_DIR") } : {}),
    ...tokens,
    RUNHOOK_ENV: target,
    RUNHOOK_HOST: docker ? "0.0.0.0" : "127.0.0.1",
    RUNHOOK_PORT: String(ports[target]),
    RUNHOOK_DATABASE_URL: database,
  };

  const legacy = root + "/" + target + ".db";
  if (fresh) {
    if (target !== "staging") throw Error("Only staging supports --fresh");
    const probe = Deno.listen({ hostname: "127.0.0.1", port: ports[target] });
    probe.close();
    const reset = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-env", "--allow-net", "--allow-read", "scripts/reset-staging.ts"],
      clearEnv: true,
      env: childEnv,
    }).output();
    if (!reset.success) throw Error(new TextDecoder().decode(reset.stderr));
    console.log(new TextDecoder().decode(reset.stdout));
  } else {
    let exists = true;
    try {
      await Deno.stat(legacy);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
      exists = false;
    }
    if (exists) {
      const imported = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--allow-env",
          "--allow-read",
          "--allow-net",
          "scripts/import-sqlite.ts",
          legacy,
        ],
        clearEnv: true,
        env: childEnv,
        stdout: "inherit",
        stderr: "inherit",
      }).output();
      if (!imported.success) throw Error("Import failed for " + target);
    }
  }
  console.log(target, url + "/mcp/sse", "credentials:", file);
  const child = new Deno.Command(Deno.execPath(), {
    args: ["task", "start"],
    clearEnv: true,
    env: childEnv,
  }).spawn();
  const result = await child.status;
  if (!result.success || command === "all") Deno.exit(1);
}

if (command === "ui" || command === "all") {
  const { serveForge } = await import("./ui.js");
  serveForge(async (target) =>
    connect(origin(target), "/mcp/sse", (await settings(target)).RUNHOOK_ADMIN_TOKEN)
  );
  if (command === "all") await Promise.all(Object.keys(ports).map((t) => start(t, false)));
} else if (command === "start") {
  if (arg !== undefined && arg !== "--fresh") throw Error("Expected --fresh");
  const targets = env ? [env] : Object.keys(ports);
  await Promise.all(targets.map((target) => start(target, arg === "--fresh")));
} else if (command === "check") {
  const url = Deno.env.get("RUNHOOK_TEST_DATABASE_URL");
  if (!url) throw Error("Provide RUNHOOK_TEST_DATABASE_URL");
  Deno.env.set("RUNHOOK_DATABASE_URL", url);
  const schema = "check_" + crypto.randomUUID().replaceAll("-", "");
  Deno.env.set("RUNHOOK_SCHEMA", schema);
  Deno.env.set("RUNHOOK_ENV", "staging");
  Deno.env.set("RUNHOOK_ADMIN_TOKEN", key());
  const { configTool } = await import("../src/config.ts");
  const { registryDb, closeDatabases } = await import("../src/db.ts");
  try {
    console.log(await configTool("config.validate", { config: await readBundle(env) }, () => {}));
  } finally {
    registryDb.exec("DROP SCHEMA " + schema + " CASCADE");
    closeDatabases();
  }
} else {
  const url = origin(env);
  const { call, close } = await connect(url, "/mcp/sse", (await settings(env)).RUNHOOK_ADMIN_TOKEN);
  try {
    const active = await call("config.export");
    if (active.environment !== env) throw Error("Wrong target environment");
    if (command === "export") {
      if (!arg) throw Error("Provide a new output directory");
      await writeBundle(arg, active.config);
      console.log("Exported", env, "revision", active.revision, "to", arg);
    } else if (command === "history") console.log(await call("revisions.list"));
    else if (command === "restore") {
      console.log(await call("revisions.restore", { revision: Number(arg), plan, message }));
    } else if (["diff", "validate", "apply"].includes(command)) {
      if (!arg) throw Error("Provide a bundle path");
      const result = await call("config." + command, {
        config: await readBundle(arg),
        plan,
        message,
      });
      console.log(JSON.stringify(result, null, 2));
    } else throw Error("Unknown forge command");
  } finally {
    await close();
  }
}
