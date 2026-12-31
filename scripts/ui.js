const files = {
  "/": ["index.html", "text/html"],
  "/app.js": ["app.js", "text/javascript"],
  "/style.css": ["style.css", "text/css"],
};
const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export function forgeHandler(open, origin) {
  async function session(env, work) {
    if (!["staging", "production"].includes(env)) throw Error("Instance inconnue");
    const client = await open(env);
    try {
      const current = await client.call("config.export");
      if (current.environment !== env) throw Error("Instance incorrecte");
      return await work(client.call, current);
    } finally {
      await client.close();
    }
  }

  async function api({ action, env, name, offset = 0, source, target, plan, message }) {
    if (action === "explore") {
      return session(env, async (call, { revision, config }) => ({
        revision,
        models: config.models,
        counts: await call("models.records"),
      }));
    }
    if (action === "rows") {
      return session(env, (call) => call("models.records", { name, offset, limit: 25 }));
    }
    if (action === "history") return session(env, (call) => call("revisions.list"));
    if (!["compare", "validate", "apply"].includes(action)) throw Error("Opération inconnue");
    const staging = await session("staging", (_, state) => state);
    return session("production", async (call, production) => {
      const config = staging.config;
      if (action === "compare") {
        const diff = await call("config.diff", { config });
        if (diff.revision !== production.revision) {
          throw Error("Production modifiée. Actualisez la comparaison.");
        }
        return { staging, production, changes: diff.changes };
      }
      if (source !== staging.revision || target !== production.revision) {
        throw Error("Configuration modifiée. Actualisez la comparaison.");
      }
      if (action === "validate") return call("config.validate", { config });
      if (!plan || typeof plan !== "string" || typeof message !== "string" || !message.trim()) {
        throw Error("Plan et message requis");
      }
      return call("config.apply", { config, plan, message });
    });
  }

  return async (request) => {
    const url = new URL(request.url);
    if (url.origin !== origin || request.headers.get("host") !== url.host) {
      return new Response(null, { status: 403 });
    }
    if (request.method === "GET" && Object.hasOwn(files, url.pathname)) {
      const [file, mime] = files[url.pathname];
      return new Response(await Deno.readFile(new URL("../forge/" + file, import.meta.url)), {
        headers: { ...headers, "content-type": mime + "; charset=utf-8" },
      });
    }
    if (
      url.pathname !== "/api" || request.method !== "POST" ||
      request.headers.get("origin") !== origin ||
      request.headers.get("content-type") !== "application/json" ||
      request.headers.get("sec-fetch-site") !== "same-origin"
    ) {
      return new Response(null, { status: 403 });
    }
    try {
      return Response.json(await api(await request.json()), { headers });
    } catch (error) {
      return Response.json({ error: error.message }, { status: 400, headers });
    }
  };
}

export function serveForge(open) {
  const hostname = "127.0.0.1", port = 18792;
  return Deno.serve({
    hostname: Deno.env.get("RUNHOOK_DOCKER") === "1" ? "0.0.0.0" : hostname,
    port,
  }, forgeHandler(open, "http://" + hostname + ":" + port));
}
