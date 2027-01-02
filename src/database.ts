import postgres from "postgres";
import { createHmac } from "node:crypto";

// The provisioning connection never runs application SQL.
export async function connect(url: string) {
  const secret = new URL(url).password;
  if (!secret) throw Error("DATABASE_URL requires a password");
  const root = postgres(url, { max: 1, onnotice() {}, fetch_types: false });
  const schema = "public";
  const credentials: { user: string; password: string }[] = [];
  try {
    await root.begin(async (tx) => {
      await tx`set local search_path=pg_catalog`;
      const [{ name, oid }] =
        await tx`select datname as name,oid from pg_catalog.pg_database where datname=current_database()`;
      await tx`select pg_advisory_xact_lock(${oid}::bigint)`;
      for (const kind of ["admin", "runtime"]) {
        const user = "forge_" + kind + "_" + oid;
        // Stable credentials let the previous process finish its requests on a rolling restart.
        const password = createHmac("sha256", secret).update(user).digest("hex");
        const [role] =
          await tx`select rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls from pg_catalog.pg_roles where rolname=${user}`;
        if (role && Object.values(role).some(Boolean)) throw Error("Privileged Forge role");
        // Only the database OID and hex output are interpolated into this utility statement.
        await tx.unsafe(`${role ? "alter" : "create"} role ${user} login password '${password}'`);
        credentials.push({ user, password });
      }
      const [owner, app] = credentials.map((c) => tx(c.user));
      await tx`grant create on database ${tx(name)} to ${owner}`;
      await tx`grant usage,create on schema ${tx(schema)} to ${owner}`;
      await tx`grant usage on schema ${tx(schema)} to ${app}`;
      await tx`revoke create on schema ${tx(schema)} from public`;
      await tx`alter default privileges for role ${owner} in schema ${tx(schema)}
        grant select,insert,update,delete on tables to ${app}`;
      await tx`alter default privileges for role ${owner} in schema ${tx(schema)}
        grant usage,select on sequences to ${app}`;
    });
  } finally {
    await root.end();
  }
  return credentials.map(({ user, password }) => {
    const target = new URL(url);
    target.username = user;
    target.password = password;
    return postgres(target.href, {
      max: 1,
      prepare: false,
      onnotice() {},
      connection: { timezone: "UTC", statement_timeout: 15000 },
      types: {
        int8: {
          to: 20,
          from: [20],
          serialize: String,
          parse(value: string) {
            const n = Number(value);
            return Number.isSafeInteger(n) ? n : value;
          },
        },
        timestamptz: {
          to: 1184,
          from: [1184],
          serialize: String,
          parse(value: string) {
            const [date, time] = value.replace(/\+00$/, "").split(" ");
            if (!time) return value;
            const [clock, frac] = time.split(".");
            return date + "T" + clock + (frac ? "." + frac.padEnd(6, "0") : "") + "Z";
          },
        },
      },
    });
  });
}

export async function migrate(tx: postgres.TransactionSql, sql: string) {
  if (typeof sql !== "string" || !sql.trim() || sql.includes("\0")) {
    throw Error("Expected migration SQL");
  }
  // SPI executes the whole script in our transaction and rejects transaction control.
  const tag = "$m" + crypto.randomUUID().replaceAll("-", "") + "$";
  const block = "$b" + crypto.randomUUID().replaceAll("-", "") + "$";
  await tx.unsafe(`do ${block} begin execute ${tag}${sql}${tag}; end ${block}`);
}

export async function query(tx: postgres.TransactionSql, sql: string, params: unknown[]) {
  if (
    typeof sql !== "string" ||
    !/^\s*(select|with|insert|update|delete|merge|values|lock)\b/i.test(sql) || sql.includes("\0")
  ) throw Error("Expected one data statement");
  if (
    !Array.isArray(params) ||
    !params.every((v) => v === null || ["string", "boolean", "number"].includes(typeof v))
  ) throw Error("Expected scalar SQL parameters");
  // Extended protocol rejects stacked statements, even with no parameters.
  const options = { prepare: false, simple: false };
  return await tx.unsafe(sql, params as (string | boolean | number | null)[], options);
}
