import {
  createNoopSigner,
  getAddressDecoder,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  getTransferCheckedInstruction,
  getTransferInstruction,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  getPayoutInstructionDataEncoder,
} from "../../generated/bench";
import type { WatchInstruction } from "./token-events-types";

/**
 * For tests: instructions as they ran in a landed transaction
 * (program-actions.ts), each with the instruction the node keeps and the
 * log lines it left, and the transfers they call. Bench's payout is built
 * with the generated client, so its accounts sit where the program has
 * them; DLMM Pro's three are test-dlmm-actions.ts'.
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
   * instruction itself (`landed`).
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

/** The token's accounts a payout names here. */
export const ACCOUNTS = {
  tokenState: address(201),
  launchRecord: address(202),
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
 * Another instruction of Bench's that names the token (a payout): it ran,
 * and it is none of the three that read as the token's events.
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
