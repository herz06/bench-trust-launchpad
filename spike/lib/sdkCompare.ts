/**
 * Whether the DLMM Pro calls inside a landed transaction are exactly what
 * Meteora's SDK (`@meteora-ag/dlmm-pro-sdk`) builds: the same program, the
 * same accounts in the same order, the same data, call by call. For a
 * program that makes the calls itself (stack height 2: its direct calls),
 * and for a wallet's transaction that sends the SDK's instructions as they
 * are (stack height 1). Generic: nothing here knows the calling program.
 *
 * Signer and writable flags aren't compared: a landed transaction doesn't
 * record them for inner instructions. DLMM Pro's events are skipped: each
 * call emits them by calling DLMM Pro again one level deeper, with the
 * event authority as only account and Anchor's event tag in front.
 */
import { DLMM_PRO_PROGRAM_ID, DlmmProIDL } from "@meteora-ag/dlmm-pro-sdk";
import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import { LandedTransaction, landedView } from "./measure";

/** Anchor's tag in front of an event that a program emits by calling itself. */
const EVENT_IX_TAG = Buffer.from("e445a52e51cb9a1d", "hex");

export interface CallCheck {
  /** The call's position among those compared, from 0. */
  index: number;
  /** DLMM Pro's name for the instruction (the SDK's IDL), or its first 8 bytes in hex. */
  name: string;
  status: "match" | "differs" | "missing" | "unexpected";
  /** What differs, readably; null for a match. */
  diff: string | null;
}

export interface SdkComparison {
  stackHeight: number;
  /** The program's calls found at that height, its events left out. */
  found: number;
  /** The program's instructions in the expected list. */
  expected: number;
  matched: number;
  /** Every call matches, none is missing or extra, and there was at least one. */
  ok: boolean;
  /** Instructions of other programs in the expected list, left out (unless `strict`). */
  otherProgramsLeftOut: number;
  /** The program's events skipped at that height. */
  eventsSkipped: number;
  calls: CallCheck[];
  /** One line for a report. */
  summary: string;
}

interface IdlAccountItem {
  name: string;
  /** A group of accounts (an Anchor composite). */
  accounts?: IdlAccountItem[];
}

const flattenAccounts = (items: IdlAccountItem[]): string[] =>
  items.flatMap((a) => (a.accounts ? flattenAccounts(a.accounts) : [a.name]));

let dlmmInstructions: Map<string, { name: string; accounts: string[] }> | null =
  null;

/** An instruction's name and its accounts' names, from DLMM Pro's IDL; its first bytes otherwise. */
function describe(
  programId: PublicKey,
  data: Buffer
): { name: string; accounts: string[] } {
  const tag = data.subarray(0, 8).toString("hex");
  if (programId.equals(DLMM_PRO_PROGRAM_ID)) {
    dlmmInstructions ??= new Map(
      (
        DlmmProIDL.instructions as unknown as {
          name: string;
          discriminator: number[];
          accounts: IdlAccountItem[];
        }[]
      ).map((ix) => [
        Buffer.from(ix.discriminator).toString("hex"),
        { name: ix.name, accounts: flattenAccounts(ix.accounts) },
      ])
    );
    const known = dlmmInstructions.get(tag);
    if (known) return known;
  }
  return { name: tag || "(no data)", accounts: [] };
}

interface Call {
  programId: PublicKey;
  accounts: PublicKey[];
  data: Buffer;
}

/** The first differences between an expected instruction and a call, or null if they are the same. */
function difference(
  expected: TransactionInstruction,
  actual: Call,
  accountNames: string[]
): string | null {
  const parts: string[] = [];
  if (!expected.programId.equals(actual.programId)) {
    parts.push(
      `program: expected ${expected.programId.toBase58()}, got ${actual.programId.toBase58()}`
    );
  }
  const label = (i: number) => {
    const name =
      accountNames[i] ??
      (accountNames.length > 0
        ? `remaining account ${i - accountNames.length}`
        : null);
    return name ? `account ${i} (${name})` : `account ${i}`;
  };
  const want = expected.keys.map((k) => k.pubkey);
  const got = actual.accounts;
  const common = Math.min(want.length, got.length);
  const account = [...Array(common).keys()].find(
    (i) => !want[i].equals(got[i])
  );
  if (account !== undefined) {
    parts.push(
      `${label(account)}: expected ${want[account].toBase58()}, got ${got[account].toBase58()}`
    );
  }
  if (want.length !== got.length) {
    const first =
      want.length > got.length
        ? `${label(common)} missing: expected ${want[common].toBase58()}`
        : `${label(common)} extra: ${got[common].toBase58()}`;
    parts.push(
      `${got.length} accounts, expected ${want.length}${account === undefined ? `; ${first}` : ""}`
    );
  }
  const a = expected.data;
  const b = actual.data;
  const byte = [...Array(Math.min(a.length, b.length)).keys()].find(
    (i) => a[i] !== b[i]
  );
  const hex = (n: number) => `0x${n.toString(16).padStart(2, "0")}`;
  if (byte !== undefined) {
    parts.push(
      `data byte ${byte} of ${a.length}: expected ${hex(a[byte])}, got ${hex(b[byte])}`
    );
  }
  if (a.length !== b.length) {
    parts.push(`${b.length} bytes of data, expected ${a.length}`);
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

/**
 * Compares the program's calls at one stack height of a landed transaction
 * (in the order they ran) with the SDK's instructions (in order), one by
 * one: program, accounts in order, data. Height 1 picks the top-level
 * instructions; 2 the calls a top-level program makes; and so on.
 *
 * By default the expected list is cut to the program's own instructions,
 * as the SDK puts token-account and SOL-wrapping instructions around them;
 * `strict` compares it as given, so another program's instruction shows as
 * a difference. `programId` checks a program other than DLMM Pro.
 */
export function compareWithSdk(
  landed: LandedTransaction,
  expected: TransactionInstruction[],
  stackHeight: number,
  options: { programId?: PublicKey; strict?: boolean } = {}
): SdkComparison {
  const programId = options.programId ?? DLMM_PRO_PROGRAM_ID;
  const programName = programId.equals(DLMM_PRO_PROGRAM_ID)
    ? "DLMM Pro"
    : programId.toBase58();
  const [eventAuthority] = PublicKey.findProgramAddressSync(
    [Buffer.from("__event_authority")],
    programId
  );
  const view = landedView(landed);
  if (stackHeight > 1 && view.inner.some((ix) => ix.stackHeight === null)) {
    throw new Error(
      `The RPC didn't report stack heights: calls at height ${stackHeight} can't be told apart`
    );
  }
  const atHeight =
    stackHeight === 1
      ? view.topLevel
      : view.inner.filter((ix) => ix.stackHeight === stackHeight);
  const ofProgram = atHeight.filter((ix) =>
    view.keys[ix.programIdIndex].equals(programId)
  );
  const isEvent = (ix: (typeof ofProgram)[number]) =>
    ix.accounts.length === 1 &&
    view.keys[ix.accounts[0]].equals(eventAuthority) &&
    ix.data.subarray(0, 8).equals(EVENT_IX_TAG);
  const actual: Call[] = ofProgram
    .filter((ix) => !isEvent(ix))
    .map((ix) => ({
      programId: view.keys[ix.programIdIndex],
      accounts: ix.accounts.map((i) => view.keys[i]),
      data: ix.data,
    }));
  const wanted = options.strict
    ? expected
    : expected.filter((ix) => ix.programId.equals(programId));

  const calls: CallCheck[] = [];
  for (let i = 0; i < Math.max(wanted.length, actual.length); i++) {
    const want = wanted[i];
    const got = actual[i];
    if (want && got) {
      const { name, accounts } = describe(want.programId, want.data);
      const diff = difference(want, got, accounts);
      calls.push({ index: i, name, status: diff ? "differs" : "match", diff });
    } else if (want) {
      calls.push({
        index: i,
        name: describe(want.programId, want.data).name,
        status: "missing",
        diff: `no ${programName} call at stack height ${stackHeight} for the SDK's instruction`,
      });
    } else {
      calls.push({
        index: i,
        name: describe(got.programId, got.data).name,
        status: "unexpected",
        diff: "a call the SDK's list doesn't have",
      });
    }
  }
  const matched = calls.filter((c) => c.status === "match").length;
  const ok = calls.length > 0 && matched === calls.length;
  const firstOff = calls.find((c) => c.status !== "match");
  const eventsSkipped = ofProgram.length - actual.length;
  const otherProgramsLeftOut = expected.length - wanted.length;
  const notes = [
    `${eventsSkipped} event${eventsSkipped === 1 ? "" : "s"} skipped`,
    ...(otherProgramsLeftOut > 0
      ? [`${otherProgramsLeftOut} instructions of other programs left out`]
      : []),
  ].join(", ");
  const summary = firstOff
    ? `${matched} of ${wanted.length} expected ${programName} calls at stack height ${stackHeight} match (${actual.length} found; ${notes}); #${firstOff.index} ${firstOff.name} ${firstOff.status}: ${firstOff.diff}`
    : calls.length === 0
      ? `no ${programName} calls at stack height ${stackHeight}, and none expected (${notes})`
      : `all ${matched} ${programName} calls at stack height ${stackHeight} match the SDK's instructions (${notes})`;
  return {
    stackHeight,
    found: actual.length,
    expected: wanted.length,
    matched,
    ok,
    otherProgramsLeftOut,
    eventsSkipped,
    calls,
    summary,
  };
}
