import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import {
  BENCH_ERROR__NOTHING_TO_CLAIM,
  BENCH_ERROR__UNEXPECTED_DLMM_POOL,
  BENCH_PROGRAM_ADDRESS,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
} from "../../generated/bench";
import { previewFees } from "../claim-fees/preview";
import {
  buildDlmmClaimFeesInstruction,
  DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/claim";
import { DLMM_POOL_HEADER_SIZE } from "../dlmm/accounts";
import { DLMM_ACTION_GROUP } from "../dlmm/circuit-breaker";
import {
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import { groupsOff, meteorasSwitchData } from "../dlmm/test-switch";
import { CLAIM_ACCOUNTS, expectedAccounts } from "../dlmm/test-instructions";
import { buildClaimFeesTransactionFor } from "../amm/fees";
import {
  CLAIM_FEES_FEE_LAMPORTS,
  CLAIM_FEES_STATUS,
  ClaimFeesError,
  type ClaimFeesErrorCode,
} from "./claim-fees-relay";
import { hold, RENT, WSOL_RENT } from "./test-claim-fees";
import {
  DLMM_CLAIM_TOKEN,
  DLMM_FEES,
  setupDlmmClaim,
} from "./test-dlmm-claim-fees";
import { decode, newKeys, signAs } from "./test-pull";
import { rentFor, testBlockhash } from "./test-token-chain";

/**
 * The claim relay for a token on DLMM Pro (claim-fees-relay.ts): Bench
 * prepares `dlmm_claim_fees` from the token's DLMM Pro record, rebuilds it
 * byte for byte before its payer signs, relays the claim of what waits in
 * the token's SOL vault once DLMM Pro opened the pool, and refuses such a
 * pool with its own reason only where nothing waits. What the relay checks
 * of every claim (the member, the signatures, the budget, what it pays,
 * the simulation, the landing) is in claim-fees-relay.test.ts.
 */

type World = Awaited<ReturnType<typeof setupDlmmClaim>>;

const ROLE: Record<string, AccountRole> = {
  WS: AccountRole.WRITABLE_SIGNER,
  W: AccountRole.WRITABLE,
  R: AccountRole.READONLY,
};

function messageOf(wire: string) {
  const compiled = getCompiledTransactionMessageDecoder().decode(
    decode(wire).messageBytes
  );
  if (compiled.version !== 1) throw new Error("Expected a version 1 message");
  return { compiled, message: decompileTransactionMessage(compiled) };
}

const BUDGET = {
  computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
};

/** A claim of these instructions built by hand, paid by `feePayer`, with DLMM Pro's budget. */
function handBuilt(feePayer: Address, instructions: readonly Instruction[]) {
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: testBlockhash(77) as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  return getBase64EncodedWireTransaction(
    compileTransaction(
      setTransactionMessageConfig(
        BUDGET,
        message as Parameters<typeof setTransactionMessageConfig>[1]
      ) as Parameters<typeof compileTransaction>[0]
    )
  );
}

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
  return refusal;
}

/** After a refusal: bench_payer signed nothing and nothing was sent. */
function untouched(s: World) {
  expect(s.payer.signed).toHaveLength(0);
  expect(s.sent).toHaveLength(0);
  expect(s.confirmed).toHaveLength(0);
}

/** What Bench's program logs when it refuses a claim of an opened pool. */
const openedLogs = (name = "UnexpectedDlmmPool") => [
  "Program log: Instruction: DlmmClaimFees",
  `Program log: AnchorError thrown in programs/bench/src/instructions/dlmm/fees.rs:96. Error Code: ${name}. Error Number: ${BENCH_ERROR__UNEXPECTED_DLMM_POOL}. Error Message: refused.`,
];

// Nothing here may log: a claim names its owner's wallet and token.
let logged: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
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

describe("a claim of a token on DLMM Pro", () => {
  test("prepare: dlmm_claim_fees alone, with DLMM Pro's budget, paid by Bench's payer, every account the program takes in its order and role; it pays the recorded claim's fees, split as a claim splits them", async () => {
    const s = await setupDlmmClaim();
    const { transaction, payout } = await s.prepare();
    const { compiled, message } = messageOf(transaction);
    expect(compiled.staticAccounts[0]).toBe(s.payer.address);
    expect(message.config).toEqual(BUDGET);
    expect(message.instructions).toHaveLength(1);
    const [claim] = message.instructions;
    expect(claim.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(new Uint8Array(claim.data ?? [])).toEqual(
      new Uint8Array(DLMM_CLAIM_FEES_DISCRIMINATOR)
    );
    const want = await expectedAccounts(
      { ...DLMM_CLAIM_TOKEN, mint: s.mint, owner: s.member.address },
      { payer: s.payer.address, owner: s.member.address },
      BENCH_PROGRAM_ADDRESS
    );
    expect(
      (claim.accounts ?? []).map(({ address, role }) => [address, role])
    ).toEqual(CLAIM_ACCOUNTS.map(([name, role]) => [want[name], ROLE[role]]));

    const fees = previewFees({
      fees: DLMM_FEES,
      saleVaultLamports: RENT,
      benchFeesLamports: RENT,
      rentMinimum: RENT,
    });
    expect(fees.owner).toBeGreaterThan(0n);
    expect(payout).toEqual({
      owner: fees.owner.toString(),
      bench: fees.bench.toString(),
    });
    expect(s.simulated).toEqual([transaction]);
    untouched(s);
  });

  test("relay: the member's signed claim is simulated as sent, then signed by Bench's payer, sent and confirmed", async () => {
    const s = await setupDlmmClaim();
    const wire = await s.claim();
    const result = await s.relay(wire);
    expect(result.status).toBe("claimed");
    expect(s.payer.signed).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    expect(s.confirmed).toHaveLength(1);
  });

  test("while Meteora's switch over the whole of DLMM Pro has a group a claim needs off, prepare and relay refuse it as paused before anything is simulated or signed; switched off since the read, DLMM Pro's own refusal in simulation reads the same", async () => {
    const s = await setupDlmmClaim();
    const wire = await s.claim();
    const simulated = s.simulated.length;
    const switchedTo = (off: bigint) => {
      const data = meteorasSwitchData(off);
      s.chain.set({
        address: DLMM_POOL_AUTHORITY_ADDRESS,
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        lamports: rentFor(data.length),
        executable: false,
        data,
      });
    };
    for (const group of [
      DLMM_ACTION_GROUP.claimFee,
      DLMM_ACTION_GROUP.maintenance,
    ]) {
      switchedTo(groupsOff(group));
      await refused(s.prepare(), "claims_paused", "paused at Meteora");
      await refused(s.relay(wire), "claims_paused");
    }
    expect(s.simulated).toHaveLength(simulated);
    untouched(s);

    // On again, and off since: DLMM Pro's ActionDisabled, by its name.
    // Bench's own error 6053 is another, and a 6053 without logs could be
    // either: neither reads as paused.
    switchedTo(0n);
    const failing = (name: string | null) => {
      s.state.simulation = {
        err: { InstructionError: [0, { Custom: 6053 }] },
        logs:
          name === null
            ? null
            : [
                `Program log: AnchorError occurred. Error Code: ${name}. Error Number: 6053. Error Message: refused.`,
              ],
      };
    };
    failing("ActionDisabled");
    await refused(s.prepare(), "claims_paused");
    await refused(s.relay(wire), "claims_paused");
    for (const other of ["LaunchSettingsNotSet", null]) {
      failing(other);
      await refused(s.prepare(), "simulation_failed");
      await refused(s.relay(wire), "simulation_failed");
    }
    untouched(s);
  });

  test("a pool DLMM Pro opened, with nothing waiting: prepare and relay refuse it with its own reason, before anything is simulated or signed", async () => {
    const opened = await setupDlmmClaim({ opened: true });
    await refused(opened.prepare(), "claims_ended", "opened to everyone");
    expect(opened.simulated).toHaveLength(0);
    untouched(opened);

    // A claim prepared just before the pool opened.
    const s = await setupDlmmClaim();
    const wire = await s.claim();
    const simulated = s.simulated.length;
    s.open();
    await refused(s.relay(wire), "claims_ended");
    expect(s.simulated).toHaveLength(simulated);
    untouched(s);
  });

  test("the program's UnexpectedDlmmPool in simulation is the network's refusal before anything was sent, never claims ended, at prepare and at the relay", async () => {
    // Closed, or opened with something waiting: either way the program
    // takes the claim, so a refusal of the pool means something else, and
    // nothing was sent ("send_failed" would tell the owner it may land).
    for (const opened of [false, true]) {
      const s = await setupDlmmClaim({ opened });
      hold(s.chain, s.bench.saleVault, RENT + 5_000_000n);
      const wire = await s.claim();
      s.state.simulation = {
        err: { InstructionError: [0, { Custom: 6084 }] },
        logs: openedLogs(),
      };
      const atPrepare = await refused(s.prepare(), "simulation_failed");
      expect(atPrepare.logs).toEqual(openedLogs());
      await refused(s.relay(wire), "simulation_failed");
      // As the bigint Kit's RPC hands over, and without logs.
      s.state.simulation = {
        err: { InstructionError: [0, { Custom: 6084n }] },
        logs: null,
      };
      await refused(s.prepare(), "simulation_failed");
      untouched(s);
    }
  });

  test("a pool DLMM Pro opened with something waiting: prepare builds the same claim as for any pool, paying exactly what waits and nothing to Bench; the relay simulates it, then signs, sends and confirms", async () => {
    const s = await setupDlmmClaim({ opened: true });
    hold(s.chain, s.bench.saleVault, RENT + 5_000_000n);
    const { transaction, payout } = await s.prepare();
    expect(payout).toEqual({ owner: "5000000", bench: "0" });
    // Byte for byte the claim Bench builds for this token, whatever its pool.
    const { compiled } = messageOf(transaction);
    const built = await buildClaimFeesTransactionFor({
      benchPayer: s.payer.address,
      owner: s.member.address,
      venue: { amm: "dlmm", mint: s.mint, pool: s.accounts.pool },
      dlmm: s.accounts,
      lifetime: {
        blockhash: compiled.lifetimeToken as string as Blockhash,
        lastValidBlockHeight: 1_000n,
      },
    });
    expect(new Uint8Array(decode(transaction).messageBytes)).toEqual(
      new Uint8Array(built.messageBytes)
    );
    expect(s.simulated).toEqual([transaction]);
    untouched(s);

    const wire = await signAs(s.member, transaction);
    expect((await s.relay(wire)).status).toBe("claimed");
    expect(s.simulated).toHaveLength(2);
    expect(s.payer.signed).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    expect(s.confirmed).toHaveLength(1);
  });

  test("a pool DLMM Pro opened with something waiting: the usual refusals, before anything is simulated or signed", async () => {
    // Bench's minimum, by one lamport, into a wallet that holds its rent.
    const short = await setupDlmmClaim({ opened: true });
    hold(short.chain, short.member.address, RENT);
    hold(short.chain, short.bench.saleVault, RENT + 9_999n);
    await refused(short.prepare(), "below_minimum");
    expect(short.simulated).toHaveLength(0);
    hold(short.chain, short.bench.saleVault, RENT + 10_000n);
    expect((await short.prepare()).payout).toEqual({
      owner: "10000",
      bench: "0",
    });

    // An empty wallet can't take less than its rent minimum.
    const empty = await setupDlmmClaim({ opened: true });
    hold(empty.chain, empty.bench.saleVault, RENT + RENT - 1n);
    empty.chain.accounts.delete(empty.member.address);
    await refused(empty.prepare(), "owner_below_rent");
    expect(empty.simulated).toHaveLength(0);

    // Bench's payer can't lend the rent and pay the fee.
    const low = await setupDlmmClaim({ opened: true });
    hold(low.chain, low.bench.saleVault, RENT + 5_000_000n);
    hold(
      low.chain,
      low.payer.address,
      WSOL_RENT + CLAIM_FEES_FEE_LAMPORTS - 1n
    );
    await refused(low.prepare(), "payer_low");
    expect(low.simulated).toHaveLength(0);
    hold(low.chain, low.payer.address, WSOL_RENT + CLAIM_FEES_FEE_LAMPORTS);
    await low.prepare();
    for (const s of [short, empty, low]) untouched(s);
  });

  test("a wallet that isn't a plain wallet any more: refused as such where something waits, also in an opened pool; where nothing waits in an opened pool, claims have ended comes first", async () => {
    const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
    // The owner's wallet made a nonce account (80 bytes of data), holding SOL.
    const nonce = (s: World) =>
      s.chain.set({
        address: s.member.address,
        owner: SYSTEM_PROGRAM,
        lamports: 5n * RENT,
        executable: false,
        data: new Uint8Array(80),
      });
    for (const opened of [false, true]) {
      const s = await setupDlmmClaim({ opened });
      hold(s.chain, s.bench.saleVault, RENT + 5_000_000n);
      const wire = await s.claim();
      nonce(s);
      await refused(s.prepare(), "owner_not_wallet");
      await refused(s.relay(wire), "owner_not_wallet");
      expect(s.simulated).toHaveLength(1); // the first prepare's
      untouched(s);
      if (!opened) continue;
      hold(s.chain, s.bench.saleVault, RENT);
      await refused(s.prepare(), "claims_ended");
      await refused(s.relay(wire), "claims_ended");
      untouched(s);
    }
  });

  test("an opened pool with nothing waiting, while Bench's payer holds too little: claims have ended comes first, at prepare and at the relay", async () => {
    const s = await setupDlmmClaim({ opened: true });
    hold(s.chain, s.bench.saleVault, RENT + 5_000_000n);
    const wire = await s.claim();
    hold(s.chain, s.bench.saleVault, RENT);
    hold(s.chain, s.payer.address, WSOL_RENT + CLAIM_FEES_FEE_LAMPORTS - 1n);
    await refused(s.prepare(), "claims_ended");
    await refused(s.relay(wire), "claims_ended");
    untouched(s);
  });

  test("an opened pool changed in any other way is no pool of the token's, which the program refuses outright: refused before anything is simulated", async () => {
    // Someone else named for adding liquidity, as the access rule's second
    // address (app/lib/dlmm/fee-read.ts: openedAsBenchMadeIt).
    const s = await setupDlmmClaim({ opened: true });
    hold(s.chain, s.bench.saleVault, RENT + 5_000_000n);
    const now = s.chain.accounts.get(s.accounts.pool)!;
    const data = Uint8Array.from(now.data);
    data[DLMM_POOL_HEADER_SIZE + 32] ^= 1;
    s.chain.set({ ...now, data });
    await refused(s.prepare(), "send_failed", "The chain couldn't be read");
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("an opened pool whose last waiting lamports another claim paid out between the relay's read and its simulation: the program's NothingToClaim reads as nothing to claim, and the page's next read says claims have ended", async () => {
    const s = await setupDlmmClaim({ opened: true });
    hold(s.chain, s.bench.saleVault, RENT + 5_000_000n);
    const wire = await s.claim();
    s.state.simulation = {
      err: { InstructionError: [0, { Custom: BENCH_ERROR__NOTHING_TO_CLAIM }] },
      logs: [
        "Program log: Instruction: DlmmClaimFees",
        `Program log: AnchorError thrown in programs/bench/src/instructions/dlmm/fees.rs:260. Error Code: NothingToClaim. Error Number: ${BENCH_ERROR__NOTHING_TO_CLAIM}. Error Message: Nothing to claim.`,
      ],
    };
    await refused(s.relay(wire), "nothing_to_claim");
    untouched(s);
  });

  test("a claim prepared while something waited in an opened pool's vault, relayed once another claim paid it out: claims have ended, nothing signed", async () => {
    const s = await setupDlmmClaim({ opened: true });
    hold(s.chain, s.bench.saleVault, RENT + 5_000_000n);
    const wire = await s.claim();
    const simulated = s.simulated.length;
    hold(s.chain, s.bench.saleVault, RENT);
    await refused(s.relay(wire), "claims_ended", "opened to everyone");
    expect(s.simulated).toHaveLength(simulated);
    untouched(s);
  });

  test("dlmm_claim_fees for another wallet, sent by the member: refused as another wallet's claim", async () => {
    const s = await setupDlmmClaim();
    const other = await newKeys();
    const theirs = await buildDlmmClaimFeesInstruction({
      payer: s.payer.address,
      owner: other.address,
      mint: s.mint,
      accounts: s.accounts,
    });
    await refused(
      s.relay(await signAs(s.member, handBuilt(s.payer.address, [theirs]))),
      "not_own_wallet"
    );
    untouched(s);
  });
});
