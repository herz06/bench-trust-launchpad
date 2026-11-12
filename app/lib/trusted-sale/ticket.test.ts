import { describe, expect, test } from "bun:test";
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getTicketEncoder,
  TICKET_SEED,
} from "../../generated/bench";
import {
  depositOf,
  findTicketAddress,
  loadOwnPosition,
  type TicketAccount,
} from "./ticket";

const MINT = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;
const OTHER_MINT = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

/** A ticket as the program writes it. */
function ticket(
  amount: bigint,
  of: { mint?: Address; depositor?: Address } = {}
): TicketAccount {
  return {
    owner: BENCH_PROGRAM_ADDRESS,
    data: Uint8Array.from(
      getTicketEncoder().encode({
        depositor: of.depositor ?? WALLET,
        mint: of.mint ?? MINT,
        amount,
        lastApprovalExpiresAt: 1_762_900_000n,
        bump: 254,
        reserved: new Uint8Array(32),
      })
    ),
  };
}

const mine = { mint: MINT, depositor: WALLET };

describe("where a depositor's ticket lives", () => {
  test("at the program's address for the mint and the depositor, in that order", async () => {
    const encoder = getAddressEncoder();
    const [expected] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [TICKET_SEED, encoder.encode(MINT), encoder.encode(WALLET)],
    });
    expect(await findTicketAddress(MINT, WALLET)).toBe(expected);
    // Another depositor, another mint, the two the other way round, another
    // program: each another address.
    const others = await Promise.all([
      findTicketAddress(MINT, OTHER),
      findTicketAddress(OTHER_MINT, WALLET),
      findTicketAddress(WALLET, MINT),
      findTicketAddress(MINT, WALLET, SYSTEM_PROGRAM),
    ]);
    expect(new Set([expected, ...others]).size).toBe(5);
  });
});

describe("what a ticket holds", () => {
  test("the lamports deposited and not taken back", () => {
    expect(depositOf(ticket(10_000_000n), mine)).toBe(10_000_000n);
    // An emptied ticket stays until its approval has expired: nothing in it.
    expect(depositOf(ticket(0n), mine)).toBe(0n);
    expect(depositOf(ticket((1n << 64n) - 1n), mine)).toBe((1n << 64n) - 1n);
  });

  test("nothing without a ticket", () => {
    expect(depositOf(null, mine)).toBe(0n);
  });

  test("nothing for an account that isn't the program's ticket of this depositor for this mint", () => {
    const good = ticket(10_000_000n);
    const not: TicketAccount[] = [
      // Another program's account with the same bytes.
      { ...good, owner: SYSTEM_PROGRAM },
      // Too short, too long, and without the ticket's first eight bytes.
      { ...good, data: good.data.slice(0, good.data.length - 1) },
      { ...good, data: Uint8Array.from([...good.data, 0]) },
      { ...good, data: new Uint8Array(good.data.length) },
      // Another kind of account of the program's that holds the same fields
      // in the same places: its first eight bytes say it is no ticket.
      {
        ...good,
        data: Uint8Array.from(good.data, (byte, i) =>
          i === 0 ? byte ^ 1 : byte
        ),
      },
      // A ticket of someone else, and one for another token.
      ticket(10_000_000n, { depositor: OTHER }),
      ticket(10_000_000n, { mint: OTHER_MINT }),
    ];
    for (const account of not) expect(depositOf(account, mine)).toBe(0n);
    // And a ticket of another program's: only where that program is asked for.
    const elsewhere = { ...good, owner: SYSTEM_PROGRAM };
    expect(
      depositOf(elsewhere, { ...mine, programAddress: SYSTEM_PROGRAM })
    ).toBe(10_000_000n);
  });
});

describe("a member's own side of a sale", () => {
  test("their wallet's SOL and their deposit, in one request for the two accounts", async () => {
    const asked: Address[][] = [];
    const position = await loadOwnPosition(
      {
        accounts: async (addresses) => {
          asked.push([...addresses]);
          return [
            {
              owner: SYSTEM_PROGRAM,
              lamports: 2_500_000_000n,
              data: new Uint8Array(0),
            },
            { ...ticket(10_000_000n), lamports: 1_733_040n },
          ];
        },
      },
      { programId: BENCH_PROGRAM_ADDRESS, mint: MINT, wallet: WALLET }
    );
    expect(position).toEqual({
      walletLamports: 2_500_000_000n,
      deposit: 10_000_000n,
    });
    expect(asked).toEqual([[WALLET, await findTicketAddress(MINT, WALLET)]]);
  });

  test("a wallet that isn't on the chain holds nothing, and no ticket is no deposit", async () => {
    expect(
      await loadOwnPosition(
        { accounts: async () => [null, null] },
        { programId: BENCH_PROGRAM_ADDRESS, mint: MINT, wallet: WALLET }
      )
    ).toEqual({ walletLamports: 0n, deposit: 0n });
  });

  test("an answer that doesn't line up with the question is no answer", async () => {
    await expect(
      loadOwnPosition(
        { accounts: async () => [null] },
        { programId: BENCH_PROGRAM_ADDRESS, mint: MINT, wallet: WALLET }
      )
    ).rejects.toThrow("don't match");
  });

  test("a failed read is a failure, never an empty position", async () => {
    await expect(
      loadOwnPosition(
        {
          accounts: async () => {
            throw new Error("fetch failed");
          },
        },
        { programId: BENCH_PROGRAM_ADDRESS, mint: MINT, wallet: WALLET }
      )
    ).rejects.toThrow("fetch failed");
  });
});
