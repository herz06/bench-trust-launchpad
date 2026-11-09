import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  signBytes,
} from "@solana/kit";
import type { MessageSigner } from "./bench-payer";
import { fakeTurnkeyWalletDetails, fakeXUserId } from "./fake-turnkey.dev";
import { FAKE_STORAGE_IMAGE } from "./token-metadata";
import {
  createOpeningDependencies,
  UPLOAD_READ_BACK,
} from "./token-opening-runtime";
import { WalletMismatchError } from "./turnkey-wallet";

/**
 * The wiring from the test settings (test-env.ts): dev mocks, the fake Turnkey
 * organization and the fake permanent storage, on localnet.
 */

async function testPayer(): Promise<MessageSigner> {
  const keys = await generateKeyPair();
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    sign: (message) => signBytes(keys.privateKey, message),
  };
}

describe("opening tokens' dependencies from the settings", () => {
  test("dev settings: the shared fake storage, its placeholder image, the given payer", async () => {
    const payer = await testPayer();
    const deps = await createOpeningDependencies({ benchPayer: payer });
    expect(deps.storage.kind).toBe("fake");
    expect(deps.image).toEqual(FAKE_STORAGE_IMAGE);
    expect(deps.sender.benchPayer).toBe(payer);
    // arweave.net may take minutes to serve a fresh upload (measured on devnet).
    expect(deps.uploadVerify).toEqual(UPLOAD_READ_BACK);
    expect(UPLOAD_READ_BACK.timeoutMs).toBeGreaterThanOrEqual(15 * 60_000);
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
