import type { Address } from "@solana/kit";
import fc from "fast-check";
import {
  BENCH_PROGRAM_ADDRESS,
  getFeesClaimedEventEncoder,
  getFeesCollectedEventEncoder,
  getPaidOutEventEncoder,
  getPulledEventEncoder,
  getReseededEventEncoder,
} from "../../generated/bench";
import {
  dataLine,
  instructionsOf,
  logsOf,
  type Call,
} from "../chain/test-runtime";
import {
  address as seeded,
  eventLine,
  OWNER as OWNER_OF_EVENTS,
  ranOther,
  systemTransfer,
  tokenTransfer,
} from "./test-bench-actions";
import {
  benchTransactionArb,
  type BenchTransaction,
} from "./test-bench-runtime";
import {
  attacker,
  attackersSelfCall,
  ranDlmmClaim,
  ranDlmmCollect,
  ranDlmmPull,
  selfCall,
  type DlmmKind,
  type DlmmNames,
  type DlmmRan,
} from "./test-dlmm-actions";
import type { ParsedBenchEvent, WatchInstruction } from "./token-events-types";

/**
 * Random landed transactions with Bench's DLMM Pro instructions in them, for
 * the property tests of program-actions.ts and program-logs.ts: DLMM Pro's
 * three (test-dlmm-actions.ts), the transaction's own, or `dlmm_claim_fees`
 * and `dlmm_collect_fees` called by an attacker's program, which writes
 * look-alikes of Bench's events around them, in its own log lines and in
 * calls to itself; with an attacker's program on its own, Bench's payout
 * and another program's payment to `bench_fees` between them
 * (`dlmmTransactionArb`). The events carry random amounts.
 *
 * Now and then a DLMM Pro instruction's call to itself is spoiled, as the
 * chain never shows it (only Bench's program can make that call, and it
 * makes it right): left out, with two accounts, another signer, no tag, or
 * an event of another kind, of another token, or of another length. The
 * model notes which.
 *
 * Also the same parts put between the random transactions of DAMM v2's
 * instructions and an attacker's (test-bench-runtime.ts), for the tests of
 * the two AMMs' instructions in one transaction (`mixedTransactionArb`).
 *
 * Test-only: no module of the app imports this.
 */

/** The tokens the runs name: the same as test-bench-runtime.ts's. */
export const MINT = seeded(1);
export const OTHER_MINT = seeded(2);
/** An attacker's own wallet and token accounts, and another program. */
const ATTACKERS_WALLET = seeded(93);
const ATTACKERS_TOKENS = seeded(94);
const SOMEONES_TOKENS = seeded(95);
const OTHER_PROGRAM = seeded(96);
const SYSTEM = "11111111111111111111111111111111" as Address;

const leaf = (instruction: WatchInstruction, body: string[] = []): Call => ({
  instruction,
  body,
});

/** How a DLMM Pro instruction's call to itself was spoiled; "none": it wasn't. */
export const SPOILINGS = [
  "none",
  "left out",
  "two accounts",
  "another signer",
  "no tag",
  "another kind",
  "another token",
  "cut short",
  "a byte long",
] as const;
export type Spoiling = (typeof SPOILINGS)[number];

/** A DLMM Pro instruction as generated, and how its call to itself was spoiled. */
export type DlmmRun = DlmmRan & { spoiled: Spoiling };

/** A transaction as generated: its calls, and the runs of both AMMs' instructions behind them. */
export type MixedTransaction = {
  calls: Call[];
  /** DAMM v2's, by their instruction (test-bench-runtime.ts). */
  damm: BenchTransaction["runs"];
  /** DLMM Pro's, by their instruction. */
  dlmm: Map<WatchInstruction, DlmmRun>;
};

const amountArb = fc.oneof(
  fc.bigInt({ min: 0n, max: 1_000_000n }),
  fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
);

/** One of the three of `kinds`, for MINT or OTHER_MINT, with random amounts and its call to itself spoiled now and then. */
const dlmmRunArb = (
  names: DlmmNames,
  kinds: readonly DlmmKind[] = ["pulled", "fees_claimed", "fees_collected"]
): fc.Arbitrary<DlmmRun> =>
  fc
    .record({
      kind: fc.constantFrom(...kinds),
      mint: fc.constantFrom(MINT, MINT, OTHER_MINT),
      pulls: fc.integer({ min: 1, max: 1_000 }),
      a: amountArb,
      b: amountArb,
      c: amountArb,
      spoiled: fc.oneof(
        { weight: 6, arbitrary: fc.constant<Spoiling>("none") },
        { weight: 1, arbitrary: fc.constantFrom(...SPOILINGS.slice(1)) }
      ),
    })
    .map(({ kind, mint, pulls, a, b, c, spoiled }) => {
      // A collection's half is part of what it claimed.
      const [low, high] = a < b ? [a, b] : [b, a];
      const make = (own?: WatchInstruction | null): DlmmRan =>
        kind === "pulled"
          ? ranDlmmPull(names, {
              mint,
              pulls,
              paid: a,
              kept: b,
              feesClaimed: c,
              benchFees: c / 2n,
              selfCall: own,
            })
          : kind === "fees_claimed"
            ? ranDlmmClaim(names, {
                mint,
                feesClaimed: a,
                benchFees: b,
                paid: c,
                selfCall: own,
              })
            : ranDlmmCollect(names, {
                mint,
                feesClaimed: high,
                benchFees: low,
                selfCall: own,
              });
      const run = make();
      if (spoiled === "none") return { ...run, spoiled };
      return { ...make(spoiledCall(names, run, spoiled)), spoiled };
    });

/** The call in a DLMM Pro instruction's place, spoiled as `how` says; null for none. */
function spoiledCall(
  names: DlmmNames,
  run: DlmmRan,
  how: Exclude<Spoiling, "none">
): WatchInstruction | null {
  const bytes = run.eventBytes;
  const mint = run.event.mint;
  switch (how) {
    case "left out":
      return null;
    case "two accounts":
      return selfCall(names, bytes, [
        names.eventAuthority,
        names.eventAuthority,
      ]);
    case "another signer":
      return selfCall(names, bytes, [names.payer]);
    case "no tag":
      return { ...selfCall(names, bytes), data: Uint8Array.from(bytes) };
    case "another kind":
      return selfCall(
        names,
        run.kind === "fees_claimed"
          ? getFeesCollectedEventEncoder().encode({
              mint,
              feesClaimed: 2n,
              benchFees: 1n,
              kept: 1n,
            })
          : getFeesClaimedEventEncoder().encode({
              mint,
              owner: names.owner,
              feesClaimed: 2n,
              benchFees: 1n,
              paid: 1n,
            })
      );
    case "another token": {
      const other = mint === MINT ? OTHER_MINT : MINT;
      return selfCall(
        names,
        {
          pulled: () => ranDlmmPull(names, { mint: other }),
          fees_claimed: () => ranDlmmClaim(names, { mint: other }),
          fees_collected: () => ranDlmmCollect(names, { mint: other }),
        }[run.kind]().eventBytes
      );
    }
    case "cut short":
      return selfCall(names, bytes.slice(0, -1));
    case "a byte long":
      return selfCall(names, Uint8Array.from([...bytes, 0]));
  }
}

/** A look-alike of one of Bench's events of `kinds` for MINT, with amounts of its own, as any program can write it. */
const lookAlikeOf = (
  kinds: readonly ParsedBenchEvent["kind"][]
): fc.Arbitrary<string | Call> =>
  fc
    .record({
      kind: fc.constantFrom(...kinds),
      amount: amountArb,
      how: fc.constantFrom("line", "call to itself"),
    })
    .map(({ kind, amount, how }) => {
      const bytes = Uint8Array.from(
        kind === "pulled"
          ? getPulledEventEncoder().encode({
              mint: MINT,
              owner: OWNER_OF_EVENTS,
              pulls: 1,
              paid: amount,
              kept: amount,
              feesClaimed: amount,
              benchFees: 0n,
              tokensSold: amount,
              restartLiquidity: 0n,
              restartPending: false,
            })
          : kind === "reseeded"
            ? getReseededEventEncoder().encode({
                mint: MINT,
                tokensSold: amount,
                lamports: amount,
                restartLiquidity: 0n,
              })
            : kind === "fees_claimed"
              ? getFeesClaimedEventEncoder().encode({
                  mint: MINT,
                  owner: OWNER_OF_EVENTS,
                  feesClaimed: amount,
                  benchFees: 0n,
                  paid: amount,
                })
              : getFeesCollectedEventEncoder().encode({
                  mint: MINT,
                  feesClaimed: amount,
                  benchFees: 0n,
                  kept: amount,
                })
      );
      return how === "line" ? eventLine(bytes) : attackersSelfCall(bytes);
    });

/** Look-alikes of Bench's four events, the restart's among them: among DAMM v2's instructions. */
const lookAlikeArb = lookAlikeOf([
  "pulled",
  "reseeded",
  "fees_claimed",
  "fees_collected",
]);
/** Look-alikes of the three events of DLMM Pro's instructions. */
const dlmmLookAlikeArb = lookAlikeOf([
  "pulled",
  "fees_claimed",
  "fees_collected",
]);

/** Lines an attacker's program writes that look like the runtime's own. */
const fakeRuntimeLineArb = fc.constantFrom(
  `Program log: Program ${BENCH_PROGRAM_ADDRESS} invoke [2]`,
  `Program log: Program ${BENCH_PROGRAM_ADDRESS} success`,
  "Program log: Log truncated"
);

/** DLMM Pro's instructions as one call of the transaction's own: one alone, or a claim or a collection an attacker's program calls among look-alikes. */
const dlmmPartArb = (
  names: DlmmNames,
  lookAlikes: fc.Arbitrary<string | Call> = lookAlikeArb
): fc.Arbitrary<{ call: Call; runs: DlmmRun[] }> =>
  fc.oneof(
    {
      weight: 3,
      arbitrary: dlmmRunArb(names).map((run) => ({
        call: run.call,
        runs: [run],
      })),
    },
    {
      weight: 2,
      arbitrary: fc
        .tuple(
          dlmmRunArb(names, ["fees_claimed", "fees_collected"]),
          fc.array(fc.oneof(lookAlikes, fakeRuntimeLineArb), {
            maxLength: 3,
          }),
          fc.array(fc.oneof(lookAlikes, fakeRuntimeLineArb), {
            maxLength: 3,
          })
        )
        .map(([run, before, after]) => ({
          call: attacker([...before, run.call, ...after]),
          runs: [run],
        })),
    }
  );

/** What an attacker's program writes and calls on its own: look-alikes of DLMM Pro's events, the runtime's lines, its own payments. */
const attackersOwnArb = (names: DlmmNames): fc.Arbitrary<string | Call> =>
  fc.oneof(
    { weight: 3, arbitrary: dlmmLookAlikeArb },
    { weight: 1, arbitrary: fakeRuntimeLineArb },
    {
      weight: 2,
      // To `bench_fees`, and between its own token accounts.
      arbitrary: fc
        .tuple(amountArb, fc.boolean())
        .map(([amount, sol]) =>
          leaf(
            sol
              ? systemTransfer(ATTACKERS_WALLET, names.benchFees, amount)
              : tokenTransfer(
                  ATTACKERS_TOKENS,
                  SOMEONES_TOKENS,
                  amount,
                  ATTACKERS_WALLET
                )
          )
        ),
    }
  );

/** Bench's payout: another of its instructions, with an event of its own that the readers pass over. */
const payout = (mint: Address): Call =>
  leaf(ranOther({ mint }).instruction, [
    "Program log: Instruction: Payout",
    dataLine(
      getPaidOutEventEncoder().encode({
        mint,
        depositor: OWNER_OF_EVENTS,
        deposit: 5n,
        tokens: 7n,
      })
    ),
  ]);

/** A transaction as generated: its calls, and the runs of DLMM Pro's instructions behind them. */
export type DlmmTransaction = {
  calls: Call[];
  dlmm: Map<WatchInstruction, DlmmRun>;
};

/**
 * A random transaction of 1 to 4 calls of its own: DLMM Pro's instructions
 * (alone, or called by an attacker's program among look-alikes), an
 * attacker's program on its own, Bench's payout, another program's payment
 * to `bench_fees`.
 */
export const dlmmTransactionArb = (
  names: DlmmNames
): fc.Arbitrary<DlmmTransaction> =>
  fc
    .array(
      fc.oneof(
        { weight: 5, arbitrary: dlmmPartArb(names, dlmmLookAlikeArb) },
        {
          weight: 3,
          arbitrary: fc
            .array(attackersOwnArb(names), { maxLength: 6 })
            .map((body) => ({ call: attacker(body), runs: [] })),
        },
        {
          weight: 1,
          arbitrary: fc
            .constantFrom(MINT, OTHER_MINT)
            .map((mint) => ({ call: payout(mint), runs: [] })),
        },
        {
          weight: 1,
          arbitrary: amountArb.map((amount) => ({
            call: leaf({
              ...systemTransfer(SYSTEM, names.benchFees, amount),
              programAddress: OTHER_PROGRAM,
            }),
            runs: [],
          })),
        }
      ),
      { minLength: 1, maxLength: 4 }
    )
    .map((parts) => {
      const dlmm = new Map<WatchInstruction, DlmmRun>();
      for (const part of parts)
        for (const run of part.runs) dlmm.set(run.instruction, run);
      return { calls: parts.map((part) => part.call), dlmm };
    });

/**
 * What a node gives for the transaction, whole, and the runs of `mint` in
 * the order they ran, each with its place among the instructions; and how
 * many calls of Bench's program to itself the logs show, of any token.
 */
export function landedDlmm(transaction: DlmmTransaction, mint = MINT) {
  const instructions = instructionsOf(transaction.calls);
  const { logMessages } = logsOf(transaction.calls);
  const ran = instructions.flatMap((instruction, at): MixedRun[] => {
    const run = transaction.dlmm.get(instruction);
    return run && run.event.mint === mint
      ? [
          {
            source: "self-call",
            kind: run.kind,
            event: run.event,
            at,
            spoiled: run.spoiled,
          },
        ]
      : [];
  });
  const selfCalls = [...transaction.dlmm.values()].filter(
    (run) => run.spoiled !== "left out"
  ).length;
  return { instructions, logMessages, ran, selfCalls };
}

/**
 * A random transaction of DAMM v2's (test-bench-runtime.ts) with up to three
 * parts of DLMM Pro's put between its own calls; none now and then, as the
 * DAMM v2 transactions alone.
 */
export const mixedTransactionArb = (
  names: DlmmNames
): fc.Arbitrary<MixedTransaction> =>
  fc
    .tuple(
      benchTransactionArb,
      fc.array(fc.tuple(dlmmPartArb(names), fc.nat()), { maxLength: 3 })
    )
    .map(([base, parts]) => {
      const calls = [...base.calls];
      const dlmm = new Map<WatchInstruction, DlmmRun>();
      for (const [part, place] of parts) {
        calls.splice(place % (calls.length + 1), 0, part.call);
        for (const run of part.runs) dlmm.set(run.instruction, run);
      }
      return { calls, damm: base.runs, dlmm };
    });

/** One of the seven as it ran for a token: where its event is, its event, its place among the instructions. */
export type MixedRun = {
  source: "log" | "self-call";
  kind: ParsedBenchEvent["kind"];
  event: ParsedBenchEvent;
  at: number;
  /** DLMM Pro's: how its call to itself was spoiled. */
  spoiled: Spoiling;
};

/**
 * What a node gives for the transaction, whole, and the runs of `mint` of
 * both AMMs in the order they ran, each with its place among the
 * instructions.
 */
export function landedMixed(transaction: MixedTransaction, mint = MINT) {
  const instructions = instructionsOf(transaction.calls);
  const { logMessages } = logsOf(transaction.calls);
  const ran = instructions.flatMap((instruction, at): MixedRun[] => {
    const damm = transaction.damm.get(instruction);
    if (damm)
      return damm.mint === mint
        ? [
            {
              source: "log",
              kind: damm.kind,
              event: damm.event,
              at,
              spoiled: "none",
            },
          ]
        : [];
    const dlmm = transaction.dlmm.get(instruction);
    if (dlmm)
      return dlmm.event.mint === mint
        ? [
            {
              source: "self-call",
              kind: dlmm.kind,
              event: dlmm.event,
              at,
              spoiled: dlmm.spoiled,
            },
          ]
        : [];
    return [];
  });
  /** How many calls of Bench's program to itself the logs show, of any token. */
  const selfCalls = [...transaction.dlmm.values()].filter(
    (run) => run.spoiled !== "left out"
  ).length;
  return { instructions, logMessages, ran, selfCalls };
}
