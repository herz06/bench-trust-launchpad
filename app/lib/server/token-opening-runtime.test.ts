import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  signBytes,
} from "@solana/kit";
import type { MessageSigner } from "./bench-payer";
import { fakeTurnkeyWalletDetails, fakeXUserId } from "./fake-turnkey.dev";
import { createAccountReader } from "./token-chain";
import { FAKE_STORAGE_IMAGE } from "./token-metadata";
import { createOpeningDependencies } from "./token-opening-runtime";
import { WalletMismatchError } from "./turnkey-wallet";

/**
 * The wiring from the test settings (test-env.ts): dev mocks, the fake Turnkey
 * organization and the fake permanent storage, on localnet. Until D's modules
 * replace the stubs in a worktree, there is nothing to wire: skipped.
 */
const opening = (() => {
  try {
    createAccountReader("http://127.0.0.1:1");
    return true;
  } catch (error) {
    return !String(error).includes("stub: D implements this");
  }
})();
const run = opening ? describe : describe.skip;

async function testPayer(): Promise<MessageSigner> {
  const keys = await generateKeyPair();
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    sign: (message) => signBytes(keys.privateKey, message),
  };
}

run("opening tokens' dependencies from the settings", () => {
  test("dev settings: the shared fake storage, its placeholder image, the given payer", async () => {
    const payer = await testPayer();
    const deps = await createOpeningDependencies({ benchPayer: payer });
    expect(deps.storage.kind).toBe("fake");
    expect(deps.image).toEqual(FAKE_STORAGE_IMAGE);
    expect(deps.sender.benchPayer).toBe(payer);
    // One fake storage per process: what one part uploads, another reads.
    const again = await createOpeningDependencies({ benchPayer: payer });
    expect(again.storage).toBe(deps.storage);
  });

  test("members come from the database: a malformed id is no member, without a query", async () => {
    const deps = await createOpeningDependencies({
      benchPayer: await testPayer(),
    });
    expect(await deps.loadMember("not-a-member")).toEqual({
      kind: "not-found",
    });
    expect(await deps.hasConnection("not-a-member")).toBe(false);
  });

  test("Turnkey's check (throttled) knows a dev member from their X id and catches a wrong wallet", async () => {
    const deps = await createOpeningDependencies({
      benchPayer: await testPayer(),
    });
    const xUserId = fakeXUserId("runtime_member");
    await deps.checkWithTurnkey({
      xUserId,
      wallet: await fakeTurnkeyWalletDetails(xUserId),
    });
    const other = await fakeTurnkeyWalletDetails(fakeXUserId("runtime_other"));
    await expect(
      deps.checkWithTurnkey({ xUserId, wallet: other })
    ).rejects.toBeInstanceOf(WalletMismatchError);
  }, 20_000);
});
