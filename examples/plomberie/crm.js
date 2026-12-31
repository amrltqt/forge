// Standalone MCP client. All changes go through tools/call over HTTP + SSE.
import { strict as assert } from "node:assert";
const origin = "http://127.0.0.1:" + Deno.env.get("RUNHOOK_PORT");
import { connect } from "../../scripts/client.js";
const exposed = [
  "catalog",
  "search_customers",
  "customer_quotes",
  "get_quote",
  "create_quote_with_lines",
];
const admin = await connect(origin, "/mcp/sse", Deno.env.get("RUNHOOK_ADMIN_TOKEN"));
const { call } = admin;
const business = await connect(origin, "/mcp/business/sse", Deno.env.get("RUNHOOK_MCP_TOKEN"));
const act = (name, args) => business.call("action." + name, args);
async function expose(names) {
  for (const name of names) await call("bindings.put", { name, type: "mcp", action: name });
}
const lineDefaults = {
  quantity: { type: "integer", $default: 1 },
  discountPercent: { type: "number", $default: 0 },
};
const lineModelFields = {
  quantity: { ...lineDefaults.quantity, min: 1 },
  discountPercent: { ...lineDefaults.discountPercent, type: "number?", min: 0, max: 100 },
};
try {
  if (Deno.args[0] === "http") {
    const token = Deno.env.get("RUNHOOK_HTTP_TOKEN");
    if (!token) throw Error("RUNHOOK_HTTP_TOKEN required");
    const headers = { authorization: "Bearer " + token };
    for (
      const [action, path] of [
        ["catalog", "/api/catalog"],
        ["customer_quotes", "/api/customers/:customerId/quotes"],
      ]
    ) {
      await call("bindings.put", {
        name: "http_" + action,
        type: "http",
        action,
        method: "GET",
        path,
      });
    }
    const read = async (path) => {
      const response = await fetch(origin + path, { headers, redirect: "error" });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.deepEqual(await read("/api/catalog"), await act("catalog"));
    for (const { id } of await act("search_customers", { query: "" })) {
      assert.deepEqual(
        await read("/api/customers/" + encodeURIComponent(id) + "/quotes"),
        await act("customer_quotes", { customerId: id }),
      );
    }
    console.log("HTTP and MCP results match");
  }
  if (Deno.args[0] === "bindings") await expose(exposed);
  if (["model-defaults", "constraints"].includes(Deno.args[0])) await configureLineModel();
  if (Deno.args[0] === "install") await install();
  if (["defaults", "discounts", "multiline"].includes(Deno.args[0])) await publishLines();
  if (Deno.args[0] === "mail") await configureMail();
  if (Deno.args[0] === "schedule") await configureSchedule();
  if (Deno.args[0] === "model-events") await configureHistory();
  if (Deno.args[0] === "events") await configureEvents();
  if (Deno.args[0] === "compose") await compose();
  if (["install", "verify"].includes(Deno.args[0])) await verify();
  console.log(business.hello.serverInfo, await business.tools(), await call("models.list"));
} finally {
  await Promise.all([admin.close(), business.close()]);
}

async function install() {
  assert.deepEqual(await call("services.list"), []);
  assert.deepEqual(await call("models.list"), []);
  assert.deepEqual(await call("functions.list"), []);
  assert.deepEqual(await call("actions.list"), []);
  assert.deepEqual(await call("bindings.list"), []);
  assert.deepEqual(await call("events.list"), []);
  const customer = { name: "string", email: "string", address: "string" };
  const article = {
    sku: "string",
    label: "string",
    unit: "string",
    unitPriceCents: "integer",
    vatBps: "integer",
  };
  const schemas = {
    Customer: customer,
    Article: article,
    Quote: {
      customerId: { references: "Customer", inverse: "quotes" },
      number: "string",
      title: "string",
      status: "string",
      createdAt: "string",
    },
    QuoteLine: {
      quoteId: { references: "Quote", inverse: "lines" },
      articleId: { references: "Article", inverse: "quoteLines" },
      ...lineModelFields,
      ...article,
    },
  };
  for (const [name, fields] of Object.entries(schemas)) await call("models.put", { name, fields });
  assert.equal((await call("models.get", { name: "Customer" })).inverses.quotes.model, "Quote");

  function checkPrice(cents) {
    if (cents < 0 || cents > 10000000) throw Error("Prix hors limites");
  }
  await publish(
    "create_customer",
    "Créer un client avec nom, e-mail et adresse.",
    customer,
    async function run({ db, input }) {
      const email = input.email.trim().toLowerCase();
      if (!input.name.trim() || !input.address.trim() || !email.includes("@")) {
        throw Error(
          "Coordonnées incomplètes",
        );
      }
      if ((await db.Customer.findMany({ email })).length) throw Error("Client déjà enregistré");
      return db.Customer.create({ ...input, email });
    },
  );
  await publish(
    "search_customers",
    "Rechercher par nom, e-mail ou adresse. Chaîne vide pour tous.",
    { query: "string" },
    async function run({ db, input }) {
      return (await all(db.Customer)).filter((c) =>
        [c.name, c.email, c.address].some((v) =>
          v.toLowerCase().includes(input.query.trim().toLowerCase())
        )
      );
    },
    all,
  );
  await publish(
    "create_article",
    "Créer un article ou service. Prix HT en centimes, TVA en points de base (2000 = 20 %).",
    article,
    async function run({ db, input }) {
      const sku = input.sku.trim().toUpperCase();
      checkPrice(input.unitPriceCents);
      if (
        !sku || !input.unit.trim() || !input.label.trim() || input.vatBps < 0 ||
        input.vatBps > 10000
      ) throw Error("Article incorrect");
      if ((await db.Article.findMany({ sku })).length) throw Error("Référence déjà utilisée");
      return db.Article.create({ ...input, sku });
    },
    checkPrice,
  );
  await publish(
    "catalog",
    "Lister les articles et tarifs HT en centimes.",
    {},
    function run({ db }) {
      return all(db.Article);
    },
    all,
  );
  await publish("set_price", "Modifier le prix HT en centimes pour les futures lignes.", {
    articleId: "string",
    unitPriceCents: "integer",
  }, function run({ db, input }) {
    checkPrice(input.unitPriceCents);
    return db.Article.update(input.articleId, { unitPriceCents: input.unitPriceCents });
  }, checkPrice);
  await publish("create_quote", "Ouvrir un devis brouillon pour un client.", {
    customerId: "string",
    title: "string",
  }, function run({ db, input }) {
    if (!input.title.trim()) throw Error("Objet requis");
    return db.Quote.create({
      ...input,
      number: "DEV-" + crypto.randomUUID().slice(0, 8).toUpperCase(),
      createdAt: new Date().toISOString(),
      status: "draft",
    });
  });
  await publish(
    "remove_line",
    "Supprimer une ligne d’un devis brouillon.",
    { lineId: "string" },
    async function run({ db, input }) {
      const line = await required(db.QuoteLine, input.lineId);
      await draft(db, line.quoteId);
      return db.QuoteLine.delete(line.id);
    },
    required,
    draft,
  );
  await compose();
  await configureHistory();
  await expose(exposed);
  const temporary = (await call("actions.list")).map((a) => a.name).filter((name) =>
    !["plan_intervention", "record_quote_status"].includes(name) && !exposed.includes(name)
  );
  try {
    await expose(temporary);
    await seed();
    const deliveries = await call("events.deliveries");
    assert.deepEqual(deliveries.map((d) => [d.event, d.action, d.status]).sort(), [
      ...Array(3).fill(["model.Quote.updated", "record_quote_status", "succeeded"]),
      ["quote.accepted", "plan_intervention", "succeeded"],
    ]);
    console.log("3 changements de statut enregistrés et 1 intervention à planifier");
  } finally {
    for (const name of temporary) await call("bindings.delete", { name });
  }
  await configureSchedule();
  await configureMail();
  assert.deepEqual(await business.tools(), exposed.map((name) => "action." + name).sort());
  await assert.rejects(act("add_line", {}), /Unknown tool/);
}

// Serialize self-contained functions into the source accepted by actions.put.
async function publish(name, description, parameters, run, ...helpers) {
  const code = helpers.map((f) => f.toString()).join("\n") + "\nexport " + run.toString();
  await call("actions.put", { name, description, parameters, code });
}

async function all(model, filter = {}) {
  const rows = [];
  for (;;) {
    const page = await model.findMany(filter, { limit: 500, offset: rows.length });
    rows.push(...page);
    if (page.length < 500) return rows;
  }
}
async function required(model, id) {
  const row = await model.get(id);
  if (!row) throw Error("Enregistrement inconnu");
  return row;
}
async function draft(db, id) {
  const quote = await required(db.Quote, id);
  if (quote.status !== "draft") throw Error("Devis verrouillé");
  return quote;
}
async function detail(db, id) {
  const quote = await required(db.Quote, id);
  const customer = await required(db.Customer, quote.customerId);
  const lines = (await all(db.QuoteLine, { quoteId: id })).map((line) => {
    const grossCents = line.unitPriceCents * line.quantity;
    const discountBps = Math.round((line.discountPercent ?? 0) * 100);
    const discountCents = Math.round(grossCents * discountBps / 10000);
    const netCents = grossCents - discountCents;
    const vatCents = Math.round(netCents * line.vatBps / 10000);
    return { ...line, discountCents, netCents, vatCents, totalCents: netCents + vatCents };
  });
  const netCents = lines.reduce((n, l) => n + l.netCents, 0);
  const vatCents = lines.reduce((n, l) => n + l.vatCents, 0);
  if (!Number.isSafeInteger(netCents + vatCents)) throw Error("Montant trop élevé");
  return { ...quote, customer, lines, netCents, vatCents, totalCents: netCents + vatCents };
}

async function configureLineModel() {
  const name = "QuoteLine";
  const { fields } = await call("models.get", { name });
  await call("models.put", { name, fields: { ...fields, ...lineModelFields } });
  const updated = await call("models.get", { name });
  assert.deepEqual(updated.fields.quantity, lineModelFields.quantity);
  assert.deepEqual(updated.fields.discountPercent, lineModelFields.discountPercent);
}

async function publishLines() {
  await configureLineModel();
  const lineFields = { articleId: "string", ...lineDefaults };
  await publish(
    "get_quote",
    "Lire le devis détaillé, client, lignes et totaux HT, TVA et TTC en centimes.",
    { quoteId: "string" },
    function run({ db, input }) {
      return detail(db, input.quoteId);
    },
    required,
    all,
    detail,
  );
  await publish(
    "add_line",
    "Ajouter un article à un brouillon avec une quantité entière positive. Remise HT en % (0 à 100, deux décimales). Par défaut, quantité 1 et remise 0 %.",
    { quoteId: "string", ...lineFields },
    async function run({ db, input }) {
      await draft(db, input.quoteId);
      if (input.quantity < 1 || input.quantity > 10000) throw Error("Quantité incorrecte");
      const percent = input.discountPercent;
      if (percent < 0 || percent > 100 || Math.round(percent * 100) / 100 !== percent) {
        throw Error("Remise incorrecte (0 à 100 %, deux décimales maximum)");
      }
      const { id: _id, ...snapshot } = await required(db.Article, input.articleId);
      return db.QuoteLine.create({ ...input, ...snapshot });
    },
    required,
    draft,
  );
  await publish(
    "create_quote_with_line",
    "Créer un brouillon avec son premier article et retourner le devis chiffré. Remise HT en % (0 à 100, deux décimales). Par défaut, quantité 1 et remise 0 %.",
    { customerId: "string", title: "string", ...lineFields },
    async function run({ actions, input }) {
      const { customerId, title, ...line } = input;
      const { id: quoteId } = await actions.create_quote({ customerId, title });
      await actions.add_line({ quoteId, ...line });
      return actions.get_quote({ quoteId });
    },
  );

  await publish(
    "create_quote_with_lines",
    "Créer un brouillon avec au moins une ligne et retourner le devis chiffré. Quantités entières de 1 à 10000. Remise HT en % (0 à 100, deux décimales). Par défaut, quantité 1 et remise 0 %.",
    {
      customerId: "string",
      title: "string",
      lines: [lineFields],
    },
    async function run({ actions, input }) {
      const { customerId, title, lines } = input;
      if (!lines.length) throw Error("Devis vide");
      const { id: quoteId } = await actions.create_quote({ customerId, title });
      for (const [index, line] of lines.entries()) {
        try {
          await actions.add_line({ quoteId, ...line });
        } catch (error) {
          throw Error("lines[" + index + "]: " + error.message);
        }
      }
      return actions.get_quote({ quoteId });
    },
  );
}

async function compose() {
  await publishLines();
  await publish(
    "customer_quotes",
    "Lister les devis d’un client avec leur montant TTC en centimes.",
    { customerId: "string" },
    async function run({ db, input, actions }) {
      const results = [];
      for (;;) {
        const quotes = await db.Customer.related(input.customerId, "quotes", {
          limit: 500,
          offset: results.length,
        });
        for (const quote of quotes) {
          const { totalCents } = await actions.get_quote({ quoteId: quote.id });
          results.push({ ...quote, totalCents });
        }
        if (quotes.length < 500) return results;
      }
    },
  );
  await configureEvents();
}

async function configureMail() {
  const existing = (await call("services.list")).find((s) => s.name === "mail");
  if (existing && existing.provider !== "preview") {
    throw Error("Le service mail est déjà configuré pour des envois réels");
  }
  await call("services.put", {
    name: "mail",
    type: "email",
    provider: "preview",
    from: "devis@example.org",
  });
  const { fields } = await call("models.get", { name: "QuoteReminder" });
  await call("models.put", { name: "QuoteReminder", fields: { ...fields, messageId: "string?" } });
  await publish(
    "send_quote_reminder",
    "Préparer une relance pour un devis toujours en attente.",
    {},
    async function run({ event, db, actions, services }) {
      const reminder = await db.QuoteReminder.get(event.after.id);
      if (!reminder || reminder.status !== "pending") return;
      const quote = await actions.get_quote({ quoteId: reminder.quoteId });
      if (quote.status !== "sent") {
        return db.QuoteReminder.update(reminder.id, {
          status: "cancelled",
        });
      }
      const amount = (quote.totalCents / 100).toLocaleString("fr-FR", {
        style: "currency",
        currency: "EUR",
      });
      const message = await services.mail.send({
        to: quote.customer.email,
        subject: "Votre devis " + quote.number + " — " + quote.title,
        text: "Bonjour " + quote.customer.name + ",\n\nAvez-vous pu consulter notre devis pour « " +
          quote.title + " » (" + amount +
          " TTC) ? N’hésitez pas à répondre à ce mail si vous avez des questions.\n\nBonne journée,\nL’équipe plomberie",
      });
      return db.QuoteReminder.update(reminder.id, {
        messageId: message.id,
        status: message.status === "preview" ? "preview" : "queued",
      });
    },
  );
  await call("bindings.put", {
    name: "on_reminder_created",
    type: "event",
    event: "model.QuoteReminder.created",
    action: "send_quote_reminder",
  });
}

async function configureSchedule() {
  await call("models.put", {
    name: "QuoteReminder",
    fields: { quoteId: "string", day: "string", status: "string" },
  });
  await publish(
    "prepare_quote_reminders",
    "Créer une tâche locale par devis en attente et par jour, sans envoyer de message.",
    {},
    async function run({ db, schedule }) {
      const day = new Intl.DateTimeFormat("sv-SE", { timeZone: schedule.timezone }).format(
        new Date(schedule.scheduledAt),
      );
      const existing = new Set((await all(db.QuoteReminder, { day })).map((r) => r.quoteId));
      for (const quote of await all(db.Quote, { status: "sent" })) {
        if (!existing.has(quote.id)) {
          await db.QuoteReminder.create({
            quoteId: quote.id,
            day,
            status: "pending",
          });
        }
      }
    },
    all,
  );
  const binding = await call("bindings.put", {
    name: "morning_reminders",
    type: "schedule",
    action: "prepare_quote_reminders",
    cron: "0 8 * * *",
    timezone: "Europe/Paris",
  });
  console.log("Prochaine relance", binding.nextRunAt);
}

async function configureHistory() {
  await call("models.put", {
    name: "QuoteStatusChange",
    fields: {
      quoteId: "string",
      previous: "string",
      current: "string",
      deliveryId: "string",
    },
  });
  await publish(
    "record_quote_status",
    "Historiser les changements de statut d’un devis.",
    {},
    async function run({ db, event }) {
      const { before, after } = event;
      if (before.status === after.status) return;
      return db.QuoteStatusChange.create({
        quoteId: after.id,
        previous: before.status,
        current: after.status,
        deliveryId: event.deliveryId,
      });
    },
  );
  await call("bindings.put", {
    name: "on_quote_updated",
    type: "event",
    event: "model.Quote.updated",
    action: "record_quote_status",
  });
}

async function configureEvents() {
  const parameters = { quoteId: "string", customerId: "string", totalCents: "integer" };
  await call("models.put", {
    name: "Intervention",
    fields: {
      quoteId: { references: "Quote", inverse: "interventions" },
      status: "string",
      deliveryId: "string",
    },
  });
  await call("events.put", {
    name: "quote.accepted",
    description: "Un devis vient d’être accepté.",
    parameters,
  });
  await publish(
    "plan_intervention",
    "Créer une intervention à planifier pour le devis accepté.",
    parameters,
    async function run({ db, input, event }) {
      if ((await db.Intervention.findMany({ quoteId: input.quoteId })).length) return;
      return db.Intervention.create({
        quoteId: input.quoteId,
        status: "to_schedule",
        deliveryId: event.deliveryId,
      });
    },
  );
  await call("bindings.put", {
    name: "on_quote_accepted",
    type: "event",
    event: "quote.accepted",
    action: "plan_intervention",
  });
  await publish(
    "set_quote_status",
    "Changer uniquement le statut local : draft → sent → accepted ou rejected. Aucun envoi.",
    { quoteId: "string", status: "string" },
    async function run({ db, input, actions, events }) {
      const quote = await actions.get_quote({ quoteId: input.quoteId });
      if (!quote.lines.length) throw Error("Devis vide");
      const allowed = quote.status === "draft"
        ? ["sent"]
        : quote.status === "sent"
        ? ["accepted", "rejected"]
        : [];
      if (!allowed.includes(input.status)) throw Error("Transition interdite");
      const updated = await db.Quote.update(quote.id, { status: input.status });
      if (input.status === "accepted") {
        await events.emit("quote.accepted", {
          quoteId: quote.id,
          customerId: quote.customerId,
          totalCents: quote.totalCents,
        });
      }
      return updated;
    },
  );
}

async function seed() {
  const [a, b] = await Promise.all([
    act("create_customer", {
      name: "Léa Martin",
      email: "lea@example.org",
      address: "12 rue des Démonstrations, Nantes",
    }),
    act("create_customer", {
      name: "Samir Durand",
      email: "samir@example.org",
      address: "7 allée des Exemples, Rezé",
    }),
  ]);
  const items = [];
  for (
    const [sku, label, unit, unitPriceCents] of [
      ["CE200", "Chauffe-eau 200 L", "pièce", 56000],
      ["GS", "Groupe de sécurité", "pièce", 4500],
      ["MO", "Main-d’œuvre", "heure", 6500],
      ["FL", "Flexible de raccordement", "pièce", 1200],
      ["MIT", "Mitigeur de cuisine", "pièce", 8900],
    ]
  ) items.push(await act("create_article", { sku, label, unit, unitPriceCents, vatBps: 2000 }));
  const quote = (c, title) => act("create_quote", { customerId: c.id, title });
  const add = (q, i, quantity = 1) =>
    act("add_line", { quoteId: q.id, articleId: items[i].id, quantity });
  const first = await quote(a, "Remplacement du chauffe-eau");
  const status = (status) => act("set_quote_status", { quoteId: first.id, status });
  await assert.rejects(status("sent"), /Devis vide/);
  await assert.rejects(add(first, 0, 0), /Quantité incorrecte/);
  await add(first, 0);
  await add(first, 1);
  await add(first, 2, 2);
  await assert.rejects(status("accepted"), /Transition interdite/);
  await status("sent");
  await status("accepted");
  await assert.rejects(add(first, 1), /verrouillé/);
  await act("set_price", { articleId: items[0].id, unitPriceCents: 58500 });
  const params = { customerId: a.id, title: "Remplacement des flexibles", articleId: items[3].id };
  await assert.rejects(
    act("create_quote_with_line", { ...params, quantity: 0 }),
    /Quantité incorrecte/,
  );
  assert.equal((await act("customer_quotes", { customerId: a.id })).length, 1);
  const second = await act("create_quote_with_line", { ...params, quantity: 2 });
  assert.equal(second.lines.length, 1);
  assert.equal(second.lines[0].quantity, 2);
  await add(second, 2);
  const extra = await add(second, 4);
  await act("remove_line", { lineId: extra.id });
  const create = (lines) =>
    act("create_quote_with_lines", {
      customerId: b.id,
      title: "Pose d’un mitigeur",
      lines,
    });
  const tap = { articleId: items[4].id };
  const labor = { articleId: items[2].id };
  await assert.rejects(create([]), /Devis vide/);
  await assert.rejects(create([tap, { ...labor, quantity: 1.5 }]), /lines\[1\]\.quantity/);
  await assert.rejects(create([tap, { ...labor, quantity: 0 }]), /lines\[1\].*Quantité incorrecte/);
  for (const discountPercent of [-1, 100.01, 1.234]) {
    await assert.rejects(
      create([tap, { ...labor, discountPercent }]),
      /lines\[1\].*Remise incorrecte/,
    );
  }
  assert.deepEqual(await act("customer_quotes", { customerId: b.id }), []);
  const third = await create([{ ...tap, discountPercent: 12.5 }, labor]);
  assert.equal(third.lines.length, 2);
  assert(third.lines.every((line) => line.quantity === 1));
  assert.equal(third.lines.find((line) => line.sku === "MO").discountPercent, 0);
  assert.equal(third.lines.find((line) => line.sku === "MIT").discountPercent, 12.5);
  assert.equal(third.lines.find((l) => l.sku === "MIT").discountCents, 1113);
  assert.equal(third.lines.find((l) => l.sku === "MO").discountCents, 0);
  assert.equal(third.totalCents, 17144);
  await act("set_quote_status", { quoteId: third.id, status: "sent" });
}
async function verify() {
  const customers = await act("search_customers", { query: "" });
  const catalog = await act("catalog");
  assert.equal(customers.length, 2);
  assert.equal(catalog.length, 5);
  assert.equal(catalog.find((i) => i.sku === "CE200").unitPriceCents, 58500);
  const totals = [];
  let discounted = false;
  for (const customer of customers) {
    const quotes = await act("customer_quotes", { customerId: customer.id });
    for (const quote of quotes) {
      const full = await act("get_quote", { quoteId: quote.id });
      assert.equal(full.customer.id, customer.id);
      assert.equal(full.totalCents, quote.totalCents);
      if (quote.status === "accepted") {
        assert.equal(full.lines.find((l) => l.sku === "CE200").unitPriceCents, 56000);
      }
      if (quote.status === "sent") {
        discounted = full.lines.some((l) => l.sku === "MIT" && l.discountPercent === 12.5);
      }
      totals.push([
        customer.name,
        full.status,
        full.lines.length,
        full.netCents,
        full.vatCents,
        full.totalCents,
      ]);
      console.log(quote.number, quote.title, totals.at(-1));
    }
  }
  assert.deepEqual(totals.sort(), [
    ["Léa Martin", "accepted", 3, 73500, 14700, 88200],
    ["Léa Martin", "draft", 2, 8900, 1780, 10680],
    discounted
      ? ["Samir Durand", "sent", 2, 14287, 2857, 17144]
      : ["Samir Durand", "sent", 2, 15400, 3080, 18480],
  ]);
  console.log("OK — 2 clients, 5 articles, 3 devis, 7 lignes");
}
