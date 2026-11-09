import "server-only";
import { z } from "zod";

/**
 * The server's settings, validated on first use (as in phase 1's env.ts), so
 * `next build` works without them. Phase 1's wallet-crypto.ts, kept unchanged,
 * reads WALLET_ENCRYPTION_KEY and DEV_MOCKS from here. `.env.example` lists
 * every variable.
 */

const optionalString = z
  .string()
  .optional()
  .transform((value) => (value?.trim() ? value.trim() : undefined));

export const CLUSTERS = ["localnet", "devnet"] as const;
export type Cluster = (typeof CLUSTERS)[number];

/** Each cluster's public RPC endpoint: what the browser gets without PUBLIC_SOLANA_RPC_URL. */
export const PUBLIC_RPC_URLS: Record<Cluster, string> = {
  localnet: "http://localhost:8899",
  devnet: "https://api.devnet.solana.com",
};

const runtimeEnvSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    DATABASE_URL: z.string().min(1),
    /** Local development only: dev wallets and the dev routes and pages. Refused in production. */
    BENCH_DEV_MOCKS: optionalString.transform((value) => value === "1"),
    /** Encrypts wallet details in the database. Base64 of 32 random bytes. Optional only with dev mocks. */
    WALLET_ENCRYPTION_KEY: optionalString,
    SOLANA_CLUSTER: z.enum(CLUSTERS).default("localnet"),
    /**
     * The server's RPC: simulates, sends and confirms relayed transactions. It
     * may carry an API key, so it never goes into a response or a log.
     */
    SOLANA_RPC_URL: optionalString.pipe(z.url().optional()),
    /** The RPC the browser reads blockhashes and accounts from. Must not carry a secret. */
    PUBLIC_SOLANA_RPC_URL: optionalString.pipe(z.url().optional()),
    /** Bench's payer for local and devnet: a Solana CLI keypair file, outside git. */
    BENCH_PAYER_KEYPAIR_PATH: optionalString,
    /** The passkeys' relying party: Bench's top-level domain (localhost locally). */
    PASSKEY_RP_ID: optionalString,
    /** Bench's origin, which every passkey approval must name. */
    PASSKEY_ORIGIN: optionalString.pipe(z.url().optional()),
  })
  .transform((env, context) => {
    const devMocks = env.BENCH_DEV_MOCKS && env.NODE_ENV !== "production";
    if (env.BENCH_DEV_MOCKS && env.NODE_ENV === "production") {
      context.addIssue({
        code: "custom",
        path: ["BENCH_DEV_MOCKS"],
        message: "must not be set in production",
      });
    }
    if (!devMocks && !env.WALLET_ENCRYPTION_KEY) {
      context.addIssue({
        code: "custom",
        path: ["WALLET_ENCRYPTION_KEY"],
        message: "is required",
      });
    }
    if (
      env.WALLET_ENCRYPTION_KEY &&
      Buffer.from(env.WALLET_ENCRYPTION_KEY, "base64").length !== 32
    ) {
      context.addIssue({
        code: "custom",
        path: ["WALLET_ENCRYPTION_KEY"],
        message: "must be base64 of 32 bytes",
      });
    }
    if (env.NODE_ENV === "production") {
      // Defaults are for local development; production names everything.
      const required = {
        SOLANA_RPC_URL: env.SOLANA_RPC_URL,
        PASSKEY_RP_ID: env.PASSKEY_RP_ID,
        PASSKEY_ORIGIN: env.PASSKEY_ORIGIN,
      };
      for (const [key, value] of Object.entries(required)) {
        if (!value) {
          context.addIssue({
            code: "custom",
            path: [key],
            message: "is required",
          });
        }
      }
    }
    const publicRpcUrl = PUBLIC_RPC_URLS[env.SOLANA_CLUSTER];
    return {
      NODE_ENV: env.NODE_ENV,
      DATABASE_URL: env.DATABASE_URL,
      DEV_MOCKS: devMocks,
      WALLET_ENCRYPTION_KEY: env.WALLET_ENCRYPTION_KEY ?? "",
      SOLANA_CLUSTER: env.SOLANA_CLUSTER,
      SOLANA_RPC_URL: env.SOLANA_RPC_URL ?? publicRpcUrl,
      PUBLIC_SOLANA_RPC_URL: env.PUBLIC_SOLANA_RPC_URL ?? publicRpcUrl,
      BENCH_PAYER_KEYPAIR_PATH: env.BENCH_PAYER_KEYPAIR_PATH ?? "",
      PASSKEY_RP_ID: env.PASSKEY_RP_ID ?? "localhost",
      PASSKEY_ORIGIN: (env.PASSKEY_ORIGIN ?? "http://localhost:3002").replace(
        /\/+$/,
        ""
      ),
    };
  });

export type ServerEnv = z.infer<typeof runtimeEnvSchema>;

let parsed: ServerEnv | undefined;

/** Validates settings (the process environment by default). Exported for tests. */
export function parseServerEnv(
  source: Record<string, string | undefined> = process.env
): ServerEnv {
  const result = runtimeEnvSchema.safeParse(source);
  if (!result.success) {
    // Names and reasons only, never values.
    const problems = result.error.issues
      .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid server environment:\n${problems}`);
  }
  return result.data;
}

/** Validated lazily on first access, so `next build` works without secrets. */
export const serverEnv = new Proxy({} as ServerEnv, {
  get(_, key: keyof ServerEnv) {
    parsed ??= parseServerEnv();
    return parsed[key];
  },
});
