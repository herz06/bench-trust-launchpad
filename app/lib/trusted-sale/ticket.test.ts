import { describe, expect, test } from "bun:test";
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenNumberPda,
  getTicketEncoder,
  getTokenNumberEncoder,
  TICKET_SEED,
} from "../../generated/bench";
import { REFUND_WAITING_SEAL, tokensWaitingSeal } from "../chain/ticket-seal";
import {
  depositOf,
  findTicketAddress,
  loadOwnPosition,
  orderOf,
  sealKind,
  ticketOf,
  type TicketAccount,
} from "./ticket";

const MINT = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;
const OTHER_MINT = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;

/** The seal of an order's level, as a deposit's approval names it. */
const SEAL = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

/** A ticket as the program writes it. */
function ticket(
  amount: bigint,
  of: { mint?: Address; depositor?: Address; seal?: Uint8Array } = {}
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
        seal: of.seal ?? SEAL,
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
    expect(orderOf(null, mine)).toBeNull();
  });

  test("the order: its lamports and the seal of its level", () => {
    expect(orderOf(ticket(10_000_000n), mine)).toEqual({
      amount: 10_000_000n,
      seal: SEAL,
    });
    // A ticket from before levels existed: all zero, an order without a limit.
    expect(
      orderOf(ticket(10_000_000n, { seal: new Uint8Array(32) }), mine)
    ).toEqual({ amount: 10_000_000n, seal: new Uint8Array(32) });
    // An emptied ticket is no order, and neither is a refund waiting after
    // the payout: its seal is all 0xFF, and its lamports the refund's.
    expect(orderOf(ticket(0n), mine)).toBeNull();
    const waiting = ticket(5_000_000n, { seal: new Uint8Array(32).fill(255) });
    expect(orderOf(waiting, mine)).toBeNull();
    expect(depositOf(waiting, mine)).toBe(0n);
  });

  test("what a seal says of the level: none without an order, no limit for an old ticket's, the level only Bench and the member can read otherwise", () => {
    expect(sealKind(null)).toBe("none");
    expect(sealKind(new Uint8Array(32).fill(255))).toBe("none");
    expect(sealKind(new Uint8Array(32))).toBe("unsealed");
    expect(sealKind(SEAL)).toBe("sealed");
    const oneByte = new Uint8Array(32);
    oneByte[31] = 1;
    expect(sealKind(oneByte)).toBe("sealed");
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

describe("what waits after the payout (the second review's H-04)", () => {
  test("tokens that wait are no order, and no plain waiting refund: the tokens from the seal, a refund beside them from the amount", () => {
    const seal = tokensWaitingSeal(1_186_939_000_000n);
    // The refund was paid: the amount is 0, and the tokens still wait.
    expect(ticketOf(ticket(0n, { seal }), mine)).toEqual({
      kind: "tokens_waiting",
      tokens: 1_186_939_000_000n,
      refund: 0n,
    });
    // The refund waits beside them.
    expect(ticketOf(ticket(2_000_000_000n, { seal }), mine)).toEqual({
      kind: "tokens_waiting",
      tokens: 1_186_939_000_000n,
      refund: 2_000_000_000n,
    });
    for (const amount of [0n, 2_000_000_000n]) {
      expect(orderOf(ticket(amount, { seal }), mine)).toBeNull();
      expect(depositOf(ticket(amount, { seal }), mine)).toBe(0n);
    }
    expect(sealKind(seal)).toBe("none");
    // Even tokens of 0 or the most there are.
    for (const tokens of [0n, (1n << 64n) - 1n])
      expect(
        ticketOf(ticket(5n, { seal: tokensWaitingSeal(tokens) }), mine)
      ).toEqual({ kind: "tokens_waiting", tokens, refund: 5n });
  });

  test("a refund that waits, an order, and nothing at all, each as itself", () => {
    expect(ticketOf(ticket(7n, { seal: REFUND_WAITING_SEAL }), mine)).toEqual({
      kind: "refund_waiting",
      refund: 7n,
    });
    expect(ticketOf(ticket(7n), mine)).toEqual({
      kind: "order",
      order: { amount: 7n, seal: SEAL },
    });
    expect(ticketOf(ticket(0n), mine)).toBeNull();
    expect(
      ticketOf(ticket(0n, { seal: REFUND_WAITING_SEAL }), mine)
    ).toBeNull();
    // Another depositor's tokens waiting are none of this wallet's.
    expect(
      ticketOf(
        ticket(0n, { seal: tokensWaitingSeal(5n), depositor: OTHER }),
        mine
      )
    ).toBeNull();
  });
});

describe("a member's own side of a sale", () => {
  const asking = {
    programId: BENCH_PROGRAM_ADDRESS,
    mint: MINT,
    wallet: WALLET,
    number: 12,
  };

  test("their wallet's SOL, their deposit, the token's number record and their token account of the mint, in one request for the four accounts", async () => {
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
            null,
          ];
        },
      },
      asking
    );
    expect(position).toEqual({
      walletLamports: 2_500_000_000n,
      deposit: 10_000_000n,
      seal: SEAL,
      mintConfirmed: true,
      // Not there yet: the deposit opens it (the second review's H-11).
      tokenAccount: { open: false, lamports: 0n },
    });
    const [record] = await findTokenNumberPda({ number: 12 });
    const [ata] = await findAssociatedTokenPda({
      owner: WALLET,
      mint: MINT,
      tokenProgram: TOKEN_PROGRAM,
    });
    expect(asked).toEqual([
      [WALLET, await findTicketAddress(MINT, WALLET), record, ata],
    ]);
  });

  test("their token account: open where SPL Token's account is there, whoever holds it; otherwise what lamports wait at its address", async () => {
    const withAccount = (
      account: { owner: Address; lamports: bigint; data: Uint8Array } | null
    ) =>
      loadOwnPosition(
        { accounts: async () => [null, null, numberRecord(), account] },
        asking
      );
    expect(
      (
        await withAccount({
          owner: TOKEN_PROGRAM,
          lamports: 2_039_280n,
          data: new Uint8Array(165),
        })
      ).tokenAccount
    ).toEqual({ open: true });
    // Someone sent SOL to the address before the account was opened: it
    // counts towards the rent.
    expect(
      (
        await withAccount({
          owner: SYSTEM_PROGRAM,
          lamports: 500_000n,
          data: new Uint8Array(0),
        })
      ).tokenAccount
    ).toEqual({ open: false, lamports: 500_000n });
    expect((await withAccount(null)).tokenAccount).toEqual({
      open: false,
      lamports: 0n,
    });
  });

  test("the mint is confirmed only where the program's record of the number names it", async () => {
    const withRecord = (record: ReturnType<typeof numberRecord> | null) =>
      loadOwnPosition(
        { accounts: async () => [null, null, record, null] },
        asking
      );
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
        { accounts: async () => [null, null, numberRecord(), null] },
        asking
      )
    ).toEqual({
      walletLamports: 0n,
      deposit: 0n,
      seal: null,
      mintConfirmed: true,
      tokenAccount: { open: false, lamports: 0n },
    });
  });

  test("an answer that doesn't line up with the question is no answer", async () => {
    await expect(
      loadOwnPosition({ accounts: async () => [null, null] }, asking)
    ).rejects.toThrow("don't match");
    await expect(
      loadOwnPosition(
        { accounts: async () => [null, null, numberRecord()] },
        asking
      )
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
