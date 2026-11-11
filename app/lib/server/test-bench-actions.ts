import {
  createNoopSigner,
  getAddressDecoder,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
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
} from "../../generated/bench";
import type { WatchInstruction } from "./token-events-types";

/**
 * For tests: Bench's four instructions as they ran in a landed transaction
 * (program-actions.ts), each with the instruction the node keeps and the
 * log lines it left. The instructions are built with the generated client,
 * so their accounts sit where the program has them.
 */

/** A distinct, valid address from a seed byte. */
export const address = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const signer = (seed: number) => createNoopSigner(address(seed));
const base64 = (bytes: ReadonlyUint8Array) =>
  Buffer.from(Uint8Array.from(bytes)).toString("base64");

/** An instruction that ran, and the lines it left in the logs. */
export type Ran = { instruction: WatchInstruction; logs: string[] };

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
const ACCOUNTS = {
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

/** `collect_fees`: Bench's collection, with its `FeesCollected` event. */
export function ranCollect(options: RanOptions): Ran {
  return ran(
    getCollectFeesInstruction({
      ...ACCOUNTS,
      payer: PAYER,
      mint: options.mint,
    }),
    "CollectFees",
    getFeesCollectedEventEncoder().encode({
      mint: options.mint,
      feesClaimed: 120_010n,
      benchFees: 60_005n,
      kept: 60_005n,
    }),
    options
  );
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

/** A transaction's logs and instructions, from what ran in it, in order. */
export function landed(parts: readonly Ran[]): {
  logMessages: string[];
  instructions: WatchInstruction[];
} {
  return {
    logMessages: parts.flatMap(({ logs }) => logs),
    instructions: parts.map(({ instruction }) => instruction),
  };
}
