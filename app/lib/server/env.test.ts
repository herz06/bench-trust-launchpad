import { describe, expect, test } from "bun:test";
import { SECRET_RPC_URL } from "./test-env";
import { parseServerEnv } from "./env";

const base = {
  DATABASE_URL: "postgres://unused@localhost:5433/unused",
  BENCH_DEV_MOCKS: "1",
};
const production = {
  NODE_ENV: "production",
  DATABASE_URL: "postgres://unused@localhost:5433/unused",
  WALLET_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  SOLANA_RPC_URL: SECRET_RPC_URL,
  PASSKEY_RP_ID: "bench.markets",
  PASSKEY_ORIGIN: "https://bench.markets",
};

describe("server settings", () => {
  test("dev mocks are refused in production", () => {
    expect(() =>
      parseServerEnv({ ...production, BENCH_DEV_MOCKS: "1" })
    ).toThrow(/BENCH_DEV_MOCKS/);
    expect(parseServerEnv(production).DEV_MOCKS).toBe(false);
  });

  test("production names its RPC and passkey settings, and needs the encryption key", () => {
    for (const key of [
      "SOLANA_RPC_URL",
      "PASSKEY_RP_ID",
      "PASSKEY_ORIGIN",
      "WALLET_ENCRYPTION_KEY",
    ] as const) {
      expect(() => parseServerEnv({ ...production, [key]: "" })).toThrow(
        new RegExp(key)
      );
    }
  });

  test("the browser's RPC is the public one, never the server's", () => {
    const env = parseServerEnv({ ...base, SOLANA_RPC_URL: SECRET_RPC_URL });
    expect(env.SOLANA_RPC_URL).toBe(SECRET_RPC_URL);
    expect(env.PUBLIC_SOLANA_RPC_URL).toBe("http://localhost:8899");
    expect(
      parseServerEnv({ ...base, SOLANA_CLUSTER: "devnet" })
        .PUBLIC_SOLANA_RPC_URL
    ).toBe("https://api.devnet.solana.com");
    expect(
      parseServerEnv({
        ...base,
        PUBLIC_SOLANA_RPC_URL: "https://public.example.com",
      }).PUBLIC_SOLANA_RPC_URL
    ).toBe("https://public.example.com");
  });

  test("local defaults: the dev server's passkey origin, the cluster's public RPC", () => {
    const env = parseServerEnv(base);
    expect(env.PASSKEY_RP_ID).toBe("localhost");
    expect(env.PASSKEY_ORIGIN).toBe("http://localhost:3002");
    expect(env.SOLANA_RPC_URL).toBe("http://localhost:8899");
  });

  test("the encryption key must be 32 bytes, and errors never show values", () => {
    const failure = (source: Record<string, string>) => {
      try {
        parseServerEnv(source);
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected a failure");
    };
    const shortKey = failure({ ...base, WALLET_ENCRYPTION_KEY: "c2hvcnQ=" });
    expect(shortKey).toContain(
      "WALLET_ENCRYPTION_KEY: must be base64 of 32 bytes"
    );
    expect(shortKey).not.toContain("c2hvcnQ=");
    const badUrl = failure({
      ...base,
      SOLANA_RPC_URL: "not-a-url-with-secret-key",
    });
    expect(badUrl).toContain("SOLANA_RPC_URL");
    expect(badUrl).not.toContain("secret-key");
  });
});
