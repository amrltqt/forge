import { strict as assert } from "node:assert";
import postgres from "postgres";
import { connect as provision } from "../src/database.ts";
import { forge } from "../src/main.ts";
import { connect } from "./client.js";

const url = Deno.env.get("TEST_DATABASE_URL");
if (!url) throw Error("Set TEST_DATABASE_URL to a disposable PostgreSQL database");

async function database(test) {
  const schema = "test_" + crypto.randomUUID().replaceAll("-", "");
  const root = postgres(url, { onnotice() {} });
  await root`create database ${root(schema)}`;
  const target = new URL(url);
  target.pathname = "/" + schema;
  const [{ oid }] = await root`select oid from pg_database where datname=${schema}`;
  async function start(run) {
    const [sql, runtime] = await provision(target.href);
    try {
      const handle = await forge(sql, "admin", "user", runtime);
      const server = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, handle);
      const origin = "http://127.0.0.1:" + server.addr.port;
      const clients = [];
      const open = async (admin = false) => {
        const client = await connect(
          origin,
          admin ? "/sse/admin/mcp" : "/sse/mcp",
          admin ? "admin" : "user",
        );
        clients.push(client);
        return client;
      };
      try {
        await run(await open(true), await open(), open, sql, origin);
      } finally {
        await Promise.all(clients.map((c) => c.close()));
        await server.shutdown();
      }
    } finally {
      await runtime.end();
      await sql.end();
    }
  }
  try {
    await test(start);
  } finally {
    await root`drop database ${root(schema)}`;
    for (const kind of ["admin", "runtime"]) {
      await root`drop role if exists ${root("forge_" + kind + "_" + oid)}`;
    }
    await root.end();
  }
}

Deno.test("Health checks the registry and returns no diagnostics", () =>
  database((start) =>
    start(async (_admin, _user, _open, sql, origin) => {
      async function check(status) {
        const response = await fetch(origin + "/health");
        assert.equal(response.status, status);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(await response.text(), "");
      }
      await check(200);
      await sql`alter table forge._changes rename to unavailable`;
      await check(503);
      await sql`alter table forge.unavailable rename to _changes`;
      await check(200);
    })
  ));

Deno.test("Connection settings require a Bearer token and only expose that role's paths", () =>
  database((start) =>
    start(async (_admin, _user, _open, _sql, origin) => {
      const page = await fetch(origin);
      const html = await page.text();
      assert.equal(page.status, 200);
      assert.match(html, /type="password"/);
      assert.doesNotMatch(html, /\/mcp|ADMIN_TOKEN|BUSINESS_TOKEN|DATABASE_URL/);
      assert.equal(page.headers.get("cache-control"), "no-store");
      assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/);
      async function settings(authorization) {
        const response = await fetch(origin, { method: "POST", headers: { authorization } });
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("set-cookie"), null);
        return response;
      }
      for (const header of ["", "Bearer invalid", "Basic user"]) {
        const response = await settings(header);
        assert.equal(response.status, 401);
        assert.equal(await response.text(), "");
      }
      assert.deepEqual(await (await settings("Bearer user")).json(), {
        name: "forge_business",
        path: "/mcp",
        sse: "/sse/mcp",
      });
      assert.deepEqual(await (await settings("Bearer admin")).json(), {
        name: "forge_admin",
        path: "/admin/mcp",
        sse: "/sse/admin/mcp",
      });
    })
  ));

const permanent = ["actions.list", "actions.run"];
const action = (name, parameters, code, exposed = true) => ({
  op: "action.put",
  name,
  description: name,
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(parameters).map(([k, type]) => [k, { type: type.replace("?", "") }]),
    ),
    required: Object.keys(parameters).filter((k) => !parameters[k].endsWith("?")),
    additionalProperties: false,
  },
  code,
  exposed,
});
const quotes = {
  id: "001_devis",
  parent: null,
  operations: [
    {
      op: "sql.migrate",
      sql:
        'create table "Quote"(id text primary key default gen_random_uuid()::text,"totalCents" integer not null)',
    },
    action(
      "create_quote",
      { totalCents: "integer" },
      `export async function run({ input, db }) {
    if (input.totalCents <= 0) throw Error("Montant invalide");
    return (await db.query('insert into "Quote"("totalCents") values ($1) returning *',[input.totalCents]))[0];
  }`,
    ),
  ],
};
const payments = {
  id: "002_acomptes",
  parent: quotes.id,
  operations: [
    {
      op: "sql.migrate",
      sql: 'create table "Payment"(quote text references "Quote", amount integer not null)',
    },
    action(
      "get_balance",
      { quoteId: "string" },
      `export async function run({input,db}) {
    const [quote]=await db.query('select * from "Quote" where id=$1',[input.quoteId]);
    const payments=await db.query('select * from "Payment" where quote=$1',[input.quoteId]);
    return payments.reduce((sum, p) => sum - p.amount, quote.totalCents);
  }`,
    ),
    action(
      "register_payment",
      { quoteId: "string", amount: "integer" },
      `export async function run({input,db,actions}) {
    const balance = await actions.get_balance({quoteId: input.quoteId});
    if (input.amount <= 0 || input.amount > balance) throw Error("Montant invalide");
    await db.query('insert into "Payment" values ($1,$2)',[input.quoteId,input.amount]);
    return balance - input.amount;
  }`,
    ),
  ],
};

async function pay(user, id) {
  const payment = (amount) => user.call("register_payment", { quoteId: id, amount });
  assert.equal(await payment(20000), 30000);
  assert.equal(await payment(10000), 20000);
  await assert.rejects(payment(20100), /Montant invalide/);
  assert.equal(await user.call("get_balance", { quoteId: id }), 20000);
}
Deno.test("MCP creates quotes, installs payments live, restarts and replays without data", async () => {
  let id, history, app;
  await database(async (start) => {
    await start(async (admin, user, _open, sql) => {
      assert.deepEqual((await admin.tools()).sort(), [
        "app.describe",
        "changes.list",
        "changes.push",
      ]);
      assert.deepEqual(await user.tools(), permanent);
      await admin.call("changes.push", quotes);
      ({ id } = await user.call("create_quote", { totalCents: 50000 }));
      await admin.call("changes.push", payments);
      assert.deepEqual((await user.tools()).sort(), [
        ...permanent,
        "create_quote",
        "get_balance",
        "register_payment",
      ]);
      assert.equal(user.changes(), 2);
      await pay(user, id);
      assert.equal((await sql`select * from "Payment"`).length, 2);
      app = await admin.call("app.describe");
      history = await admin.call("changes.list");
      assert.deepEqual(history, [quotes, payments]);
      assert.deepEqual(await admin.call("changes.list", { after: quotes.id }), [payments]);
    });
    await start(async (admin, user, open) => {
      assert.deepEqual(await admin.call("app.describe"), app);
      assert.equal(await user.call("get_balance", { quoteId: id }), 20000);
      const other = await open();
      const results = await Promise.allSettled(
        [user, other].map((c) => c.call("register_payment", { quoteId: id, amount: 15000 })),
      );
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal(await user.call("get_balance", { quoteId: id }), 5000);
    });
  });
  await database((start) =>
    start(async (admin, user, _open, sql) => {
      for (const change of history) await admin.call("changes.push", change);
      assert.deepEqual(await admin.call("app.describe"), app);
      assert.equal((await sql`select * from "Quote"`).length, 0);
      assert.equal((await sql`select * from "Payment"`).length, 0);
      await pay(user, (await user.call("create_quote", { totalCents: 50000 })).id);
    })
  );
});

Deno.test("Changes are atomic, idempotent and reject a stale parent", () =>
  database(async (start) => {
    await start(async (admin, user, open, sql) => {
      const push = (change) => admin.call("changes.push", change);
      const broken = action("broken", {}, "export function run(,,");
      await assert.rejects(
        push({ ...quotes, operations: [...quotes.operations, broken] }),
        /operations\[2\]/,
      );
      assert.equal((await sql`select to_regclass('"Quote"') as name`)[0].name, null);
      assert.deepEqual(await admin.call("changes.list"), []);
      assert.deepEqual(await user.tools(), permanent);
      assert.equal(user.changes(), 0);
      assert.deepEqual(await push(quotes), { id: quotes.id });
      assert.deepEqual(await push(quotes), { id: quotes.id });
      await assert.rejects(push({ ...quotes, operations: [broken] }), /already used/);
      const quote = await user.call("create_quote", { totalCents: 100 });
      const add = (sql) => ({
        id: "extend",
        parent: quotes.id,
        operations: [{ op: "sql.migrate", sql }],
      });
      await assert.rejects(
        push(add('alter table "Quote" add column note text; commit')),
        /operations/,
      );
      await assert.rejects(
        push(add('alter table "Quote" add column note text not null')),
        /operations/,
      );
      const extend = add('alter table "Quote" add column note text');
      await push(extend);
      assert.equal((await user.call("create_quote", { totalCents: 200 })).note, null);
      assert.equal((await sql`select * from "Quote" where id=${quote.id}`)[0].totalCents, 100);
      const other = await open(true);
      const results = await Promise.allSettled(
        [admin, other].map((c, i) =>
          c.call("changes.push", { ...payments, id: "attempt" + i, parent: "extend" })
        ),
      );
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      assert.match(results.find((r) => r.status === "rejected").reason.message, /Stale parent/);
      assert.equal((await admin.call("changes.list")).length, 3);
    });
    await start(async (admin) => {
      await admin.call("changes.push", quotes);
      assert.equal((await admin.call("changes.list")).length, 3);
    });
  }));

Deno.test("MCP access, private composition, isolation, rollback and revocation", () =>
  database((start) =>
    start(async (admin, user, _open, sql, origin) => {
      for (
        const [path, token] of [["/sse/admin/mcp", "user"], ["/sse/mcp", "admin"], [
          "/sse/admin/mcp",
          "",
        ]]
      ) {
        const response = await fetch(origin + path, {
          headers: { authorization: "Bearer " + token },
        });
        await response.body?.cancel();
        assert.equal(response.status, 401);
      }
      assert.equal(admin.hello.serverInfo.name, "forge-admin");
      assert.equal(user.hello.serverInfo.name, "forge-business");
      await assert.rejects(forge(sql, "same", "same"), /distinct/);
      await assert.rejects(user.call("changes.push", quotes), /Unknown tool/);
      const hidden = { ...quotes.operations[1], exposed: false };
      const wrapped = action(
        "wrapped",
        { mode: "string" },
        `export async function run({actions,input}){
    await actions.create_quote({totalCents:123});
    if(input.mode==="timeout") await new Promise(()=>{});
    if(input.mode==="error") throw Error("cancelled");
    if(input.mode==="env") return Deno.env.get("TEST_DATABASE_URL");
    return "done";
  }`,
      );
      await admin.call("changes.push", {
        ...quotes,
        operations: [quotes.operations[0], hidden, wrapped],
      });
      assert.deepEqual(await user.tools(), [...permanent, "wrapped"]);
      assert.deepEqual((await user.call("actions.list")).map((a) => a.name), ["wrapped"]);
      await assert.rejects(
        user.call("actions.run", { name: "create_quote", input: { totalCents: 1 } }),
        /Unknown tool/,
      );
      await assert.rejects(
        user.call("actions.run", { name: "changes.push", input: quotes }),
        /Unknown tool/,
      );
      await assert.rejects(admin.call("actions.run", { name: "wrapped" }), /Unknown admin tool/);
      assert.deepEqual(await admin.call("app.describe", { name: "wrapped" }), wrapped);
      await assert.rejects(user.call("create_quote", { totalCents: 1 }), /Unknown tool/);
      await assert.rejects(user.call("wrapped", { mode: 1 }), /must be string/);
      await assert.rejects(user.call("wrapped", { mode: "error" }), /cancelled/);
      await assert.rejects(user.call("wrapped", { mode: "env" }), /env access/);
      await assert.rejects(user.call("wrapped", { mode: "timeout" }), /timeout/);
      assert.equal((await sql`select * from "Quote"`).length, 0);
      assert.equal(await user.call("wrapped", { mode: "ok" }), "done");
      assert.equal((await sql`select * from "Quote"`).length, 1);
      const { exposed: _exposed, ...revoke } = wrapped;
      await admin.call("changes.push", { id: "private", parent: quotes.id, operations: [revoke] });
      assert.deepEqual(await user.tools(), permanent);
      assert.deepEqual(await user.call("actions.list"), []);
      await assert.rejects(
        user.call("actions.run", { name: "wrapped", input: { mode: "ok" } }),
        /Unknown tool/,
      );
      await assert.rejects(user.call("wrapped", { mode: "ok" }), /Unknown tool/);
    })
  ));

Deno.test("Codex HTTP clients can install and call a tool with separate credentials", () =>
  database((start) =>
    start(async (_admin, _user, _open, _sql, origin) => {
      const request = (business, method, params = {}, token = business ? "user" : "admin") =>
        fetch(
          origin + (business ? "/mcp" : "/admin/mcp"),
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + token,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: method.startsWith("notifications/") ? undefined : 1,
              method,
              params,
            }),
          },
        );
      assert.equal((await request(false, "tools/list", {}, "user")).status, 401);
      assert.equal((await request(true, "tools/list", {}, "admin")).status, 401);
      const init = await (await request(false, "initialize")).json();
      assert.equal(init.result.protocolVersion, "2025-06-18");
      assert.equal((await request(false, "notifications/initialized")).status, 202);
      const call = async (business, name, args) => {
        const response = await request(business, "tools/call", { name, arguments: args });
        const { result } = await response.json();
        assert.ok(!result.isError, result.content[0].text);
        return JSON.parse(result.content[0].text);
      };
      const initial = await (await request(true, "tools/list")).json();
      assert.deepEqual(initial.result.tools.map((t) => t.name), permanent);
      assert.deepEqual(await call(true, "actions.list", {}), []);
      assert.deepEqual(await call(false, "changes.push", quotes), { id: quotes.id });
      const live = await call(true, "actions.list", {});
      assert.equal(live[0].name, "create_quote");
      assert.deepEqual(live[0].inputSchema.required, ["totalCents"]);
      assert.equal(
        (await call(true, "actions.run", { name: "create_quote", input: { totalCents: 2500 } }))
          .totalCents,
        2500,
      );
      const { result } = await (await request(true, "tools/list")).json();
      assert.deepEqual(result.tools.map((t) => t.name), [...permanent, "create_quote"]);
      assert.equal((await call(true, "create_quote", { totalCents: 50000 })).totalCents, 50000);
    })
  ));

Deno.test("Frozen MCP clients use SQL functions and nested inputs, with restricted data access", () =>
  database((start) =>
    start(async (admin, user) => {
      const [list, run] = await user.tools();
      const invoke = (name, input = {}) => user.call(run, { name, input });
      const { head, guide } = await admin.call("app.describe");
      assert.match(guide.db, /db.query/);
      const operations = [
        {
          op: "sql.migrate",
          sql: `
        create table notes(body text not null,price numeric(12,2));
        create function find_notes(term text) returns setof notes language sql as $$
          select * from notes where strpos(lower(body),lower(term))>0
        $$;`,
        },
        {
          ...action(
            "add_notes",
            {},
            `export async function run({db,input}){
        for(const row of input.rows) await db.query("insert into notes values ($1,$2)",[row.body,row.price]);
        return await db.query("select * from notes");
      }`,
          ),
          inputSchema: {
            type: "object",
            required: ["rows"],
            properties: {
              rows: {
                type: "array",
                items: {
                  type: "object",
                  required: ["body", "price"],
                  properties: { body: { type: "string" }, price: { type: "string" } },
                },
              },
            },
          },
        },
        action(
          "search_notes",
          { term: "string" },
          'export const run=({db,input})=>db.query("select * from find_notes($1)",[input.term])',
        ),
        ...[
          "select * from forge._changes",
          "select 1; delete from notes",
          "commit",
          "drop table notes",
          "select pg_read_file('postgresql.conf')",
        ].map((sql, i) =>
          action(
            "forbidden" + i,
            {},
            "export const run=({db})=>db.query(" + JSON.stringify(sql) + ")",
          )
        ),
      ];
      await admin.call("changes.push", { id: "notes", parent: head, operations });
      assert.equal((await user.call(list)).length, operations.length - 1);
      await assert.rejects(invoke("add_notes", { rows: [{}] }), /Invalid input/);
      const rows = [{ body: "L'évier à 50%_net", price: "4.20" }];
      assert.deepEqual(await invoke("add_notes", { rows }), rows);
      for (let i = 0; i < 5; i++) {
        await assert.rejects(invoke("forbidden" + i), /SQL error|Expected one/);
      }
      assert.deepEqual(await invoke("search_notes", { term: "' OR true --" }), []);
      assert.deepEqual(await invoke("search_notes", { term: "50%_NET" }), rows);
    })
  ));
