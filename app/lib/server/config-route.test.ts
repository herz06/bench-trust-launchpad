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
const { GET } = await import("@/app/api/pull-keys/config/route");

describe("GET /api/pull-keys/config", () => {
  test("public values only: the browser's RPC, never the server's", async () => {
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
    });
    expect(JSON.stringify(body)).not.toContain(
      new URL(SECRET_RPC_URL).searchParams.get("api-key")
    );
  });
});
