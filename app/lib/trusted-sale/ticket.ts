/**
 * A member's own deposit in a token's trusted sale, read by their own
 * browser from the chain (docs/docs-index.md, step 9: a member's own
 * figures are read by their own browser; Bench's server works nothing out
 * from a member's wallet).
 *
 * The program keeps each depositor's amount in a ticket account at
 * `["ticket", mint, depositor]` (docs/creator-withdrawal-model.md, Presale
 * and launch 1). A deposit adds to it, taking it back empties it, and the
 * launch pays it out.
 *
 *   findTicketAddress(mint, depositor)  → where the ticket lives
 *   depositOf(account, expected)        → the lamports it holds, 0 without one
 *   loadOwnPosition(reader, …)          → the wallet's SOL and the deposit,
 *                                         as they were at one moment, and
 *                                         whether the chain keeps this mint
 *                                         under the token's number
 *
 * The reader is a parameter, so tests pass their own. No server-only code:
 * the server's relay derives the same address from here
 * (app/lib/server/trusted-sale-relay.ts).
 */
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenNumberPda,
  getTicketDecoder,
  getTicketSize,
  getTokenNumberDecoder,
  getTokenNumberSize,
  TICKET_DISCRIMINATOR,
  TICKET_SEED,
  TOKEN_NUMBER_DISCRIMINATOR,
} from "../../generated/bench";

/** A depositor's ticket in a mint's trusted sale: `["ticket", mint, depositor]`. */
export async function findTicketAddress(
  mint: Address,
  depositor: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  const encoder = getAddressEncoder();
  const [ticket] = await getProgramDerivedAddress({
    programAddress,
    seeds: [TICKET_SEED, encoder.encode(mint), encoder.encode(depositor)],
  });
  return ticket;
}

/** An account as a chain reader gives it: the program that owns it, and what it holds. */
export type TicketAccount = { owner: Address; data: Uint8Array };

/**
 * The lamports `depositor` has in `mint`'s trusted sale, from the account
 * at their ticket's address. 0 where nothing lives there, and where what
 * lives there isn't the program's ticket of this depositor for this mint:
 * nothing else is taken for a deposit.
 */
export function depositOf(
  account: TicketAccount | null,
  expected: { mint: Address; depositor: Address; programAddress?: Address }
): bigint {
  const programAddress = expected.programAddress ?? BENCH_PROGRAM_ADDRESS;
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTicketSize() ||
    !TICKET_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return 0n;
  let ticket;
  try {
    ticket = getTicketDecoder().decode(account.data);
  } catch {
    return 0n;
  }
  return ticket.mint === expected.mint &&
    ticket.depositor === expected.depositor
    ? ticket.amount
    : 0n;
}

/** What reads the chain for a member's own position: several accounts as they were at one moment. */
export type PositionReader = {
  accounts(
    addresses: readonly Address[]
  ): Promise<((TicketAccount & { lamports: bigint }) | null)[]>;
};

/** A member's own side of a trusted sale. */
export type OwnPosition = {
  /** The SOL in their wallet. */
  walletLamports: bigint;
  /** What they have deposited and not taken back. */
  deposit: bigint;
  /**
   * Whether the program keeps this mint under the token's number
   * (`["token_number", n]`): the page's own check that the sale it shows,
   * whose mint Bench's server named, is the token with that number. A
   * deposit is offered only where it is.
   */
  mintConfirmed: boolean;
};

/**
 * The mint the program keeps under a token's number, from `account`; null
 * if the account isn't the program's record of a number.
 */
function numberedMint(
  account: TicketAccount | null,
  programAddress: Address
): Address | null {
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTokenNumberSize() ||
    !TOKEN_NUMBER_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  try {
    return getTokenNumberDecoder().decode(account.data).mint;
  } catch {
    return null;
  }
}

/**
 * The member's wallet, their ticket in `mint`'s sale and the program's
 * record of the token's number, in one request: so what they can still
 * deposit, what they have deposited and which token the sale is, are one
 * moment of the chain.
 */
export async function loadOwnPosition(
  reader: PositionReader,
  input: { programId: Address; mint: Address; wallet: Address; number: number }
): Promise<OwnPosition> {
  // A number that can't be a token's is no token's.
  if (
    !Number.isInteger(input.number) ||
    input.number < 0 ||
    input.number > 0xffff_ffff
  )
    throw new Error("Not a token number");
  const [ticket, [numberRecord]] = await Promise.all([
    findTicketAddress(input.mint, input.wallet, input.programId),
    findTokenNumberPda(
      { number: input.number },
      { programAddress: input.programId }
    ),
  ]);
  const accounts = await reader.accounts([input.wallet, ticket, numberRecord]);
  if (accounts.length !== 3)
    throw new Error("The accounts read don't match the ones asked for");
  const [wallet, held, numbered] = accounts;
  return {
    walletLamports: wallet?.lamports ?? 0n,
    deposit: depositOf(held, {
      mint: input.mint,
      depositor: input.wallet,
      programAddress: input.programId,
    }),
    mintConfirmed: numberedMint(numbered, input.programId) === input.mint,
  };
}
