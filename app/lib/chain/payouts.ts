import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  TRANSFER_CHECKED_DISCRIMINATOR,
  TRANSFER_DISCRIMINATOR,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenVaultPda,
  getPaidOutEventDecoder,
  PAID_OUT_EVENT_DISCRIMINATOR,
  PAYOUT_VAULT_SEED,
  type PaidOutEvent,
} from "../../generated/bench";
import { readProgramData } from "./program-data";
import type { WatchInstruction } from "./transactions";

/**
 * A trusted sale's payouts as a landed transaction shows them: for the
 * server's list of who came by a token through its sale
 * (app/lib/server/sale-payouts.ts), and for a member's own browser, which
 * works out what their tokens cost (app/lib/portfolio/cost.ts). Pure, and
 * no server-only code.
 *
 * The payout (anchor/programs/bench/src/instructions/payout.rs) moves each
 * depositor's share out of the payout vault (`["payout_vault", mint]` of
 * Bench's program), whose authority is the token's state: only Bench's
 * program can sign for it. Per paid ticket it moves
 * `floor(deposit * tokens_bought / presale_total)` tokens with the Token
 * program's Transfer, into a token account of the mint that the depositor
 * owns, and then emits `PaidOut` (mint, depositor, deposit, tokens) as a
 * log line in its own frame. A ticket whose share floors to 0 moves nothing
 * and still emits its event. With the last batch it moves the flooring
 * dust into Bench's token vault.
 */

/** The payout vault and Bench's token vault of `mint`: pure address math. */
export async function payoutVaultsOf(
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<{ payoutVault: Address; tokenVault: Address }> {
  const [[payoutVault], [tokenVault]] = await Promise.all([
    getProgramDerivedAddress({
      programAddress,
      seeds: [PAYOUT_VAULT_SEED, getAddressEncoder().encode(mint)],
    }),
    findTokenVaultPda({ mint }, { programAddress }),
  ]);
  return { payoutVault, tokenVault };
}

// ---------------------------------------------------------------- a Token-program transfer

/** A Token-program transfer: the account paid from, the account paid, and the amount. */
export type TokenTransfer = {
  /** undefined where the instruction names fewer accounts than a transfer has: it can't be told where from. */
  source: Address | undefined;
  /** The same for the account paid. */
  destination: Address | undefined;
  amount: bigint;
};

/**
 * The Token program's two transfers: the tag, the least data it takes (the
 * amount as a u64 after the tag; TransferChecked has the decimals after
 * that), and the places of the account paid from and the account paid.
 */
const TRANSFERS: readonly {
  tag: number;
  size: number;
  sourceAt: number;
  destinationAt: number;
}[] = [
  // Transfer: source, destination, authority.
  { tag: TRANSFER_DISCRIMINATOR, size: 9, sourceAt: 0, destinationAt: 1 },
  // TransferChecked: source, mint, destination, authority.
  {
    tag: TRANSFER_CHECKED_DISCRIMINATOR,
    size: 10,
    sourceAt: 0,
    destinationAt: 2,
  },
];

/**
 * `instruction` as a transfer of the classic Token program (a payout vault
 * is a classic SPL token account: only that program moves its tokens);
 * null if it is anything else, or its data is too short to be one.
 */
export function tokenTransferOf(
  instruction: WatchInstruction
): TokenTransfer | null {
  const { programAddress, accounts, data } = instruction;
  if (programAddress !== TOKEN_PROGRAM_ADDRESS) return null;
  const transfer = TRANSFERS.find(({ tag }) => tag === data[0]);
  if (!transfer || data.length < transfer.size) return null;
  return {
    source: accounts[transfer.sourceAt],
    destination: accounts[transfer.destinationAt],
    amount: new DataView(
      data.buffer,
      data.byteOffset,
      data.byteLength
    ).getBigUint64(1, true),
  };
}

// ---------------------------------------------------------------- the PaidOut event

/** Bench's `PaidOut` events in a transaction's logs, and whether the logs could be read whole. */
export type PaidOutEvents = {
  /** In the order the program logged them. */
  events: PaidOutEvent[];
  /**
   * False if the logs were cut off (Solana keeps 10,000 bytes of them), or
   * their frames don't add up: then an event that isn't among `events` may
   * still have been emitted.
   */
  readable: boolean;
};

const PAID_OUT_SIZE = getPaidOutEventDecoder().fixedSize;

/**
 * The `PaidOut` events Bench's program emitted in a landed transaction,
 * read from its own frames only (program-data.ts): another program can
 * print a look-alike, never in Bench's frame. A line of Bench's with the
 * event's discriminator and another length is an event of another shape
 * than this client knows: nothing after it is trusted, and the logs count
 * as not readable.
 */
export function paidOutEventsOf(
  logMessages: readonly string[] | null,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): PaidOutEvents {
  // No logs at all: nothing can be said of what was emitted.
  if (!logMessages) return { events: [], readable: false };
  const { data, readable } = readProgramData(logMessages, programAddress);
  const decoder = getPaidOutEventDecoder();
  const events: PaidOutEvent[] = [];
  for (const bytes of data) {
    if (!PAID_OUT_EVENT_DISCRIMINATOR.every((byte, at) => bytes[at] === byte))
      continue;
    if (bytes.length !== PAID_OUT_SIZE) return { events, readable: false };
    events.push(decoder.decode(bytes));
  }
  return { events, readable };
}
