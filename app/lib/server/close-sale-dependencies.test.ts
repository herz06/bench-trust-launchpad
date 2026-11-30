import { afterAll, describe, expect, mock, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  signBytes,
} from "@solana/kit";
import "./test-env";

// Bench's payer from memory instead of a keypair file checked against the
// chain, as pull-runtime.test.ts does it: the mock keeps the module's other
// exports, and the real module is put back when this file is done.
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
const {
  allowCloseSalePrepare,
  allowCloseSaleRelay,
  closeSaleInFlight,
  closeSaleRefusals,
  createCloseSaleDependencies,
} = await import("./close-sale-runtime");

describe("what the close's two routes are handed (close-sale-runtime.ts)", () => {
  test("each its own limit, and both the server's one guard and its one cap on refused closes", async () => {
    // As app/api/close-sale/prepare/route.ts and relay/route.ts ask for them.
    const prepare = await createCloseSaleDependencies(allowCloseSalePrepare);
    const relay = await createCloseSaleDependencies(allowCloseSaleRelay);
    expect(prepare.allow).toBe(allowCloseSalePrepare);
    expect(relay.allow).toBe(allowCloseSaleRelay);
    for (const deps of [prepare, relay]) {
      // One close of a member's at a time: the relay's begin and end.
      expect(deps.inFlight).toBe(closeSaleInFlight);
      // What the relay notes pauses prepare too: one count for both.
      expect(deps.refusals).toBe(closeSaleRefusals);
      expect(deps.benchPayer.address).toBe(payerAddress);
    }
  });

  test("with no launcher given, a close's launch is left to the settle job", async () => {
    const deps = await createCloseSaleDependencies(allowCloseSalePrepare);
    expect(await deps.launch({ owner: payerAddress, mint: payerAddress })).toBe(
      "pending"
    );
  });
});
