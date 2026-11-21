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
  BENCH_ERROR__UNEXPECTED_DLMM_POOL,
  BENCH_PROGRAM_ADDRESS,
  CLAIM_FEES_DISCRIMINATOR,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
} from "../../generated/bench";
import { previewFees } from "../claim-fees/preview";
import { buildClaimFeesTransaction } from "../claim-fees/transactions";
import {
  buildDlmmClaimFeesInstruction,
  DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/claim";
import { CLAIM_ACCOUNTS, expectedAccounts } from "../dlmm/test-instructions";
import {
  CLAIM_FEES_STATUS,
  ClaimFeesError,
  type ClaimFeesErrorCode,
} from "./claim-fees-relay";
import { RENT } from "./test-claim-fees";
import {
  DLMM_CLAIM_TOKEN,
  DLMM_FEES,
  setupDlmmClaim,
} from "./test-dlmm-claim-fees";
import { decode, newKeys, signAs } from "./test-pull";
import { testBlockhash } from "./test-token-chain";

/**
 * The claim relay for a token on DLMM Pro (claim-fees-relay.ts): Bench
 * prepares `dlmm_claim_fees` from the token's DLMM Pro record, rebuilds it
 * byte for byte before its payer signs, and refuses a pool DLMM Pro opened
 * with its own reason. DAMM v2's own tests stay in claim-fees-relay.test.ts.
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

  test("a pool DLMM Pro opened: prepare and relay refuse it with its own reason, before anything is simulated or signed", async () => {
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

  test("the program's refusal of an opened pool in simulation comes back as that reason; the same number under another name is another program's", async () => {
    const s = await setupDlmmClaim();
    s.state.simulation = {
      err: { InstructionError: [0, { Custom: 6106 }] },
      logs: openedLogs(),
    };
    await refused(s.prepare(), "claims_ended");

    s.state.simulation = {
      err: { InstructionError: [0, { Custom: 6106 }] },
      logs: openedLogs("SomethingElse"),
    };
    const other = await refused(s.prepare(), "simulation_failed");
    expect(other.logs).toEqual(openedLogs("SomethingElse"));
    untouched(s);
  });

  test("DAMM v2's claim_fees for a token on DLMM Pro, or dlmm_claim_fees with other accounts: not the claim Bench prepares", async () => {
    const s = await setupDlmmClaim();
    const damm = await buildClaimFeesTransaction({
      benchPayer: s.payer.address,
      owner: s.member.address,
      mint: s.mint,
      pool: s.accounts.pool,
      lifetime: {
        blockhash: testBlockhash(77) as Blockhash,
        lastValidBlockHeight: 1_000n,
      },
    });
    const { message } = messageOf(getBase64EncodedWireTransaction(damm));
    expect(
      new Uint8Array(message.instructions[0].data ?? []).slice(0, 8)
    ).toEqual(new Uint8Array(CLAIM_FEES_DISCRIMINATOR));
    await refused(
      s.relay(await signAs(s.member, getBase64EncodedWireTransaction(damm))),
      "bad_transaction"
    );

    const swapped = await buildDlmmClaimFeesInstruction({
      payer: s.payer.address,
      owner: s.member.address,
      mint: s.mint,
      accounts: {
        ...s.accounts,
        tickArrayLower: s.accounts.tickArrayUpper,
        tickArrayUpper: s.accounts.tickArrayLower,
      },
    });
    await refused(
      s.relay(await signAs(s.member, handBuilt(s.payer.address, [swapped]))),
      "bad_transaction"
    );
    // The same claim with the right accounts passes.
    const right = await buildDlmmClaimFeesInstruction({
      payer: s.payer.address,
      owner: s.member.address,
      mint: s.mint,
      accounts: s.accounts,
    });
    expect(
      (
        await s.relay(
          await signAs(s.member, handBuilt(s.payer.address, [right]))
        )
      ).status
    ).toBe("claimed");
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
