import type { Address, ReadonlyUint8Array } from "@solana/kit";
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
  ACCOUNTS,
  address,
  OWNER,
  ranClaim,
  ranCollect,
  ranOther,
  ranPull,
  ranReseed,
  systemTransfer,
  tokenTransfer,
} from "./test-bench-actions";
import type { ParsedBenchEvent, WatchInstruction } from "./token-events-types";

/**
 * Random landed transactions of Bench's program, for the property tests of
 * its event readers (program-logs.ts, program-actions.ts): Bench's four
 * instructions with their events and what they called, Bench's other
 * instructions, and an attacker's program that calls Bench's `claim_fees`,
 * `collect_fees` and `reseed` (which run under another program, docs:
 * step 8) and writes look-alikes of Bench's events and of the runtime's
 * lines, and pays `bench_fees` from its own wallet. Only what can land on
 * the chain: nothing but Bench's program moves the token's SOL vault, and
 * nothing pays into the wrapped-SOL account outside a collection (it exists
 * only inside the instruction).
 *
 * The instructions are the generated client's (test-bench-actions.ts), so
 * every account sits where the program has it. The events carry random
 * amounts, and the model keeps what each instruction emitted.
 *
 * Test-only: no module of the app imports this.
 */

export const MINT = address(1);
export const OTHER_MINT = address(2);
export const ATTACKER = address(77);
const ATTACKERS_WALLET = address(78);
const ATTACKERS_TOKENS = address(79);
const SOMEONES_TOKENS = address(80);
const OTHER_PROGRAM = address(81);
const SYSTEM = "11111111111111111111111111111111" as Address;

export type Kind = ParsedBenchEvent["kind"];

/** One of Bench's four instructions as it ran: what it emitted for its token. */
export type BenchRun = { kind: Kind; mint: Address; event: ParsedBenchEvent };

/**
 * A transaction as generated: its calls, the run behind each instruction of
 * the four, and the look-alikes an attacker's program wrote, by their line,
 * each with the event it would be read as in Bench's own frame.
 */
export type BenchTransaction = {
  calls: Call[];
  runs: Map<WatchInstruction, BenchRun>;
  lookAlikes: Map<string, ParsedBenchEvent>;
};

const amountArb = fc.oneof(
  fc.bigInt({ min: 0n, max: 1_000_000n }),
  fc.bigInt({ min: 0n, max: (1n << 64n) - 1n })
);
const leaf = (instruction: WatchInstruction, body: string[] = []): Call => ({
  instruction,
  body,
});

/** An event of the four, as it is sent and as it is read (token-events-types.ts). */
type MadeEvent = { bytes: ReadonlyUint8Array; event: ParsedBenchEvent };

/** An event of `kind` for `mint`, with random amounts: its bytes and its parsed form. */
const eventArb = (kind: Kind, mint: Address): fc.Arbitrary<MadeEvent> => {
  switch (kind) {
    case "pulled":
      return fc
        .record({
          pulls: fc.integer({ min: 1, max: 1_000 }),
          paid: amountArb,
          kept: amountArb,
          feesClaimed: amountArb,
          benchFees: amountArb,
          tokensSold: amountArb,
          restartLiquidity: amountArb,
          restartPending: fc.boolean(),
        })
        .map((e) => ({
          bytes: getPulledEventEncoder().encode({ mint, owner: OWNER, ...e }),
          event: {
            kind,
            mint,
            pulls: e.pulls,
            paid: e.paid,
            kept: e.kept,
            feesClaimed: e.feesClaimed,
            benchFees: e.benchFees,
            tokensSold: e.tokensSold,
            restartPending: e.restartPending,
          } satisfies ParsedBenchEvent,
        }));
    case "reseeded":
      return fc
        .record({
          tokensSold: amountArb,
          lamports: amountArb,
          restartLiquidity: amountArb,
        })
        .map((e) => ({
          bytes: getReseededEventEncoder().encode({ mint, ...e }),
          event: {
            kind,
            mint,
            tokensSold: e.tokensSold,
            lamports: e.lamports,
          } satisfies ParsedBenchEvent,
        }));
    case "fees_claimed":
      return fc
        .record({
          feesClaimed: amountArb,
          benchFees: amountArb,
          paid: amountArb,
        })
        .map((e) => ({
          bytes: getFeesClaimedEventEncoder().encode({
            mint,
            owner: OWNER,
            ...e,
          }),
          event: { kind, mint, ...e } satisfies ParsedBenchEvent,
        }));
    case "fees_collected":
      // A collection claims something, and Bench's half is part of it.
      return fc
        .bigInt({ min: 1n, max: (1n << 63n) - 1n })
        .chain((feesClaimed) =>
          fc.record({
            feesClaimed: fc.constant(feesClaimed),
            benchFees: fc.bigInt({ min: 1n, max: feesClaimed }),
          })
        )
        .map(({ feesClaimed, benchFees }) => {
          const kept = feesClaimed - benchFees;
          return {
            bytes: getFeesCollectedEventEncoder().encode({
              mint,
              feesClaimed,
              benchFees,
              kept,
            }),
            event: {
              kind,
              mint,
              feesClaimed,
              benchFees,
              kept,
            } satisfies ParsedBenchEvent,
          };
        });
  }
};

/** The instruction the program ran, built by the generated client. */
function instructionOf(
  kind: Kind,
  mint: Address,
  amounts?: { feesClaimed: bigint; benchFees: bigint }
) {
  switch (kind) {
    case "pulled":
      return { ran: ranPull({ mint, pulls: 1 }), name: "WithdrawAll" };
    case "reseeded":
      return { ran: ranReseed({ mint }), name: "Reseed" };
    case "fees_claimed":
      return { ran: ranClaim({ mint }), name: "ClaimFees" };
    case "fees_collected":
      return { ran: ranCollect({ mint, ...amounts }), name: "CollectFees" };
  }
}

/** What a collection called, nested as it ran: DAMM v2's claim calls the Token program and itself. */
function collectChildren(inner: readonly WatchInstruction[]): Call[] {
  const [
    createWsol,
    initializeWsol,
    claim,
    fees,
    dammEvent,
    closeWsol,
    rent,
    benchHalf,
  ] = inner;
  return [
    leaf(createWsol),
    leaf(initializeWsol, ["Program log: Instruction: InitializeAccount3"]),
    {
      instruction: claim,
      body: [
        "Program log: Instruction: ClaimPositionFee",
        leaf(fees),
        leaf(dammEvent),
      ],
    },
    leaf(closeWsol),
    leaf(rent),
    leaf(benchHalf),
  ];
}

/**
 * One of the four as it runs, of one of `kinds` (by default any): its own
 * log line, what it called, and its event, the last line of its frame.
 */
export const benchRunArb = (
  kinds: readonly Kind[] = [
    "pulled",
    "reseeded",
    "fees_claimed",
    "fees_collected",
  ]
): fc.Arbitrary<{ call: Call; run: BenchRun }> =>
  fc
    .record({
      kind: fc.constantFrom(...kinds),
      mint: fc.constantFrom(MINT, MINT, OTHER_MINT),
    })
    .chain(({ kind, mint }) =>
      eventArb(kind, mint).map(({ bytes, event }) => {
        const amounts =
          event.kind === "fees_collected"
            ? { feesClaimed: event.feesClaimed, benchFees: event.benchFees }
            : undefined;
        const { ran, name } = instructionOf(kind, mint, amounts);
        const children =
          kind === "fees_collected" ? collectChildren(ran.inner!) : [];
        return {
          call: {
            instruction: ran.instruction,
            body: [
              `Program log: Instruction: ${name}`,
              ...children,
              dataLine(bytes),
            ],
          },
          run: { kind, mint, event },
        };
      })
    );

/**
 * A look-alike of one of Bench's events for the token, with amounts of its
 * own, written as any program can; noted in `lookAlikes` with the event it
 * would be read as.
 */
const lookAlikeArb = (lookAlikes: Map<string, ParsedBenchEvent>) =>
  fc
    .constantFrom<Kind>("pulled", "reseeded", "fees_claimed", "fees_collected")
    .chain((kind) => eventArb(kind, MINT))
    .map(({ bytes, event }) => {
      const line = dataLine(bytes);
      lookAlikes.set(line, event);
      return line;
    });

/** What an attacker's program writes and calls around Bench's instructions. */
const attackerPartArb = (
  runs: Map<WatchInstruction, BenchRun>,
  lookAlikes: Map<string, ParsedBenchEvent>
): fc.Arbitrary<string | Call> =>
  fc.oneof(
    { weight: 3, arbitrary: lookAlikeArb(lookAlikes) },
    {
      weight: 1,
      arbitrary: fc.constantFrom(
        `Program log: Program ${BENCH_PROGRAM_ADDRESS} invoke [2]`,
        `Program log: Program ${BENCH_PROGRAM_ADDRESS} success`,
        "Program log: Log truncated",
        `Program return: ${ATTACKER} AAAA`
      ),
    },
    {
      weight: 2,
      // Its own payments: to `bench_fees`, and between its own token accounts.
      arbitrary: fc
        .tuple(amountArb, fc.boolean())
        .map(([amount, sol]) =>
          leaf(
            sol
              ? systemTransfer(ATTACKERS_WALLET, ACCOUNTS.benchFees, amount)
              : tokenTransfer(
                  ATTACKERS_TOKENS,
                  SOMEONES_TOKENS,
                  amount,
                  ATTACKERS_WALLET
                )
          )
        ),
    },
    {
      weight: 3,
      // Bench's instructions that can run under another program.
      arbitrary: benchRunArb([
        "reseeded",
        "fees_claimed",
        "fees_collected",
      ]).map(({ call, run }) => {
        runs.set(call.instruction, run);
        return call;
      }),
    }
  );

/** A whole transaction: 1 to 4 instructions of its own. */
export const benchTransactionArb: fc.Arbitrary<BenchTransaction> = fc
  .constant(null)
  .chain(() => {
    const runs = new Map<WatchInstruction, BenchRun>();
    const lookAlikes = new Map<string, ParsedBenchEvent>();
    const part = fc.oneof(
      {
        weight: 5,
        arbitrary: benchRunArb().map(({ call, run }) => {
          runs.set(call.instruction, run);
          return call;
        }),
      },
      {
        weight: 3,
        arbitrary: fc
          .array(attackerPartArb(runs, lookAlikes), { maxLength: 6 })
          .map((body) => ({
            instruction: {
              programAddress: ATTACKER,
              accounts: [ATTACKERS_WALLET],
              data: new Uint8Array([1]),
            },
            body,
          })),
      },
      {
        weight: 1,
        // Bench's payout: another of its instructions, with an event the reader passes over.
        arbitrary: fc.constantFrom(MINT, OTHER_MINT).map((mint) => ({
          instruction: ranOther({ mint }).instruction,
          body: [
            "Program log: Instruction: Payout",
            dataLine(
              getPaidOutEventEncoder().encode({
                mint,
                depositor: OWNER,
                deposit: 5n,
                tokens: 7n,
              })
            ),
          ],
        })),
      },
      {
        weight: 1,
        arbitrary: amountArb.map((amount) =>
          leaf({
            ...systemTransfer(SYSTEM, ACCOUNTS.benchFees, amount),
            programAddress: OTHER_PROGRAM,
          })
        ),
      }
    );
    return fc
      .array(part, { minLength: 1, maxLength: 4 })
      .map((calls) => ({ calls, runs, lookAlikes }));
  });

/**
 * What a node gives for the transaction, and the runs of the four
 * instructions in the order they ran (of `mint`, or of every token without
 * one): each with its place among the instructions (`at`) and the place of
 * its event's line in the logs (`line`, the last line of its own frame).
 */
export function landedOf(transaction: BenchTransaction, mint?: Address) {
  const instructions = instructionsOf(transaction.calls);
  const { logMessages, linesOf } = logsOf(transaction.calls);
  const ran = instructions.flatMap((instruction, at) => {
    const run = transaction.runs.get(instruction);
    if (!run || (mint !== undefined && run.mint !== mint)) return [];
    const lines = linesOf.get(instruction)!;
    return [{ ...run, at, line: lines[lines.length - 1] }];
  });
  return { instructions, logMessages, ran };
}
