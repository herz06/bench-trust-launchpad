/**
 * TESTS ONLY. Bench's three DLMM Pro instructions as they ran in a landed
 * transaction (program-actions.ts), as test-bench-actions.ts has DAMM v2's
 * four: each as the tree of what it called (app/lib/chain/test-runtime.ts),
 * so that the node's list of instructions and the logs come from the same
 * run.
 *
 * What each calls is what the real program called for the recorded token
 * "calls" (anchor/programs/bench/tests/fixtures/dlmm.vectors.json, `calls`):
 * every call into DLMM Pro, in order, with its accounts and data, each with
 * DLMM Pro's own event as its last call (DLMM Pro writes its events as calls
 * to itself too, with the same tag as Bench's). Around them the calls of the
 * program's own code: the wrapped-SOL account made and closed, the fees paid
 * into it, the SOL vault paying the fee payer back, Bench's half and the
 * owner. And last, the program's call to itself with its event, built with
 * the generated client's encoders. Every account of Bench's is the one the
 * program checks, from raw seeds (app/lib/dlmm/test-instructions.ts).
 *
 * Also: DAMM v2's instructions of test-bench-actions.ts in the same form, for
 * transactions of both AMMs, and an attacker's program that calls
 * `dlmm_collect_fees` (anyone may) and writes look-alikes around it.
 *
 * Test-only: no module of the app imports this.
 */
import {
  address,
  createNoopSigner,
  getAddressEncoder,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  getCloseAccountInstruction,
  getInitializeAccount3Instruction,
} from "@solana-program/token";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  getDlmmClaimFeesInstruction,
  getDlmmCollectFeesInstruction,
  getDlmmWithdrawAllInstruction,
  getFeesClaimedEventEncoder,
  getFeesCollectedEventEncoder,
  getPulledEventEncoder,
} from "../../generated/bench";
import { instructionsOf, logsOf, type Call } from "../chain/test-runtime";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import { expectedAccounts } from "../dlmm/test-instructions";
import {
  address as seeded,
  systemTransfer,
  tokenTransferChecked,
  type Ran,
} from "./test-bench-actions";
import type { ParsedBenchEvent, WatchInstruction } from "./token-events-types";

/** The recorded token whose calls into DLMM Pro the runs here make. */
export const CALLS_TOKEN = vectors.tokens.find(
  (token) => token.name === "calls"
)!;

/** Who paid for the recorded calls. */
const RECORDED_PAYER = address(vectors.calls[0].payer);

/**
 * Every account the three instructions name, by name, for the recorded
 * token under `program`: Bench's accounts and its event authority from raw
 * seeds (test-instructions.ts: expectedAccounts), the pool's as recorded.
 */
export type DlmmNames = Record<string, Address>;

export function dlmmNames(
  program: Address = BENCH_PROGRAM_ADDRESS
): Promise<DlmmNames> {
  return expectedAccounts(
    CALLS_TOKEN,
    { payer: RECORDED_PAYER, owner: address(CALLS_TOKEN.owner) },
    program
  );
}

/**
 * Anchor's tag in front of an event sent as a call (anchor-lang's
 * `EVENT_IX_TAG_LE`), written out here apart from the reader's own
 * (app/lib/chain/self-calls.ts): the test holds the two together.
 */
export const EVENT_TAG: readonly number[] = [
  0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d,
];

/** A rent-exempt token account's lamports, which the fee payer lends the wrapped-SOL account. */
const WSOL_RENT = 2_039_280n;

const leaf = (instruction: WatchInstruction, body: (string | Call)[] = []) => ({
  instruction,
  body,
});

/** An instruction as the node lists it: its accounts as addresses. */
const listed = (built: {
  programAddress: Address;
  accounts?: readonly { address: Address }[];
  data?: ReadonlyUint8Array;
}): WatchInstruction => ({
  programAddress: built.programAddress,
  accounts: (built.accounts ?? []).map((account) => account.address),
  data: Uint8Array.from(built.data ?? []),
});

const hex = (text: string) => Uint8Array.from(Buffer.from(text, "hex"));

/**
 * The program's call to itself with `event` (its bytes, the discriminator
 * first), as `emit_cpi!` makes it: one account, the event authority. Other
 * `accounts` make a look-alike.
 */
export function selfCall(
  names: DlmmNames,
  event: ReadonlyUint8Array,
  accounts: readonly Address[] = [names.eventAuthority]
): WatchInstruction {
  return {
    programAddress: names.program,
    accounts,
    data: Uint8Array.from([...EVENT_TAG, ...event]),
  };
}

/** DLMM Pro's own event, written as its call to itself: the same tag, its own authority, an event of its own. */
const dlmmProEvent = (): WatchInstruction => ({
  programAddress: DLMM_PRO_PROGRAM_ADDRESS,
  accounts: [DLMM_EVENT_AUTHORITY_ADDRESS],
  data: Uint8Array.from([
    ...EVENT_TAG,
    ...[0xd1, 0x13, 0x0c, 0x5e, 0x22, 0x7a, 0x41, 0x90],
    ...new Uint8Array(40),
  ]),
});

/** `CreateAccount` of the System Program: the tag 0, the lamports, the size, the owner. */
function createAccount(
  payer: Address,
  account: Address,
  owner: Address
): WatchInstruction {
  const u64 = getU64Encoder();
  return {
    programAddress: "11111111111111111111111111111111" as Address,
    accounts: [payer, account],
    data: Uint8Array.from(
      getStructEncoder([
        ["tag", getU32Encoder()],
        ["lamports", u64],
        ["space", u64],
        ["owner", getAddressEncoder()],
      ]).encode({ tag: 0, lamports: WSOL_RENT, space: 165n, owner })
    ),
  };
}

/**
 * What one of the token's recorded instructions called on DLMM Pro, in
 * order, each with DLMM Pro's own event last; the second, `claim_fee` in all
 * three, pays `fees` into the wrapped-SOL account first.
 */
function recordedCalls(
  instruction: string,
  names: DlmmNames,
  fees: bigint
): Call[] {
  const found = vectors.calls.find(
    (entry) => entry.token === "calls" && entry.instruction === instruction
  );
  if (!found) throw new Error(`no recorded ${instruction} of "calls"`);
  return found.calls.map((call, at) => ({
    instruction: {
      programAddress: DLMM_PRO_PROGRAM_ADDRESS,
      accounts: call.accounts.map((account) => address(account.address)),
      data: hex(call.data),
    },
    body: [
      ...(at === 1
        ? [
            leaf(
              tokenTransferChecked(
                names.reserveY,
                names.pullWsol,
                fees,
                names.poolAuthority
              )
            ),
          ]
        : []),
      leaf(dlmmProEvent()),
    ],
  }));
}

/**
 * What the program's own code calls around DLMM Pro's: the wrapped-SOL
 * account made, then DLMM Pro's calls, then the account closed into the SOL
 * vault, the fee payer's rent back, and the payments that follow.
 */
function feeCalls(
  names: DlmmNames,
  instruction: string,
  fees: bigint,
  payments: readonly (readonly [Address, bigint])[]
): Call[] {
  return [
    leaf(createAccount(names.payer, names.pullWsol, names.tokenProgram)),
    leaf(
      listed(
        getInitializeAccount3Instruction({
          account: names.pullWsol,
          mint: names.wsolMint,
          owner: names.tokenState,
        })
      ),
      ["Program log: Instruction: InitializeAccount3"]
    ),
    ...recordedCalls(instruction, names, fees),
    leaf(
      listed(
        getCloseAccountInstruction({
          account: names.pullWsol,
          destination: names.saleVault,
          owner: names.tokenState,
        })
      ),
      ["Program log: Instruction: CloseAccount"]
    ),
    leaf(systemTransfer(names.saleVault, names.payer, WSOL_RENT)),
    ...payments
      .filter(([, lamports]) => lamports > 0n)
      .map(([to, lamports]) =>
        leaf(systemTransfer(names.saleVault, to, lamports))
      ),
  ];
}

export type DlmmKind = "pulled" | "fees_claimed" | "fees_collected";

/** One of the three as it ran. */
export type DlmmRan = {
  kind: DlmmKind;
  /** The instruction of Bench's that ran, as the node lists it. */
  instruction: WatchInstruction;
  /** The event the program wrote for it, as the reader gives it. */
  event: ParsedBenchEvent;
  /** The event's bytes, its discriminator first. */
  eventBytes: Uint8Array;
  /** Its call to itself; null where a test left it out. */
  selfCall: WatchInstruction | null;
  /** The instruction with everything it called, in order, its call to itself last. */
  call: Call;
};

export type DlmmRunOptions = {
  /** The token it names; default the recorded token's. */
  mint?: Address;
  /**
   * What stands where its call to itself is: another instruction, or null
   * for nothing. Default: the call with its own event.
   */
  selfCall?: WatchInstruction | null;
};

function ran(
  names: DlmmNames,
  kind: DlmmKind,
  name: string,
  instruction: WatchInstruction,
  calls: Call[],
  made: { bytes: Uint8Array; event: ParsedBenchEvent },
  options: DlmmRunOptions
): DlmmRan {
  const own =
    options.selfCall === undefined
      ? selfCall(names, made.bytes)
      : options.selfCall;
  return {
    kind,
    instruction,
    event: made.event,
    eventBytes: made.bytes,
    selfCall: own,
    call: {
      instruction,
      body: [
        `Program log: Instruction: ${name}`,
        ...calls,
        ...(own ? [leaf(own)] : []),
      ],
    },
  };
}

const signer = (at: Address) => createNoopSigner(at);

/** The accounts `dlmm_claim_fees` and `dlmm_collect_fees` both name, the payer's and the owner's aside. */
const feeAccounts = (names: DlmmNames) => ({
  tokenState: names.tokenState,
  launchRecord: names.launchRecord,
  dlmmPool: names.dlmmPool,
  wsolMint: names.wsolMint,
  tokenVault: names.tokenVault,
  saleVault: names.saleVault,
  pullWsol: names.pullWsol,
  benchFees: names.benchFees,
  pool: names.pool,
  reserveX: names.reserveX,
  reserveY: names.reserveY,
  position: names.position,
  positionNftAccount: names.positionNftAccount,
  tickArrayLower: names.tickArrayLower,
  tickArrayUpper: names.tickArrayUpper,
  poolAuthority: names.poolAuthority,
  dlmmEventAuthority: names.dlmmEventAuthority,
  dlmmProgram: names.dlmmProgram,
  memoProgram: names.memoProgram,
  tokenProgram: names.tokenProgram,
  systemProgram: names.systemProgram,
  eventAuthority: names.eventAuthority,
  program: names.program,
});

/** `dlmm_withdraw_all`: the owner's pull, with its `Pulled` event. */
export function ranDlmmPull(
  names: DlmmNames,
  options: DlmmRunOptions & {
    pulls?: number;
    paid?: bigint;
    kept?: bigint;
    feesClaimed?: bigint;
    benchFees?: bigint;
    tokensSold?: bigint;
  } = {}
): DlmmRan {
  const mint = options.mint ?? names.mint;
  const e = {
    pulls: options.pulls ?? 1,
    paid: options.paid ?? 984_996_249n,
    kept: options.kept ?? 0n,
    feesClaimed: options.feesClaimed ?? 13_499_999n,
    benchFees: options.benchFees ?? 6_749_999n,
    tokensSold: options.tokensSold ?? 2_100n,
  };
  const bytes = Uint8Array.from(
    getPulledEventEncoder().encode({
      mint,
      owner: names.owner,
      ...e,
      restartLiquidity: 0n,
      restartPending: false,
    })
  );
  const instruction = listed(
    getDlmmWithdrawAllInstruction(
      {
        ...feeAccounts(names),
        payer: signer(names.payer),
        owner: signer(names.owner),
        global: names.global,
        pullKeys: names.pullKeys,
        mint,
        oracle: names.oracle,
        bitmapExtension: names.bitmapExtension,
        orderNftMint: names.orderNftMint,
        orderNftAccount: names.orderNftAccount,
        limitOrder: names.limitOrder,
        token2022Program: names.token2022Program,
        associatedTokenProgram: names.associatedTokenProgram,
        instructions: names.instructions,
        approval: { expiresAt: 0n, clientData: { __kind: "Standard" } },
      },
      { programAddress: names.program }
    )
  );
  return ran(
    names,
    "pulled",
    "DlmmWithdrawAll",
    instruction,
    feeCalls(names, "dlmm_withdraw_all", e.feesClaimed, [
      [names.benchFees, e.benchFees],
      [names.owner, e.paid],
    ]),
    {
      bytes,
      event: {
        kind: "pulled",
        mint,
        pulls: e.pulls,
        paid: e.paid,
        kept: e.kept,
        feesClaimed: e.feesClaimed,
        benchFees: e.benchFees,
        tokensSold: e.tokensSold,
        restartPending: false,
      },
    },
    options
  );
}

/** `dlmm_claim_fees`: the owner's fee claim, with its `FeesClaimed` event. */
export function ranDlmmClaim(
  names: DlmmNames,
  options: DlmmRunOptions & {
    feesClaimed?: bigint;
    benchFees?: bigint;
    paid?: bigint;
  } = {}
): DlmmRan {
  const mint = options.mint ?? names.mint;
  const e = {
    feesClaimed: options.feesClaimed ?? 27_201_511n,
    benchFees: options.benchFees ?? 13_600_755n,
    paid: options.paid ?? 13_600_756n,
  };
  const bytes = Uint8Array.from(
    getFeesClaimedEventEncoder().encode({ mint, owner: names.owner, ...e })
  );
  const instruction = listed(
    getDlmmClaimFeesInstruction(
      {
        ...feeAccounts(names),
        payer: signer(names.payer),
        owner: signer(names.owner),
        mint,
      },
      { programAddress: names.program }
    )
  );
  return ran(
    names,
    "fees_claimed",
    "DlmmClaimFees",
    instruction,
    feeCalls(names, "dlmm_claim_fees", e.feesClaimed, [
      [names.benchFees, e.benchFees],
      [names.owner, e.paid],
    ]),
    { bytes, event: { kind: "fees_claimed", mint, ...e } },
    options
  );
}

/** `dlmm_collect_fees`: Bench's collection, which anyone may send, with its `FeesCollected` event. */
export function ranDlmmCollect(
  names: DlmmNames,
  options: DlmmRunOptions & { feesClaimed?: bigint; benchFees?: bigint } = {}
): DlmmRan {
  const mint = options.mint ?? names.mint;
  const feesClaimed = options.feesClaimed ?? 27_201_511n;
  const benchFees = options.benchFees ?? 13_600_755n;
  const kept = feesClaimed - benchFees;
  const bytes = Uint8Array.from(
    getFeesCollectedEventEncoder().encode({
      mint,
      feesClaimed,
      benchFees,
      kept,
    })
  );
  const instruction = listed(
    getDlmmCollectFeesInstruction(
      { ...feeAccounts(names), payer: signer(names.payer), mint },
      { programAddress: names.program }
    )
  );
  return ran(
    names,
    "fees_collected",
    "DlmmCollectFees",
    instruction,
    feeCalls(names, "dlmm_collect_fees", feesClaimed, [
      [names.benchFees, benchFees],
    ]),
    {
      bytes,
      event: { kind: "fees_collected", mint, feesClaimed, benchFees, kept },
    },
    options
  );
}

/**
 * One of DAMM v2's instructions of test-bench-actions.ts as a call: its own
 * lines, what it called (each a call of its own), and its event line last,
 * as the program logs it.
 */
export function asCall(damm: Ran): Call {
  // Between the frame's opening line and its `consumed` and `success` lines.
  const own = damm.logs.slice(1, -2);
  const isEvent = (line: string) => line.startsWith("Program data: ");
  return {
    instruction: damm.instruction,
    body: [
      ...own.filter((line) => !isEvent(line)),
      ...(damm.inner ?? []).map((called) => leaf(called)),
      ...own.filter(isEvent),
    ],
  };
}

/**
 * A call as it ran, in the shape of test-bench-actions.ts's `Ran`: its
 * instruction, the lines of its frame, and what it called, in the order the
 * node lists them. `landed` of such parts gives what `landedCalls` gives.
 */
export function asRan(call: Call): Ran {
  return {
    instruction: call.instruction,
    logs: logsOf([call]).logMessages,
    inner: instructionsOf([call]).slice(1),
  };
}

/** What a node gives for a transaction of these calls: its logs, whole, and every instruction that ran. */
export function landedCalls(calls: readonly Call[]): {
  logMessages: string[];
  instructions: WatchInstruction[];
} {
  return {
    logMessages: logsOf(calls).logMessages,
    instructions: instructionsOf(calls),
  };
}

/** An attacker's program, and an account of its own that it signs with. */
export const ATTACKER = seeded(91);
export const ATTACKERS_AUTHORITY = seeded(92);

/**
 * The attacker's program, called by the transaction, doing `body` in order:
 * lines of its own, and calls (Bench's `dlmm_collect_fees` among them).
 */
export function attacker(body: readonly (string | Call)[]): Call {
  return {
    instruction: {
      programAddress: ATTACKER,
      accounts: [ATTACKERS_AUTHORITY],
      data: Uint8Array.of(1),
    },
    body,
  };
}

/**
 * The attacker's program calling itself with `event` behind Anchor's tag, as
 * a look-alike of one of Bench's calls to itself: same bytes, another
 * program.
 */
export function attackersSelfCall(event: ReadonlyUint8Array): Call {
  return leaf({
    programAddress: ATTACKER,
    accounts: [ATTACKERS_AUTHORITY],
    data: Uint8Array.from([...EVENT_TAG, ...event]),
  });
}
