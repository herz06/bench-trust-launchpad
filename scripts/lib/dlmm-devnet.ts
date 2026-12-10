/**
 * What the devnet scripts share for a Bench token on Meteora DLMM Pro
 * (scripts/close-and-launch-devnet.ts, pull-devnet.ts, trade-devnet.ts):
 * the named checks their read-backs are made of, the events Bench's
 * program wrote for its DLMM Pro instructions, and what a refused trade's
 * slippage looks like.
 *
 * The read-backs themselves are dlmm-devnet-launch.ts (the launch) and
 * dlmm-devnet-pull.ts (trades, claims, collections, the pull, a stranger's
 * position). Every one of them is a pure function: accounts and
 * transactions in, named checks out. The scripts read the chain and print
 * the checks; the tests (dlmm-devnet*.test.ts) hold the functions to bytes
 * the real programs wrote (anchor/programs/bench/tests/fixtures/
 * dlmm.vectors.json, app/lib/server/test-fixtures/program-actions/
 * dlmm-e2e.json).
 *
 * **Events come from the program's calls to itself, never from the log.**
 * Bench's DLMM Pro instructions write their events with `emit_cpi!`, a call
 * of the program to itself that the node lists among the transaction's
 * instructions (app/lib/chain/self-calls.ts). A node keeps only 10,000
 * bytes of a transaction's log, and devnet cut a pull's log at that on
 * 2026-11-20 (docs/dlmm-pro.md, section 2, item 7): a pull's event read
 * from the log can be gone, one read from the calls can't.
 *
 * Pure: no chain access, no server-only code, no Meteora SDK.
 */
import type {
  Address,
  FixedSizeDecoder,
  ReadonlyUint8Array,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
  DLMM_COLLECT_FEES_DISCRIMINATOR,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  DLMM_POOL_CREATED_EVENT_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  FEES_CLAIMED_EVENT_DISCRIMINATOR,
  FEES_COLLECTED_EVENT_DISCRIMINATOR,
  getDlmmPoolCreatedEventDecoder,
  getFeesClaimedEventDecoder,
  getFeesCollectedEventDecoder,
  getLaunchedEventDecoder,
  getPulledEventDecoder,
  LAUNCHED_EVENT_DISCRIMINATOR,
  PULLED_EVENT_DISCRIMINATOR,
  type DlmmPoolCreatedEvent,
  type FeesClaimedEvent,
  type FeesCollectedEvent,
  type LaunchedEvent,
  type PulledEvent,
} from "../../app/generated/bench";
import { selfCallEventAt } from "../../app/lib/chain/self-calls";
import { launchStepAccount } from "../../app/lib/dlmm/launch-steps";
import type {
  WatchInstruction,
  WatchTransaction,
} from "../../app/lib/chain/transactions";
import { DLMM_EXCEEDED_SLIPPAGE } from "../../app/lib/dlmm/program";

// ---------------------------------------------------------------- named checks

/** One check of a read-back: its name as the script prints it, whether it held, and what was found. */
export type Check = { name: string; ok: boolean; detail: string };

export const check = (name: string, ok: boolean, detail = ""): Check => ({
  name,
  ok,
  detail,
});

/** The names of the checks that didn't hold, in order. */
export const failedNames = (checks: readonly Check[]): string[] =>
  checks.filter(({ ok }) => !ok).map(({ name }) => name);

const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Lamports as SOL, to the lamport, for a check's detail. */
export function formatSol(lamports: bigint): string {
  const sign = lamports < 0n ? "-" : "";
  const value = lamports < 0n ? -lamports : lamports;
  const fraction = (value % LAMPORTS_PER_SOL)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${sign}${value / LAMPORTS_PER_SOL}${fraction ? `.${fraction}` : ""}`;
}

/** A token account's amount: the u64 at bytes 64..72, the same in SPL Token and Token-2022; null for anything shorter. */
export function tokenAmountOf(
  data: Uint8Array | null | undefined
): bigint | null {
  if (!data || data.length < 72) return null;
  return new DataView(
    data.buffer,
    data.byteOffset,
    data.byteLength
  ).getBigUint64(64, true);
}

// ---------------------------------------------------------------- the events

/** The event each of Bench's five DLMM Pro instructions writes. */
type DlmmEventOf = {
  "create-pool": DlmmPoolCreatedEvent;
  launch: LaunchedEvent;
  pull: PulledEvent;
  claim: FeesClaimedEvent;
  collect: FeesCollectedEvent;
};

/** Bench's DLMM Pro instructions, as the scripts name them. */
export type DlmmInstructionKind = keyof DlmmEventOf;

/**
 * Each instruction: its discriminator, the place of the token's mint among
 * its accounts (the generated client's order: app/generated/bench/
 * instructions/dlmm*.ts; program-actions.ts has the last three too), whether
 * it is a launch step, which a token launched before an upgrade has from an
 * earlier build with its accounts in another order (app/lib/dlmm/
 * launch-steps.ts), and the event it writes.
 */
const INSTRUCTIONS: {
  [K in DlmmInstructionKind]: {
    discriminator: ReadonlyUint8Array;
    mintAt: number;
    launchStep?: true;
    event: ReadonlyUint8Array;
    decoder: FixedSizeDecoder<DlmmEventOf[K]>;
  };
} = {
  "create-pool": {
    discriminator: DLMM_CREATE_POOL_DISCRIMINATOR,
    mintAt: 5,
    launchStep: true,
    event: DLMM_POOL_CREATED_EVENT_DISCRIMINATOR,
    decoder: getDlmmPoolCreatedEventDecoder(),
  },
  launch: {
    discriminator: DLMM_LAUNCH_DISCRIMINATOR,
    mintAt: 4,
    launchStep: true,
    event: LAUNCHED_EVENT_DISCRIMINATOR,
    decoder: getLaunchedEventDecoder(),
  },
  pull: {
    discriminator: DLMM_WITHDRAW_ALL_DISCRIMINATOR,
    mintAt: 7,
    event: PULLED_EVENT_DISCRIMINATOR,
    decoder: getPulledEventDecoder(),
  },
  claim: {
    discriminator: DLMM_CLAIM_FEES_DISCRIMINATOR,
    mintAt: 5,
    event: FEES_CLAIMED_EVENT_DISCRIMINATOR,
    decoder: getFeesClaimedEventDecoder(),
  },
  collect: {
    discriminator: DLMM_COLLECT_FEES_DISCRIMINATOR,
    mintAt: 4,
    event: FEES_COLLECTED_EVENT_DISCRIMINATOR,
    decoder: getFeesCollectedEventDecoder(),
  },
};

const KINDS = Object.keys(INSTRUCTIONS) as DlmmInstructionKind[];

const startsWith = (data: Uint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, at) => data[at] === byte);

/** Which of Bench's DLMM Pro instructions `data` is; null for any other. */
export function dlmmInstructionKindOf(
  data: Uint8Array
): DlmmInstructionKind | null {
  return (
    KINDS.find((kind) => startsWith(data, INSTRUCTIONS[kind].discriminator)) ??
    null
  );
}

/** An event of `kind` from its bytes, its discriminator first; null for anything else, or the same event in another shape. */
function decodeEvent<K extends DlmmInstructionKind>(
  kind: K,
  bytes: Uint8Array
): DlmmEventOf[K] | null {
  const { event, decoder } = INSTRUCTIONS[kind];
  if (bytes.length !== decoder.fixedSize || !startsWith(bytes, event))
    return null;
  return decoder.decode(bytes);
}

/**
 * One of Bench's DLMM Pro instructions that ran for the token, with its
 * place among the transaction's instructions and the event it wrote: null
 * where the program's next call to itself isn't there, or isn't an event of
 * the instruction's kind for this token.
 */
export type DlmmRun = {
  [K in DlmmInstructionKind]: {
    kind: K;
    at: number;
    event: DlmmEventOf[K] | null;
  };
}[DlmmInstructionKind];

/**
 * Bench's DLMM Pro instructions that ran for `mint` in a landed
 * transaction, in the order they ran, each with the event it wrote as the
 * program's call to itself (app/lib/chain/self-calls.ts: the first
 * instruction of the program after the one that wrote it, naming only the
 * program's event authority). The log is never read. Null where the node
 * gave no instructions: then nothing can be said.
 */
export function dlmmRunsOf(
  instructions: readonly WatchInstruction[] | null,
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): DlmmRun[] | null {
  if (!instructions) return null;
  const runs: DlmmRun[] = [];
  instructions.forEach((instruction, at) => {
    if (instruction.programAddress !== programAddress) return;
    const kind = dlmmInstructionKindOf(instruction.data);
    if (!kind) return;
    const { mintAt, launchStep } = INSTRUCTIONS[kind];
    const named = launchStep
      ? launchStepAccount(
          instruction.accounts,
          mintAt,
          kind === "create-pool" ? "create-pool" : "launch"
        )
      : instruction.accounts[mintAt];
    if (named !== mint) return;
    const bytes = selfCallEventAt(instructions, at, programAddress);
    const event = bytes ? decodeEvent(kind, bytes) : null;
    runs.push({
      kind,
      at,
      event: event && event.mint === mint ? event : null,
    } as DlmmRun);
  });
  return runs;
}

/**
 * The event of the one instruction of `kind` among `runs`; null where there
 * is none, more than one, or it came without its event.
 */
export function dlmmEventOf<K extends DlmmInstructionKind>(
  runs: readonly DlmmRun[] | null,
  kind: K
): DlmmEventOf[K] | null {
  const found = (runs ?? []).filter((run) => run.kind === kind);
  return found.length === 1 ? (found[0].event as DlmmEventOf[K] | null) : null;
}

/**
 * The event of the one DLMM Pro instruction of `kind` that ran for `mint`
 * in a landed transaction, from the program's call to itself
 * (`dlmmRunsOf`). The transaction's log is there, and not read: a node
 * keeps 10,000 bytes of it, and devnet cut a pull's there. Null where the
 * node gave no instructions, or the instruction came without its event.
 */
export function dlmmEventInTransaction<K extends DlmmInstructionKind>(
  transaction: Pick<WatchTransaction, "instructions" | "logMessages"> | null,
  mint: Address,
  kind: K,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): DlmmEventOf[K] | null {
  return dlmmEventOf(
    dlmmRunsOf(transaction?.instructions ?? null, mint, programAddress),
    kind
  );
}

// ---------------------------------------------------------------- a trade's slippage

/**
 * The program error a trade meets when the pool would give one base unit
 * less than its minimum: DLMM Pro's own ExceededSlippage, which
 * trade-devnet.ts expects (app/lib/trade/errors.ts).
 */
export function slippageErrorOn(): { code: number; name: string } {
  return {
    code: DLMM_EXCEEDED_SLIPPAGE,
    name: "DLMM Pro's ExceededSlippage",
  };
}
