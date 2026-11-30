// The embedded Postgres (PGlite): opening it, the Supabase-like bootstrap, the migrations, and running
// work as one of the API roles (anon, authenticated, service_role) inside a transaction.
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { uuid_ossp } from "@electric-sql/pglite/contrib/uuid_ossp";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** Quotes an SQL identifier. */
export const ident = (name) => `"${String(name).replaceAll('"', '""')}"`;

/** @param {{dataDir?: string | null}} options dataDir null: in memory (throw-away). */
export async function openDatabase({ dataDir = null } = {}) {
  let location = "memory://";
  if (dataDir) {
    mkdirSync(dirname(dataDir), { recursive: true });
    location = dataDir;
  }
  const db = await PGlite.create({ dataDir: location, extensions: { pgcrypto, uuid_ossp }, relaxedDurability: false });
  const fresh = (await db.query("select to_regclass('local_meta.migrations') as t")).rows[0].t === null;
  if (fresh) await db.exec(readFileSync(join(here, "sql", "bootstrap.sql"), "utf8"));
  await db.exec(`set search_path = "$user", public, extensions`);
  return new Gateway(db);
}

class Gateway {
  constructor(db) {
    this.db = db;
    this.catalogVersion = 0;
  }

  /** Applies the not yet applied migration files, each in its own transaction, in file order. */
  async migrate(directory, log = () => {}) {
    if (!existsSync(directory)) return 0;
    const files = readdirSync(directory).filter((name) => name.endsWith(".sql")).sort();
    const done = new Set((await this.db.query("select version from local_meta.migrations")).rows.map((r) => r.version));
    let applied = 0;
    for (const file of files) {
      const [version, ...rest] = file.replace(/\.sql$/, "").split("_");
      if (done.has(version)) continue;
      const sql = readFileSync(join(directory, file), "utf8");
      try {
        await this.db.transaction(async (tx) => {
          await tx.exec(sql);
          await tx.query("insert into local_meta.migrations (version, name) values ($1, $2)", [version, rest.join("_")]);
        });
      } catch (error) {
        throw new Error(`Migration ${file} failed: ${error.message}`);
      }
      applied += 1;
      log(`migration ${file}`);
    }
    if (applied > 0 || !this.realtimeReady) await this.installRealtimeTriggers();
    this.catalogVersion += 1;
    return applied;
  }

  /** Puts a change trigger on every table of the supabase_realtime publication. */
  async installRealtimeTriggers() {
    const { rows } = await this.db.query(
      "select schemaname, tablename from pg_publication_tables where pubname = 'supabase_realtime'",
    );
    for (const { schemaname, tablename } of rows) {
      const table = `${ident(schemaname)}.${ident(tablename)}`;
      await this.db.exec(
        `drop trigger if exists realtime_notify on ${table};
         create trigger realtime_notify after insert or update or delete on ${table}
           for each row execute function realtime.notify_change();`,
      );
    }
    this.realtimeReady = true;
  }

  /**
   * Runs `work(q)` in one transaction as an API role. `q(sql, params)` returns the rows.
   * `identity`: { role: "anon" | "authenticated" | "service_role", claims: object | null }; null runs
   * as the database owner (the gateway's own work, such as the auth tables).
   */
  async run(identity, work) {
    return this.db.transaction(async (tx) => {
      const q = async (sql, params) => (await tx.query(sql, params)).rows;
      q.exec = (sql) => tx.exec(sql);
      if (identity) {
        const claims = JSON.stringify(identity.claims ?? { role: identity.role });
        await tx.query(
          "select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true), " +
            "set_config('request.jwt.claim.role', $3, true), set_config('request.jwt.claim.email', $4, true)",
          [claims, identity.claims?.sub ?? "", identity.role, identity.claims?.email ?? ""],
        );
        await tx.exec(`set local role ${ident(identity.role)}`);
      }
      return work(q, tx);
    });
  }

  /** Reads the system tables as the owner (no role switch, no transaction needed). */
  async admin(sql, params) {
    return (await this.db.query(sql, params)).rows;
  }

  async close() {
    await this.db.close();
  }
}
