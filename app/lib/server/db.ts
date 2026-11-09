import "server-only";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { serverEnv } from "./env";

type Sql = ReturnType<typeof postgres>;
const globalDatabase = globalThis as typeof globalThis & { benchSql?: Sql };

function getSql(): Sql {
  if (globalDatabase.benchSql) return globalDatabase.benchSql;
  const client = postgres(serverEnv.DATABASE_URL, { max: 10 });
  // One pool across hot reloads in development, and across modules (as in phase 1).
  globalDatabase.benchSql = client;
  return client;
}

function createDatabase() {
  return drizzle(getSql());
}

export type Database = ReturnType<typeof createDatabase>;

let instance: Database | undefined;

/** Created on first use, so importing this module never needs env vars. */
export const db = new Proxy({} as Database, {
  get(_, key) {
    instance ??= createDatabase();
    const value = Reflect.get(instance, key, instance);
    return typeof value === "function" ? value.bind(instance) : value;
  },
});
