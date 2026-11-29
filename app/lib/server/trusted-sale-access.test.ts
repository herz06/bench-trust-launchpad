import "./test-env";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  findTokenStatePda,
  findTokenVaultPda,
  getTicketEncoder,
  getTokenStateDecoder,
  SalePhase,
  TICKET_SEED,
} from "../../generated/bench";
import { MIN_LEVEL_LAMPORTS, NO_LIMIT } from "../trusted-sale/seal";
import {
  createFakeChain,
  rentFor,
  writeToken,
  type FakeChain,
} from "./test-token-chain";
import {
  checkDepositAccess,
  DEPOSIT_REFUSAL_STATUS,
  findBenchToken,
  MIN_DEPOSIT_LAMPORTS,
  readTicket,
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
    memberBarred: async () => false,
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
    // Every member here has accepted the terms; a test says where not.
    acceptedTerms: async () => {
      calls.push("acceptedTerms");
      return true;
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

/** The time the tests' clock shows, and the moment of a close made a minute earlier. */
const NOW = 1_800_000_000n;
const CLOSED_AT = NOW - 60n;

/** The buyer's ticket in MINT's sale as the program writes it, holding `amount`. */
async function writeTicket(
  amount: bigint,
  overrides: { depositor?: Address; mint?: Address } = {}
) {
  const encoder = getAddressEncoder();
  const [address, bump] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: [TICKET_SEED, encoder.encode(MINT), encoder.encode(BUYER_WALLET)],
  });
  chain.set({
    address,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(121),
    executable: false,
    data: Uint8Array.from(
      getTicketEncoder().encode({
        depositor: overrides.depositor ?? BUYER_WALLET,
        mint: overrides.mint ?? MINT,
        amount,
        lastApprovalExpiresAt: 1_800_000_100n,
        bump,
        seal: new Uint8Array(32).fill(5),
      })
    ),
  });
  return address;
}

/** Rewrites the token state's phase byte and the time of its close (an i64 at offset 100). */
async function setPhase(phase: number, closedAt: bigint) {
  const [state] = await findTokenStatePda({ owner: OWNER_WALLET });
  const account = chain.accounts.get(state)!;
  const data = Uint8Array.from(account.data);
  data[76] = phase;
  new DataView(data.buffer).setBigInt64(100, closedAt, true);
  chain.set({ ...account, data });
}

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
      "acceptedTerms",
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

  test("1: the terms accepted as they stand now, asked after the rate limit and before the chain", async () => {
    const access = await checkDepositAccess(
      request(),
      deps({
        acceptedTerms: async (id) => (calls.push(`acceptedTerms ${id}`), false),
      })
    );
    expect(access).toEqual({
      ok: false,
      code: "terms_not_accepted",
      message: "Accept Bench's terms first",
    });
    expect(DEPOSIT_REFUSAL_STATUS.terms_not_accepted).toBe(403);
    expect(calls).toEqual([`acceptedTerms ${BUYER_ID}`]);
    expect(chain.reads).toEqual([]);

    // A rate-limited member isn't asked for, nor one who fails before.
    calls.length = 0;
    await checkDepositAccess(request(), deps({ allow: () => false }));
    await checkDepositAccess(
      request({ member: { ...buyer, onboardedAt: null } }),
      deps()
    );
    expect(calls).toEqual([]);

    // A database that can't be read is no refusal: it throws.
    await expect(
      checkDepositAccess(
        request(),
        deps({ acceptedTerms: () => Promise.reject(new Error("db down")) })
      )
    ).rejects.toThrow("db down");
  });

  test("2: a Bench token, found from its mint through its vault", async () => {
    const unknown = await checkDepositAccess(
      request({ mint: addressOf(45) }),
      deps()
    );
    expect(unknown).toMatchObject({ ok: false, code: "not_a_bench_token" });
    expect(calls).toEqual(["acceptedTerms"]);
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
    for (const phase of [1, 2, 7]) {
      await setPhase(phase, CLOSED_AT);
      expect(
        await checkDepositAccess(request(), deps({ now: () => NOW }))
      ).toMatchObject({
        ok: false,
        code: "sale_not_open",
      });
    }
    expect(calls).toEqual(["acceptedTerms", "acceptedTerms", "acceptedTerms"]);
  });

  test("2: a close that lapsed (7 days old) counts as open again, as in the program", async () => {
    expect(CLOSE_LAPSE).toBe(7n * 24n * 60n * 60n);
    await setPhase(SalePhase.Closed, CLOSED_AT);
    const at = (now: bigint) =>
      checkDepositAccess(request(), deps({ now: () => now }));
    // Closed up to the last second before the lapse.
    for (const now of [CLOSED_AT, NOW, CLOSED_AT + CLOSE_LAPSE - 1n])
      expect(await at(now)).toMatchObject({
        ok: false,
        code: "sale_not_open",
      });
    // From 7 days on the program reopens it on the next deposit or withdrawal.
    for (const now of [CLOSED_AT + CLOSE_LAPSE, CLOSED_AT + 2n * CLOSE_LAPSE])
      expect(await at(now)).toMatchObject({
        ok: true,
        wallet: BUYER_WALLET,
        token: { mint: MINT, phase: 0 },
      });
    // The token state itself still stores the close: nothing was sent.
    const [state] = await findTokenStatePda({ owner: OWNER_WALLET });
    expect(
      getTokenStateDecoder().decode(chain.accounts.get(state)!.data)
    ).toMatchObject({ phase: SalePhase.Closed, closedAt: CLOSED_AT });
  });

  test("2: only a close lapses: a live token stays live, an unknown phase stays what it is", async () => {
    const longAfter = CLOSED_AT + 10n * CLOSE_LAPSE;
    for (const phase of [SalePhase.Live, 7]) {
      await setPhase(phase, CLOSED_AT);
      expect(
        await checkDepositAccess(request(), deps({ now: () => longAfter }))
      ).toMatchObject({ ok: false, code: "sale_not_open" });
      expect(
        await findBenchToken(chain.reader, MINT, undefined, longAfter)
      ).toMatchObject({ phase });
    }
  });

  test("findBenchToken reads the phase in force: at the time given, or by this machine's clock", async () => {
    await setPhase(SalePhase.Closed, CLOSED_AT);
    const at = async (now?: bigint) =>
      (await findBenchToken(chain.reader, MINT, undefined, now))?.phase;
    expect(await at(CLOSED_AT + CLOSE_LAPSE - 1n)).toBe(SalePhase.Closed);
    expect(await at(CLOSED_AT + CLOSE_LAPSE)).toBe(SalePhase.Open);
    // Without a time: a close 8 days ago has lapsed, one 6 days ago hasn't.
    const today = BigInt(Math.floor(Date.now() / 1000));
    const day = 24n * 60n * 60n;
    await setPhase(SalePhase.Closed, today - 8n * day);
    expect(await at()).toBe(SalePhase.Open);
    await setPhase(SalePhase.Closed, today - 6n * day);
    expect(await at()).toBe(SalePhase.Closed);
    // An open sale is open at any time.
    await setPhase(SalePhase.Open, 0n);
    expect(await at(0n)).toBe(SalePhase.Open);
    expect(await at()).toBe(SalePhase.Open);
  });

  test("3: the owner must be a member (their wallet's keyed hash)", async () => {
    const access = await checkDepositAccess(
      request(),
      deps({ memberIdForWallet: async () => null })
    );
    expect(access).toMatchObject({ ok: false, code: "owner_unknown" });
  });

  // The verification round's N-26: a bar stops the owner's sale too.
  test("3: a barred owner's sale takes no deposits", async () => {
    const asked: string[] = [];
    const access = await checkDepositAccess(
      request(),
      deps({
        memberBarred: async (memberId) => {
          asked.push(memberId);
          return memberId === OWNER_ID;
        },
      })
    );
    expect(access).toMatchObject({ ok: false, code: "owner_barred" });
    expect(asked).toEqual([OWNER_ID]);
  });

  test("4: never the owner's own trusted sale", async () => {
    const access = await checkDepositAccess(
      request({ member: { ...buyer, id: OWNER_ID } }),
      deps()
    );
    expect(access).toMatchObject({ ok: false, code: "own_token" });
    expect(calls).toEqual(["acceptedTerms", "memberIdForWallet"]);
  });

  test("5: only the owner's connections", async () => {
    const access = await checkDepositAccess(
      request({ member: { ...buyer, id: STRANGER_ID } }),
      deps()
    );
    expect(access).toMatchObject({ ok: false, code: "not_connected" });
    expect(calls).toEqual([
      "acceptedTerms",
      "memberIdForWallet",
      "areConnected",
    ]);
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
    const ticket = await writeTicket(5_000_000n);
    for (const lamports of [1n, MIN_DEPOSIT_LAMPORTS - 1n])
      expect(
        await checkDepositAccess(request({ lamports }), deps())
      ).toMatchObject({ ok: false, code: "below_minimum" });
    expect(
      await checkDepositAccess(
        request({ lamports: MIN_DEPOSIT_LAMPORTS }),
        deps()
      )
    ).toMatchObject({ ok: true });
    // The member's ticket is read only for a deposit of 0.
    expect(chain.reads).not.toContain(ticket);
  });

  test("7: a deposit of 0 seals an order anew, with a new level: only once the member's ticket holds SOL", async () => {
    const zero = () => checkDepositAccess(request({ lamports: 0n }), deps());
    // No ticket, an empty one, or one that isn't the program's.
    expect(await zero()).toEqual({
      ok: false,
      code: "no_ticket",
      message:
        "You have no deposit in this trusted sale to change the level of",
    });
    expect(DEPOSIT_REFUSAL_STATUS.no_ticket).toBe(404);
    const ticket = await writeTicket(0n);
    expect(await zero()).toMatchObject({ ok: false, code: "no_ticket" });
    // Another depositor's or another token's ticket at that address (no
    // program would write one): not the member's deposit.
    await writeTicket(5_000_000n, { depositor: addressOf(23) });
    expect(await zero()).toMatchObject({ ok: false, code: "no_ticket" });
    await writeTicket(5_000_000n, { mint: addressOf(45) });
    expect(await zero()).toMatchObject({ ok: false, code: "no_ticket" });
    // Holding SOL: allowed, with the ticket read once, after every other check.
    await writeTicket(5_000_000n);
    calls.length = 0;
    const before = chain.reads.length;
    expect(await zero()).toMatchObject({
      ok: true,
      wallet: BUYER_WALLET,
      lamports: 0n,
    });
    expect(chain.reads.slice(before).filter((at) => at === ticket)).toEqual([
      ticket,
    ]);
    expect(calls).toEqual([
      "acceptedTerms",
      "memberIdForWallet",
      "areConnected",
      "memberWallet",
    ]);
    // The program's own ticket at another program's address isn't one.
    const account = chain.accounts.get(ticket)!;
    chain.set({ ...account, owner: addressOf(3) });
    expect(await zero()).toMatchObject({ ok: false, code: "no_ticket" });
    expect(await readTicket(chain.reader, ticket)).toBeNull();
  });

  test("7: a deposit of 0 is checked after the others: a stranger's is refused as a stranger's, with nothing read of a ticket", async () => {
    const ticket = await writeTicket(5_000_000n);
    expect(
      await checkDepositAccess(
        request({ lamports: 0n, member: { ...buyer, id: STRANGER_ID } }),
        deps()
      )
    ).toMatchObject({ ok: false, code: "not_connected" });
    expect(chain.reads).not.toContain(ticket);
  });

  test("7: the order's trust level, where one is named: No limit, or at least 0.001 SOL", async () => {
    const at = (level: bigint) =>
      checkDepositAccess(request({ lamports: 25_000_000n, level }), deps());
    for (const level of [
      NO_LIMIT,
      MIN_LEVEL_LAMPORTS,
      MIN_LEVEL_LAMPORTS + 1n,
      40n * 1_000_000_000n,
      NO_LIMIT - 1n,
    ])
      expect(await at(level)).toMatchObject({ ok: true });
    for (const level of [0n, 1n, MIN_LEVEL_LAMPORTS - 1n])
      expect(await at(level)).toEqual({
        ok: false,
        code: "level_below_minimum",
        message: "A trust level is at least 0.001 SOL, or No limit",
      });
    expect(DEPOSIT_REFUSAL_STATUS.level_below_minimum).toBe(400);
    expect(MIN_LEVEL_LAMPORTS).toBe(MIN_DEPOSIT_LAMPORTS);
    // A level change of 0 SOL is held to the same rule.
    await writeTicket(5_000_000n);
    expect(
      await checkDepositAccess(
        request({ lamports: 0n, level: MIN_LEVEL_LAMPORTS - 1n }),
        deps()
      )
    ).toMatchObject({ ok: false, code: "level_below_minimum" });
    expect(
      await checkDepositAccess(
        request({ lamports: 0n, level: NO_LIMIT }),
        deps()
      )
    ).toMatchObject({ ok: true });
    // The relay names no level: it checks the approval's seal instead.
    expect(await checkDepositAccess(request(), deps())).toMatchObject({
      ok: true,
    });
  });

  test("a request that can't be read is refused before anything else", async () => {
    for (const bad of [
      { mint: "not-an-address" },
      { lamports: -5n },
      { lamports: 2n ** 64n },
      { lamports: 1_000_000 as unknown as bigint },
      { level: -1n },
      { level: 2n ** 64n },
      { level: 1_000_000 as unknown as bigint },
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
      checkDepositAccess(request({ lamports: 0n }), deps()),
      checkDepositAccess(request({ level: 5n }), deps()),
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
