import "./database.ts";
import { assertEquals } from "@std/assert";

type Rpc = (method: string, params?: object) => Promise<any>;
type Session = {
  rpc: Rpc;
  call: (name: string, args: unknown) => Promise<any>;
  changes: () => number;
};
async function connect(business: boolean, test: (session: Session) => Promise<void>) {
  Deno.env.set("RUNHOOK_ADMIN_TOKEN", "test");
  Deno.env.set("RUNHOOK_MCP_TOKEN", "business");
  Deno.env.set("RUNHOOK_HTTP_TOKEN", "http-test");
  const { handleRequest } = await import("../src/main.ts");
  const headers = { authorization: business ? "Bearer business" : "Bearer test" };
  const controller = new AbortController();
  const url = business ? "http://local/mcp/business/sse" : "http://local/mcp/sse";
  const wrong = { authorization: business ? "Bearer test" : "Bearer business" };
  assertEquals((await handleRequest(new Request(url, { headers: wrong }))).status, 401);
  assertEquals((await handleRequest(new Request(url))).status, 401);
  const stream = await handleRequest(new Request(url, { headers, signal: controller.signal }));
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  async function read() {
    const { value } = await reader.read();
    return value!.split("data: ")[1].trim();
  }
  try {
    const endpoint = await read();
    const crossed = endpoint.replace(
      business ? "/business/messages" : "/mcp/messages",
      business ? "/messages" : "/mcp/business/messages",
    );
    assertEquals(
      (await handleRequest(new Request(crossed, { method: "POST", headers: wrong }))).status,
      404,
    );
    let id = 0;
    let changes = 0;
    async function rpc(method: string, params = {}) {
      const response = await handleRequest(
        new Request(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", method, id: ++id, params }),
        }),
      );
      assertEquals(response.status, 202);
      for (;;) {
        const msg = JSON.parse(await read());
        if (msg.method === "notifications/tools/list_changed") {
          changes++;
          continue;
        }
        assertEquals(msg.id, id);
        return msg.result;
      }
    }
    const call = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
    assertEquals((await rpc("initialize")).capabilities.tools.listChanged, true);
    await test({ rpc, call, changes: () => changes });
  } finally {
    controller.abort();
    while (!(await reader.read()).done) { /* drain queued notifications */ }
  }
}

function withSession(
  test: (session: Session & { admin: Session; business: Session }) => Promise<void>,
) {
  return connect(false, (admin) =>
    connect(true, (business) =>
      test({
        admin,
        business,
        rpc: business.rpc,
        changes: business.changes,
        async call(name, args) {
          if (name.startsWith("action.")) return business.call(name, args);
          if (name !== "publish") return admin.call(name, args);
          const saved = await admin.call("actions.put", args);
          if (saved.isError) return saved;
          const action = (args as { name: string }).name;
          return admin.call("bindings.put", { name: action, type: "mcp", action });
        },
      })));
}

Deno.test("Private composition, MCP aliases and live revocation", () =>
  withSession(async ({ admin, business }) => {
    const tools = async (session: Session) =>
      (await session.rpc("tools/list")).tools.map((t: { name: string }) => t.name);
    const put = (name: string, code: string) =>
      admin.call("actions.put", { name, code, description: name, parameters: {} });
    await put("secret", "export function run(){return 42}");
    await put("wrapper", "export function run(ctx){return ctx.actions.secret({})}");
    assertEquals(await tools(business), []);
    assertEquals(business.changes(), 0);
    assertEquals((await tools(admin)).includes("bindings.put"), true);
    assertEquals((await tools(admin)).includes("action.secret"), false);
    for (
      const name of [
        "action.secret",
        "actions.get",
        "bindings.list",
        "models.list",
        "functions.list",
      ]
    ) {
      assertEquals((await business.call(name, { name: "secret" })).isError, true);
    }
    const binding = { type: "mcp", name: "answer", action: "wrapper", description: "Ask" };
    for (
      const invalid of [{ action: "missing" }, { type: "http" }, { enabled: "false" }, {
        name: "actions.get",
      }]
    ) {
      assertEquals((await admin.call("bindings.put", { ...binding, ...invalid })).isError, true);
    }
    const key = { name: "answer" };
    await admin.call("bindings.put", binding);
    assertEquals(JSON.parse((await admin.call("bindings.get", key)).content[0].text), {
      ...binding,
      enabled: true,
    });
    assertEquals(await tools(business), ["action.answer"]);
    assertEquals((await business.call("action.answer", {})).content[0].text, "42");
    assertEquals((await business.call("action.wrapper", {})).isError, true);
    await admin.call("bindings.put", { ...binding, enabled: false });
    assertEquals((await business.call("action.answer", {})).isError, true);
    assertEquals(await tools(business), []);
    await admin.call("bindings.put", binding);
    await admin.call("bindings.delete", key);
    assertEquals((await business.call("action.answer", {})).isError, true);
    assertEquals(business.changes(), 4);
    assertEquals(admin.changes(), 0);
    await admin.call("bindings.put", binding);
    await admin.call("actions.delete", { name: "wrapper" });
    await put("wrapper", "export function run(){return 0}");
    assertEquals(await tools(business), []);
    assertEquals(JSON.parse((await admin.call("bindings.list", {})).content[0].text), []);
  }));

Deno.test("MCP action lifecycle over SSE", () =>
  withSession(async ({ rpc, call, changes }) => {
    const { handleRequest } = await import("../src/main.ts");
    const find = async () =>
      (await rpc("tools/list")).tools.find((t: { name: string }) => t.name === "action.total");
    const spec = {
      name: "total",
      description: "Compute line total",
      parameters: { qty: "integer", price: "integer" },
      code: 'export function run({input}) {return {status:"draft", cents:input.qty*input.price}}',
    };
    await call("publish", spec);
    assertEquals((await find()).inputSchema.properties.qty.type, "integer");
    assertEquals(JSON.parse((await call("actions.get", { name: "total" })).content[0].text), spec);
    assertEquals(
      (await handleRequest(new Request("http://local/webhook/total", { method: "POST" }))).status,
      404,
    );
    for (const args of [{ qty: 1 }, { qty: 1.5, price: 50 }, { qty: 1, price: 50, extra: true }]) {
      assertEquals((await call("action.total", args)).isError, true);
    }
    const invoke = async () =>
      JSON.parse((await call("action.total", { qty: 3, price: 50 })).content[0].text);
    assertEquals(await invoke(), { status: "draft", cents: 150 });
    await call("actions.put", {
      ...spec,
      code:
        'export async function run(){try {await fetch("http://127.0.0.1:8787")} catch(e){return e.name}}',
    });
    assertEquals(await invoke(), "NotCapable");
    await call("actions.delete", { name: "total" });
    assertEquals(await find(), undefined);
    assertEquals(changes(), 3);
    assertEquals((await call("action.total", {})).isError, true);
  }));

Deno.test("MCP schemas and transactional ctx.db", () =>
  withSession(async ({ admin: { rpc }, call }) => {
    async function ok(name: string, args: unknown) {
      const result = await call(name, args);
      assertEquals(!!result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    const tools = (await rpc("tools/list")).tools.map((t: { name: string }) => t.name);
    for (const name of ["models.list", "models.get", "models.put"]) {
      assertEquals(tools.includes(name), true);
    }
    const fields = { name: "string", active: "boolean", visits: "integer", rating: "number?" };
    const schema = { name: "Customer", fields };
    for (const invalid of [{ id: "string" }, { name: "sql" }, { constructor: "string" }, {}]) {
      assertEquals((await call("models.put", { name: "Customer", fields: invalid })).isError, true);
    }
    assertEquals(await ok("models.put", schema), schema);
    assertEquals(
      (await ok("models.list", {})).find((m: { name: string }) => m.name === "Customer"),
      schema,
    );
    async function install(body: string) {
      await ok("publish", {
        name: "crm",
        description: "Manage customers",
        parameters: {},
        code: "export async function run(ctx) {const customers=ctx.db.Customer; " + body + "}",
      });
    }
    await install(`
    const [alice,bob]=await Promise.all([
      customers.create({name:"Alice",active:true,visits:2,rating:3.5}),
      customers.create({name:"Bob",active:false,visits:0})
    ]);
    return [alice,bob,await customers.findMany({active:true,rating:3.5}),
      await customers.findMany({}, {offset:1,limit:1})];
  `);
    const [alice, bob, active, page] = await ok("action.crm", {});
    assertEquals(typeof alice.id, "string");
    assertEquals(active, [alice]);
    assertEquals(page, [bob]);
    assertEquals(await ok("models.records", {}), [{ name: "Customer", total: 2 }]);
    assertEquals(await ok("models.records", { name: "Customer", offset: 1, limit: 1 }), {
      rows: [bob],
      total: 2,
    });
    assertEquals((await call("models.records", { name: "Customer", limit: 501 })).isError, true);
    for (
      const incompatible of [{ name: "string" }, { ...fields, name: "integer" }, {
        ...fields,
        email: "string",
      }]
    ) {
      assertEquals(
        (await call("models.put", { name: "Customer", fields: incompatible })).isError,
        true,
      );
    }
    assertEquals(await ok("models.get", { name: "Customer" }), schema);
    await ok("models.put", { name: "Customer", fields: { ...fields, email: "string?" } });
    await install(`
    await customers.delete("${bob.id}");
    await customers.update("${alice.id}",{visits:2.5});
  `);
    const failure = await call("action.crm", {});
    assertEquals(failure.isError, true);
    assertEquals(failure.content[0].text, "Expected integer for visits");
    await install(`
    const errors=[];
    for(const invalid of [
      ()=>customers.create({name:"X"}),
      ()=>customers.update("${alice.id}",{id:"fake"}),
      ()=>customers.findMany({unknown:1}),
      ()=>ctx.db.actions.findMany(),
      ()=>customers.findMany({}, {limit:501})
    ]){
      try{await invalid()}catch(e){errors.push(e.message)}
    }
    const before=await customers.get("${bob.id}");
    const updated=await customers.update("${alice.id}",{email:"a@example.org"});
    return [errors.length,before,updated,await customers.delete(before.id),await customers.get(before.id)];
  `);
    assertEquals(await ok("action.crm", {}), [
      5,
      bob,
      { ...alice, email: "a@example.org" },
      true,
      null,
    ]);
  }));

Deno.test("MCP references, inverse pagination and protected deletes", () =>
  withSession(async ({ call }) => {
    async function ok(name: string, args: unknown) {
      const result = await call(name, args);
      assertEquals(!!result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    const client = { name: "Client", fields: { name: "string" } };
    const customerId = { references: "Client", inverse: "quotes" };
    const quote = { name: "Quote", fields: { customerId, amount: "integer" } };
    const invalid = async (schema: unknown) =>
      assertEquals((await call("models.put", schema)).isError, true);
    await invalid(quote);
    await ok("models.put", client);
    await invalid({ name: "Quote", fields: { customerId: { ...customerId, inverse: "name" } } });
    await invalid({ name: "Quote", fields: { customerId, duplicate: customerId } });
    assertEquals(await ok("models.put", quote), quote);
    assertEquals(await ok("models.put", quote), quote);
    await invalid({ name: "Other", fields: { customerId } });
    await invalid({ ...client, fields: { name: "string", quotes: "string" } });
    await invalid({
      ...quote,
      fields: { ...quote.fields, customerId: { ...customerId, optional: true } },
    });
    assertEquals(await ok("models.get", { name: "Client" }), {
      ...client,
      inverses: { quotes: { model: "Quote", field: "customerId" } },
    });
    async function action(body: string) {
      await ok("publish", {
        name: "quotes",
        parameters: {},
        description: "Quotes",
        code: "export async function run({db}) {const {Client,Quote}=db;" + body + "}",
      });
      return ok("action.quotes", {});
    }
    const [a, b, q, r, page, errors] = await action(`
     const a=await Client.create({name:"Ada"});
     const b=await Client.create({name:"Bob"});
     const q=await Quote.create({customerId:a.id,amount:10});
     const r=await Quote.create({customerId:a.id,amount:20});
     const errors=[];
     for(const op of [
       ()=>Quote.create({amount:30}),
       ()=>Quote.create({customerId:q.id,amount:30}),
       ()=>Quote.update(q.id,{customerId:null}),
       ()=>Quote.update(q.id,{customerId:"missing"}),
       ()=>Client.delete(a.id),
       ()=>Client.related(a.id,"unknown")
     ]){try{await op()}catch(e){errors.push(e.message)}}
     return [a,b,q,r,await Client.related(a.id,"quotes",{limit:1,offset:1}),errors];
   `);
    assertEquals(page, [r]);
    assertEquals(errors.length, 6);
    assertEquals(errors[4], "Cannot delete Client: referenced by Quote.customerId");
    const result = await action(`
     const a="${a.id}", b="${b.id}";
     const before=await Client.related(a,"quotes");
     await Quote.update("${q.id}",{customerId:b});
     const remaining=await Client.related(a,"quotes");
     await Quote.delete("${r.id}");
     return [before,remaining,await Client.related(b,"quotes"),await Quote.findMany({customerId:b}),await Client.delete(a)];
   `);
    const moved = { ...q, customerId: b.id };
    assertEquals(result, [[q, r], [r], [moved], [moved], true]);
    await ok("models.put", {
      ...quote,
      fields: {
        ...quote.fields,
        reviewerId: { references: "Client", inverse: "reviews", optional: true },
      },
    });
    assertEquals(
      await action(`
     const id="${b.id}",q="${q.id}";
     await Quote.update(q,{reviewerId:id});
     const linked=await Client.related(id,"reviews");
     await Quote.update(q,{reviewerId:null});
     return [linked.length,await Client.related(id,"reviews")];
   `),
      [1, []],
    );
  }));

Deno.test("ctx.actions composes validated calls in one transaction", () =>
  withSession(async ({ call }) => {
    async function ok(name: string, args = {}) {
      const result = await call(name, args);
      assertEquals(!!result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    const put = (name: string, code: string, parameters = {}) =>
      ok("publish", { name, description: name, code, parameters });
    await ok("models.put", { name: "Entry", fields: { n: "integer" } });
    await put(
      "insert_entry",
      "export default ({db,input,name}) => db.Entry.create(input).then(row=>({row,name}))",
      { n: "integer" },
    );
    await put(
      "pair",
      `export async function run({actions,db}) {
      const [a,b] = await Promise.all([actions.insert_entry({n:1}),actions("insert_entry",{n:2})]);
      return [a.name, (await db.Entry.get(b.row.id)).n];
    }`,
    );
    await put("entries", "export function run({db}) {return db.Entry.findMany()}");
    for (
      const [expr, message] of [
        ["actions.insert_entry({n:1.5})", "Expected integer"],
        ["actions.insert_entry({n:1,x:true})", "Unexpected parameters"],
        ["actions.missing()", "Unknown action"],
        ["actions.loop()", "Action cycle"],
      ]
    ) {
      await put("loop", "export function run({actions}) {return actions.batch()}");
      await put(
        "batch",
        `export async function run({actions}) {await actions.pair(); return ${expr}}`,
      );
      const result = await call("action.batch", {});
      assertEquals(result.isError, true);
      assertEquals(result.content[0].text.includes(message), true, result.content[0].text);
      assertEquals(await ok("action.entries"), []);
    }
    assertEquals(await ok("action.pair"), ["insert_entry", 2]);
    assertEquals((await ok("action.entries")).length, 2);
  }));

Deno.test("structured action contracts over MCP and ctx.actions", () =>
  withSession(async ({ call, rpc }) => {
    const spec = {
      name: "basket",
      description: "Test nested inputs",
      parameters: { order: { lines: [{ quantity: "integer", tags: ["string"] }] } },
      code: "export function run({input}) {return input}",
    };
    await call("publish", spec);
    for (
      const lines of [
        [],
        ["string", "number"],
        [{ quantity: "int" }],
        { "bad key": "number" },
        null,
      ]
    ) {
      assertEquals((await call("publish", { ...spec, parameters: { lines } })).isError, true);
    }
    assertEquals(
      JSON.parse((await call("actions.get", { name: spec.name })).content[0].text),
      spec,
    );
    const tool = (await rpc("tools/list")).tools.find((t: { name: string }) =>
      t.name === "action.basket"
    );
    assertEquals(tool.inputSchema.properties.order.properties.lines, {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["quantity", "tags"],
        properties: {
          quantity: { type: "integer" },
          tags: { type: "array", items: { type: "string" } },
        },
      },
    });
    const row = { quantity: 2, tags: ["a", "b"] };
    const args = { order: { lines: [row, { quantity: 1, tags: [] }] } };
    assertEquals(JSON.parse((await call("action.basket", args)).content[0].text), args);
    for (
      const bad of [null, {}, { ...row, price: 0 }, { ...row, tags: [false] }, {
        ...row,
        quantity: 1.2,
      }]
    ) {
      const result = await call("action.basket", { order: { lines: [row, bad] } });
      assertEquals(result.isError, true);
      assertEquals(result.content[0].text.includes("input.order.lines[1]"), true);
    }
    await call("publish", {
      ...spec,
      name: "bad_basket",
      parameters: {},
      code: 'export function run({actions}) {return actions.basket({order:{lines:"bad"}})}',
    });
    const result = await call("action.bad_basket", {});
    assertEquals(result.isError, true);
    assertEquals(result.content[0].text.includes("Expected array for input.order.lines"), true);
  }));

Deno.test("optional action fields remain absent and validate when present", () =>
  withSession(async ({ call, rpc }) => {
    const spec = {
      name: "discounts",
      description: "Optional inputs",
      parameters: {
        "notes?": ["string"],
        "address?": { city: "string" },
        lines: [{ qty: "integer", discount: "number?" }],
      },
      code: "export function run({input}) {return input}",
    };
    await call("publish", spec);
    for (
      const parameters of [{ x: "integer??" }, { x: "integer", "x?": "string" }, { x: ["number?"] }]
    ) {
      assertEquals((await call("publish", { ...spec, parameters })).isError, true);
    }
    const tool = (await rpc("tools/list")).tools.find((t: { name: string }) =>
      t.name === "action.discounts"
    );
    assertEquals(tool.inputSchema.required, ["lines"]);
    assertEquals(tool.inputSchema.properties.notes.type, "array");
    assertEquals(tool.inputSchema.properties.lines.items.required, ["qty"]);
    assertEquals(tool.inputSchema.properties.lines.items.properties.discount, { type: "number" });
    const input = { lines: [{ qty: 1 }, { qty: 2, discount: 0 }, { qty: 1, discount: 12.5 }] };
    for (const args of [input, { ...input, notes: [], address: { city: "Paris" } }]) {
      assertEquals(JSON.parse((await call("action.discounts", args)).content[0].text), args);
    }
    for (
      const args of [
        { ...input, address: {} },
        { ...input, "notes?": [] },
        { lines: [{ discount: 10 }] },
        { lines: [{ qty: 1, discount: null }] },
        { lines: [{ qty: 1, discount: "10" }] },
      ]
    ) {
      assertEquals((await call("action.discounts", args)).isError, true);
    }
  }));

Deno.test("scalar defaults apply to omitted fields via MCP and ctx.actions", () =>
  withSession(async ({ call, rpc }) => {
    const spec = {
      name: "defaults",
      description: "Apply defaults",
      parameters: {
        confirmed: { type: "boolean", $default: false },
        label: { type: "string", $default: "" },
        lines: [{
          sku: "string",
          quantity: { type: "integer", $default: 1 },
          discountPercent: { type: "number", $default: 0 },
        }],
      },
      code: "export function run({input}) {return input}",
    };
    await call("publish", spec);
    for (
      const invalid of [
        { type: "number", $default: null },
        { type: "integer", $default: 1.5 },
        { type: "string", $default: false },
        { type: "unknown", $default: 1 },
        { type: "number", $default: 1, extra: true },
      ]
    ) {
      assertEquals(
        (await call("publish", { ...spec, parameters: { lines: [{ qty: invalid }] } })).isError,
        true,
      );
    }
    assertEquals(
      JSON.parse((await call("actions.get", { name: spec.name })).content[0].text),
      spec,
    );
    const tool = (await rpc("tools/list")).tools.find((t: { name: string }) =>
      t.name === "action.defaults"
    );
    assertEquals(tool.inputSchema.required, ["lines"]);
    const item = tool.inputSchema.properties.lines.items;
    assertEquals(item.required, ["sku"]);
    assertEquals(item.properties.quantity, { type: "integer", default: 1 });
    assertEquals(item.properties.discountPercent, { type: "number", default: 0 });
    const explicit = { sku: "b", quantity: 0, discountPercent: 12.5 };
    const args = { lines: [{ sku: "a" }, explicit] };
    const expected = {
      confirmed: false,
      label: "",
      lines: [{ sku: "a", quantity: 1, discountPercent: 0 }, explicit],
    };
    assertEquals(JSON.parse((await call("action.defaults", args)).content[0].text), expected);
    for (const quantity of [null, "1", 1.5]) {
      assertEquals(
        (await call("action.defaults", { lines: [{ sku: "a", quantity }] })).isError,
        true,
      );
    }
    await call("publish", {
      ...spec,
      name: "wrapped_defaults",
      parameters: {},
      code: `export async function run({actions}) {
        const args=${JSON.stringify(args)};
        const result=await actions.defaults(args);
        return {args,result};
      }`,
    });
    assertEquals(JSON.parse((await call("action.wrapped_defaults", {})).content[0].text), {
      args,
      result: expected,
    });
  }));

Deno.test("models.put defaults are persisted only on ctx.db.create", () =>
  withSession(async ({ call }) => {
    async function ok(name: string, args = {}) {
      const result = await call(name, args);
      assertEquals(!!result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    const name = "DefaultLine";
    const original = { quantity: "integer", discountPercent: "number?" };
    await ok("models.put", { name, fields: original });
    const run = async (body: string) => {
      await ok("publish", {
        name: "direct_line",
        description: "Direct write",
        parameters: {},
        code: "export async function run({db}) {const lines=db.DefaultLine; " + body + "}",
      });
      return ok("action.direct_line");
    };
    const old = await run("return lines.create({quantity:3})");
    const fields = {
      quantity: { type: "integer", $default: 1 },
      discountPercent: { type: "number?", $default: 0 },
      approved: { type: "boolean?", $default: false },
      note: { type: "string?", $default: "" },
    };
    await ok("models.put", { name, fields });
    assertEquals((await ok("models.get", { name })).fields, fields);
    assertEquals(
      (await ok("models.list")).find((m: { name: string }) => m.name === name).fields,
      fields,
    );
    for (
      const quantity of [
        { type: "integer", $default: 1.5 },
        { type: "integer", $default: null },
        { type: "integer", $default: "1" },
        { type: "integer", $default: 1, extra: true },
        { type: "number", $default: 1 },
        { type: "integer?", $default: 1 },
      ]
    ) {
      assertEquals(
        (await call("models.put", { name, fields: { ...fields, quantity } })).isError,
        true,
      );
    }
    const created = await run("return lines.create({})");
    assertEquals(created, {
      id: created.id,
      quantity: 1,
      discountPercent: 0,
      approved: false,
      note: "",
    });
    const explicit = await run(
      "return lines.create({quantity:2,discountPercent:null,approved:true})",
    );
    assertEquals(explicit, {
      id: explicit.id,
      quantity: 2,
      discountPercent: null,
      approved: true,
      note: "",
    });
    await ok("models.put", {
      name,
      fields: { ...fields, quantity: { type: "integer", $default: 5 } },
    });
    assertEquals((await run("return lines.create({})")).quantity, 5);
    assertEquals(await run("return lines.findMany({quantity:1,discountPercent:0})"), [created]);
    assertEquals(await run(`return lines.get("${old.id}")`), old);
    assertEquals(await run(`return lines.update("${old.id}",{quantity:4})`), {
      id: old.id,
      quantity: 4,
    });
    assertEquals(await run(`return lines.update("${created.id}",{discountPercent:10})`), {
      ...created,
      discountPercent: 10,
    });
    await ok("publish", {
      name: "direct_line",
      description: "bad input",
      parameters: {},
      code: "export function run({db}) {return db.DefaultLine.create({quantity:null})}",
    });
    assertEquals((await call("action.direct_line", {})).isError, true);
  }));

Deno.test("numeric model bounds cover defaults, stored rows and direct writes", () =>
  withSession(async ({ call }) => {
    async function ok(tool: string, args = {}) {
      const result = await call(tool, args);
      assertEquals(!!result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    }
    const name = "BoundedLine";
    const fields = {
      quantity: { type: "integer", min: 1, $default: 1 },
      discountPercent: { type: "number?", min: 0, max: 100 },
    };
    for (
      const quantity of [
        { type: "string", min: 1 },
        { type: "integer", min: 0.1 },
        { type: "number", min: 2, max: 1 },
        { type: "integer", min: 1, $default: 0 },
        { type: "number", max: 100, $default: 101 },
        { type: "number", max: "100" },
        { type: "integer", min: 1, unknown: 1 },
      ]
    ) {
      assertEquals((await call("models.put", { name, fields: { quantity } })).isError, true);
    }
    await ok("models.put", { name, fields: { quantity: "integer", discountPercent: "number?" } });
    const run = async (body: string) => {
      await ok("publish", {
        name: "bounds",
        description: "direct writes",
        parameters: {},
        code: "export async function run({db}) {const lines=db.BoundedLine; " + body + "}",
      });
      return ok("action.bounds");
    };
    const old = await run("return lines.create({quantity:1,discountPercent:100})");
    await ok("models.put", { name, fields });
    const result = await run(`
      const line=await lines.create({discountPercent:0});
      const errors=[];
      for (const data of [{quantity:0},{quantity:-1},{discountPercent:-0.01},{discountPercent:100.01}]) {
        for(const write of [()=>lines.create(data),()=>lines.update(line.id,data)]){
          try {await write()} catch(e){errors.push(e.message)}
        }
      }
      const saved=await lines.get(line.id);
      const full=await lines.update(line.id,{discountPercent:100});
      const partial=await lines.update(line.id,{discountPercent:12.5});
      return {errors,saved,full,partial,count:(await lines.findMany()).length,empty:await lines.findMany({quantity:0})};
    `);
    assertEquals(result.errors.length, 8);
    assertEquals(result.saved.quantity, 1);
    assertEquals(result.saved.discountPercent, 0);
    assertEquals(result.full.discountPercent, 100);
    assertEquals(result.partial.discountPercent, 12.5);
    assertEquals(result.count, 2);
    assertEquals(result.empty, []);
    const conflict = await call("models.put", {
      name,
      fields: { ...fields, discountPercent: { type: "number?", max: 99 } },
    });
    assertEquals(conflict.isError, true);
    assertEquals(conflict.content[0].text.includes(old.id), true, conflict.content[0].text);
    assertEquals((await ok("models.get", { name })).fields, fields);
  }));

Deno.test("Admin publishes HTTP routes independently of business tools", () =>
  withSession(async ({ admin, business }) => {
    const { handleRequest } = await import("../src/main.ts");
    const request = async (method: string, path: string, body?: string, token = "http-test") => {
      const response = await handleRequest(
        new Request("http://local" + path, {
          method,
          headers: { authorization: "Bearer " + token },
          body,
        }),
      );
      return { status: response.status, data: await response.json() };
    };
    const action = "http_quote";
    const path = "/customers/:customerId/quotes";
    const url = "/customers/A%20B/quotes";
    const binding = { type: "http", name: "quote_route", action, path, method: "POST" };
    const put = (changes = {}) => admin.call("bindings.put", { ...binding, ...changes });
    const save = (code: string) =>
      admin.call("actions.put", {
        name: action,
        description: "test",
        parameters: {
          customerId: "string",
          count: { type: "integer", $default: 1 },
          active: "boolean?",
          "lines?": [{ qty: "integer" }],
        },
        code,
      });
    await save("export function run({input}){return input}");
    assertEquals((await request("POST", url)).status, 404);
    assertEquals((await business.call("bindings.put", binding)).isError, true);
    assertEquals(JSON.parse((await put()).content[0].text), { ...binding, enabled: true });
    assertEquals((await business.call("action.quote_route", {})).isError, true);
    await business.rpc("tools/list");
    assertEquals(business.changes(), 0);
    for (const token of ["test", "business", ""]) {
      assertEquals((await request("POST", url, undefined, token)).status, 401);
    }
    assertEquals(await request("POST", url + "?active=false", '{"lines":[{"qty":2}]}'), {
      status: 200,
      data: { customerId: "A B", count: 1, active: false, lines: [{ qty: 2 }] },
    });
    for (
      const body of ["{", "null", "[]", '{"customerId":"override"}', '{"lines":[{"qty":"2"}]}']
    ) {
      assertEquals((await request("POST", url, body)).status, 400);
    }
    assertEquals((await request("GET", url)).status, 404);
    await put({ name: "read_route", method: "GET" });
    assertEquals(await request("GET", url + "?count=3"), {
      status: 200,
      data: { customerId: "A B", count: 3 },
    });
    for (
      const query of ["count=3.1", "count=1&count=2", "active=1", "unknown=1", "customerId=evil"]
    ) {
      assertEquals((await request("GET", url + "?" + query)).status, 400);
    }
    for (
      const invalid of [
        { method: "TRACE" },
        { action: "missing" },
        { name: "duplicate" },
        { name: "overlap", path: "/customers/abc/quotes" },
        ...[
          "/functions",
          "/mcp/sse",
          "/webhook/foo",
          "/a/../b",
          "/a/:missing",
          "/a/:lines",
          "/a/:count/:count",
          "/a?x",
          "relative",
        ].map((path) => ({ path })),
      ]
    ) {
      assertEquals((await put(invalid)).isError, true);
    }
    await put({ enabled: false });
    assertEquals((await request("POST", url)).status, 404);
    await put({ method: "PATCH", path: "/quotes/:customerId" });
    assertEquals((await request("POST", url)).status, 404);
    await save('export function run(){throw new Error("private")}');
    assertEquals(await request("PATCH", "/quotes/a"), {
      status: 500,
      data: { error: "Action failed" },
    });
    await admin.call("bindings.delete", { name: binding.name });
    assertEquals((await request("PATCH", "/quotes/a")).status, 404);
    await admin.call("actions.delete", { name: action });
    assertEquals((await request("GET", url)).status, 404);
  }));

Deno.test("Explicit events commit, fan out privately, roll back and retry independently", () =>
  withSession(async ({ call, business }) => {
    const ok = async (tool: string, args: object = {}) => {
      const result = await call(tool, args);
      assertEquals(result.isError ?? false, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const fails = async (tool: string, args: object) =>
      assertEquals((await call(tool, args)).isError, true);
    const event = "quote.accepted";
    const parameters = { quoteId: "string", amount: { type: "integer", $default: 100 } };
    const handler = { quoteId: "string", amount: "integer" };
    await ok("events.put", { name: event, parameters });
    await fails("events.put", { name: "bad..event", parameters });
    assertEquals((await ok("events.get", { name: event })).parameters, parameters);
    assertEquals(
      (await ok("events.list")).filter((e: { automatic?: boolean }) => !e.automatic).length,
      1,
    );
    assertEquals((await business.call("events.list", {})).isError, true);
    await ok("models.put", {
      name: "Receipt",
      fields: { delivery: "string", amount: "integer", attempt: "integer" },
    });
    const save = (name: string, code: string, parameters: object = {}, publish = false) =>
      ok(publish ? "publish" : "actions.put", {
        name,
        parameters,
        description: name,
        code: "export async function run(ctx){" + code + "}",
      });
    await save("emit_quote", `return await ctx.events.emit("quote.accepted",{quoteId:"Q"})`);
    await save(
      "accept_test",
      `const id=await ctx.actions.emit_quote(); if(ctx.input.fail)throw Error("rollback");return id`,
      { fail: "boolean?" },
      true,
    );
    await save("read_receipts", "return await ctx.db.Receipt.findMany()", {}, true);
    const write =
      "await ctx.db.Receipt.create({delivery:ctx.event.deliveryId,amount:ctx.input.amount,attempt:ctx.event.attempt});";
    await save("record_quote", write, handler);
    await save("buggy_quote", write + 'throw Error("oops")', handler);
    const binding = { type: "event", event, action: "record_quote", name: "record_receipt" };
    for (
      const change of [{ event: "missing" }, { action: "emit_quote" }, { action: "absent" }, {
        path: "/x",
      }]
    ) await fails("bindings.put", { ...binding, ...change });
    await ok("bindings.put", binding);
    await ok("bindings.put", { ...binding, name: "broken_receipt", action: "buggy_quote" });
    await ok("bindings.put", { ...binding, name: "paused_receipt", enabled: false });
    await fails("events.delete", { name: event });
    await fails("events.put", { name: event, parameters: {} });
    await fails("actions.put", {
      name: "record_quote",
      parameters: {},
      code: "noop",
      description: "",
    });
    await fails("action.record_receipt", {});
    await fails("action.accept_test", { fail: true });
    assertEquals(await ok("events.deliveries"), []);
    await save("invalid_emit", 'await ctx.events.emit("quote.accepted",{})', {}, true);
    await fails("action.invalid_emit", {});
    assertEquals(await ok("events.deliveries"), []);
    const eventId = await ok("action.accept_test");
    async function delivered(id = eventId) {
      for (let i = 0; i < 20; i++) {
        const rows = await ok("events.deliveries", { eventId: id });
        if (rows.every((r: { status: string }) => r.status !== "pending")) return rows;
      }
      throw Error("Delivery timeout");
    }
    const rows = await delivered();
    assertEquals(rows.length, 2);
    const bad = rows.find((r: { status: string }) => r.status === "failed");
    assertEquals(bad.error, "oops");
    const receipts = await ok("action.read_receipts");
    assertEquals(receipts.length, 1);
    assertEquals(receipts[0].amount, 100);
    await save("buggy_quote", write, handler);
    await ok("events.retry", { id: bad.id });
    assertEquals((await delivered()).map((r: { status: string }) => r.status), [
      "succeeded",
      "succeeded",
    ]);
    const after = await ok("action.read_receipts");
    assertEquals(after.length, 2);
    assertEquals(after.find((r: { delivery: string }) => r.delivery === bad.id).attempt, 2);
    await fails("events.retry", { id: bad.id });
    await save("buggy_quote", 'await ctx.events.emit("quote.accepted",ctx.input)', handler);
    await delivered(await ok("action.accept_test"));
    assertEquals(
      (await ok("events.deliveries", { status: "failed" }))[0].error.includes("cycle"),
      true,
    );
    for (const name of ["record_receipt", "broken_receipt", "paused_receipt"]) {
      await ok("bindings.delete", { name });
    }
    await ok("events.delete", { name: event });
    await fails("action.accept_test", {});
  }));

Deno.test("Automatic model events capture each committed snapshot and preserve it on retry", () =>
  withSession(async ({ call }) => {
    const ok = async (tool: string, args: object = {}) => {
      const result = await call(tool, args);
      assertEquals(result.isError ?? false, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const fails = async (tool: string, args: object) =>
      assertEquals((await call(tool, args)).isError, true);
    const save = (name: string, code: string, publish = false) =>
      ok(publish ? "publish" : "actions.put", {
        name,
        parameters: {},
        description: name,
        code: "export async function run(ctx){" + code + "}",
      });
    await ok("models.put", {
      name: "Ticket",
      fields: { title: "string", state: { type: "string", $default: "new" }, note: "string?" },
    });
    await ok("models.put", { name: "History", fields: { snapshot: "string" } });
    const capture =
      "const {model,operation,before,after}=ctx.event;await ctx.db.History.create({snapshot:JSON.stringify({model,operation,before,after})});";
    await save(
      "audit_ticket",
      'if(ctx.event.operation==="updated"&&ctx.event.attempt===1)throw Error("retry");' + capture,
    );
    await save(
      "history",
      "return (await ctx.db.History.findMany()).map(r=>JSON.parse(r.snapshot))",
      true,
    );
    const binding = { type: "event", action: "audit_ticket", name: "audit" };
    await fails("bindings.put", { ...binding, event: "model.Absent.created" });
    for (const op of ["created", "updated", "deleted"]) {
      const event = "model.Ticket." + op;
      assertEquals((await ok("events.get", { name: event })).automatic, true);
      await fails("events.put", { name: event, parameters: {} });
      await fails("events.delete", { name: event });
      await ok("bindings.put", { ...binding, name: "audit_" + op, event });
    }
    await save("fake_event", 'await ctx.events.emit("model.Ticket.created",{})', true);
    await fails("action.fake_event", {});
    const write = `const db=ctx.db.Ticket;
 const r=await db.create({title:"test"});
 await db.update(r.id,{state:"new"});
 await db.update(r.id,{state:"done",note:null});
 await db.delete(r.id);
 await db.delete(r.id);`;
    await save("change_ticket", write + 'throw Error("rollback")', true);
    await fails("action.change_ticket", {});
    assertEquals(await ok("action.history"), []);
    await save("change_ticket", write + "return r.id", true);
    const id = await ok("action.change_ticket");
    async function deliveries() {
      for (let i = 0; i < 12; i++) {
        const rows = (await ok("events.deliveries")).filter((r: { event: string }) =>
          r.event.startsWith("model.Ticket.")
        );
        if (rows.every((r: { status: string }) => r.status !== "pending")) return rows;
      }
      throw Error("Delivery timeout");
    }
    const rows = await deliveries();
    assertEquals(rows.length, 3);
    const failed = rows.find((r: { status: string }) => r.status === "failed");
    assertEquals(failed.event, "model.Ticket.updated");
    await ok("events.retry", { id: failed.id });
    await deliveries();
    const initial = { id, title: "test", state: "new" };
    const done = { ...initial, state: "done", note: null };
    assertEquals(await ok("action.history"), [
      { model: "Ticket", operation: "created", before: null, after: initial },
      { model: "Ticket", operation: "deleted", before: done, after: null },
      { model: "Ticket", operation: "updated", before: initial, after: done },
    ]);
  }));

Deno.test("Schedule bindings validate input and persist recurring, deduplicated deliveries", () =>
  withSession(async ({ call, business }) => {
    const { tickSchedules, nextRun } = await import("../src/schedules.ts");
    const ok = async (tool: string, args: object = {}) => {
      const result = await call(tool, args);
      assertEquals(result.isError ?? false, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const fails = async (tool: string, args: object) =>
      assertEquals((await call(tool, args)).isError, true);
    const name = "morning";
    const action = "follow_up";
    const spec = {
      name,
      type: "schedule",
      action,
      cron: "0 8 * * *",
      timezone: "Europe/Paris",
      input: { status: "sent" },
    };
    assertEquals(
      nextRun(spec.cron, spec.timezone, new Date("2026-03-28T07:00Z")),
      "2026-03-29T06:00:00.000Z",
    );
    assertEquals(
      nextRun(spec.cron, spec.timezone, new Date("2026-10-24T06:00Z")),
      "2026-10-25T07:00:00.000Z",
    );
    await ok("models.put", {
      name: "ScheduledTask",
      fields: { at: "string", status: "string", limit: "integer" },
    });
    const handler = {
      name: action,
      parameters: { status: "string", limit: { type: "integer", $default: 5 } },
      description: "reminders",
      code: `export async function run(ctx){
   await ctx.db.ScheduledTask.create({...ctx.input,at:ctx.schedule.scheduledAt});
 }`,
    };
    await ok("actions.put", handler);
    await ok("publish", {
      name: "read_tasks",
      parameters: {},
      description: "test",
      code: "export function run(ctx){return ctx.db.ScheduledTask.findMany()}",
    });
    for (
      const change of [
        { cron: "60 8 * * *" },
        { cron: "* * * * * *" },
        { cron: "0 0 31 2 *" },
        { timezone: "Invalid/Zone" },
        { input: {} },
        { input: { status: true } },
        { path: "/x" },
        { event: "x" },
        { action: "absent" },
      ]
    ) {
      await fails("bindings.put", { ...spec, ...change });
    }
    assertEquals((await business.call("bindings.put", spec)).isError, true);
    const saved = await ok("bindings.put", spec);
    assertEquals(await ok("bindings.get", { name }), saved);
    await fails("action.morning", {});
    await fails("actions.put", { ...handler, parameters: {} });
    const first = new Date(saved.nextRunAt);
    assertEquals(await tickSchedules(new Date(+first - 1)), 0);
    assertEquals(await Promise.all([tickSchedules(first), tickSchedules(first)]), [1, 0]);
    assertEquals((await ok("action.read_tasks"))[0].limit, 5);
    const next = await ok("bindings.get", { name });
    assertEquals(next.nextRunAt, nextRun(spec.cron, spec.timezone, first));
    const later = new Date(+first + 5 * 86400000);
    assertEquals(await tickSchedules(later), 1);
    assertEquals(await tickSchedules(later), 0);
    const tasks = await ok("action.read_tasks");
    assertEquals(tasks.map((r: { at: string }) => r.at), [saved.nextRunAt, next.nextRunAt]);
    assertEquals(tasks[1].status, "sent");
    assertEquals((await ok("events.deliveries", { binding: name })).length, 2);
    assertEquals((await ok("bindings.put", { ...spec, enabled: false })).nextRunAt, null);
    assertEquals(await tickSchedules(later), 0);
    const active = await ok("bindings.put", { ...spec, cron: "*/5 * * * *", timezone: undefined });
    assertEquals(active.timezone, "UTC");
    await ok("bindings.delete", { name });
    assertEquals(await tickSchedules(later), 0);
    await ok("bindings.put", spec);
    await ok("actions.delete", { name: action });
    await fails("bindings.get", { name });
  }));

Deno.test("Email services isolate secrets, defer sends until commit and retry with the same id", () =>
  withSession(async ({ call, business }) => {
    const secret = "test-key-" + crypto.randomUUID();
    const variable = "RUNHOOK_SECRET_RESEND_TEST_MAIL";
    const previous = Deno.env.get(variable);
    Deno.env.set(variable, secret);
    const original = globalThis.fetch;
    const requests: Request[] = [];
    globalThis.fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(new Response(secret, { status: requests.length === 1 ? 503 : 200 }));
    };
    try {
      const ok = async (tool: string, args: object = {}) => {
        const result = await call(tool, args);
        assertEquals(JSON.stringify(result).includes(secret), false);
        assertEquals(result.isError ?? false, false, result.content[0].text);
        return JSON.parse(result.content[0].text);
      };
      const fails = async (tool: string, args: object) => {
        const result = await call(tool, args);
        assertEquals(JSON.stringify(result).includes(secret), false);
        assertEquals(result.isError, true);
      };
      const config = {
        type: "email",
        provider: "resend",
        secret: "TEST_MAIL",
        name: "mail",
        from: "quotes@example.org",
      };
      for (
        const name of [
          "secrets.list",
          "services.list",
          "services.put",
          "services.messages",
          "services.retry",
        ]
      ) {
        assertEquals((await business.call(name, config)).isError, true);
      }
      assertEquals((await ok("secrets.list")).includes("TEST_MAIL"), true);
      for (
        const args of [
          { secret: "RUNHOOK_ADMIN_TOKEN" },
          { secret: "missing-key" },
          { url: "https://other.invalid" },
          { apiKey: secret },
          { provider: "preview" },
          { from: "a@b.c\r\ncc:a@b.c" },
        ]
      ) await fails("services.put", { ...config, ...args });
      await ok("services.put", config);
      await ok("services.list");
      assertEquals((await ok("services.get", { name: "mail" })).secret, "TEST_MAIL");
      const input = { to: "client@example.org", subject: "Devis", text: "Bonjour" };
      const save = (body: string) =>
        ok("publish", {
          name: "send_test",
          description: "test",
          parameters: {},
          code: "export async function run(ctx){" + body + "}",
        });
      const send = "await ctx.services.mail.send(" + JSON.stringify(input) + ")";
      await save(send + ';throw Error("rollback")');
      await fails("action.send_test", {});
      assertEquals(await ok("services.messages"), []);
      assertEquals(requests.length, 0);
      await save("return ctx.services.mail.send({..." + JSON.stringify(input) + ",headers:{}})");
      await fails("action.send_test", {});
      await save('return Deno.env.get("RUNHOOK_SECRET_RESEND_TEST_MAIL")');
      await fails("action.send_test", {});
      await save("return " + send);
      const { id, status } = await ok("action.send_test");
      assertEquals(status, "pending");
      async function delivered() {
        for (let i = 0; i < 20; i++) {
          const [row] = await ok("services.messages", { name: "mail" });
          if (row.status !== "pending") return row;
        }
        throw Error("mail timeout");
      }
      const failed = await delivered();
      assertEquals(failed.error, "Resend HTTP 503");
      assertEquals(failed.text, null);
      assertEquals(requests.length, 1);
      assertEquals(requests[0].url, "https://api.resend.com/emails");
      assertEquals(requests[0].redirect, "error");
      assertEquals(requests[0].headers.get("Authorization") === "Bearer " + secret, true);
      assertEquals(await requests[0].json(), { ...input, from: config.from, to: [input.to] });
      await ok("services.retry", { id });
      const accepted = await delivered();
      assertEquals(accepted.status, "accepted");
      assertEquals(accepted.attempts, 2);
      assertEquals(requests.map((r) => r.headers.get("Idempotency-Key")), [id, id]);
      await fails("services.retry", { id });
      await ok("services.put", { ...config, enabled: false });
      await fails("action.send_test", {});
      await ok("services.put", {
        name: "mail",
        type: "email",
        provider: "preview",
        from: config.from,
      });
      assertEquals((await ok("action.send_test")).status, "preview");
      assertEquals((await ok("services.messages"))[0].text, input.text);
      assertEquals(requests.length, 2);
      await ok("services.delete", { name: "mail" });
      await fails("action.send_test", {});
    } finally {
      globalThis.fetch = original;
      if (previous === undefined) Deno.env.delete(variable);
      else Deno.env.set(variable, previous);
    }
  }));

Deno.test("MCP configuration plans isolate data, migrate once, archive models and restore revisions", () =>
  withSession(async ({ call, business }) => {
    const ok = async (tool: string, args: object = {}) => {
      const result = await call(tool, args);
      assertEquals(result.isError ?? false, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    const fails = async (tool: string, args: object) =>
      assertEquals((await call(tool, args)).isError, true);
    assertEquals((await business.call("config.export", {})).isError, true);
    const previous = await ok("config.export");
    const empty = {
      version: 1,
      models: [],
      actions: [],
      bindings: [],
      services: [],
      events: [],
      migrations: [],
    };
    const config = {
      ...empty,
      models: [{ name: "Contact", fields: { label: "string" } }],
      actions: [
        {
          name: "create_contact",
          parameters: { label: "string" },
          description: "write",
          code: "export const run=ctx=>ctx.db.Contact.create(ctx.input)",
        },
        {
          name: "read_contacts",
          parameters: {},
          description: "read",
          code: "export const run=ctx=>ctx.db.Contact.findMany()",
        },
      ],
      bindings: ["create_contact", "read_contacts"].map((action) => ({
        name: action,
        action,
        type: "mcp",
        enabled: true,
      })),
    };
    const preview = await ok("config.validate", { config });
    assertEquals(await ok("config.export"), previous);
    await fails("config.apply", { config, plan: "bad" });
    await fails("config.validate", {
      config: { ...config, bindings: [{ name: "bad", type: "mcp", action: "missing" }] },
    });
    await fails("config.validate", {
      config: { ...config, actions: [{ ...config.actions[0], code: "export function run(,," }] },
    });
    assertEquals(await ok("config.export"), previous);
    const change = await ok("config.apply", { config, plan: preview.plan });
    assertEquals((await ok("config.export")).config, config);
    const first = await ok("action.create_contact", { label: "Private customer" });
    assertEquals(JSON.stringify(await ok("config.export")).includes("Private customer"), false);
    const next = { ...config, models: [{ name: "Contact", fields: { fullName: "string" } }] };
    await fails("config.validate", { config: next });
    const migrated = {
      ...next,
      migrations: [{
        name: "001_rename",
        model: "Contact",
        code: "export function run({record}){return {fullName:record.label}}",
      }],
    };
    const draft = await ok("config.validate", { config: migrated });
    assertEquals(draft.migrations[0].records, 1);
    assertEquals(await ok("action.read_contacts"), [first]);
    await ok("action.create_contact", { label: "Customer 2" });
    await fails("config.apply", { config: migrated, plan: draft.plan });
    assertEquals((await ok("action.read_contacts"))[0], first);
    const plan = await ok("config.validate", { config: migrated });
    const applied = await ok("config.apply", { config: migrated, plan: plan.plan });
    const rows = await ok("action.read_contacts");
    assertEquals(rows[0], { id: first.id, fullName: first.label });
    assertEquals((await ok("config.validate", { config: migrated })).migrations, []);
    await fails("revisions.restore", { revision: change.revision });
    const archived = await ok("config.validate", { config: empty });
    await ok("config.apply", { config: empty, plan: archived.plan });
    assertEquals(await ok("models.list"), []);
    const restore = await ok("revisions.restore", { revision: applied.revision });
    const restored = await ok("revisions.restore", {
      revision: applied.revision,
      plan: restore.plan,
    });
    assertEquals(restored.revision > applied.revision, true);
    assertEquals(await ok("action.read_contacts"), rows);
    assertEquals((await ok("revisions.get", { revision: change.revision })).config, config);
    await ok("actions.delete", { name: "create_contact" });
    assertEquals((await ok("revisions.list"))[0].revision, restored.revision + 1);
  }));

Deno.test("ctx.sql reads uncommitted writes in composed actions with bound values and protected tables", () =>
  withSession(async ({ call }) => {
    const ok = async (tool: string, args: object = {}) => {
      const response = await call(tool, args);
      assertEquals(!!response.isError, false, response.content[0].text);
      return JSON.parse(response.content[0].text);
    };
    await ok("models.put", { name: "SqlClient", fields: { label: "string", enabled: "boolean" } });
    await ok("models.put", {
      name: "SqlOrder",
      fields: {
        clientId: { references: "SqlClient", inverse: "orders" },
        amount: "integer",
        memo: "string?",
      },
    });
    const parameters = { label: "string" };
    await ok("actions.put", {
      name: "sql_summary",
      description: "Aggregate",
      parameters,
      code: `
    export async function run({sql,input}){
      return await sql\`
        WITH totals AS (
          SELECT clientId, SUM(amount) AS cents, COUNT(*) AS n
          FROM SqlOrder GROUP BY clientId
        )
        SELECT c.label, t.n, t.cents FROM SqlClient c
        JOIN totals t ON t.clientId=c.id
        WHERE c.label=\${input.label} AND c.enabled=\${true} AND t.n>=\${2}
      \`
    }`,
    });
    await ok("publish", {
      name: "sql_report",
      description: "Report",
      parameters,
      code: `
     export async function run({db,actions,input,sql}){
       const client=await db.SqlClient.create({...input,enabled:true});
       for(const amount of [100,250])await db.SqlOrder.create({clientId:client.id,amount});
       const rows=await actions.sql_summary(input);
       const rejected=[];
       for(const f of [
         ()=>sql\`DELETE FROM SqlOrder\`,
         ()=>sql\`WITH x AS (SELECT 1) UPDATE SqlOrder SET amount=0 RETURNING amount\`,
         ()=>sql\`SELECT 1; DELETE FROM SqlOrder\`,
         ()=>sql\`SELECT * FROM main.actions\`,
         ()=>sql\`SELECT COUNT(*) FROM revisions\`,
         ()=>sql\`SELECT (SELECT config FROM services LIMIT 1)\`,
         ()=>sql\`SELECT name FROM sqlite_schema\`,
         ()=>sql\`SELECT * FROM pragma_table_info('bindings')\`,
         ()=>sql\`SELECT changes()\`,
         ()=>sql\`SELECT \${{bad:true}}\`,
         ()=>sql("SELECT 1")
       ]){try{await f();rejected.push(false)}catch{rejected.push(true)}}
       await db.SqlClient.update(client.id,{enabled:false});
       const [count]=await sql\`SELECT COUNT(*) AS n FROM SqlOrder WHERE memo IS \${null}\`;
       return {rows,rejected,count};
     }`,
    });
    const label = "L'eau' OR 1=1 --";
    assertEquals(await ok("action.sql_report", { label }), {
      rows: [{ label, cents: 350, n: 2 }],
      rejected: Array(11).fill(true),
      count: { n: 2 },
    });
    await ok("publish", {
      name: "sql_abort",
      description: "Rollback",
      parameters: {},
      code: `
      export async function run({db,sql}){
        await db.SqlClient.create({label:"rollback",enabled:true});
        return sql\`SELECT code FROM actions\`;
      }`,
    });
    assertEquals((await call("action.sql_abort", {})).isError, true);
    const clients = await ok("models.records", { name: "SqlClient" });
    assertEquals(clients.total, 1);
    assertEquals(clients.rows[0].enabled, false);
  }));
