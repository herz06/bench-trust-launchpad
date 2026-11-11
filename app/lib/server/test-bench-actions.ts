import {
  createNoopSigner,
  getAddressDecoder,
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
  getTransferCheckedInstruction,
  getTransferInstruction,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  getClaimFeesInstruction,
  getCollectFeesInstruction,
  getFeesClaimedEventEncoder,
  getFeesCollectedEventEncoder,
  getPayoutInstructionDataEncoder,
  getPulledEventEncoder,
  getReseedInstruction,
  getReseededEventEncoder,
  getWithdrawAllInstruction,
  parseCollectFeesInstruction,
} from "../../generated/bench";
import type { WatchInstruction } from "./token-events-types";

/**
 * For tests: Bench's four instructions as they ran in a landed transaction
 * (program-actions.ts), each with the instruction the node keeps and the
 * log lines it left. The instructions are built with the generated client,
 * so their accounts sit where the program has them. A collection also
 * comes with the instructions it called, which the node lists after it.
 */

/** A distinct, valid address from a seed byte. */
export const address = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const signer = (seed: number) => createNoopSigner(address(seed));
const base64 = (bytes: ReadonlyUint8Array) =>
  Buffer.from(Uint8Array.from(bytes)).toString("base64");

/** An instruction that ran, and the lines it left in the logs. */
export type Ran = {
  instruction: WatchInstruction;
  logs: string[];
  /**
   * What it called, in order: the node lists these right after the
   * instruction itself (`landed`). Only a collection has them here.
   */
  inner?: WatchInstruction[];
};

/** The frame a program's instruction leaves in the logs around its own lines. */
export function frame(
  program: Address,
  lines: readonly string[],
  depth = 1
): string[] {
  return [
    `Program ${program} invoke [${depth}]`,
    ...lines,
    `Program ${program} consumed 60000 of 300000 compute units`,
    `Program ${program} success`,
  ];
}

/** An event as the program logs it. */
export const eventLine = (bytes: ReadonlyUint8Array) =>
  `Program data: ${base64(bytes)}`;

/** The token's and the pool's accounts, the same for every instruction here. */
export const ACCOUNTS = {
  tokenState: address(201),
  launchRecord: address(202),
  tokenVault: address(203),
  saleVault: address(204),
  pullWsol: address(205),
  pool: address(206),
  position: address(207),
  positionNftAccount: address(208),
  dammTokenAVault: address(209),
  dammTokenBVault: address(210),
  dammEventAuthority: address(211),
  benchFees: address(212),
};
const PAYER = signer(213);
/** The owner the events name. */
export const OWNER = address(214);

export type RanOptions = {
  mint: Address;
  /** Default: Bench's program. */
  programAddress?: Address;
  /** Its depth in the logs: 1 for the transaction's own, more where another program called it. */
  depth?: number;
};

function ran(
  built: {
    accounts: readonly { address: Address }[];
    data: ReadonlyUint8Array;
  },
  name: string,
  event: ReadonlyUint8Array,
  options: RanOptions
): Ran {
  const programAddress = options.programAddress ?? BENCH_PROGRAM_ADDRESS;
  return {
    instruction: {
      programAddress,
      accounts: built.accounts.map((account) => account.address),
      data: new Uint8Array(built.data),
    },
    logs: frame(
      programAddress,
      [`Program log: Instruction: ${name}`, eventLine(event)],
      options.depth
    ),
  };
}

/** `withdraw_all`: the owner's pull, with its `Pulled` event. */
export function ranPull(
  options: RanOptions & {
    pulls: number;
    paid?: bigint;
    restartPending?: boolean;
  }
): Ran {
  return ran(
    getWithdrawAllInstruction({
      ...ACCOUNTS,
      payer: PAYER,
      owner: createNoopSigner(OWNER),
      global: address(215),
      pullKeys: address(216),
      mint: options.mint,
      approval: { expiresAt: 0n, clientData: { __kind: "Standard" } },
    }),
    "WithdrawAll",
    getPulledEventEncoder().encode({
      mint: options.mint,
      owner: OWNER,
      pulls: options.pulls,
      paid: options.paid ?? 1_000_000_000n,
      kept: 7n,
      feesClaimed: 40n,
      benchFees: 20n,
      tokensSold: 2_100n,
      restartLiquidity: options.restartPending ? 0n : 5n,
      restartPending: options.restartPending ?? false,
    }),
    options
  );
}

/** `reseed`: a restart finished, with its `Reseeded` event. */
export function ranReseed(options: RanOptions & { lamports?: bigint }): Ran {
  return ran(
    getReseedInstruction({ ...ACCOUNTS, payer: PAYER, mint: options.mint }),
    "Reseed",
    getReseededEventEncoder().encode({
      mint: options.mint,
      tokensSold: 4_321n,
      lamports: options.lamports ?? 16_472n,
      restartLiquidity: 9n,
    }),
    options
  );
}

/** `claim_fees`: the owner's fee claim, with its `FeesClaimed` event. */
export function ranClaim(options: RanOptions & { paid?: bigint }): Ran {
  return ran(
    getClaimFeesInstruction({
      ...ACCOUNTS,
      payer: PAYER,
      owner: createNoopSigner(OWNER),
      mint: options.mint,
    }),
    "ClaimFees",
    getFeesClaimedEventEncoder().encode({
      mint: options.mint,
      owner: OWNER,
      feesClaimed: 120_010n,
      benchFees: 60_005n,
      paid: options.paid ?? 60_005n,
    }),
    options
  );
}

/** An instruction as the node lists it: its accounts as addresses. */
const listed = (built: {
  programAddress: Address;
  accounts: readonly { address: Address }[];
  data: ReadonlyUint8Array;
}): WatchInstruction => ({
  programAddress: built.programAddress,
  accounts: built.accounts.map((account) => account.address),
  data: new Uint8Array(built.data),
});

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const WSOL_MINT = "So11111111111111111111111111111111111111112" as Address;
/** What a token account's rent is on devnet, where the list below was read. */
const WSOL_RENT = 1_488_440n;

/**
 * A System Program `Transfer`: the tag 2 as a u32, then the lamports as a
 * u64. The same bytes @solana-program/system 0.16.0's encoder writes.
 */
export function systemTransfer(
  from: Address,
  to: Address,
  lamports: bigint
): WatchInstruction {
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [from, to],
    data: new Uint8Array(
      getStructEncoder([
        ["tag", getU32Encoder()],
        ["lamports", getU64Encoder()],
      ]).encode({ tag: 2, lamports })
    ),
  };
}

/** A Token program `Transfer`, as @solana-program/token builds it: source, destination, authority. */
export function tokenTransfer(
  source: Address,
  destination: Address,
  amount: bigint,
  authority: Address = address(217)
): WatchInstruction {
  return listed(
    getTransferInstruction({ source, destination, authority, amount })
  );
}

/** A Token program `TransferChecked` of wrapped SOL, as @solana-program/token builds it: source, mint, destination, authority. */
export function tokenTransferChecked(
  source: Address,
  destination: Address,
  amount: bigint,
  authority: Address = address(217)
): WatchInstruction {
  return listed(
    getTransferCheckedInstruction({
      source,
      mint: WSOL_MINT,
      destination,
      authority,
      amount,
      decimals: 9,
    })
  );
}

/**
 * What `collect_fees` calls, by name and in the order the node lists it
 * after the instruction itself, as a collection on devnet shows it (its
 * logs are in program-logs.fixture.json; DAMM v2's two instructions are as
 * anchor/idls/cp_amm.json has them).
 */
export type CollectCalls = {
  /** Anchor's `init` of the wrapped-SOL account: the System Program creates it with the fee payer's lamports… */
  createWsol: WatchInstruction;
  /** …and the Token program makes it the token state's account. */
  initializeWsol: WatchInstruction;
  /** DAMM v2's `claim_position_fee`… */
  claim: WatchInstruction;
  /** …which pays the fees from the pool's SOL vault into the wrapped-SOL account… */
  fees: WatchInstruction;
  /** …and calls itself with its event. */
  dammEvent: WatchInstruction;
  /** Closing the wrapped-SOL account unwraps everything into the token's SOL vault. */
  closeWsol: WatchInstruction;
  /** The SOL vault pays the fee payer back the rent it lent… */
  rent: WatchInstruction;
  /** …and Bench's half to `bench_fees`. */
  benchHalf: WatchInstruction;
};

/** `collect_fees`'s accounts as addresses, by the generated client's names. */
type CollectAccounts = Record<
  keyof ReturnType<typeof parseCollectFeesInstruction>["accounts"],
  Address
>;

function collectCalls(
  named: CollectAccounts,
  amounts: { feesClaimed: bigint; benchFees: bigint }
): CollectCalls {
  const key = getAddressEncoder();
  const u64 = getU64Encoder();
  return {
    createWsol: {
      programAddress: named.systemProgram,
      accounts: [named.payer, named.pullWsol],
      // CreateAccount: the tag 0, the lamports, the account's size, its owner.
      data: new Uint8Array(
        getStructEncoder([
          ["tag", getU32Encoder()],
          ["lamports", u64],
          ["space", u64],
          ["owner", key],
        ]).encode({
          tag: 0,
          lamports: WSOL_RENT,
          space: 165n,
          owner: named.tokenProgram,
        })
      ),
    },
    initializeWsol: listed(
      getInitializeAccount3Instruction({
        account: named.pullWsol,
        mint: named.wsolMint,
        owner: named.tokenState,
      })
    ),
    claim: {
      programAddress: named.dammProgram,
      accounts: [
        named.poolAuthority,
        named.pool,
        named.position,
        named.tokenVault,
        named.pullWsol,
        named.dammTokenAVault,
        named.dammTokenBVault,
        named.mint,
        named.wsolMint,
        named.positionNftAccount,
        named.tokenState,
        named.tokenProgram,
        named.tokenProgram,
        named.dammEventAuthority,
        named.dammProgram,
      ],
      data: new Uint8Array([180, 38, 154, 17, 133, 33, 162, 211]),
    },
    fees: tokenTransferChecked(
      named.dammTokenBVault,
      named.pullWsol,
      amounts.feesClaimed,
      named.poolAuthority
    ),
    dammEvent: {
      programAddress: named.dammProgram,
      accounts: [named.dammEventAuthority],
      // Anchor's tag for an event sent as an instruction, then DAMM v2's
      // `EvtClaimPositionFee`: 128 bytes, the fees among them.
      data: new Uint8Array([
        ...[228, 69, 165, 46, 81, 203, 154, 29],
        ...[198, 182, 183, 52, 97, 12, 49, 56],
        ...key.encode(named.pool),
        ...key.encode(named.position),
        ...key.encode(named.tokenState),
        ...u64.encode(0n),
        ...u64.encode(amounts.feesClaimed),
      ]),
    },
    closeWsol: listed(
      getCloseAccountInstruction({
        account: named.pullWsol,
        destination: named.saleVault,
        owner: named.tokenState,
      })
    ),
    rent: systemTransfer(named.saleVault, named.payer, WSOL_RENT),
    benchHalf: systemTransfer(
      named.saleVault,
      named.benchFees,
      amounts.benchFees
    ),
  };
}

/**
 * `collect_fees`: Bench's collection, with its `FeesCollected` event and
 * the instructions it called.
 */
export function ranCollect(
  options: RanOptions & {
    /** What it claimed and Bench's half of it, in its event and in its transfers. Default: 120,010 and 60,005. */
    feesClaimed?: bigint;
    benchFees?: bigint;
    /**
     * What it called, where that isn't what a collection of these amounts
     * calls: by name, another instruction in one's place, or null for none.
     */
    calls?: Partial<Record<keyof CollectCalls, WatchInstruction | null>>;
  }
): Ran {
  const feesClaimed = options.feesClaimed ?? 120_010n;
  const benchFees = options.benchFees ?? 60_005n;
  const built = getCollectFeesInstruction({
    ...ACCOUNTS,
    payer: PAYER,
    mint: options.mint,
  });
  const named = Object.fromEntries(
    Object.entries(parseCollectFeesInstruction(built).accounts).map(
      ([name, account]) => [name, account.address]
    )
  ) as CollectAccounts;
  const calls: Record<string, WatchInstruction | null | undefined> = {
    ...collectCalls(named, { feesClaimed, benchFees }),
    ...options.calls,
  };
  return {
    ...ran(
      built,
      "CollectFees",
      getFeesCollectedEventEncoder().encode({
        mint: options.mint,
        feesClaimed,
        benchFees,
        kept: feesClaimed - benchFees,
      }),
      options
    ),
    // In the order of `CollectCalls`, whichever were replaced.
    inner: Object.values(calls).filter(
      (call): call is WatchInstruction => !!call
    ),
  };
}

/**
 * Another instruction of Bench's that names the token (a payout): it ran,
 * and it is none of the four.
 */
export function ranOther(options: RanOptions): Ran {
  const programAddress = options.programAddress ?? BENCH_PROGRAM_ADDRESS;
  return {
    instruction: {
      programAddress,
      accounts: [
        PAYER.address,
        ACCOUNTS.tokenState,
        ACCOUNTS.launchRecord,
        options.mint,
        options.mint,
        options.mint,
        options.mint,
      ],
      data: new Uint8Array(getPayoutInstructionDataEncoder().encode({})),
    },
    logs: frame(
      programAddress,
      ["Program log: Instruction: Payout"],
      options.depth
    ),
  };
}

/**
 * A transaction's logs and instructions, from what ran in it, in order:
 * each instruction followed by what it called, as the node lists them.
 */
export function landed(parts: readonly Ran[]): {
  logMessages: string[];
  instructions: WatchInstruction[];
} {
  return {
    logMessages: parts.flatMap(({ logs }) => logs),
    instructions: parts.flatMap(({ instruction, inner = [] }) => [
      instruction,
      ...inner,
    ]),
  };
}
