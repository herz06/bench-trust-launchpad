import { afterAll, describe, expect, mock, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  signBytes,
} from "@solana/kit";
import { SECRET_RPC_URL } from "./test-env";

// Bench's payer from memory instead of a keypair file. A module mock stays
// in place for every test file that runs after this one, and the order of
// the files isn't fixed. So the mock keeps the module's other exports, and
// the real module is put back when this file is done.
const realBenchPayer = { ...(await import("./bench-payer")) };
const keys = await generateKeyPair();
const payerAddress = await getAddressFromPublicKey(keys.publicKey);
mock.module("./bench-payer", () => ({
  ...realBenchPayer,
  benchPayer: async () => ({
    address: payerAddress,
    sign: (message: Uint8Array) => signBytes(keys.privateKey, message),
  }),
}));
afterAll(() => {
  mock.module("./bench-payer", () => realBenchPayer);
});
const { GET } = await import("@/app/api/pull/config/route");
const { CLUSTERS } = await import("./env");
const { allowPullRelay, createPullRelayDependencies, PULL_PATHS } =
  await import("./pull-runtime");

describe("GET /api/pull/config", () => {
  test("public values only; no tip where pulls don't go through Jito", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      cluster: "localnet",
      rpcUrl: "http://localhost:8899",
      programId: "5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t",
      benchPayer: payerAddress,
      rpId: "localhost",
      origin: "http://localhost:3002",
      tip: null,
    });
    expect(JSON.stringify(body)).not.toContain(
      new URL(SECRET_RPC_URL).searchParams.get("api-key")
    );
  });
});

describe("how a pull reaches each cluster", () => {
  test("every cluster has a path; localnet and devnet have no Jito", () => {
    expect(Object.keys(PULL_PATHS).sort()).toEqual([...CLUSTERS].sort());
    expect(PULL_PATHS.localnet).toBe("plain");
    expect(PULL_PATHS.devnet).toBe("plain");
  });

  test("the relay's dependencies for this server: no tip on the plain path", async () => {
    const deps = await createPullRelayDependencies();
    expect(deps.tip).toBe(false);
    expect(deps.benchPayer.address).toBe(payerAddress);
    expect(deps.allow).toBe(allowPullRelay);
  });

  test("five relayed pulls per member in ten minutes", () => {
    const member = "22222222-2222-4222-8222-222222222222";
    for (let i = 0; i < 5; i++) expect(allowPullRelay(member)).toBe(true);
    expect(allowPullRelay(member)).toBe(false);
    expect(allowPullRelay("33333333-3333-4333-8333-333333333333")).toBe(true);
  });
});
