import { Database } from "../src/postgres.ts";
if (Deno.env.get("RUNHOOK_ENV") !== "staging") throw Error("Staging only");
const db = new Database();
try {
  const archive = "archive_" + crypto.randomUUID().replaceAll("-", "");
  db.atomic("reset", () => {
    if (
      db.prepare(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()",
      ).get()
    ) throw Error("Stop staging before resetting");
    db.exec("ALTER SCHEMA public RENAME TO " + archive + "; CREATE SCHEMA public");
    db.exec(
      "CREATE TABLE _forge_import(singleton int PRIMARY KEY, imported_at timestamptz DEFAULT now()); INSERT INTO _forge_import(singleton) VALUES(1)",
    );
  });
  console.log("Archived staging schema", archive);
} finally {
  db.close();
}
