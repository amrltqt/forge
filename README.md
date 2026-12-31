# Forge

Forge is a self-hosted platform for building business applications through MCP.
It brings together a visual workspace, staging and production environments,
and the Runhook runtime.
An AI agent can define models, write TypeScript actions using `ctx.db`, and bind
them to MCP tools, HTTP routes, events or schedules. The runtime also supports
standalone webhooks.

## Start Forge

From the root of the `amrltqt/forge` repository, run

```sh
docker compose up -d
```

Open [Forge](http://127.0.0.1:18792/) once `docker compose ps` shows both
services healthy. Compose builds the local image and starts the UI, two API
servers and PostgreSQL 17 with separate databases and logins. Only the three
loopback HTTP ports are published. Use a trusted local machine.

Connect an admin MCP client to `http://127.0.0.1:18790/mcp/sse` with the
Bearer token `RUNHOOK_ADMIN_TOKEN` from `target/forge/staging.env`.
Production uses port 18791 and its own `production.env`. Keep both files private.
Use `docker compose down` to stop. **Do not add `-v`** unless intentionally
destroying both databases and their credentials.

**Upgrading from SQLite?** Stop the previous servers and back up the files first.
Forge imports `target/forge/{staging,production}.db` once per database.
[Migration and backup instructions](docs/forge.md#conversion-des-anciennes-bases).

## How an application evolves

1. **Develop** on staging through the admin MCP. Each configuration change
   creates a revision. Try the actions with staging data.
2. **Review** the changes in Forge, or export the whole application as JSON and
   TypeScript for a Git review.
3. **Publish** from staging in Forge or from a reviewed directory with the CLI.
   Production simulates the change against its own records before applying it.
   Both paths replace the full application configuration. Git approval is optional.

Each instance has its own PostgreSQL database. Records, pending jobs and revision
history stay local. Secrets come from the environment. Restoring a configuration
revision keeps current records and requires them to be compatible.

See [Cycle de développement et persistance](docs/cycle-developpement.md) for a
worked example and the differences between a Git commit, a revision and a backup.

## Staging and production

Outside Docker, provide `RUNHOOK_STAGING_DATABASE_URL` and
`RUNHOOK_PRODUCTION_DATABASE_URL` for two separate PostgreSQL databases,
then run `deno task forge start`.
In another terminal run `deno task forge ui` and open [Forge](http://127.0.0.1:18792/)
to explore models and data, compare configurations and publish staging to production.
Use only on a trusted local machine. See the
[forge guide](docs/forge.md) for staging resets, GitHub review, migration hooks
and rollback. The [plumbing CRM](apps/plomberie) is an importable application.

## Features

- Execute `run(ctx)` on webhooks
- Store functions in PostgreSQL (with ULID ids)
- MCP SSE endpoint for tool-based management
- Per‑request worker isolation + timeout
- Optional admin token for management endpoints

## Standalone server

With Deno 2.9 and a dedicated PostgreSQL database owned by the application user,
set `RUNHOOK_DATABASE_URL` to the connection URI before starting.

```bash
RUNHOOK_HOST=127.0.0.1 RUNHOOK_ADMIN_TOKEN=change-me deno task dev
```

By default it listens on `http://0.0.0.0:8787`.
The dev task enables `--unstable-worker-options` so per‑worker permissions work.

## REST API

All `/functions*` endpoints require admin auth when `RUNHOOK_ADMIN_TOKEN` is set.

Create a function:

```bash
curl -X POST http://localhost:8787/functions \
  -H "content-type: application/json" \
  -H "authorization: Bearer $RUNHOOK_ADMIN_TOKEN" \
  --data-binary '{"name":"echo","description":"Echo body","code":"export function run(ctx){ return { ok:true, body: ctx.body }; }"}'
```

List functions:

```bash
curl -H "authorization: Bearer $RUNHOOK_ADMIN_TOKEN" http://localhost:8787/functions
```

Get one function (includes source):

```bash
curl -H "authorization: Bearer $RUNHOOK_ADMIN_TOKEN" http://localhost:8787/functions/echo
```

Update a function (partial update: `code` and/or `description`):

```bash
curl -X PUT http://localhost:8787/functions/echo \
  -H "content-type: application/json" \
  -H "authorization: Bearer $RUNHOOK_ADMIN_TOKEN" \
  --data-binary '{"description":"New description"}'
```

Delete a function:

```bash
curl -X DELETE http://localhost:8787/functions/echo \
  -H "authorization: Bearer $RUNHOOK_ADMIN_TOKEN"
```

Webhook execution (public by default):

```bash
curl -X POST http://localhost:8787/webhook/echo \
  -H "content-type: application/json" \
  -d '{"hello":"world"}'
```


## Execution context

The function must export `run(ctx)`. Example:

```ts
export function run(ctx) {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: { ok: true, name: ctx.name, body: ctx.body },
  };
}
```

Context shape:

```ts
type ExecContext = {
  name: string;
  url: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  rawHeaders: Array<[string, string]>;
  body: string;
  json: unknown | null;
  query: Record<string, string>;
  now: string;
};
```

Return values:

- `Response` object
- `{ status, headers, body }`
- `string` (plain text)
- any JSON‑serializable object

## MCP (SSE)

Administration uses `GET /mcp/sse` and `RUNHOOK_ADMIN_TOKEN`.
Messages endpoint: `POST /mcp/messages?session=...`

Tools:

- `config.export`, `config.diff`, `config.validate`, `config.apply`
- `revisions.list`, `revisions.get`, `revisions.restore`
- `models.list`, `models.get`, `models.put`
- `actions.list`, `actions.put`, `actions.get`, `actions.delete`
- `secrets.list`, `services.list`, `services.get`, `services.put`, `services.delete`, `services.messages`, `services.retry`
- `events.list`, `events.get`, `events.put`, `events.delete`, `events.deliveries`, `events.retry`
- `bindings.list`, `bindings.put`, `bindings.get`, `bindings.delete`
- `server.info`
- `server.about`
- `functions.list`
- `functions.create`
- `functions.get`
- `functions.update`
- `functions.delete`

Business clients use `GET /mcp/business/sse` and `POST /mcp/business/messages?session=...`.
Set `RUNHOOK_MCP_TOKEN` to enable this endpoint. It requires a distinct admin token.
Send the matching Bearer token on both requests and use the messages URL from the SSE stream.
Sessions cannot cross endpoints. Without either token, legacy management remains unauthenticated.
Never expose an unconfigured instance.

**Upgrade:** All existing actions start private. Use `actions.list` to discover their
names, then create bindings for the ones you want to expose. Move assistant clients to
the business endpoint. All clients sharing its token have access to the same tools.

## TypeScript actions and bindings (prototype)

Use a private instance with a strong admin token. Every admin client can
replace code and manage webhooks. Only connect trusted builders. The worker is
not a sandbox for hostile code.

Call `actions.put` with these arguments to create or replace a private action:

```json
{
  "name": "line_total",
  "description": "Compute the line total in cents",
  "parameters": { "qty": "integer", "price": "integer" },
  "code": "export function run({input}) { return {cents: input.qty * input.price} }"
}
```

Call `bindings.put` on the administration endpoint to publish it.

```json
{"type":"mcp","name":"line_total","action":"line_total"}
```

The binding name controls the tool suffix and may differ from the action name.
An optional `description` overrides the action description. The input schema always
follows the action. Replace the binding with `enabled: false` to pause it (default
`true`), or call `bindings.delete` with `{"name":"line_total"}` to unpublish it.
Deleting the underlying action removes all its bindings. Replacing action code retains them.

On the business endpoint refresh `tools/list` after the list change notification. Call `action.line_total`
with `{"qty":3,"price":50}` to receive `{"cents":150}` as JSON text.
Read the source with `actions.get` or remove it with `actions.delete`, both
taking `{"name":"line_total"}`.

### HTTP action bindings

Set a strong `RUNHOOK_HTTP_TOKEN` distinct from the required admin token and any
business MCP token. Without it, HTTP action routes stay offline. One bearer token
grants access to all enabled HTTP bindings. Existing webhooks keep their own behavior.

Call `bindings.put` via admin MCP. Names are shared across transports, so use a
different name to keep the MCP tool above available.

```json
{"type":"http","name":"total_api","action":"line_total","method":"POST","path":"/api/total"}
```

```sh
curl -H "Authorization: Bearer $RUNHOOK_HTTP_TOKEN" -H "Content-Type: application/json" \
  -d '{"qty":3,"price":50}' http://localhost:8787/api/total
```

The response is `{"cents":150}`. GET, POST, PUT, PATCH and DELETE are supported.
Use a literal first segment outside /functions, /webhook and /mcp. Subsequent
segments can capture scalar parameters, e.g. `/api/customers/:customerId/quotes`.
Paths are case sensitive with no trailing slash. Overlapping paths for the same
method are rejected, including paused bindings. Use GET only for read-only actions.

Path and query values follow the declared scalar types. Send arrays and nested
objects in a JSON object body. Duplicate keys across sources or repeated query
keys return 400. The combined input uses the same validation, defaults and
transaction as MCP. Responses are JSON with 200 on success, 400 on invalid input,
401 on authentication failure, 404 on an unmatched method/path or 500 on action failure.
Replace, pause or delete a binding via admin MCP without restarting.

### Email services and secret references

Configure an admin token first. Use admin MCP `services.put` to create a local
preview service. Previews never contact an external provider.

```json
{"name":"mail","type":"email","provider":"preview","from":"quotes@example.org"}
```

All actions on this instance can call enabled services. Keep the administration
endpoint restricted to trusted authors. Validate recipients in your business
logic, particularly when binding an action to HTTP or MCP.

```ts
const message = await ctx.services.mail.send({
  to: quote.customer.email,
  subject: "Quote " + quote.number,
  text: "Have you had a chance to review our quote?"
});
```

The result contains the outbox `id` and initial status (`preview` or `pending`).
PostgreSQL commits the message with the caller's transaction. Rollbacks discard it.
The host sends pending messages after commit and resumes the queue on startup.
Run one server per database. The database retains recipients, subjects and text,
so protect the database file and backups.

For live delivery, inject a Resend API key into the server environment as
`RUNHOOK_SECRET_RESEND_QUOTES` before startup. Use a sending-only key and
a sender address authorized for your domain. `secrets.list` returns the alias
`QUOTES`. Keep the actual value out of MCP, action source, prompts and Git.
For rotation, replace the environment value and restart the server.

```json
{"name":"mail","type":"email","provider":"resend","from":"quotes@your-domain.example","secret":"QUOTES"}
```

Replacing the preview service enables live delivery on subsequent calls.
The host supplies authorization to the fixed [Resend endpoint](https://resend.com/docs/api-reference/emails/send-email).
Actions cannot supply URLs, headers or sender overrides. Redirects are rejected.
Provider response bodies are discarded. The worker receives no credentials.

Inspect the latest 100 messages with `services.messages` and optional
`{"name":"mail"}`. Only previews include content in MCP. Status `accepted`
means the provider accepted the request. For `failed`, check the error and
use `services.retry` with `{"id":"<message id>"}`. Retries preserve the
[idempotency key](https://resend.com/docs/dashboard/emails/idempotency-keys).
Check for possible duplicates after the provider's 24-hour window. A retry
uses the original service name, sender and secret alias. Pending messages
must finish before replacing or deleting the service.

### Recurring schedule bindings

Use admin MCP `bindings.put` to schedule a private action. This example runs
every day at 08:00 Paris time, including weekends.

```json
{
  "name": "morning_reminders",
  "type": "schedule",
  "action": "prepare_quote_reminders",
  "cron": "0 8 * * *",
  "timezone": "Europe/Paris",
  "input": {}
}
```

Croner computes the next occurrence from five numeric fields (minute, hour,
day of month, month, weekday). Use `0 8 * * 1-5` for weekdays or `*/15 * * * *`
for every fifteen minutes. The timezone defaults to UTC. The optional fixed
`input` object defaults to `{}` and must satisfy the action contract. The
handler receives `ctx.input` and `ctx.schedule` with `scheduledAt` (UTC),
`timezone`, `binding`, `deliveryId` and `attempt`.

- Read `nextRunAt` in UTC with `bindings.get` or `bindings.list`. This field is
  computed, so omit it when replacing a binding.
- Replace the binding with `enabled:false` to pause future runs, or delete it.
  Replacing a schedule recalculates its next occurrence from the current time.
- The server checks PostgreSQL at startup and every minute. Run one server per
  database. After downtime it queues the first overdue occurrence once and
  skips any other missed slots. Already queued deliveries survive schedule edits.
- Inspect `events.deliveries` with `{"binding":"morning_reminders"}`. Use
  `events.retry` with the failed delivery's `id` to rerun it. Each occurrence
  has its own transaction and can emit events. No system cron job is needed.

### Explicit business events

Define the contract with `events.put` on the admin MCP. Event payloads use the same
nested parameters, defaults and optional fields as actions.

```json
{
  "name": "quote.accepted",
  "description": "A customer accepted a quote",
  "parameters": {"quoteId":"string","customerId":"string","totalCents":"integer"}
}
```

Emit from an action after checking the transition and updating the quote.
Always await the call. It returns an event ID, and validation errors reject it.

```ts
const eventId = await ctx.events.emit("quote.accepted", {
  quoteId: quote.id,
  customerId: quote.customerId,
  totalCents: quote.totalCents
});
```

Create a private action with `actions.put` accepting the payload above, then
subscribe it with `bindings.put`. Each subscription gets its own delivery.

```json
{"type":"event","name":"on_quote_accepted","event":"quote.accepted","action":"plan_intervention"}
```

The subscriber receives the payload in `ctx.input`. Its `ctx.event` contains
`id`, `name`, `deliveryId`, `binding` and `attempt` (starting at 1). The contract
must accept the entire payload. Remove bindings before deleting a definition.
Setting `enabled:false` pauses future subscriptions. Already queued deliveries
keep the original target name and execute its current code.

PostgreSQL records the payload and deliveries in the emitter's transaction. Rollback
discards them. After commit, the server runs handlers independently, one at a
time. Each handler commits its writes, further events and success status together.
Event chains reject repeated event names and depth above 16.

Use one server per database. Startup resumes pending deliveries. Inspect the
latest 100 with `events.deliveries` (optional `eventId` and `status` filters).
After fixing a handler, call `events.retry` with `{"id":"<failed delivery id>"}`.
Retries are manual and preserve the delivery ID. Payloads and delivery history
are retained in PostgreSQL without automatic expiry.

### Automatic model events

Each model adds three read-only entries to `events.list` and `events.get`.
Subscribe directly through admin MCP with `bindings.put`.

```json
{"type":"event","name":"on_quote_updated","event":"model.Quote.updated","action":"record_quote_status"}
```

Create the receiving action first with `parameters: {}`. Its `ctx.event` includes
the usual delivery metadata plus `model`, `operation`, `before` and `after`.

| Event | before | after |
| --- | --- | --- |
| `model.Quote.created` | null | New record with ID and defaults |
| `model.Quote.updated` | Previous record | Full updated record |
| `model.Quote.deleted` | Deleted record | null |

```ts
export async function run({event, db}) {
  const {before, after} = event;
  if (before.status === after.status) return;
  await db.QuoteStatusChange.create({
    quoteId: after.id, previous: before.status, current: after.status,
    deliveryId: event.deliveryId
  });
}
```

Only actual writes through `ctx.db` trigger these events. A no-op update or
missing delete emits nothing. Each change captures its own snapshots, even for
multiple writes in one transaction. With enabled subscriptions, full records
are retained in PostgreSQL for delivery and retry, including deleted values.
Rollback discards them. Event cycle and depth limits also apply to handler
writes. Existing explicit events using a generated name take precedence until
removed. Automatic events cannot be emitted manually.

### Action parameters

PostgreSQL stores the source and input contract. Use scalar names (`string`, `boolean`,
`number`, `integer` for safe integers), nested objects and arrays described by one
item. For example, the plumbing CRM declares the following `parameters` map.

```json
{
  "customerId": "string",
  "title": "string",
  "lines": [{
    "articleId": "string",
    "quantity": { "type": "integer", "$default": 1 },
    "discountPercent": { "type": "number", "$default": 0 }
  }]
}
```

Fields are required by default. Append `?` to a scalar type or to a field name
(e.g. `"tags?": ["string"]` or `"address?": {"city": "string"}`) to allow omission.
Send the normal key without `?`. Optional fields without a default stay absent when omitted.

A scalar field with `$default` is automatically optional. `actions.put` checks the
value against its type. `tools/list` exposes it as JSON Schema `default`. MCP and
`ctx.actions` fill missing fields before the function runs, including inside each
array element. Explicit values such as zero or false are preserved. Action defaults
apply before the function runs. Model defaults apply separately on record creation.
Explicit nulls and extra fields are rejected at every level.
Schemas can nest up to 32 levels. Arrays can contain zero or more matching items.
Enforce business rules such as a minimum line count in the action.
`tools/list` publishes the resulting JSON Schema. MCP and `ctx.actions` share
validation and report paths such as `input.lines[1].quantity`.

The worker receives `{name, input, db, actions}` and should return JSON. Code runs on invocation, without a
pre-publication test. Actions have no public webhook route.
Worker network permission is disabled for actions. Existing webhooks retain
their own network settings.

## Composing actions with ctx.actions

Use the unprefixed name from `tools/list`. For example, the plumbing CRM publishes
`action.create_quote_with_line` with this entrypoint.

```ts
export async function run({ actions, input }) {
  const { customerId, title, articleId, quantity } = input
  const { id: quoteId } = await actions.create_quote({ customerId, title })
  await actions.add_line({ quoteId, articleId, quantity })
  return actions.get_quote({ quoteId })
}
```

For dynamic names (including `then`), use `await ctx.actions(name, args)`.
Each call receives its own name and validated input, and returns a JSON value.
Composition uses internal action names and works with private actions. Calls share the worker, timeout and database
transaction. Await or return every call. An uncaught error rolls back all writes,
including the draft if adding its first line fails. There are no nested savepoints.
If you catch an error and finish successfully, prior writes can commit.
Cycles are rejected and a call chain can contain up to 16 actions including the root.

## Models and ctx.db

Each model maps to a PostgreSQL table with a text primary key, typed
columns, defaults, checks and indexed foreign keys. The JSON model definition
still drives schema changes. The offline importer also supports legacy `records` tables. [Back up the database first](docs/forge.md#conversion-des-anciennes-bases).
Use `ctx.db` for writes to preserve model events.

Call `models.put` with the full definition:

```json
{
  "name": "Customer",
  "fields": { "name": "string", "active": { "type": "boolean", "$default": true }, "email": "string?" }
}
```

Use `models.list` with `{}` or `models.get` with `{"name":"Customer"}` to inspect
the schema before editing it. Declare 1–100 fields using `string`, `boolean`,
`integer` (safe integer) or `number` (finite). A trailing `?` allows omission
and null. Each record has an immutable UUID string `id`. Use simple identifiers
such as `Customer` and `first_name`. Changes are additive. Once records exist,
new fields must be optional. Existing records keep their original values.

Use `{ "type": "integer", "$default": 1 }` on a scalar model field to fill it
when omitted from `ctx.db.Model.create`. The returned and stored record contains
the value. A nullable declaration such as `{ "type": "number?", "$default": 0 }`
preserves explicit null. Defaults must match the scalar type and cannot be null.
References do not support defaults. An explicit value passed by an action wins.
Updates, reads and filters never apply defaults. To add, edit or remove a default,
resubmit the full schema with the same field types and nullability. Use the plain
type to remove a default if the field has no other constraints.

Numeric model fields support inclusive `min` and `max`, independently or together,
with or without `$default`. For example, include these entries in the full
`models.put` fields map.

```json
{
  "quantity": { "type": "integer", "min": 1, "$default": 1 },
  "discountPercent": { "type": "number?", "min": 0, "max": 100, "$default": 0 }
}
```

Bounds must match the numeric type. A nullable field still accepts null.
`models.put` rejects reversed bounds, out-of-range defaults and changes that
conflict with existing records. In that case the previous schema remains active.
`ctx.db` checks bounds on create and update. Filters can still query any value
of the correct type. Include bounds when resubmitting a schema to keep them.

Call `actions.put` to register a TypeScript function:

```json
{
  "name": "add_customer",
  "description": "Create an active customer",
  "parameters": { "name": "string" },
  "code": "export async function run(ctx) { return ctx.db.Customer.create({ name: ctx.input.name, active: true }) }"
}
```

Publish with `bindings.put` using `{"type":"mcp","name":"add_customer","action":"add_customer"}`.
Call `action.add_customer` with `{"name":"Ada"}`. The result includes the new
record ID. A second action could take an `id` string and deactivate the customer:

```ts
export async function run(ctx) {
  const customers = ctx.db.Customer
  const customer = await customers.get(ctx.input.id)
  if (!customer) throw new Error("Customer not found")
  return await customers.update(customer.id, { active: false })
}
```

| Method on `ctx.db.Customer` | Result |
| --- | --- |
| `create(data)` | New record |
| `get(id)` | Record or null |
| `findMany({ active: true }, { limit: 50, offset: 0 })` | Matching records in insertion order |
| `update(id, patch)` | Updated record, throws if missing |
| `delete(id)` | True if a record was removed |

Both arguments to `findMany` are optional. Filters combine exact matches with
AND. Null matches absent or null fields. Pages default to 100 rows, maximum 500.
Await every operation. An uncaught exception or worker timeout rolls back all
record changes in the action. Catching an error and returning normally commits
earlier successful writes. Actions and schema requests run one at a time.

The host validates requests and stores models and records in the same PostgreSQL
database as actions. Only TypeScript actions receive the database channel. Public webhooks
cannot access it. All actions can read and write every model in this prototype.
There are no per-model permissions or destructive migrations.

### One-to-many relations

After creating Customer, call `models.put` with this definition:

```json
{
  "name": "Quote",
  "fields": {
    "customerId": { "references": "Customer", "inverse": "quotes" },
    "amountCents": "integer",
    "status": "string"
  }
}
```

A quote stores the customer's ID. Runhook derives the reverse lookup from
that one field. Both `models.get` and `models.list` expose the read-only
`inverses` map. Send only `name` and `fields` back to `models.put`.

```ts
export async function run({ db, input }) {
  const quote = await db.Quote.create({
    customerId: input.customerId,
    amountCents: input.amountCents,
    status: "draft"
  })
  const customer = await db.Customer.get(quote.customerId)
  const quotes = await db.Customer.related(customer.id, "quotes", { limit: 50, offset: 0 })
  const drafts = await db.Quote.findMany({ customerId: customer.id, status: "draft" })
  return { customer, quotes, drafts }
}
```

`related(id, inverse, options?)` uses the same ordering and pagination as
`findMany`. An existing customer with no quotes returns an empty page.
An unknown customer or inverse raises an error. Inverse names must be
unique on the target and cannot shadow fields. Register the target first.

Creation and reassignment check that the target ID exists in the declared
model. Deleting a referenced record fails. Reassign or delete its quotes
first. For a nullable link, add `"optional": true` inside the reference
definition. This also allows adding a new link to a populated model and
clearing it later with `update(id, { customerId: null })`.

## Read-only queries with ctx.sql

In a TypeScript action, use the tagged template to query active business models.
This [plumbing CRM report](examples/plomberie/quote_summary.ts) takes a
`status` string. Counting distinct quotes avoids counting one quote per line.

```ts
export async function run(ctx) {
  return await ctx.sql`
    SELECT c.name AS customer, COUNT(DISTINCT q.id) AS quotes,
           COUNT(l.id) AS lines
    FROM Customer AS c
    JOIN Quote AS q ON q.customerId = c.id
    LEFT JOIN QuoteLine AS l ON l.quoteId = q.id
    WHERE q.status = ${ctx.input.status}
    GROUP BY c.id, c.name
    ORDER BY quotes DESC, c.name, c.id
    LIMIT 500
  `;
}
```

- Interpolate values without quotes. PostgreSQL binds strings, finite numbers,
  booleans (0/1) and null. Keep identifiers and SQL syntax in the template.
- A single `SELECT` or non-recursive `WITH` returns an array of row objects.
  Use distinct column aliases. SQL reads return 0/1 for booleans and null
  for both missing and null fields. Use `ctx.db` for writes.
- Runhook compiles a subset of SQL from a parsed syntax tree. It allows reads on active models and a [list of SQL functions](src/sql.ts).
  Internal tables, archives, schema access, writes and extensions are denied.
  Use quoted identifiers for mixed-case aliases. SQLite-specific functions may require porting.
- The query sees prior writes in the same action transaction, including composed
  actions. Webhooks and migration hooks have no SQL channel.
- Queries exceeding 500 rows or roughly 1 million JSON characters fail. Use
  ordered pagination and narrow filters. The host waits synchronously for PostgreSQL,
  with a 1200 ms statement timeout for action queries.

## Configuration

Environment variables:

- `RUNHOOK_HOST` (default: `0.0.0.0`)
- `RUNHOOK_PORT` (default: `8787`)
- `RUNHOOK_TIMEOUT_MS` (default: `1500`)
- `RUNHOOK_NET_ALLOWLIST` (comma‑separated allowlist; default: all)
- `RUNHOOK_ADMIN_TOKEN` (or `RUNNHOOK_ADMIN_TOKEN`)
- `RUNHOOK_MCP_TOKEN` for business tools
- `RUNHOOK_HTTP_TOKEN` for HTTP action routes
- `RUNHOOK_DATABASE_URL` (required outside Forge, e.g. `postgres://user:password@localhost/runhook`)

## Packaging

Build a single binary:

```bash
deno task build
```

Run the compiled binary:

```bash
./runhook
```

## Tests

Set `RUNHOOK_TEST_DATABASE_URL` to a disposable PostgreSQL database with permission to create schemas.

```bash
deno task test
```

## Docker

Build locally:

```bash
docker build -t runhook:dev .
```

Run:

```bash
docker run -p 127.0.0.1:8787:8787 -e RUNHOOK_DATABASE_URL -e RUNHOOK_ADMIN_TOKEN runhook:dev
```

## Release (semver)

1. Update `deno.json` version (e.g. `0.1.1`)
2. Tag and push: `git tag v0.1.1 && git push origin v0.1.1`

The GitHub Action publishes `ghcr.io/<owner>/<repo>` with tags:

- `0.1.1`
- `0.1`
- `latest`

## License

Licensed under either of:

- Apache License, Version 2.0 (`LICENSE-APACHE`)
- MIT license (`LICENSE-MIT`)
