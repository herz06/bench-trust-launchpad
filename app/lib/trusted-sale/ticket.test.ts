import { describe, expect, test } from "bun:test";
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenNumberPda,
  getTicketEncoder,
  getTokenNumberEncoder,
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

/** The program's record of token number 12, naming `mint`. */
function numberRecord(
  mint: Address = MINT,
  owner: Address = BENCH_PROGRAM_ADDRESS
) {
  return {
    owner,
    lamports: 1_000_000n,
    data: Uint8Array.from(getTokenNumberEncoder().encode({ mint, bump: 255 })),
  };
}

describe("a member's own side of a sale", () => {
  const asking = {
    programId: BENCH_PROGRAM_ADDRESS,
    mint: MINT,
    wallet: WALLET,
    number: 12,
  };

  test("their wallet's SOL, their deposit and the token's number record, in one request for the three accounts", async () => {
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
            numberRecord(),
          ];
        },
      },
      asking
    );
    expect(position).toEqual({
      walletLamports: 2_500_000_000n,
      deposit: 10_000_000n,
      mintConfirmed: true,
    });
    const [record] = await findTokenNumberPda({ number: 12 });
    expect(asked).toEqual([
      [WALLET, await findTicketAddress(MINT, WALLET), record],
    ]);
  });

  test("the mint is confirmed only where the program's record of the number names it", async () => {
    const withRecord = (record: ReturnType<typeof numberRecord> | null) =>
      loadOwnPosition({ accounts: async () => [null, null, record] }, asking);
    expect((await withRecord(numberRecord(OTHER_MINT))).mintConfirmed).toBe(
      false
    );
    expect((await withRecord(null)).mintConfirmed).toBe(false);
    // Another program's account with the same bytes, or bytes that aren't a record.
    expect(
      (await withRecord(numberRecord(MINT, SYSTEM_PROGRAM))).mintConfirmed
    ).toBe(false);
    const short = numberRecord();
    expect(
      (await withRecord({ ...short, data: short.data.slice(1) })).mintConfirmed
    ).toBe(false);
    expect(
      (await withRecord({ ...short, data: new Uint8Array(short.data.length) }))
        .mintConfirmed
    ).toBe(false);
    expect((await withRecord(numberRecord())).mintConfirmed).toBe(true);
  });

  test("a wallet that isn't on the chain holds nothing, and no ticket is no deposit", async () => {
    expect(
      await loadOwnPosition(
        { accounts: async () => [null, null, numberRecord()] },
        asking
      )
    ).toEqual({ walletLamports: 0n, deposit: 0n, mintConfirmed: true });
  });

  test("an answer that doesn't line up with the question is no answer", async () => {
    await expect(
      loadOwnPosition({ accounts: async () => [null, null] }, asking)
    ).rejects.toThrow("don't match");
  });

  test("a number that can't be a token's is asked about nowhere", async () => {
    let asked = 0;
    for (const number of [-1, 1.5, 2 ** 32, Number.NaN])
      await expect(
        loadOwnPosition(
          {
            accounts: async () => {
              asked++;
              return [];
            },
          },
          { ...asking, number }
        )
      ).rejects.toThrow("Not a token number");
    expect(asked).toBe(0);
  });

  test("a failed read is a failure, never an empty position", async () => {
    await expect(
      loadOwnPosition(
        {
          accounts: async () => {
            throw new Error("fetch failed");
          },
        },
        asking
      )
    ).rejects.toThrow("fetch failed");
  });
});
