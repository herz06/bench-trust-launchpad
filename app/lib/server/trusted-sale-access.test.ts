import "./test-env";
import { beforeEach, describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import { findTokenStatePda, findTokenVaultPda } from "../../generated/bench";
import {
  createFakeChain,
  writeToken,
  type FakeChain,
} from "./test-token-chain";
import {
  checkDepositAccess,
  DEPOSIT_REFUSAL_STATUS,
  findBenchToken,
  MIN_DEPOSIT_LAMPORTS,
  type DepositAccessDependencies,
  type DepositRequester,
} from "./trusted-sale-access";

/** A distinct, valid address from a seed byte (a test stand-in, not necessarily on the curve). */
const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const BUYER_ID = "22222222-2222-4222-8222-222222222222";
const STRANGER_ID = "33333333-3333-4333-8333-333333333333";
const OWNER_WALLET = addressOf(11);
const BUYER_WALLET = addressOf(22);
const MINT = addressOf(44);
const URI = `https://arweave.net/${"A".repeat(43)}`;

const buyer: DepositRequester = {
  id: BUYER_ID,
  onboardedAt: new Date("2026-01-01T00:00:00Z"),
  walletCiphertext: "sealed",
};

let chain: FakeChain;
let calls: string[];

/** Dependencies over the in-memory chain: the owner and buyer are members, connected. */
function deps(
  overrides: Partial<DepositAccessDependencies> = {}
): DepositAccessDependencies {
  return {
    accounts: chain.reader,
    memberIdForWallet: async (wallet) => {
      calls.push("memberIdForWallet");
      return wallet === OWNER_WALLET
        ? OWNER_ID
        : wallet === BUYER_WALLET
          ? BUYER_ID
          : null;
    },
    areConnected: async (a, b) => {
      calls.push("areConnected");
      const pair = [a, b].sort().join(" ");
      return pair === [OWNER_ID, BUYER_ID].sort().join(" ");
    },
    memberWallet: async (id) => {
      calls.push("memberWallet");
      return id === BUYER_ID
        ? BUYER_WALLET
        : id === OWNER_ID
          ? OWNER_WALLET
          : null;
    },
    allow: () => true,
    ...overrides,
  };
}

const request = (
  overrides: Partial<Parameters<typeof checkDepositAccess>[0]> = {}
) => ({
  member: buyer,
  mint: MINT as string,
  lamports: MIN_DEPOSIT_LAMPORTS,
  ...overrides,
});

beforeEach(async () => {
  chain = createFakeChain();
  calls = [];
  await writeToken(chain, {
    owner: OWNER_WALLET,
    mint: MINT,
    number: 31,
    uri: URI,
  });
});

describe("who may deposit (docs/connections-and-approvals.md §5)", () => {
  test("a connection, depositing at least 0.001 SOL from their own wallet into an open sale", async () => {
    const [stateAddress] = await findTokenStatePda({ owner: OWNER_WALLET });
    const access = await checkDepositAccess(
      request({ lamports: 25_000_000n }),
      deps()
    );
    expect(access).toEqual({
      ok: true,
      member: { id: BUYER_ID },
      wallet: BUYER_WALLET,
      owner: { memberId: OWNER_ID, wallet: OWNER_WALLET },
      token: {
        address: stateAddress,
        owner: OWNER_WALLET,
        mint: MINT,
        number: 31,
        phase: 0,
      },
      lamports: 25_000_000n,
    });
    // The checks in the docs' order.
    expect(calls).toEqual([
      "memberIdForWallet",
      "areConnected",
      "memberWallet",
    ]);
    expect(MIN_DEPOSIT_LAMPORTS).toBe(1_000_000n);
  });

  test("1: signed in, onboarded, with a wallet", async () => {
    const refusal = async (member: DepositRequester | null) =>
      checkDepositAccess(request({ member }), deps());
    expect(await refusal(null)).toMatchObject({
      ok: false,
      code: "signed_out",
    });
    expect(await refusal({ ...buyer, onboardedAt: null })).toMatchObject({
      ok: false,
      code: "not_onboarded",
    });
    expect(await refusal({ ...buyer, walletCiphertext: null })).toMatchObject({
      ok: false,
      code: "no_wallet",
    });
    expect(await refusal({ ...buyer, walletCiphertext: "" })).toMatchObject({
      ok: false,
      code: "no_wallet",
    });
    // Nothing is read for a member who fails here.
    expect(chain.reads).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("rate-limited per member, before any chain or database work", async () => {
    const seen: string[] = [];
    const access = await checkDepositAccess(
      request(),
      deps({ allow: (id) => (seen.push(id), false) })
    );
    expect(access).toMatchObject({ ok: false, code: "rate_limited" });
    expect(seen).toEqual([BUYER_ID]);
    expect(chain.reads).toEqual([]);
  });

  test("2: a Bench token, found from its mint through its vault", async () => {
    const unknown = await checkDepositAccess(
      request({ mint: addressOf(45) }),
      deps()
    );
    expect(unknown).toMatchObject({ ok: false, code: "not_a_bench_token" });
    expect(calls).toEqual([]);
  });

  test("2: a token whose vault or token state isn't the program's own is no Bench token", async () => {
    const [vault] = await findTokenVaultPda({ mint: MINT });
    const [state] = await findTokenStatePda({ owner: OWNER_WALLET });
    const original = {
      vault: chain.accounts.get(vault)!,
      state: chain.accounts.get(state)!,
    };
    const tamper = async (edit: () => void) => {
      chain.set({
        ...original.vault,
        data: Uint8Array.from(original.vault.data),
      });
      chain.set({
        ...original.state,
        data: Uint8Array.from(original.state.data),
      });
      edit();
      return findBenchToken(chain.reader, MINT);
    };
    expect(await tamper(() => {})).not.toBeNull();
    // The vault isn't an SPL Token account.
    expect(
      await tamper(() => chain.set({ ...original.vault, owner: addressOf(1) }))
    ).toBeNull();
    // The vault holds another mint.
    expect(
      await tamper(() => {
        const data = Uint8Array.from(original.vault.data);
        data.set(new Uint8Array(32).fill(46), 0);
        chain.set({ ...original.vault, data });
      })
    ).toBeNull();
    // The token state belongs to another program.
    expect(
      await tamper(() => chain.set({ ...original.state, owner: addressOf(2) }))
    ).toBeNull();
    // Not a token state's discriminator.
    expect(
      await tamper(() => {
        const data = Uint8Array.from(original.state.data);
        data[0] ^= 0xff;
        chain.set({ ...original.state, data });
      })
    ).toBeNull();
    // A token state for another mint.
    expect(
      await tamper(() => {
        const data = Uint8Array.from(original.state.data);
        data.set(new Uint8Array(32).fill(47), 40);
        chain.set({ ...original.state, data });
      })
    ).toBeNull();
    // A token state naming another owner, so not at that owner's PDA.
    expect(
      await tamper(() => {
        const data = Uint8Array.from(original.state.data);
        data.set(new Uint8Array(32).fill(48), 8);
        chain.set({ ...original.state, data });
      })
    ).toBeNull();
  });

  test("2: the trusted sale must be open (any later phase refuses, even one this client doesn't know)", async () => {
    const [state] = await findTokenStatePda({ owner: OWNER_WALLET });
    const account = chain.accounts.get(state)!;
    for (const phase of [1, 2, 7]) {
      const data = Uint8Array.from(account.data);
      data[76] = phase;
      chain.set({ ...account, data });
      expect(await checkDepositAccess(request(), deps())).toMatchObject({
        ok: false,
        code: "sale_not_open",
      });
    }
    expect(calls).toEqual([]);
  });

  test("3: the owner must be a member (their wallet's keyed hash)", async () => {
    const access = await checkDepositAccess(
      request(),
      deps({ memberIdForWallet: async () => null })
    );
    expect(access).toMatchObject({ ok: false, code: "owner_unknown" });
  });

  test("4: never the owner's own trusted sale", async () => {
    const access = await checkDepositAccess(
      request({ member: { ...buyer, id: OWNER_ID } }),
      deps()
    );
    expect(access).toMatchObject({ ok: false, code: "own_token" });
    expect(calls).toEqual(["memberIdForWallet"]);
  });

  test("5: only the owner's connections", async () => {
    const access = await checkDepositAccess(
      request({ member: { ...buyer, id: STRANGER_ID } }),
      deps()
    );
    expect(access).toMatchObject({ ok: false, code: "not_connected" });
    expect(calls).toEqual(["memberIdForWallet", "areConnected"]);
  });

  test("6: the buyer wallet is the member's own, decrypted on the server", async () => {
    expect(
      await checkDepositAccess(
        request(),
        deps({ memberWallet: async () => null })
      )
    ).toMatchObject({ ok: false, code: "no_wallet" });
    expect(
      await checkDepositAccess(request({ wallet: addressOf(23) }), deps())
    ).toMatchObject({ ok: false, code: "not_own_wallet" });
    expect(
      await checkDepositAccess(request({ wallet: BUYER_WALLET }), deps())
    ).toMatchObject({ ok: true, wallet: BUYER_WALLET });
  });

  test("7: at least the technical minimum, 0.001 SOL", async () => {
    expect(
      await checkDepositAccess(
        request({ lamports: MIN_DEPOSIT_LAMPORTS - 1n }),
        deps()
      )
    ).toMatchObject({ ok: false, code: "below_minimum" });
    expect(
      await checkDepositAccess(
        request({ lamports: MIN_DEPOSIT_LAMPORTS }),
        deps()
      )
    ).toMatchObject({ ok: true });
  });

  test("a request that can't be read is refused before anything else", async () => {
    for (const bad of [
      { mint: "not-an-address" },
      { lamports: 0n },
      { lamports: -5n },
      { lamports: 2n ** 64n },
      { lamports: 1_000_000 as unknown as bigint },
    ]) {
      expect(await checkDepositAccess(request(bad), deps())).toMatchObject({
        ok: false,
        code: "bad_request",
      });
    }
    expect(chain.reads).toEqual([]);
  });

  test("refusals name no wallet, member or token, and every code has an HTTP status", async () => {
    const refusals = await Promise.all([
      checkDepositAccess(request({ member: null }), deps()),
      checkDepositAccess(
        request({ member: { ...buyer, id: STRANGER_ID } }),
        deps()
      ),
      checkDepositAccess(request({ wallet: addressOf(23) }), deps()),
      checkDepositAccess(request({ lamports: 5n }), deps()),
    ]);
    for (const refusal of refusals) {
      expect(refusal.ok).toBe(false);
      if (refusal.ok) continue;
      expect(DEPOSIT_REFUSAL_STATUS[refusal.code]).toBeGreaterThanOrEqual(400);
      for (const secret of [
        OWNER_WALLET,
        BUYER_WALLET,
        MINT,
        OWNER_ID,
        BUYER_ID,
        STRANGER_ID,
      ])
        expect(refusal.message).not.toContain(secret);
    }
  });

  test("database and RPC errors throw: they aren't a refusal", async () => {
    chain.failReads = true;
    await expect(checkDepositAccess(request(), deps())).rejects.toThrow(
      /RPC is down/
    );
    chain.failReads = false;
    await expect(
      checkDepositAccess(
        request(),
        deps({
          areConnected: async () => {
            throw new Error("database down");
          },
        })
      )
    ).rejects.toThrow(/database down/);
  });
});
