/**
 * The owner's pull and fee claim, on the AMM the token's launch record names
 * (app/lib/amm/pull.ts, fees.ts), and what the owner's browser reads and
 * checks for a token on DLMM Pro (app/lib/pull/chain.ts: loadPullInput,
 * app/lib/claim-fees/chain.ts: loadClaimable, app/lib/claim-fees/client.ts:
 * checkPreparedClaim). On DAMM v2 the bytes are exactly the ones its own
 * builders make. Against accounts the real program recorded
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json), in fake readers:
 *   bun test app/lib/amm/pull-and-fees.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  findBenchFeesPda,
  findPullKeysPda,
  findTokenStatePda,
  getDlmmPoolEncoder,
  getLaunchRecordEncoder,
  getPullKeysEncoder,
  getTokenStateEncoder,
  LAUNCH_SEED,
  SalePhase,
} from "../../generated/bench";
import { loadClaimable, type FeeChainReader } from "../claim-fees/chain";
import { checkPreparedClaim } from "../claim-fees/client";
import { previewFees } from "../claim-fees/preview";
import {
  buildClaimFeesInstruction,
  buildClaimFeesTransaction,
  CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  CLAIM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  compileClaimFeesTransaction,
} from "../claim-fees/transactions";
import { DLMM_POOL_HEADER_SIZE } from "../dlmm/accounts";
import {
  dlmmPoolAccountsOf,
  findDlmmPoolRecordAddress,
  findDlmmTokenAccounts,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import {
  buildDlmmClaimFeesInstruction,
  DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/claim";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { poolOfTokenState } from "../dlmm/test-pools";
import { loadMyToken } from "../my-token/load";
import {
  buildDlmmWithdrawAllInstruction,
  DLMM_PULL_COMPUTE_UNIT_LIMIT,
  DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/pull";
import { createSoftwarePasskeyFromSeed } from "../pull-keys/software-passkey.dev";
import { loadPullInput, type PullChainReader } from "../pull/chain";
import type { PullPageConfig } from "../pull/client";
import {
  buildPullTransaction,
  buildWithdrawAllInstruction,
  compilePullTransaction,
  PULL_COMPUTE_UNIT_LIMIT,
  PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../pull/transactions";
import { buildClaimFeesTransactionFor, claimFeesPlanFor } from "./fees";
import { buildPullTransactionFor, pullPlanFor } from "./pull";

const CLAIM = vectors.claims[0];
const TOKEN = vectors.tokens.find((token) => token.name === CLAIM.token)!;
const MINT = address(TOKEN.mint);
const OWNER = address("7Yz5mVEGoR9YEnmQTMPZPqQ6Xc7pLRLqqSJbKqz9T6nV");
const PAYER = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
const SYSTEM = address("11111111111111111111111111111111");
const CLOCK = address("SysvarC1ock11111111111111111111111111111111");
const SYSVARS = address("Sysvar1111111111111111111111111111111111111");
const BLOCKHASH = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi" as Blockhash;
const LIFETIME = { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n };
const NO_KEY = new Uint8Array(33);
const RENT = 890_880n;
const CHAIN_TIME = 1_800_000_123n;
/** Where DLMM Pro marks that the pool's access rule reached its target. */
const OPENED_AT = DLMM_POOL_HEADER_SIZE + 96 + 17;
/** The pool's status, what Meteora's operators switched off (dlmm/accounts.ts: `poolStatus`, a u16). */
const POOL_STATUS_AT = 566;
/** What waits for the owner in the token's SOL vault unless a test says otherwise. */
const WAITING = 5_000_000n;

const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));
const ACCOUNTS: DlmmPoolAccounts = await dlmmPoolAccountsOf({
  pool: address(TOKEN.pool),
  oracle: address(TOKEN.oracle),
  reserveX: address(TOKEN.reserveX),
  reserveY: address(TOKEN.reserveY),
  position: address(TOKEN.position),
  positionNftAccount: address(TOKEN.positionNftAccount),
  tickArrayLower: address(TOKEN.floorTickArray),
  tickArrayUpper: address(TOKEN.topTickArray),
});
const APPROVAL = {
  expiresAt: 1_800_000_500n,
  clientData: { __kind: "Standard" as const },
};
const ORIGIN = "http://localhost:3002";
const passkey = await createSoftwarePasskeyFromSeed(ORIGIN, "the owner");
const CONFIG: PullPageConfig = {
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer: PAYER,
  rpId: "localhost",
  origin: ORIGIN,
  tip: null,
};

const DAMM_AT = {
  venue: { amm: "damm" as const, mint: MINT, pool: address(TOKEN.pool) },
  dlmm: null,
};
const DLMM_AT = {
  venue: { amm: "dlmm" as const, mint: MINT, pool: ACCOUNTS.pool },
  dlmm: ACCOUNTS,
};

/** An instruction's program, accounts (address and role) and data: what goes on the chain, without signer objects. */
const plain = (instruction: Instruction) => ({
  programAddress: instruction.programAddress,
  accounts: (instruction.accounts ?? []).map(({ address, role }) => ({
    address,
    role,
  })),
  data: new Uint8Array(instruction.data ?? []),
});
/** A plan with its instruction made plain. */
const plainPlan = <T extends { instruction: Instruction }>(plan: T) => ({
  ...plan,
  instruction: plain(plan.instruction),
});

describe("the pull, on the token's AMM", () => {
  test("DAMM v2: withdraw_all with DAMM v2's budget, and exactly the bytes of its own builder", async () => {
    const plan = await pullPlanFor(DAMM_AT, {
      payer: PAYER,
      owner: OWNER,
      approval: APPROVAL,
    });
    expect(plainPlan(plan)).toEqual({
      instruction: plain(
        await buildWithdrawAllInstruction({
          payer: PAYER,
          owner: OWNER,
          mint: MINT,
          pool: DAMM_AT.venue.pool,
          approval: APPROVAL,
        })
      ),
      computeUnitLimit: PULL_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });
    const signed = {
      signature: {
        publicKey: passkey.publicKey,
        signature: new Uint8Array(64),
        message: new Uint8Array(32),
      },
      approval: APPROVAL,
    };
    const context = {
      programId: BENCH_PROGRAM_ADDRESS,
      benchPayer: PAYER,
      owner: OWNER,
      lifetime: LIFETIME,
      tip: null,
    };
    expect(
      await buildPullTransactionFor({ ...context, ...DAMM_AT }, signed)
    ).toBe(
      await buildPullTransaction(
        { ...context, mint: MINT, pool: DAMM_AT.venue.pool },
        signed
      )
    );
  });

  test("DLMM Pro: dlmm_withdraw_all with DLMM Pro's budget; never without the pool's own accounts", async () => {
    expect(
      plainPlan(
        await pullPlanFor(DLMM_AT, {
          payer: PAYER,
          owner: OWNER,
          approval: APPROVAL,
        })
      )
    ).toEqual({
      instruction: plain(
        await buildDlmmWithdrawAllInstruction({
          payer: PAYER,
          owner: OWNER,
          mint: MINT,
          accounts: ACCOUNTS,
          approval: APPROVAL,
        })
      ),
      computeUnitLimit: DLMM_PULL_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });
    expect(DLMM_PULL_COMPUTE_UNIT_LIMIT).toBe(450_000);
    for (const dlmm of [null, { ...ACCOUNTS, pool: SYSTEM }])
      await expect(
        pullPlanFor(
          { ...DLMM_AT, dlmm },
          { payer: PAYER, owner: OWNER, approval: APPROVAL }
        )
      ).rejects.toThrow();
    // The transaction: exactly the pull's shape (compilePullTransaction)
    // around DLMM Pro's own instruction and budget.
    const signed = {
      signature: {
        publicKey: passkey.publicKey,
        signature: new Uint8Array(64),
        message: new Uint8Array(32),
      },
      approval: APPROVAL,
    };
    const context = {
      programId: BENCH_PROGRAM_ADDRESS,
      benchPayer: PAYER,
      owner: OWNER,
      lifetime: LIFETIME,
      tip: null,
    };
    expect(
      await buildPullTransactionFor({ ...context, ...DLMM_AT }, signed)
    ).toBe(
      compilePullTransaction(context, signed, {
        instruction: await buildDlmmWithdrawAllInstruction({
          payer: PAYER,
          owner: OWNER,
          mint: MINT,
          accounts: ACCOUNTS,
          approval: APPROVAL,
        }),
        computeUnitLimit: DLMM_PULL_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit: DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      })
    );
  });
});

describe("the fee claim, on the token's AMM", () => {
  test("DAMM v2: claim_fees with DAMM v2's budget, and exactly the bytes of its own builder", async () => {
    expect(
      plainPlan(await claimFeesPlanFor(DAMM_AT, { payer: PAYER, owner: OWNER }))
    ).toEqual({
      instruction: plain(
        await buildClaimFeesInstruction({
          payer: PAYER,
          owner: OWNER,
          mint: MINT,
          pool: DAMM_AT.venue.pool,
        })
      ),
      computeUnitLimit: CLAIM_FEES_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: CLAIM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });
    const input = { benchPayer: PAYER, owner: OWNER, lifetime: LIFETIME };
    const viaVenue = await buildClaimFeesTransactionFor({
      ...input,
      ...DAMM_AT,
    });
    const own = await buildClaimFeesTransaction({
      ...input,
      mint: MINT,
      pool: DAMM_AT.venue.pool,
    });
    expect(new Uint8Array(viaVenue.messageBytes)).toEqual(
      new Uint8Array(own.messageBytes)
    );
  });

  test("DLMM Pro: dlmm_claim_fees with DLMM Pro's budget; never without the pool's own accounts", async () => {
    expect(
      plainPlan(await claimFeesPlanFor(DLMM_AT, { payer: PAYER, owner: OWNER }))
    ).toEqual({
      instruction: plain(
        await buildDlmmClaimFeesInstruction({
          payer: PAYER,
          owner: OWNER,
          mint: MINT,
          accounts: ACCOUNTS,
        })
      ),
      computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });
    for (const dlmm of [null, { ...ACCOUNTS, pool: SYSTEM }])
      await expect(
        claimFeesPlanFor({ ...DLMM_AT, dlmm }, { payer: PAYER, owner: OWNER })
      ).rejects.toThrow();
    // The transaction: exactly the claim's shape (compileClaimFeesTransaction)
    // around DLMM Pro's own instruction and budget.
    const input = { benchPayer: PAYER, owner: OWNER, lifetime: LIFETIME };
    const viaVenue = await buildClaimFeesTransactionFor({
      ...input,
      ...DLMM_AT,
    });
    const own = compileClaimFeesTransaction(input, {
      instruction: await buildDlmmClaimFeesInstruction({
        payer: PAYER,
        owner: OWNER,
        mint: MINT,
        accounts: ACCOUNTS,
      }),
      computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });
    expect(new Uint8Array(viaVenue.messageBytes)).toEqual(
      new Uint8Array(own.messageBytes)
    );
  });

  test("the owner's browser signs only the claim of the AMM it read: a DLMM Pro claim for a DLMM Pro token, and no DAMM v2 claim for it, nor the other way round", async () => {
    const input = { benchPayer: PAYER, owner: OWNER, lifetime: LIFETIME };
    const wire = async (at: typeof DAMM_AT | typeof DLMM_AT) =>
      getBase64EncodedWireTransaction(
        await buildClaimFeesTransactionFor({ ...input, ...at })
      );
    const askedDlmm = {
      wallet: OWNER,
      mint: MINT,
      pool: ACCOUNTS.pool,
      dlmm: ACCOUNTS,
    };
    const askedDamm = { wallet: OWNER, mint: MINT, pool: ACCOUNTS.pool };
    // It answers the wallet that is to sign: the owner's.
    expect(await checkPreparedClaim(await wire(DLMM_AT), askedDlmm)).toBe(
      OWNER
    );
    expect(await checkPreparedClaim(await wire(DAMM_AT), askedDamm)).toBe(
      OWNER
    );
    await expect(
      checkPreparedClaim(await wire(DAMM_AT), askedDlmm)
    ).rejects.toMatchObject({ code: "wrong_transaction" });
    await expect(
      checkPreparedClaim(await wire(DLMM_AT), askedDamm)
    ).rejects.toMatchObject({ code: "wrong_transaction" });
    // The pool's accounts the browser read, not others.
    await expect(
      checkPreparedClaim(await wire(DLMM_AT), {
        ...askedDlmm,
        dlmm: {
          ...ACCOUNTS,
          tickArrayLower: ACCOUNTS.tickArrayUpper,
          tickArrayUpper: ACCOUNTS.tickArrayLower,
        },
      })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
  });

  test("the owner's browser signs only the DLMM Pro claim of the pool's accounts it read", async () => {
    const input = { benchPayer: PAYER, owner: OWNER, lifetime: LIFETIME };
    const wire = async (dlmm: DlmmPoolAccounts) =>
      getBase64EncodedWireTransaction(
        await buildClaimFeesTransactionFor({
          ...input,
          venue: { amm: "dlmm", mint: MINT, pool: dlmm.pool },
          dlmm,
        })
      );
    const asked = {
      wallet: OWNER,
      mint: MINT,
      pool: ACCOUNTS.pool,
      dlmm: ACCOUNTS,
    };
    // It answers the wallet that is to sign: the owner's.
    expect(await checkPreparedClaim(await wire(ACCOUNTS), asked)).toBe(OWNER);
    // Each of the pool's accounts the claim names is the one the browser
    // read: another in any of them is refused, and so are two swapped.
    for (const name of [
      "reserveX",
      "reserveY",
      "position",
      "positionNftAccount",
      "tickArrayLower",
      "tickArrayUpper",
    ] as const) {
      const other: DlmmPoolAccounts = { ...ACCOUNTS };
      other[name] = SYSTEM;
      await expect(
        checkPreparedClaim(await wire(other), asked)
      ).rejects.toMatchObject({ code: "wrong_transaction" });
    }
    await expect(
      checkPreparedClaim(
        await wire({
          ...ACCOUNTS,
          tickArrayLower: ACCOUNTS.tickArrayUpper,
          tickArrayUpper: ACCOUNTS.tickArrayLower,
        }),
        asked
      )
    ).rejects.toMatchObject({ code: "wrong_transaction" });
    // What the browser read is what it holds Bench to: the same claim
    // against other accounts read is refused too.
    await expect(
      checkPreparedClaim(await wire(ACCOUNTS), {
        ...asked,
        dlmm: { ...ACCOUNTS, position: SYSTEM },
      })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
  });
});

/** A chain of accounts for a live token of OWNER's on DLMM Pro, for the owner's browser. */
async function dlmmChain(
  options: {
    restartPending?: boolean;
    record?: "missing" | "other-pool" | "other-position" | "other-mint";
    amm?: number;
    opened?: boolean;
    /** The pool's status bits: what Meteora's operators switched off. */
    paused?: number;
    poolOwner?: Address;
    keys?: boolean;
    /** What waits for the owner in the token's SOL vault, above its rent. */
    waiting?: bigint;
    /** What the owner's wallet holds. */
    walletLamports?: bigint;
  } = {}
) {
  const accounts = new Map<
    Address,
    { owner: Address; lamports: bigint; data: Uint8Array }
  >();
  const write = (
    at: Address,
    data: Uint8Array,
    owner: Address = BENCH_PROGRAM_ADDRESS,
    lamports = 1_000_000n
  ) => accounts.set(at, { owner, lamports, data });
  const clock = new Uint8Array(40);
  new DataView(clock.buffer).setBigInt64(32, CHAIN_TIME, true);
  write(CLOCK, clock, SYSVARS);
  write(OWNER, new Uint8Array(), SYSTEM, options.walletLamports ?? 2_000_000n);
  const [tokenState] = await findTokenStatePda({ owner: OWNER });
  write(
    tokenState,
    Uint8Array.from(
      getTokenStateEncoder().encode({
        owner: OWNER,
        mint: MINT,
        number: 33,
        phase: SalePhase.Live,
        createdAt: 1_794_000_000n,
        bump: 255,
        tokenVaultBump: 255,
        saleVaultBump: 255,
        presaleTotal: 30_000_001n,
        depositors: 2,
        closedAt: 1_794_100_000n,
        reopenedAt: 0n,
        reserved: new Uint8Array(36),
      })
    )
  );
  const [launchRecord] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: [LAUNCH_SEED, getAddressEncoder().encode(MINT)],
  });
  write(
    launchRecord,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint: MINT,
        pool: ACCOUNTS.pool,
        position: ACCOUNTS.position,
        launchedAt: 1_794_100_600n,
        tokensBought: 1_000_000n,
        unpaidTickets: 0,
        bump: 255,
        payoutVaultBump: 255,
        positionNftMintBump: 255,
        restartPending: options.restartPending ?? false,
        pulls: 1,
        lastPullAt: 0n,
        amm: options.amm ?? 1,
        reserved: new Uint8Array(50),
      })
    )
  );
  if (options.record !== "missing")
    write(
      await findDlmmPoolRecordAddress(MINT),
      Uint8Array.from(
        getDlmmPoolEncoder().encode({
          mint: options.record === "other-mint" ? SYSTEM : MINT,
          pool: options.record === "other-pool" ? SYSTEM : ACCOUNTS.pool,
          oracle: ACCOUNTS.oracle,
          reserveX: ACCOUNTS.reserveX,
          reserveY: ACCOUNTS.reserveY,
          position:
            options.record === "other-position" ? SYSTEM : ACCOUNTS.position,
          positionNftAccount: ACCOUNTS.positionNftAccount,
          tickArrayLower: ACCOUNTS.tickArrayLower,
          tickArrayUpper: ACCOUNTS.tickArrayUpper,
          floorSqrtPrice: BigInt(vectors.template.floorSqrtPrice),
          floorTick: vectors.template.floorTick,
          topTick: vectors.template.topTick,
          tickSpacing: vectors.template.tickSpacing,
          orderLamports: BigInt(vectors.template.orderLamports),
          orderSaleTokens: BigInt(vectors.template.orderSaleTokens),
          createdAt: 1_794_100_500n,
          bump: 255,
          positionNftMintBump: 255,
          orderNftMintBump: 255,
          reserved: new Uint8Array(64),
        })
      )
    );
  const pool = poolOfTokenState(bytes(CLAIM.pool), tokenState);
  if (options.opened) pool[OPENED_AT] = 1;
  if (options.paused !== undefined)
    new DataView(pool.buffer).setUint16(POOL_STATUS_AT, options.paused, true);
  write(
    ACCOUNTS.pool,
    pool,
    options.poolOwner ?? DLMM_PRO_PROGRAM_ADDRESS,
    RENT
  );
  write(
    ACCOUNTS.tickArrayLower,
    bytes(CLAIM.floorTickArray),
    DLMM_PRO_PROGRAM_ADDRESS
  );
  write(
    ACCOUNTS.tickArrayUpper,
    bytes(CLAIM.topTickArray),
    DLMM_PRO_PROGRAM_ADDRESS
  );
  write(ACCOUNTS.position, bytes(CLAIM.position), DLMM_PRO_PROGRAM_ADDRESS);
  const { saleVault } = await findDlmmTokenAccounts({
    owner: OWNER,
    mint: MINT,
  });
  write(
    saleVault,
    new Uint8Array(),
    SYSTEM,
    RENT + (options.waiting ?? WAITING)
  );
  const [benchFees] = await findBenchFeesPda();
  write(benchFees, new Uint8Array(), BENCH_PROGRAM_ADDRESS, RENT);
  if (options.keys !== false) {
    const [pullKeys] = await findPullKeysPda({ owner: OWNER });
    write(
      pullKeys,
      Uint8Array.from(
        getPullKeysEncoder().encode({
          owner: OWNER,
          keys: [passkey.publicKey, NO_KEY, NO_KEY, NO_KEY],
          keyCount: 1,
          counter: 3n,
          recoveryKey: NO_KEY,
          recoveryStartedAt: 0n,
          bump: 254,
        })
      )
    );
  }
  const requests: Address[][] = [];
  const pullReader: PullChainReader = {
    account: async (at) => accounts.get(at) ?? null,
    latestBlockhash: async () => LIFETIME,
    walletMinimum: async () => RENT,
  };
  const feeReader: FeeChainReader = {
    async accounts(addresses) {
      requests.push([...addresses]);
      return addresses.map((at) => accounts.get(at) ?? null);
    },
    rentMinimum: async () => RENT,
  };
  return { pullReader, feeReader, requests };
}

describe("what the owner's browser reads of a token on DLMM Pro", () => {
  test("ready to pull: the pool's accounts from the token's DLMM Pro record ride along; DAMM v2's restart flag doesn't count there", async () => {
    for (const restartPending of [false, true]) {
      const c = await dlmmChain({ restartPending });
      const loaded = await loadPullInput(c.pullReader, CONFIG, OWNER);
      expect(loaded.status).toBe("ready");
      if (loaded.status !== "ready") return;
      expect(loaded.input.dlmm).toEqual(ACCOUNTS);
      expect(loaded.input.pool).toBe(ACCOUNTS.pool);
      expect(loaded.pulls).toBe(1);
    }
  });

  test("without a passkey: nothing to approve a pull with, and the pool's accounts still come along for the claim", async () => {
    const c = await dlmmChain({ keys: false });
    expect(await loadPullInput(c.pullReader, CONFIG, OWNER)).toEqual({
      status: "no-pull-keys",
      mint: MINT,
      pool: ACCOUNTS.pool,
      pulls: 1,
      dlmm: ACCOUNTS,
    });
  });

  test("a pool DLMM Pro opened: pulls have ended, with or without a passkey; a pool that isn't DLMM Pro's account isn't read as opened", async () => {
    for (const keys of [true, false]) {
      const c = await dlmmChain({ opened: true, keys });
      expect(await loadPullInput(c.pullReader, CONFIG, OWNER)).toEqual({
        status: "pool-opened",
        mint: MINT,
        pool: ACCOUNTS.pool,
        pulls: 1,
        dlmm: ACCOUNTS,
      });
    }
    const foreign = await dlmmChain({ opened: true, poolOwner: SYSTEM });
    expect(
      (await loadPullInput(foreign.pullReader, CONFIG, OWNER)).status
    ).toBe("ready");
  });

  test("a DLMM Pro record that's missing or isn't the one the launch record names, or an AMM this app doesn't know: no pull", async () => {
    for (const record of [
      "missing",
      "other-pool",
      "other-position",
      "other-mint",
    ] as const) {
      const c = await dlmmChain({ record });
      expect(await loadPullInput(c.pullReader, CONFIG, OWNER)).toEqual({
        status: "not-live",
        mint: MINT,
        sale: null,
      });
    }
    const unknown = await dlmmChain({ amm: 9 });
    expect(
      (await loadPullInput(unknown.pullReader, CONFIG, OWNER)).status
    ).toBe("not-live");
  });

  test("what a claim would pay: the recorded claim's fees, split as a claim splits them, with what waits in the SOL vault, in one request", async () => {
    const c = await dlmmChain();
    const claimable = await loadClaimable(c.feeReader, BENCH_PROGRAM_ADDRESS, {
      owner: OWNER,
      mint: MINT,
      pool: ACCOUNTS.pool,
      dlmm: ACCOUNTS,
    });
    const preview = previewFees({
      fees: BigInt(CLAIM.feesLamports),
      saleVaultLamports: RENT + 5_000_000n,
      benchFeesLamports: RENT,
      rentMinimum: RENT,
    });
    expect(claimable).toEqual({
      ...preview,
      walletLamports: 2_000_000n,
      rentMinimum: RENT,
      refusal: null,
      payable: true,
    });
    expect(c.requests).toHaveLength(1);
    expect(c.requests[0]).toHaveLength(7);
  });

  test("a pool DLMM Pro opened: its fees are no longer claimed, and what waits in the vault is the owner's claim, marked as such", async () => {
    const c = await dlmmChain({ opened: true });
    expect(await claimOf(c)).toEqual({
      fees: 0n,
      bench: 0n,
      waiting: WAITING,
      owner: WAITING,
      walletLamports: 2_000_000n,
      rentMinimum: RENT,
      refusal: null,
      payable: true,
      opened: true,
    });
    // One request, as for any other pool.
    expect(c.requests).toEqual([
      [
        ACCOUNTS.pool,
        ACCOUNTS.tickArrayLower,
        ACCOUNTS.tickArrayUpper,
        ACCOUNTS.position,
        (await findDlmmTokenAccounts({ owner: OWNER, mint: MINT })).saleVault,
        (await findBenchFeesPda())[0],
        OWNER,
      ],
    ]);
    // A pool that isn't opened is never marked.
    expect("opened" in (await claimOf(await dlmmChain()))!).toBe(false);
  });

  test("a pool DLMM Pro opened: claims have ended only once nothing waits; until then the usual rules decide", async () => {
    expect(
      await claimOf(await dlmmChain({ opened: true, waiting: 0n }))
    ).toEqual({
      fees: 0n,
      bench: 0n,
      waiting: 0n,
      owner: 0n,
      walletLamports: 2_000_000n,
      rentMinimum: RENT,
      refusal: "claims_ended",
      payable: false,
      opened: true,
    });
    // One lamport waiting is something: Bench's own minimum refuses it.
    expect(
      await claimOf(await dlmmChain({ opened: true, waiting: 1n }))
    ).toMatchObject({ owner: 1n, refusal: "below_minimum", payable: false });
    expect(
      await claimOf(await dlmmChain({ opened: true, waiting: 9_999n }))
    ).toMatchObject({ owner: 9_999n, refusal: "below_minimum", opened: true });
    expect(
      await claimOf(await dlmmChain({ opened: true, waiting: 10_000n }))
    ).toMatchObject({ owner: 10_000n, refusal: null, payable: true });
    // An empty wallet can't take less than its rent minimum.
    expect(
      await claimOf(
        await dlmmChain({
          opened: true,
          waiting: RENT - 1n,
          walletLamports: 0n,
        })
      )
    ).toMatchObject({ refusal: "owner_below_rent", payable: false });
    expect(
      await claimOf(
        await dlmmChain({ opened: true, waiting: RENT, walletLamports: 0n })
      )
    ).toMatchObject({ refusal: null, payable: true, opened: true });
  });

  test("a pool Meteora paused: no pull until it is switched on again, with or without a passkey, its pool's accounts along for the claim; its fees are read and claimed as usual", async () => {
    const unpaused = await claimOf(await dlmmChain());
    for (const paused of [1, 2, 3, 4, 0x8000]) {
      for (const keys of [true, false]) {
        const c = await dlmmChain({ paused, keys });
        expect(await loadPullInput(c.pullReader, CONFIG, OWNER)).toEqual({
          status: "pool-paused",
          mint: MINT,
          pool: ACCOUNTS.pool,
          pulls: 1,
          dlmm: ACCOUNTS,
        });
      }
      expect(await claimOf(await dlmmChain({ paused }))).toEqual(unpaused);
    }
    expect(unpaused).toMatchObject({ refusal: null, payable: true });
    // Nothing switched off: ready.
    expect(
      (
        await loadPullInput(
          (await dlmmChain({ paused: 0 })).pullReader,
          CONFIG,
          OWNER
        )
      ).status
    ).toBe("ready");
    // The page's own read still says whether a passkey is set up.
    for (const keys of [true, false]) {
      const read = await loadMyToken(
        (await dlmmChain({ paused: 1, keys })).pullReader,
        CONFIG,
        OWNER
      );
      expect(read.readiness.status).toBe("pool-paused");
      expect(read.hasPasskey).toBe(keys);
    }
  });

  test("a pool both opened and paused: pulls have ended, which outlasts the pause", async () => {
    for (const keys of [true, false]) {
      const c = await dlmmChain({ opened: true, paused: 1, keys });
      expect((await loadPullInput(c.pullReader, CONFIG, OWNER)).status).toBe(
        "pool-opened"
      );
    }
  });

  test("a pause is read only from DLMM Pro's own pool of a token on DLMM Pro: never from another program's account, never for a token on DAMM v2", async () => {
    const foreign = await dlmmChain({ paused: 1, poolOwner: SYSTEM });
    expect(
      (await loadPullInput(foreign.pullReader, CONFIG, OWNER)).status
    ).toBe("ready");
    // A launch record that says DAMM v2, whatever lies at its pool's address.
    const damm = await dlmmChain({ amm: 0, paused: 1 });
    const loaded = await loadPullInput(damm.pullReader, CONFIG, OWNER);
    expect(loaded.status).toBe("ready");
    if (loaded.status !== "ready") return;
    expect("dlmm" in loaded.input).toBe(false);
  });

  test("a pause is read only from DLMM Pro's own pool: never from another program's account at the pool's address", async () => {
    for (const paused of [1, 2, 0x8000]) {
      const own = await dlmmChain({ paused });
      expect((await loadPullInput(own.pullReader, CONFIG, OWNER)).status).toBe(
        "pool-paused"
      );
      // The same bytes under another program: no pause read, and the pull
      // is ready with the pool's accounts.
      const foreign = await dlmmChain({ paused, poolOwner: SYSTEM });
      const loaded = await loadPullInput(foreign.pullReader, CONFIG, OWNER);
      expect(loaded.status).toBe("ready");
      if (loaded.status !== "ready") return;
      expect(loaded.input.dlmm).toEqual(ACCOUNTS);
    }
  });
});

/** What the owner's page reads a claim of OWNER's token on `c` to pay. */
function claimOf(c: Awaited<ReturnType<typeof dlmmChain>>) {
  return loadClaimable(c.feeReader, BENCH_PROGRAM_ADDRESS, {
    owner: OWNER,
    mint: MINT,
    pool: ACCOUNTS.pool,
    dlmm: ACCOUNTS,
  });
}
