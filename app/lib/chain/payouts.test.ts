import { describe, expect, test } from "bun:test";
import { getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenVaultPda,
  getPayoutCompletedEventEncoder,
} from "../../generated/bench";
import { TOKEN_2022_PROGRAM_ADDRESS } from "../launch-addresses";
import {
  ACCOUNT,
  addressOf,
  MINT,
  paidOutLine,
  payoutRan,
  transferCheckedRan,
  transferRan,
  WALLET,
  type PaidTicket,
} from "../portfolio/test-history";
import { paidOutEventsOf, payoutVaultsOf, tokenTransferOf } from "./payouts";

/**
 * payouts.ts: a payout's vault, the Token program's transfers, and Bench's
 * `PaidOut` events read from its own frame. What the server makes of the
 * transfers (who was paid) is held by sale-payouts.test.ts.
 */

const TICKET: PaidTicket = {
  wallet: WALLET,
  account: ACCOUNT,
  deposit: 2_000_000_000n,
  tokens: 9_000_000_000_000n,
  filled: 1_500_000_000n,
};
const OTHER: PaidTicket = {
  wallet: addressOf(3, 9),
  account: addressOf(4, 9),
  deposit: 5n,
  tokens: 0n,
};

describe("where a payout comes from", () => {
  test("the payout vault and the token vault are the program's own addresses of the mint", async () => {
    const [payoutVault] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [
        new TextEncoder().encode("payout_vault"),
        getAddressEncoder().encode(MINT),
      ],
    });
    expect(await payoutVaultsOf(MINT)).toEqual({
      payoutVault,
      tokenVault: (await findTokenVaultPda({ mint: MINT }))[0],
    });
    const other = addressOf(7, 7);
    expect((await payoutVaultsOf(MINT, other)).payoutVault).not.toBe(
      payoutVault
    );
  });
});

describe("a Token-program transfer", () => {
  const from = addressOf(4, 1);
  const to = addressOf(4, 2);
  const owner = addressOf(3, 1);

  test("Transfer and TransferChecked: where from, where to, how much", () => {
    expect(tokenTransferOf(transferRan(from, to, 4_200n, owner))).toEqual({
      source: from,
      destination: to,
      amount: 4_200n,
    });
    expect(
      tokenTransferOf(transferCheckedRan(from, to, 2n ** 64n - 1n, owner))
    ).toEqual({ source: from, destination: to, amount: 2n ** 64n - 1n });
  });

  test("anything else is none: another program, another instruction, data too short to hold the amount", () => {
    const transfer = transferRan(from, to, 1n, owner);
    expect(
      tokenTransferOf({ ...transfer, programAddress: addressOf(7, 1) })
    ).toBeNull();
    // CloseAccount.
    expect(tokenTransferOf({ ...transfer, data: Uint8Array.of(9) })).toBeNull();
    expect(
      tokenTransferOf({ ...transfer, data: transfer.data.slice(0, 8) })
    ).toBeNull();
    const checked = transferCheckedRan(from, to, 1n, owner);
    expect(
      tokenTransferOf({ ...checked, data: checked.data.slice(0, 9) })
    ).toBeNull();
  });

  test("a transfer that names fewer accounts than it has: where from or where to can't be told", () => {
    expect(
      tokenTransferOf({ ...transferRan(from, to, 1n, owner), accounts: [from] })
    ).toEqual({ source: from, destination: undefined, amount: 1n });
  });

  test("it is the classic Token program's: Token-2022's isn't read", () => {
    expect(
      tokenTransferOf({
        ...transferRan(from, to, 1n, owner),
        programAddress: TOKEN_2022_PROGRAM_ADDRESS,
      })
    ).toBeNull();
  });
});

describe("Bench's `PaidOut` events", () => {
  test("every one Bench's program emitted, in the order it logged them, a ticket that paid nothing too: what the fill took and what came back", () => {
    const { logs } = payoutRan([TICKET, OTHER]);
    expect(paidOutEventsOf(logs)).toEqual({
      readable: true,
      events: [
        {
          mint: MINT,
          depositor: WALLET,
          deposit: 2_000_000_000n,
          tokens: 9_000_000_000_000n,
          filled: 1_500_000_000n,
          refund: 500_000_000n,
        },
        {
          mint: MINT,
          depositor: OTHER.wallet,
          deposit: 5n,
          tokens: 0n,
          filled: 5n,
          refund: 0n,
        },
      ],
    });
  });

  test("an event from before the fill, 16 bytes shorter (devnet's history), is read too: without what the fill took and what came back", () => {
    const { logs } = payoutRan([
      { ...TICKET, beforeTheFill: true },
      { ...OTHER, beforeTheFill: true },
    ]);
    expect(paidOutEventsOf(logs)).toEqual({
      readable: true,
      events: [
        {
          mint: MINT,
          depositor: WALLET,
          deposit: 2_000_000_000n,
          tokens: 9_000_000_000_000n,
          filled: null,
          refund: null,
        },
        {
          mint: MINT,
          depositor: OTHER.wallet,
          deposit: 5n,
          tokens: 0n,
          filled: null,
          refund: null,
        },
      ],
    });
    // Each line by its own length.
    expect(
      paidOutEventsOf(
        payoutRan([{ ...TICKET, beforeTheFill: true }, OTHER]).logs
      ).events.map(({ filled }) => filled)
    ).toEqual([null, 5n]);
  });

  test("a look-alike that another program printed doesn't count; Bench's other events are passed over", () => {
    const other = addressOf(12, 1);
    const completed =
      "Program data: " +
      Buffer.from(
        getPayoutCompletedEventEncoder().encode({ mint: MINT, dust: 3n })
      ).toString("base64");
    const { logs } = payoutRan([TICKET]);
    expect(
      paidOutEventsOf([
        `Program ${other} invoke [1]`,
        paidOutLine({ ...TICKET, deposit: 1n, filled: 1n }),
        `Program ${other} success`,
        ...logs.slice(0, -2),
        completed,
        ...logs.slice(-2),
      ]).events.map(({ deposit }) => deposit)
    ).toEqual([2_000_000_000n]);
    // Bench's program under another address, as on a local chain.
    expect(paidOutEventsOf(logs, other)).toEqual({
      readable: true,
      events: [],
    });
  });

  test("logs cut off: the events before the cut, and not readable", () => {
    const { logs } = payoutRan([TICKET, OTHER]);
    const cut = [...logs.slice(0, logs.length - 3), "Log truncated"];
    expect(paidOutEventsOf(cut)).toEqual({
      readable: false,
      events: [
        {
          mint: MINT,
          depositor: WALLET,
          deposit: 2_000_000_000n,
          tokens: 9_000_000_000_000n,
          filled: 1_500_000_000n,
          refund: 500_000_000n,
        },
      ],
    });
  });

  test("no logs at all: nothing, and not readable", () => {
    expect(paidOutEventsOf(null)).toEqual({ readable: false, events: [] });
  });

  test("an event of another length is another shape than this client knows: nothing after it, and not readable", () => {
    const { logs } = payoutRan([TICKET, OTHER]);
    const line = paidOutLine(TICKET);
    const bytes = Buffer.from(line.slice("Program data: ".length), "base64");
    const at = logs.indexOf(line);
    // One byte more than today's, 8 bytes short of it, and 16 short of the earlier one.
    for (const other of [
      Buffer.concat([bytes, Buffer.of(0)]),
      bytes.subarray(0, bytes.length - 8),
      bytes.subarray(0, bytes.length - 32),
    ]) {
      const changed = `Program data: ${other.toString("base64")}`;
      expect(
        paidOutEventsOf([...logs.slice(0, at), changed, ...logs.slice(at + 1)])
      ).toEqual({ readable: false, events: [] });
    }
  });
});
