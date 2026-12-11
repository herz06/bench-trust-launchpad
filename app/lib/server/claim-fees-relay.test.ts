import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  verifySignature,
  type Address,
  type Blockhash,
  type Instruction,
  type SignatureBytes,
} from "@solana/kit";
import {
  BENCH_ERROR__NOT_LIVE,
  BENCH_ERROR__NOTHING_TO_CLAIM,
  BENCH_ERROR__OWNER_BELOW_RENT,
  BENCH_ERROR__OWNER_HAS_DATA,
  BENCH_ERROR__OWNER_NOT_SYSTEM_OWNED,
  BENCH_PROGRAM_ADDRESS,
  DLMM_COLLECT_FEES_DISCRIMINATOR,
  getLaunchRecordDecoder,
  getLaunchRecordEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import { loadClaimable, type FeeChainReader } from "../claim-fees/chain";

import {
  buildDlmmClaimFeesInstruction,
  DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/claim";
import { CLAIM_ACCOUNTS } from "../dlmm/test-instructions";
import {
  CLAIM_FEES_FEE_LAMPORTS,
  CLAIM_FEES_STATUS,
  CLAIM_MIN_PAYOUT_LAMPORTS,
  CLAIM_RELAY_BUDGET_MS,
  ClaimFeesError,
  prepareClaimFees,
  relayClaimFees,
  type ClaimFeesDependencies,
  type ClaimFeesErrorCode,
} from "./claim-fees-relay";
import { createClaimFeesRpc } from "./claim-fees-runtime";
import { createInFlight } from "./rate-limit";
import { RELAY_MIN_CONFIRM_MS } from "./relay-rpc";
import { SIMULATION_PASSED, silentNode } from "./test-silent-node";
import { FEES, hold, RENT, SOL, WSOL_RENT } from "./test-claim-fees";
import { setupDlmmClaim } from "./test-dlmm-claim-fees";
import { decode, MEMBER, newKeys, signAs, SYSTEM_PROGRAM } from "./test-pull";
import { testBlockhash } from "./test-token-chain";
import {
  encodeV1,
  LONE_FEE_BIT_VARIANTS,
  parseV1,
  withLoneFeeBit,
} from "../testing/v1-wire";

const OTHER = "22222222-2222-4222-8222-222222222222";
const NOBODY = "33333333-3333-4333-8333-333333333333";

type DlmmWorld = Awaited<ReturnType<typeof setupDlmmClaim>>;

/** Every address of a test's worlds: no refusal may name one. */
let named: string[] = [];

/**
 * A member whose live token on DLMM Pro owes `pending` lamports of fees,
 * 12,000,001 unless a test says otherwise (test-dlmm-claim-fees.ts).
 */
async function dlmmWorld(
  options: { pending?: bigint } = {}
): Promise<DlmmWorld> {
  const s = await setupDlmmClaim({ pending: options.pending ?? FEES });
  named.push(s.member.address, s.payer.address, s.mint, s.accounts.pool);
  return s;
}

// Nothing here may log: a claim names its owner's wallet and token.
let logged: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  named = [];
  logged = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {})
  );
});
afterEach(() => {
  for (const spy of logged) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

// ---------------------------------------------------------------- helpers

async function refused(
  attempt: Promise<unknown>,
  code: ClaimFeesErrorCode,
  message?: string
): Promise<ClaimFeesError> {
  let error: unknown;
  try {
    await attempt;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(ClaimFeesError);
  const refusal = error as ClaimFeesError;
  expect(refusal.code).toBe(code);
  expect(refusal.status).toBe(CLAIM_FEES_STATUS[code]);
  if (message) expect(refusal.message).toContain(message);
  // No refusal names a wallet, a token or a pool, or anything of the RPC's.
  for (const secret of [...named, "secret-test-key", "rpc.example.com"])
    expect(refusal.message).not.toContain(secret);
  return refusal;
}

/** After a refusal: bench_payer signed nothing and nothing was sent. */
function untouched(s: {
  payer: { signed: unknown[] };
  sent: unknown[];
  confirmed: unknown[];
}) {
  expect(s.payer.signed).toHaveLength(0);
  expect(s.sent).toHaveLength(0);
  expect(s.confirmed).toHaveLength(0);
}

function messageOf(wire: string) {
  const compiled = getCompiledTransactionMessageDecoder().decode(
    decode(wire).messageBytes
  );
  if (compiled.version !== 1) throw new Error("Expected a version 1 message");
  return { compiled, message: decompileTransactionMessage(compiled) };
}

const plain = (instruction: Instruction): Instruction => ({
  programAddress: instruction.programAddress,
  data: instruction.data,
  accounts: (instruction.accounts ?? []).map(({ address, role }) => ({
    address,
    role,
  })),
});

/** `dlmm_claim_fees` for the member's own DLMM Pro token, as account metas a test can change. */
async function dlmmClaimInstruction(
  s: DlmmWorld,
  change: Partial<Parameters<typeof buildDlmmClaimFeesInstruction>[0]> = {}
): Promise<Instruction> {
  return plain(
    await buildDlmmClaimFeesInstruction({
      payer: s.payer.address,
      owner: s.member.address,
      mint: s.mint,
      accounts: s.accounts,
      ...change,
    })
  );
}

/** Where `dlmm_claim_fees` has the account `name` (dlmm/test-instructions.ts, the program's order). */
const dlmmClaimAt = (name: string) => {
  const at = CLAIM_ACCOUNTS.findIndex(([named]) => named === name);
  if (at < 0) throw new Error(`dlmm_claim_fees has no account ${name}`);
  return at;
};

/** The claim's instruction with the account at `index` changed. */
const withAccount = (
  claim: Instruction,
  index: number,
  change: { address?: Address; role?: AccountRole }
): Instruction => ({
  ...claim,
  accounts: claim.accounts!.map((account, at) =>
    at === index ? { ...account, ...change } : account
  ),
});

/** A version 1 message's budget, or none. */
type Config = Parameters<typeof setTransactionMessageConfig>[0] | null;

/** What every claim states (dlmm/claim.ts). */
const DLMM_BUDGET = {
  computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
};

/** The blockhash of hand-built claims: none that prepare handed out. */
const BLOCKHASH = testBlockhash(77);

/** A transaction of these instructions, built by hand: for what Bench's prepare never builds. */
function handBuilt(
  feePayer: Address,
  instructions: readonly Instruction[],
  options: { version?: 0 | 1; config?: Config; blockhash?: string } = {}
): string {
  const base = pipe(
    createTransactionMessage({ version: options.version ?? 1 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: (options.blockhash ?? BLOCKHASH) as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  const config = options.config === undefined ? DLMM_BUDGET : options.config;
  const message =
    (options.version ?? 1) === 1 && config
      ? setTransactionMessageConfig(
          config,
          base as Parameters<typeof setTransactionMessageConfig>[1]
        )
      : base;
  return getBase64EncodedWireTransaction(
    compileTransaction(message as Parameters<typeof compileTransaction>[0])
  );
}

/** The same, with a DLMM Pro claim's budget unless `options.config` says otherwise. */
function dlmmHandBuilt(
  feePayer: Address,
  instructions: readonly Instruction[],
  options: { version?: 0 | 1; config?: Config; blockhash?: string } = {}
): string {
  return handBuilt(feePayer, instructions, {
    ...options,
    config: options.config === undefined ? DLMM_BUDGET : options.config,
  });
}

/** Sets the phase of the member's DLMM Pro token. */
function dlmmSetPhase(s: DlmmWorld, phase: SalePhase) {
  const state = s.chain.accounts.get(s.bench.tokenState)!;
  s.chain.set({
    ...state,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        ...getTokenStateDecoder().decode(state.data),
        phase,
      })
    ),
  });
}

const custom = (code: number | bigint) => ({
  InstructionError: [0, { Custom: code }],
});

/**
 * The owner's wallet as a signature of its key can leave it, holding 1 SOL:
 * handed to another program (`Assign`), given data (`Allocate`), or made a
 * nonce account (80 bytes). None is a plain wallet any more
 * (app/lib/chain/plain-wallet.ts).
 */
const NOT_PLAIN = [
  { way: "handed to another program", owner: BENCH_PROGRAM_ADDRESS, size: 0 },
  { way: "given data", owner: SYSTEM_PROGRAM, size: 10 },
  { way: "made a nonce account", owner: SYSTEM_PROGRAM, size: 80 },
] as const;
function changeWallet(
  s: DlmmWorld,
  { owner, size }: (typeof NOT_PLAIN)[number]
) {
  s.chain.set({
    address: s.member.address,
    owner,
    lamports: SOL,
    executable: false,
    data: new Uint8Array(size),
  });
}

// ---------------------------------------------------------------- the constants

/** What Bench's program logs when it refuses a claim: Anchor's line, with the error's name and number. */
const BENCH_ERROR_NAMES: Record<number, string> = {
  [BENCH_ERROR__NOTHING_TO_CLAIM]: "NothingToClaim",
  [BENCH_ERROR__OWNER_BELOW_RENT]: "OwnerBelowRent",
  [BENCH_ERROR__OWNER_NOT_SYSTEM_OWNED]: "OwnerNotSystemOwned",
  [BENCH_ERROR__OWNER_HAS_DATA]: "OwnerHasData",
};
const anchorLogs = (code: number | bigint) => [
  "Program log: Instruction: ClaimFees",
  `Program log: AnchorError thrown in programs/bench/src/instructions/fees.rs:1. Error Code: ${BENCH_ERROR_NAMES[Number(code)]}. Error Number: ${Number(code)}. Error Message: refused.`,
];

describe("what a claim costs Bench, and what it answers", () => {
  test("the fee is two signatures, and Bench relays no claim that pays less", () => {
    expect(CLAIM_FEES_FEE_LAMPORTS).toBe(10_000n);
    expect(CLAIM_MIN_PAYOUT_LAMPORTS).toBe(10_000n);
    expect(CLAIM_MIN_PAYOUT_LAMPORTS).toBe(CLAIM_FEES_FEE_LAMPORTS);
  });

  test("every refusal has its own HTTP status", () => {
    expect(CLAIM_FEES_STATUS).toEqual({
      signed_out: 401,
      rate_limited: 429,
      claim_pending: 409,
      no_wallet: 403,
      no_token: 404,
      not_live: 409,
      retired: 410,
      owner_not_wallet: 409,
      nothing_to_claim: 409,
      owner_below_rent: 409,
      below_minimum: 409,
      claims_ended: 409,
      claims_paused: 503,
      payer_low: 503,
      over_budget: 503,
      bad_transaction: 400,
      not_own_wallet: 403,
      simulation_failed: 422,
      claim_failed: 409,
      not_confirmed: 504,
      send_failed: 502,
    });
    const error = new ClaimFeesError("not_confirmed", "Not seen", ["a log"]);
    expect(error).toMatchObject({
      name: "ClaimFeesError",
      code: "not_confirmed",
      status: 504,
      message: "Not seen",
      logs: ["a log"],
    });
  });
});

// ---------------------------------------------------------------- prepare

describe("prepare", () => {
  test("dlmm_claim_fees alone on a fresh blockhash, paid by Bench's payer, simulated, nothing signed; answered with what it would pay", async () => {
    const s = await dlmmWorld();
    const { transaction, payout } = await s.prepare();
    const { compiled, message } = messageOf(transaction);
    expect(compiled.version).toBe(1);
    expect(compiled.staticAccounts[0]).toBe(s.payer.address);
    expect(Object.entries(decode(transaction).signatures).sort()).toEqual(
      [
        [s.payer.address, null],
        [s.member.address, null],
      ].sort() as never
    );
    // The fixed budget, and no priority fee.
    expect(message.config).toEqual(DLMM_BUDGET);
    // The blockhash the RPC just answered.
    expect(compiled.lifetimeToken as string).toBe(testBlockhash(0));
    expect(s.state.blockhashes).toBe(1);

    expect(message.instructions).toHaveLength(1);
    const expected = await dlmmClaimInstruction(s);
    expect(expected.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(plain(message.instructions[0])).toEqual(expected);

    // The owner's half with the odd lamport, and Bench's half.
    expect(payout).toEqual({ owner: "6000001", bench: "6000000" });

    // Simulated, unsigned; nothing signed for Bench's payer, nothing sent.
    expect(s.simulated).toEqual([transaction]);
    untouched(s);
  });

  test("only for the member's own token: the wallet comes from their session, never from a request", async () => {
    const s = await dlmmWorld();
    const other = await s.anotherMember(OTHER, 3_000_000n);
    const { transaction, payout } = await s.prepare(OTHER);
    expect(plain(messageOf(transaction).message.instructions[0])).toEqual(
      await dlmmClaimInstruction(s, {
        owner: other.keys.address,
        mint: other.mint,
        accounts: other.accounts,
      })
    );
    expect(payout).toEqual({ owner: "1500000", bench: "1500000" });
  });

  test("what waits in the token's SOL vault is paid too, also when the position owes nothing", async () => {
    const s = await dlmmWorld({ pending: 0n });
    hold(s.chain, s.bench.saleVault, RENT + 5_000_000n);
    expect((await s.prepare()).payout).toEqual({
      owner: "5000000",
      bench: "0",
    });
    s.owe(2_000_000n);
    expect((await s.prepare()).payout).toEqual({
      owner: "6000000",
      bench: "1000000",
    });
  });

  test("what the owner's page reads from the chain is what prepare answers", async () => {
    const s = await dlmmWorld();
    // The page's loader (app/lib/claim-fees/chain.ts) on the same chain.
    const reader: FeeChainReader = {
      accounts: async (addresses) =>
        addresses.map((address) => s.chain.accounts.get(address) ?? null),
      rentMinimum: async () => RENT,
    };
    const page = async () =>
      (await loadClaimable(reader, BENCH_PROGRAM_ADDRESS, {
        owner: s.member.address,
        mint: s.mint,
        pool: s.accounts.pool,
        dlmm: s.accounts,
      }))!;

    let shown = await page();
    expect(shown.payable).toBe(true);
    expect((await s.prepare()).payout).toEqual({
      owner: shown.owner.toString(),
      bench: shown.bench.toString(),
    });
    // With SOL waiting in the vault, and a wallet that holds some.
    hold(s.chain, s.bench.saleVault, RENT + 123_456n);
    hold(s.chain, s.member.address, 7n);
    shown = await page();
    expect(shown.payable).toBe(true);
    expect((await s.prepare()).payout).toEqual({
      owner: shown.owner.toString(),
      bench: shown.bench.toString(),
    });

    // What the page shows as not payable, prepare refuses.
    s.chain.accounts.delete(s.member.address);
    hold(s.chain, s.bench.saleVault, RENT);
    s.owe(0n);
    expect((await page()).payable).toBe(false);
    await refused(s.prepare(), "nothing_to_claim");
    s.owe(2n * RENT - 2n);
    expect((await page()).payable).toBe(false);
    await refused(s.prepare(), "owner_below_rent");
  });

  test("refuses who isn't signed in, a flood before anything is read, and a member without a wallet", async () => {
    const s = await dlmmWorld();
    await refused(prepareClaimFees(null, s.deps), "signed_out");
    s.state.allowed = false;
    await refused(s.prepare(), "rate_limited");
    expect(s.chain.reads).toHaveLength(0);
    s.state.allowed = true;
    await refused(s.prepare(NOBODY), "no_wallet");
    expect(s.chain.reads).toHaveLength(0);
    expect(s.simulated).toHaveLength(0);
  });

  test("without a rate limit of its own it prepares all the same", async () => {
    const s = await dlmmWorld();
    const { payout } = await prepareClaimFees(
      { id: MEMBER },
      { ...s.deps, allow: undefined }
    );
    expect(payout.owner).toBe("6000001");
  });

  test("refuses a member without a token", async () => {
    const s = await dlmmWorld();
    s.chain.accounts.delete(s.bench.tokenState);
    await refused(s.prepare(), "no_token");
    // Lamports someone sent to the token state's address aren't a token.
    hold(s.chain, s.bench.tokenState, RENT);
    await refused(s.prepare(), "no_token");
    expect(s.simulated).toHaveLength(0);
  });

  test("refuses a token of another program: Bench's accounts move with the program address", async () => {
    const s = await dlmmWorld();
    await refused(
      prepareClaimFees(
        { id: MEMBER },
        {
          ...s.deps,
          programAddress:
            "FWKUQ9MJJ9VNcHdMZh1yoTiLgjd9uCwucQaVHwt4gse2" as Address,
        }
      ),
      "no_token"
    );
  });

  test("refuses a token that hasn't launched", async () => {
    const s = await dlmmWorld();
    for (const phase of [SalePhase.Open, SalePhase.Closed]) {
      dlmmSetPhase(s, phase);
      await refused(s.prepare(), "not_live");
    }
    // Live, but its record is missing: not something a launch leaves.
    dlmmSetPhase(s, SalePhase.Live);
    s.chain.accounts.delete(s.bench.launchRecord);
    await refused(s.prepare(), "not_live");
    expect(s.simulated).toHaveLength(0);
  });

  test("refuses a retired token, whose launch record names the AMM Bench left, at prepare and at the relay, before anything is simulated or signed", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    const record = s.chain.accounts.get(s.bench.launchRecord)!;
    s.chain.set({
      ...record,
      data: Uint8Array.from(
        getLaunchRecordEncoder().encode({
          ...getLaunchRecordDecoder().decode(record.data),
          // 0: what devnet's retired tokens' launch records name.
          amm: 0,
        })
      ),
    });
    for (const ask of [() => s.prepare(), () => s.relay(wire)]) {
      const error = await refused(ask(), "retired");
      expect(error.status).toBe(410);
      expect(error.message).toContain("retired");
    }
    expect(s.simulated).toHaveLength(1); // prepare's, before the record changed
    untouched(s);
  });

  test("refuses when there is nothing to pay", async () => {
    const s = await dlmmWorld({ pending: 0n });
    await refused(s.prepare(), "nothing_to_claim");
    // One lamport of fees is the owner's: the odd lamport.
    s.owe(1n);
    hold(s.chain, s.member.address, RENT);
    await refused(s.prepare(), "below_minimum");
    expect(s.simulated).toHaveLength(0);
  });

  test("refuses a payout the owner's wallet can't take", async () => {
    // An empty wallet can't be paid less than its rent minimum: here one
    // lamport less.
    const s = await dlmmWorld({ pending: 2n * RENT - 2n });
    await refused(s.prepare(), "owner_below_rent", "rent minimum");
    expect(s.simulated).toHaveLength(0);
    // Exactly the rent minimum goes through.
    s.owe(2n * RENT);
    expect((await s.prepare()).payout.owner).toBe(RENT.toString());
    // And the smaller payout into a wallet that holds the missing lamport.
    s.owe(2n * RENT - 2n);
    hold(s.chain, s.member.address, 1n);
    expect((await s.prepare()).payout.owner).toBe((RENT - 1n).toString());
  });

  test("refuses an owner's wallet that isn't a plain wallet any more, by its program and data, whatever it holds and is owed: before anything is simulated", async () => {
    const s = await dlmmWorld();
    hold(s.chain, s.bench.saleVault, RENT + 5_000_000n);
    // The page's loader on the same chain says the same.
    const reader: FeeChainReader = {
      accounts: async (addresses) =>
        addresses.map((address) => s.chain.accounts.get(address) ?? null),
      rentMinimum: async () => RENT,
    };
    for (const change of NOT_PLAIN) {
      changeWallet(s, change);
      const error = await refused(
        s.prepare(),
        "owner_not_wallet",
        "Your fees stay where they are"
      );
      expect(error.status).toBe(409);
      expect(
        await loadClaimable(reader, BENCH_PROGRAM_ADDRESS, {
          owner: s.member.address,
          mint: s.mint,
          pool: s.accounts.pool,
          dlmm: s.accounts,
        })
      ).toMatchObject({ refusal: "owner_not_wallet", payable: false });
    }
    // Before anything else, as the program checks it: also with nothing to pay.
    s.owe(0n);
    hold(s.chain, s.bench.saleVault, RENT);
    await refused(s.prepare(), "owner_not_wallet");
    expect(s.simulated).toHaveLength(0);
    untouched(s);
    // A plain wallet again (one that never held a lamport is one too).
    s.owe(FEES);
    s.chain.accounts.delete(s.member.address);
    expect((await s.prepare()).payout.owner).toBe("6000001");
  });

  test("refuses a payout below the fee Bench pays for the claim", async () => {
    const s = await dlmmWorld({ pending: 19_998n });
    // A wallet that could take it: the minimum is Bench's own rule.
    hold(s.chain, s.member.address, RENT);
    const error = await refused(s.prepare(), "below_minimum", "0.00001 SOL");
    expect(error.status).toBe(409);
    expect(s.simulated).toHaveLength(0);
    s.owe(20_000n);
    expect((await s.prepare()).payout).toEqual({
      owner: "10000",
      bench: "10000",
    });
    // An empty wallet is told what really stops it: its rent minimum.
    s.chain.accounts.delete(s.member.address);
    s.owe(19_998n);
    await refused(s.prepare(), "owner_below_rent");
  });

  test("refuses while Bench's payer can't lend the wrapped-SOL account's rent and pay the fee", async () => {
    const s = await dlmmWorld();
    // 165 bytes of rent, lent for the length of the instruction, and the fee.
    expect(WSOL_RENT).toBe(1_488_440n);
    hold(s.chain, s.payer.address, WSOL_RENT + CLAIM_FEES_FEE_LAMPORTS - 1n);
    const error = await refused(s.prepare(), "payer_low");
    expect(error.status).toBe(503);
    s.chain.accounts.delete(s.payer.address);
    await refused(s.prepare(), "payer_low");
    expect(s.simulated).toHaveLength(0);
    hold(s.chain, s.payer.address, WSOL_RENT + CLAIM_FEES_FEE_LAMPORTS);
    await s.prepare();
  });

  test("a chain or an RPC that doesn't answer: nothing of its error leaves", async () => {
    const s = await dlmmWorld();
    s.chain.failReads = true;
    const error = await refused(s.prepare(), "send_failed");
    expect(error.message).not.toContain("RPC is down");
    s.chain.failReads = false;

    s.state.blockhashThrows = true;
    await refused(s.prepare(), "send_failed", "blockhash");
    s.state.blockhashThrows = false;

    s.state.simulateThrows = true;
    await refused(s.prepare(), "send_failed", "simulation");
    untouched(s);
  });

  test("a failed simulation is refused with its logs", async () => {
    const s = await dlmmWorld();
    for (const err of [
      custom(BENCH_ERROR__NOT_LIVE),
      { InstructionError: [0, "ComputationalBudgetExceeded"] },
      "BlockhashNotFound",
    ]) {
      s.state.simulation = { err, logs: ["Program log: refused"] };
      const error = await refused(s.prepare(), "simulation_failed");
      expect(error.status).toBe(422);
      expect(error.logs).toEqual(["Program log: refused"]);
    }
    // An RPC that sends no logs along.
    s.state.simulation = { err: "AccountNotFound", logs: null };
    expect(
      (await refused(s.prepare(), "simulation_failed")).logs
    ).toBeUndefined();
  });

  test("what the program refuses in simulation comes back under prepare's own codes", async () => {
    const s = await dlmmWorld();
    // As numbers, and as the bigints Kit's RPC hands over.
    for (const [code, refusal] of [
      [BENCH_ERROR__NOTHING_TO_CLAIM, "nothing_to_claim"],
      [BigInt(BENCH_ERROR__NOTHING_TO_CLAIM), "nothing_to_claim"],
      [BENCH_ERROR__OWNER_BELOW_RENT, "owner_below_rent"],
      [BigInt(BENCH_ERROR__OWNER_BELOW_RENT), "owner_below_rent"],
    ] as const) {
      s.state.simulation = { err: custom(code), logs: anchorLogs(code) };
      const error = await refused(s.prepare(), refusal);
      expect(error.status).toBe(409);
      expect(error.logs).toBeUndefined();
    }
    expect(BENCH_ERROR__NOTHING_TO_CLAIM).toBe(6071);
    expect(BENCH_ERROR__OWNER_BELOW_RENT).toBe(6072);
  });

  test("a wallet the program finds isn't plain any more comes back as such, only by its name and number together: these numbers are DLMM Pro's too", async () => {
    const s = await dlmmWorld();
    for (const code of [
      BENCH_ERROR__OWNER_NOT_SYSTEM_OWNED,
      BigInt(BENCH_ERROR__OWNER_NOT_SYSTEM_OWNED),
      BENCH_ERROR__OWNER_HAS_DATA,
      BigInt(BENCH_ERROR__OWNER_HAS_DATA),
    ]) {
      s.state.simulation = { err: custom(code), logs: anchorLogs(code) };
      const error = await refused(s.prepare(), "owner_not_wallet");
      expect(error.status).toBe(409);
      expect(error.logs).toBeUndefined();
    }
    expect(BENCH_ERROR__OWNER_NOT_SYSTEM_OWNED).toBe(6028);
    expect(BENCH_ERROR__OWNER_HAS_DATA).toBe(6029);
    // Within DLMM Pro's 6000 to 6055: without logs, or under another name,
    // the number is no proof it is Bench's.
    for (const code of [
      BENCH_ERROR__OWNER_NOT_SYSTEM_OWNED,
      BENCH_ERROR__OWNER_HAS_DATA,
    ]) {
      s.state.simulation = { err: custom(code), logs: null };
      const error = await refused(s.prepare(), "simulation_failed");
      expect(error.logs).toBeUndefined();
      const logs = [
        `Program log: AnchorError occurred. Error Code: SomethingOfDlmmPros. Error Number: ${code}. Error Message: refused.`,
      ];
      s.state.simulation = { err: custom(code), logs };
      expect((await refused(s.prepare(), "simulation_failed")).logs).toEqual(
        logs
      );
    }
    untouched(s);
  });

  test("the same numbers under another name are another program's: a failed simulation, with its logs", async () => {
    const s = await dlmmWorld();
    // A claim calls DLMM Pro, whose errors run from 6000 to 6055 (its
    // interface file): Bench's numbers lie above them today, but a log is
    // read by the name it gives, never by the number alone.
    for (const code of [
      BENCH_ERROR__NOTHING_TO_CLAIM,
      BENCH_ERROR__OWNER_BELOW_RENT,
    ]) {
      const logs = [
        `Program log: AnchorError occurred. Error Code: SomethingOfDlmmPros. Error Number: ${code}. Error Message: refused.`,
      ];
      s.state.simulation = { err: custom(code), logs };
      const error = await refused(s.prepare(), "simulation_failed");
      expect(error.logs).toEqual(logs);
    }
    // An RPC that sends no logs along: the number is all there is to go by.
    s.state.simulation = {
      err: custom(BENCH_ERROR__NOTHING_TO_CLAIM),
      logs: null,
    };
    await refused(s.prepare(), "nothing_to_claim");
  });
});

// ---------------------------------------------------------------- the relay

describe("relay", () => {
  test("the member's signed claim: simulated as sent, then signed by Bench's payer, sent and confirmed", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    const result = await s.relay(wire);

    // Simulated exactly as the member sent it: Bench's payer hadn't signed.
    expect(s.simulated.slice(1)).toEqual([wire]);
    expect(s.signedAtSimulation).toEqual([0, 0]);
    expect(decode(wire).signatures[s.payer.address]).toBeNull();

    // Then Bench's payer signed that one message, and it was sent once.
    expect(s.payer.signed).toHaveLength(1);
    expect(s.payer.signed[0]).toEqual(
      new Uint8Array(decode(wire).messageBytes)
    );
    expect(s.sent).toHaveLength(1);
    const sent = decode(s.sent[0]);
    expect(new Uint8Array(sent.messageBytes)).toEqual(
      new Uint8Array(decode(wire).messageBytes)
    );
    for (const signer of [s.payer.address, s.member.address]) {
      expect(
        await verifySignature(
          await getPublicKeyFromAddress(signer),
          sent.signatures[signer] as SignatureBytes,
          sent.messageBytes
        )
      ).toBe(true);
    }

    // Confirmed by its own signature, the fee payer's.
    const signature = getSignatureFromTransaction(sent);
    expect(s.confirmed).toEqual([signature]);
    expect(result).toEqual({ status: "claimed", signature });
  });

  test("refuses who isn't signed in, a flood before anything is read, a member without a wallet, and what isn't a transaction", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    await refused(relayClaimFees(null, wire, s.deps), "signed_out");

    s.chain.reads.length = 0;
    s.state.allowed = false;
    await refused(s.relay(wire), "rate_limited");
    expect(s.chain.reads).toHaveLength(0);
    s.state.allowed = true;

    await refused(s.relay(wire, NOBODY), "no_wallet");
    await refused(s.relay("not base64!"), "bad_transaction", "base64");
    await refused(s.relay("AAAA"), "bad_transaction");
    expect(s.chain.reads).toHaveLength(0);
    // A byte after the transaction's own. A version 1 transaction ends with
    // its signatures, so the byte ends up in the message, which then isn't
    // written back as it came (../chain/v1-message.ts, every relay's reader
    // since the second review's H-27).
    const longer = getBase64Decoder().decode(
      Uint8Array.from([...getBase64Encoder().encode(wire), 0])
    );
    await refused(s.relay(longer), "bad_transaction", "unexpected bytes");
    // And a byte less.
    const shorter = getBase64Decoder().decode(
      getBase64Encoder().encode(wire).slice(0, -1)
    );
    await refused(s.relay(shorter), "bad_transaction");
    expect(s.simulated).toHaveLength(1); // prepare's
    untouched(s);
  });

  test("half a priority fee: one of the fee's two mask bits, with 0, 4 or 8 value bytes (the second review's T3)", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    const parsed = parseV1(Uint8Array.from(getBase64Encoder().encode(wire)));
    if (!parsed.ok) throw new Error(parsed.why);
    for (const variant of LONE_FEE_BIT_VARIANTS) {
      const halved = await signAs(
        s.member,
        getBase64Decoder().decode(encodeV1(withLoneFeeBit(parsed.tx, variant)))
      );
      await refused(s.relay(halved), "bad_transaction", "half a priority fee");
    }
    expect(s.simulated).toHaveLength(1); // prepare's
    untouched(s);
  });

  test("refuses a wallet without a token, and a token that hasn't launched", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    const state = s.chain.accounts.get(s.bench.tokenState)!;
    s.chain.accounts.delete(s.bench.tokenState);
    await refused(s.relay(wire), "no_token");
    s.chain.set(state);
    for (const phase of [SalePhase.Open, SalePhase.Closed]) {
      dlmmSetPhase(s, phase);
      await refused(s.relay(wire), "not_live");
    }
    dlmmSetPhase(s, SalePhase.Live);
    s.chain.accounts.delete(s.bench.launchRecord);
    await refused(s.relay(wire), "not_live");
    expect(s.simulated).toHaveLength(1); // prepare's
    untouched(s);
  });

  test("a chain that can't be read: nothing of its error leaves", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    s.chain.failReads = true;
    const error = await refused(s.relay(wire), "send_failed");
    expect(error.message).not.toContain("RPC is down");
    untouched(s);
  });

  test("refuses a missing or forged member signature, and a filled-in slot of Bench's payer", async () => {
    const s = await dlmmWorld();
    const { transaction } = await s.prepare();
    await refused(s.relay(transaction), "bad_transaction", "signature");

    // Another key's signature in the member's slot.
    const stranger = await newKeys();
    const unsigned = decode(transaction);
    const forged = getBase64EncodedWireTransaction({
      ...unsigned,
      signatures: {
        ...unsigned.signatures,
        [s.member.address]: await signBytes(
          stranger.keyPair.privateKey,
          new Uint8Array(unsigned.messageBytes)
        ),
      },
    });
    await refused(s.relay(forged), "bad_transaction", "signature");

    // The member's signature over another message.
    const elsewhere = decode(
      await signAs(
        s.member,
        dlmmHandBuilt(s.payer.address, [await dlmmClaimInstruction(s)])
      )
    );
    const transplanted = getBase64EncodedWireTransaction({
      ...unsigned,
      signatures: {
        ...unsigned.signatures,
        [s.member.address]: elsewhere.signatures[s.member.address],
      },
    });
    await refused(s.relay(transplanted), "bad_transaction", "signature");

    const signed = decode(await signAs(s.member, transaction));
    const filled = getBase64EncodedWireTransaction({
      ...signed,
      signatures: {
        ...signed.signatures,
        [s.payer.address]: signed.signatures[s.member.address],
      },
    });
    await refused(s.relay(filled), "bad_transaction", "slot must be empty");
    expect(s.simulated).toHaveLength(1); // prepare's
    untouched(s);
  });

  test("refuses another member relaying the owner's claim, and a claim of another member's token", async () => {
    const s = await dlmmWorld();
    const other = await s.anotherMember(OTHER);
    named.push(other.keys.address, other.mint, other.accounts.pool);

    // The owner's signed claim, sent from another member's session.
    const owners = await s.claim();
    await refused(s.relay(owners, OTHER), "not_own_wallet");
    // The other member's signed claim, sent from the owner's session.
    const others = await s.claim(other.keys, OTHER);
    const error = await refused(s.relay(others), "not_own_wallet");
    expect(error.status).toBe(403);
    // Each goes through from its own session.
    expect((await s.relay(others, OTHER)).status).toBe("claimed");
    expect((await s.relay(owners)).status).toBe("claimed");
    expect(s.sent).toHaveLength(2);
  });

  test("refuses the member's wallet with another token's accounts, or another pool", async () => {
    const s = await dlmmWorld();
    const other = await s.anotherMember(OTHER);
    for (const change of [
      { mint: other.mint, accounts: other.accounts },
      { accounts: other.accounts },
      { mint: other.mint },
    ]) {
      const wire = await signAs(
        s.member,
        dlmmHandBuilt(s.payer.address, [await dlmmClaimInstruction(s, change)])
      );
      await refused(s.relay(wire), "bad_transaction", "isn't the claim");
    }
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("the hand-built claim is the one prepare builds", async () => {
    const s = await dlmmWorld();
    const { transaction } = await s.prepare();
    expect(
      dlmmHandBuilt(s.payer.address, [await dlmmClaimInstruction(s)], {
        blockhash: testBlockhash(0),
      })
    ).toBe(transaction);
  });

  test("another blockhash is fine: the relay needs nothing from prepare", async () => {
    const s = await dlmmWorld();
    const wire = await signAs(
      s.member,
      dlmmHandBuilt(s.payer.address, [await dlmmClaimInstruction(s)])
    );
    expect(messageOf(wire).compiled.lifetimeToken as string).toBe(BLOCKHASH);
    const result = await s.relay(wire);
    expect(result.status).toBe("claimed");
    // No blockhash was asked for, and only the relay simulated.
    expect(s.state.blockhashes).toBe(0);
    expect(s.simulated).toEqual([wire]);
    expect(new Uint8Array(decode(s.sent[0]).messageBytes)).toEqual(
      new Uint8Array(decode(wire).messageBytes)
    );
  });

  test("refuses a message that isn't version 1", async () => {
    const s = await dlmmWorld();
    const v0 = await signAs(
      s.member,
      dlmmHandBuilt(s.payer.address, [await dlmmClaimInstruction(s)], {
        version: 0,
      })
    );
    await refused(s.relay(v0), "bad_transaction", "version 1");
    untouched(s);
  });

  test("refuses another fee payer", async () => {
    const s = await dlmmWorld();
    // The member pays: Bench's payer would still sign as the claim's payer.
    const wire = await signAs(
      s.member,
      dlmmHandBuilt(s.member.address, [await dlmmClaimInstruction(s)])
    );
    await refused(s.relay(wire), "bad_transaction", "fee payer");
    untouched(s);
  });

  test("refuses another budget: a limit more or less, a missing one, a larger heap, any priority fee", async () => {
    const s = await dlmmWorld();
    const claim = await dlmmClaimInstruction(s);
    const configs: Config[] = [
      null,
      { computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT },
      {
        loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      },
      {
        ...DLMM_BUDGET,
        computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT + 1,
      },
      {
        ...DLMM_BUDGET,
        computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT - 1,
      },
      {
        ...DLMM_BUDGET,
        loadedAccountsDataSizeLimit:
          DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + 1,
      },
      {
        ...DLMM_BUDGET,
        loadedAccountsDataSizeLimit:
          DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT - 1,
      },
      { ...DLMM_BUDGET, heapSize: 64 * 1024 },
      // Any priority fee is one Bench's payer would pay.
      { ...DLMM_BUDGET, priorityFeeLamports: 1n },
      { ...DLMM_BUDGET, priorityFeeLamports: 20_000n },
    ];
    for (const config of configs) {
      const wire = await signAs(
        s.member,
        dlmmHandBuilt(s.payer.address, [claim], { config })
      );
      await refused(s.relay(wire), "bad_transaction", "isn't the claim");
    }
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("refuses anything riding along: an instruction before or after, the claim twice, no claim at all", async () => {
    const s = await dlmmWorld();
    const claim = await dlmmClaimInstruction(s);
    // Bench's payer's SOL to the member, with accounts the claim names
    // anyway: only the instructions differ.
    const drain: Instruction = {
      programAddress: SYSTEM_PROGRAM,
      accounts: [
        { address: s.payer.address, role: AccountRole.WRITABLE_SIGNER },
        { address: s.member.address, role: AccountRole.WRITABLE },
      ],
      data: new Uint8Array([2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0]),
    };
    expect(
      messageOf(dlmmHandBuilt(s.payer.address, [claim, drain])).compiled
        .staticAccounts
    ).toEqual(
      messageOf(dlmmHandBuilt(s.payer.address, [claim])).compiled.staticAccounts
    );
    for (const instructions of [
      [claim, drain],
      [drain, claim],
      [claim, claim],
      [drain],
      [],
    ]) {
      const wire = await signAs(
        s.member,
        dlmmHandBuilt(s.payer.address, instructions)
      );
      await refused(s.relay(wire), "bad_transaction", "isn't the claim");
    }
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("refuses dlmm_claim_fees for another program, or with other data", async () => {
    const s = await dlmmWorld();
    const claim = await dlmmClaimInstruction(s);
    const stranger = (await newKeys()).address;
    const data = claim.data!;
    for (const bad of [
      { ...claim, programAddress: stranger },
      // A byte more, a byte less, another byte, and another instruction's name.
      { ...claim, data: Uint8Array.from([...data, 0]) },
      { ...claim, data: data.slice(0, 7) },
      {
        ...claim,
        data: Uint8Array.from([...data.slice(0, 7), data[7] ^ 0xff]),
      },
      { ...claim, data: new Uint8Array(DLMM_COLLECT_FEES_DISCRIMINATOR) },
    ]) {
      const wire = await signAs(
        s.member,
        dlmmHandBuilt(s.payer.address, [bad])
      );
      await refused(s.relay(wire), "bad_transaction", "isn't the claim");
    }
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("refuses any other account in dlmm_claim_fees, one more or one less", async () => {
    const s = await dlmmWorld();
    const claim = await dlmmClaimInstruction(s);
    const stranger = (await newKeys()).address;
    expect(claim.accounts).toHaveLength(26);
    const owner = dlmmClaimAt("owner");
    expect(owner).toBe(1);
    // Every account but the owner in turn: the payer, the token's, Bench's
    // fee account, the pool's, the programs.
    for (let index = 0; index < 26; index++) {
      if (index === owner) continue;
      const wire = await signAs(
        s.member,
        dlmmHandBuilt(s.payer.address, [
          withAccount(claim, index, { address: stranger }),
        ])
      );
      await refused(s.relay(wire), "bad_transaction", "isn't the claim");
    }
    // Another owner is another wallet's claim.
    const others = await signAs(
      s.member,
      dlmmHandBuilt(s.payer.address, [
        withAccount(claim, owner, { address: stranger }),
      ])
    );
    await refused(s.relay(others), "not_own_wallet");

    const more: Instruction = {
      ...claim,
      accounts: [
        ...claim.accounts!,
        { address: stranger, role: AccountRole.WRITABLE },
      ],
    };
    const less: Instruction = {
      ...claim,
      accounts: claim.accounts!.slice(0, 25),
    };
    // The token's own two tick arrays, each in the other's place.
    const swapped = await dlmmClaimInstruction(s, {
      accounts: {
        ...s.accounts,
        tickArrayLower: s.accounts.tickArrayUpper,
        tickArrayUpper: s.accounts.tickArrayLower,
      },
    });
    for (const bad of [more, less, swapped]) {
      const wire = await signAs(
        s.member,
        dlmmHandBuilt(s.payer.address, [bad])
      );
      await refused(s.relay(wire), "bad_transaction", "isn't the claim");
    }
    expect(s.simulated).toHaveLength(0);
    untouched(s);

    // The same claim with the right accounts passes.
    const right = await signAs(
      s.member,
      dlmmHandBuilt(s.payer.address, [claim])
    );
    expect((await s.relay(right)).status).toBe("claimed");
  });

  test("refuses the right accounts with other rights", async () => {
    const s = await dlmmWorld();
    const claim = await dlmmClaimInstruction(s);
    // DLMM Pro's claim writes the pool and only reads its tick arrays: one
    // of each the other way round.
    for (const bad of [
      withAccount(claim, dlmmClaimAt("tickArrayLower"), {
        role: AccountRole.WRITABLE,
      }),
      withAccount(claim, dlmmClaimAt("pool"), { role: AccountRole.READONLY }),
      // The token state writable, the SOL vault read-only.
      withAccount(claim, dlmmClaimAt("tokenState"), {
        role: AccountRole.WRITABLE,
      }),
      withAccount(claim, dlmmClaimAt("saleVault"), {
        role: AccountRole.READONLY,
      }),
      // The owner read-only, and one signer more.
      withAccount(claim, dlmmClaimAt("owner"), {
        role: AccountRole.READONLY_SIGNER,
      }),
      withAccount(claim, dlmmClaimAt("benchFees"), {
        role: AccountRole.WRITABLE_SIGNER,
      }),
    ]) {
      const wire = await signAs(
        s.member,
        dlmmHandBuilt(s.payer.address, [bad])
      );
      await refused(s.relay(wire), "bad_transaction", "isn't the claim");
    }
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("reads the payout and the payer's balance again", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();

    // A pull paid everything out in the meantime.
    s.owe(0n);
    await refused(s.relay(wire), "nothing_to_claim");

    // Less than the empty wallet can take.
    s.owe(20_000n);
    await refused(s.relay(wire), "owner_below_rent");

    // Less than the fee, into a wallet that could take it.
    hold(s.chain, s.member.address, RENT);
    s.owe(19_998n);
    await refused(s.relay(wire), "below_minimum");

    s.owe(FEES);
    hold(s.chain, s.payer.address, WSOL_RENT + CLAIM_FEES_FEE_LAMPORTS - 1n);
    await refused(s.relay(wire), "payer_low");

    expect(s.simulated).toHaveLength(1); // prepare's
    untouched(s);
    // With the chain as it was, the same signed claim goes through.
    hold(s.chain, s.payer.address, SOL);
    expect((await s.relay(wire)).status).toBe("claimed");
  });

  test("reads the wallet again: one that isn't a plain wallet any more since prepare is refused, with nothing simulated, signed or sent", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    for (const change of NOT_PLAIN) {
      changeWallet(s, change);
      await refused(s.relay(wire), "owner_not_wallet");
    }
    expect(s.simulated).toHaveLength(1); // prepare's
    untouched(s);
  });

  test("Bench's collection between prepare and relay changes the fees, not what the owner gets: the claim goes through", async () => {
    const s = await dlmmWorld();
    const { transaction, payout } = await s.prepare();
    // dlmm_collect_fees ran: Bench's half is in its account, the owner's waits.
    s.owe(0n);
    hold(s.chain, s.bench.saleVault, RENT + BigInt(payout.owner));
    hold(s.chain, s.benchFees, RENT + BigInt(payout.bench));
    expect((await s.prepare()).payout).toEqual({
      owner: payout.owner,
      bench: "0",
    });
    const result = await s.relay(await signAs(s.member, transaction));
    expect(result.status).toBe("claimed");
  });

  test("a failed simulation: Bench's payer signs nothing and nothing is sent", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    s.state.simulation = {
      err: custom(BENCH_ERROR__NOT_LIVE),
      logs: ["Program log: refused"],
    };
    const error = await refused(s.relay(wire), "simulation_failed");
    expect(error.status).toBe(422);
    expect(error.logs).toEqual(["Program log: refused"]);
    expect(s.simulated).toHaveLength(2);
    untouched(s);
    // Nothing was used up: the same signed claim goes through afterwards.
    s.state.simulation = { err: null, logs: [] };
    expect((await s.relay(wire)).status).toBe("claimed");
  });

  test("what the program refuses in simulation comes back under prepare's codes", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    for (const [code, refusal] of [
      [BENCH_ERROR__NOTHING_TO_CLAIM, "nothing_to_claim"],
      [BigInt(BENCH_ERROR__NOTHING_TO_CLAIM), "nothing_to_claim"],
      [BENCH_ERROR__OWNER_BELOW_RENT, "owner_below_rent"],
      [BigInt(BENCH_ERROR__OWNER_BELOW_RENT), "owner_below_rent"],
      [BENCH_ERROR__OWNER_NOT_SYSTEM_OWNED, "owner_not_wallet"],
      [BigInt(BENCH_ERROR__OWNER_HAS_DATA), "owner_not_wallet"],
    ] as const) {
      // The chain moved on between the relay's read and its simulation.
      s.state.simulation = { err: custom(code), logs: anchorLogs(code) };
      const error = await refused(s.relay(wire), refusal);
      expect(error.logs).toBeUndefined();
    }
    untouched(s);
  });

  test("an RPC that doesn't answer the simulation: nothing signed or sent, nothing of its error leaves", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    s.state.simulateThrows = true;
    await refused(s.relay(wire), "send_failed", "simulation");
    untouched(s);
  });

  test("Bench's payer budget (N-07): the claim's fee is asked once the simulation passed; past it, or unreadable, refused before Bench's payer signs", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    const asked: Array<[string, string, bigint]> = [];
    const budget = (verdict: "ok" | "over_day" | "over_member" | Error) => ({
      async reserve(kind: string, memberId: string, lamports: bigint) {
        asked.push([kind, memberId, lamports]);
        if (verdict instanceof Error) throw verdict;
        return verdict;
      },
    });
    for (const verdict of [
      "over_day",
      "over_member",
      new Error("connect ECONNREFUSED"),
    ] as const) {
      const error = await refused(
        relayClaimFees({ id: MEMBER }, wire, {
          ...s.deps,
          payerBudget: budget(verdict) as never,
        }),
        "over_budget"
      );
      expect(error.status).toBe(503);
      expect(error.message).toContain("Your fees stay where they are");
    }
    expect(s.payer.signed).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
    expect(asked).toEqual(
      new Array(3).fill(["fee_claim", MEMBER, CLAIM_FEES_FEE_LAMPORTS])
    );
    // Within it: claimed.
    const claimed = await relayClaimFees({ id: MEMBER }, wire, {
      ...s.deps,
      payerBudget: budget("ok") as never,
    });
    expect(claimed.status).toBe("claimed");
  });

  test("refuses to send what Bench's payer didn't sign properly", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    const broken = {
      ...s.payer,
      sign: async () => new Uint8Array(64).fill(7) as SignatureBytes,
    };
    await refused(
      relayClaimFees({ id: MEMBER }, wire, { ...s.deps, benchPayer: broken }),
      "send_failed",
      "couldn't sign"
    );
    expect(s.sent).toHaveLength(0);
    expect(s.confirmed).toHaveLength(0);
  });

  test("a send whose answer fails may still have gone out: it is waited for, and reported as not confirmed if it isn't seen", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    s.state.sendThrows = true;
    // The node passed it on before its answer was lost: the claim landed.
    const landed = await s.relay(wire);
    expect(landed.status).toBe("claimed");
    expect(s.confirmed).toEqual([landed.signature]);

    // Or it isn't seen: it may still land, so nobody is told it failed.
    s.state.landing = "unseen";
    const again = await s.claim();
    const error = await refused(s.relay(again), "not_confirmed", "wasn't seen");
    expect(error.status).toBe(504);
    expect(error.message).not.toContain("fetch failed");
    expect(s.confirmed).toHaveLength(2);
  });

  test("one claim per member at a time: a second one meanwhile is refused before anything is read, simulated or signed", async () => {
    const s = await dlmmWorld();
    const other = await s.anotherMember(OTHER);
    const inFlight = new Set<string>();
    /** The claims on their way: each lands when the test says so. */
    const waiting: ((landing: { err: unknown }) => void)[] = [];
    const until = async (done: () => boolean) => {
      while (!done()) await new Promise((resolve) => setTimeout(resolve, 1));
    };
    const deps: ClaimFeesDependencies = {
      ...s.deps,
      inFlight: {
        begin: (id) => !inFlight.has(id) && !!inFlight.add(id),
        end: (id) => void inFlight.delete(id),
      },
      rpc: {
        ...s.deps.rpc,
        confirm: () => new Promise((resolve) => waiting.push(resolve)),
      },
    };
    const first = await s.claim();
    const second = await s.claim();
    const onItsWay = relayClaimFees({ id: MEMBER }, first, deps);
    await until(() => waiting.length === 1);
    const signedBefore = s.payer.signed.length;
    const simulatedBefore = s.simulated.length;
    const readsBefore = s.chain.reads.length;

    const error = await refused(
      relayClaimFees({ id: MEMBER }, second, deps),
      "claim_pending",
      "on its way"
    );
    expect(error.status).toBe(409);
    expect(s.payer.signed).toHaveLength(signedBefore);
    expect(s.simulated).toHaveLength(simulatedBefore);
    expect(s.chain.reads).toHaveLength(readsBefore);
    expect(s.sent).toHaveLength(1);

    // Another member's claim isn't held up by it.
    const others = await signAs(
      other.keys,
      (await prepareClaimFees({ id: OTHER }, deps)).transaction
    );
    const theirs = relayClaimFees({ id: OTHER }, others, deps);
    await until(() => waiting.length === 2);
    waiting[1]({ err: null });
    expect((await theirs).status).toBe("claimed");

    // Once the first has landed, the member's next claim goes through.
    waiting[0]({ err: null });
    expect((await onItsWay).status).toBe("claimed");
    const next = relayClaimFees({ id: MEMBER }, second, deps);
    await until(() => waiting.length === 3);
    waiting[2]({ err: null });
    expect((await next).status).toBe("claimed");
    expect(inFlight.size).toBe(0);
  });

  test("the member's turn is given back however a claim ends: landed, refused, failed or not seen", async () => {
    const s = await dlmmWorld();
    const inFlight = new Set<string>();
    const deps: ClaimFeesDependencies = {
      ...s.deps,
      inFlight: {
        begin: (id) => !inFlight.has(id) && !!inFlight.add(id),
        end: (id) => void inFlight.delete(id),
      },
    };
    const relay = (wire: string) => relayClaimFees({ id: MEMBER }, wire, deps);
    // Four claims, each prepared and signed while nothing was in their way.
    const claims = [
      await s.claim(),
      await s.claim(),
      await s.claim(),
      await s.claim(),
    ];

    // Refused before anything is simulated.
    await refused(relay("AAAA"), "bad_transaction");
    expect(inFlight.size).toBe(0);
    // Refused in simulation.
    s.state.simulation = { err: "AccountNotFound", logs: [] };
    await refused(relay(claims[0]), "simulation_failed");
    expect(inFlight.size).toBe(0);
    s.state.simulation = { err: null, logs: [] };
    // Not seen to land, and landed with an error.
    s.state.landing = "unseen";
    await refused(relay(claims[1]), "not_confirmed");
    expect(inFlight.size).toBe(0);
    s.state.landing = { err: custom(BENCH_ERROR__NOTHING_TO_CLAIM) };
    await refused(relay(claims[2]), "claim_failed");
    expect(inFlight.size).toBe(0);
    // Landed.
    s.state.landing = { err: null };
    expect((await relay(claims[3])).status).toBe("claimed");
    expect(inFlight.size).toBe(0);
    // A request without a member, or over the rate limit, never took a turn.
    await refused(relayClaimFees(null, "AAAA", deps), "signed_out");
    s.state.allowed = false;
    await refused(relay("AAAA"), "rate_limited");
    expect(inFlight.size).toBe(0);
  });

  test("a claim that landed and was refused by the program: reported as failed, with nothing paid", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    s.state.landing = { err: custom(BENCH_ERROR__NOTHING_TO_CLAIM) };
    const error = await refused(
      s.relay(wire),
      "claim_failed",
      "nothing was paid"
    );
    expect(error.status).toBe(409);
    expect(s.sent).toHaveLength(1);
    expect(s.confirmed).toHaveLength(1);
  });

  test("a claim that wasn't seen to land: reported as not confirmed, since it may still land", async () => {
    const s = await dlmmWorld();
    const wire = await s.claim();
    s.state.landing = "unseen";
    const error = await refused(s.relay(wire), "not_confirmed", "wasn't seen");
    expect(error.status).toBe(504);
    expect(s.sent).toHaveLength(1);
    // Asked about its own signature.
    expect(s.confirmed).toEqual([
      getSignatureFromTransaction(decode(s.sent[0])),
    ]);
  });
});

describe("T12: a node that never answers (the second review's H-33)", () => {
  /** Each call's limit, shortened: the real ones are 10, 15 and 45 seconds. */
  const LIMITS = {
    blockhashTimeoutMs: 40,
    simulateTimeoutMs: 40,
    sendTimeoutMs: 40,
    statusTimeoutMs: 20,
    confirmTimeoutMs: 80,
    pollIntervalMs: 5,
  };
  let node: ReturnType<typeof silentNode> | undefined;
  afterEach(() => {
    node?.restore();
    node = undefined;
  });

  test("its simulation never answered: the relay answers at the simulation's limit, nothing is signed or sent, and the member's turn is given back", async () => {
    const s = await dlmmWorld();
    const inFlight = createInFlight();
    const claim = await s.claim();
    const signedBefore = s.payer.signed.length;
    node = silentNode();
    const started = Date.now();
    await refused(
      relayClaimFees({ id: MEMBER }, claim, {
        ...s.deps,
        inFlight,
        rpc: createClaimFeesRpc(SECRET_RPC_URL, LIMITS),
      }),
      "send_failed",
      "didn't answer the simulation"
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(node.asked).toEqual(["simulateTransaction"]);
    expect(s.payer.signed).toHaveLength(signedBefore);
    expect(inFlight.begin(MEMBER)).toBe(true);
  });

  test('simulated, then nothing more: the send and every status look are given up, "not seen" is answered in time, and the member\'s turn is given back', async () => {
    const s = await dlmmWorld();
    const inFlight = createInFlight();
    const claim = await s.claim();
    node = silentNode({ simulateTransaction: SIMULATION_PASSED });
    const started = Date.now();
    await refused(
      relayClaimFees({ id: MEMBER }, claim, {
        ...s.deps,
        inFlight,
        rpc: createClaimFeesRpc(SECRET_RPC_URL, LIMITS),
      }),
      "not_confirmed"
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    // A send whose answer never came counts as sent: it is waited for.
    expect(node.asked.slice(0, 3)).toEqual([
      "simulateTransaction",
      "sendTransaction",
      "getSignatureStatuses",
    ]);
    expect(inFlight.begin(MEMBER)).toBe(true);
  });

  test("the confirmation is given what is left of the relay's 80 seconds, never less than 5", async () => {
    const s = await dlmmWorld();
    const given: (number | undefined)[] = [];
    for (const spent of [1_000, 30_000, 79_000]) {
      const claim = await s.claim();
      let readings = 0;
      // The relay's first reading starts it; the next is `spent` later.
      const nowMs = () => (readings++ === 0 ? 0 : spent);
      const result = await relayClaimFees({ id: MEMBER }, claim, {
        ...s.deps,
        nowMs,
        rpc: {
          ...s.deps.rpc,
          confirm: async (_signature, options) => {
            given.push(options?.timeoutMs);
            return { err: null };
          },
        },
      });
      expect(result.status).toBe("claimed");
    }
    expect(given).toEqual([79_000, 50_000, RELAY_MIN_CONFIRM_MS]);
    expect(CLAIM_RELAY_BUDGET_MS).toBe(80_000);
  });
});
