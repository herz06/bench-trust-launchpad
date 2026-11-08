import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { env } from "./env.ts";

// Resolved from this file, so it works from any working directory.
const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));

const client = postgres(env.DATABASE_URL, { max: 1, onnotice: () => {} });
await migrate(drizzle(client), { migrationsFolder });
await client.end();
console.log("[db] migrations are up to date");
