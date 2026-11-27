import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenVaultPda,
  getPayoutCompletedEventEncoder,
  getTokensClaimedEventDecoder,
  getTokensWaitingEventDecoder,
  PAID_OUT_EVENT_DISCRIMINATOR,
  TOKENS_CLAIMED_EVENT_DISCRIMINATOR as GENERATED_CLAIMED,
  TOKENS_WAITING_EVENT_DISCRIMINATOR as GENERATED_WAITING,
} from "../../generated/bench";
import { TOKEN_2022_PROGRAM_ADDRESS } from "../launch-addresses";
import {
  ACCOUNT,
  addressOf,
  MINT,
  paidOutLine,
  payoutRan,
  tokensClaimedLine,
  tokensWaitingLine,
  transferCheckedRan,
  transferRan,
  WALLET,
  type PaidTicket,
} from "../portfolio/test-history";
import {
  decodeTokensClaimed,
  decodeTokensWaiting,
  paidOutEventsOf,
  payoutEventsOf,
  payoutVaultsOf,
  tokenTransferOf,
  TOKENS_CLAIMED_EVENT_DISCRIMINATOR,
  TOKENS_CLAIMED_EVENT_SIZE,
  TOKENS_WAITING_EVENT_DISCRIMINATOR,
  TOKENS_WAITING_EVENT_SIZE,
} from "./payouts";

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

describe("tokens that wait, and their claim (the second review's H-04): read by hand", () => {
  /** Anchor's discriminator of an event: the first 8 bytes of sha256("event:<Name>"). */
  const anchorDiscriminator = (name: string) =>
    Array.from(
      createHash("sha256").update(`event:${name}`).digest().subarray(0, 8)
    );
  const bytesOf = (line: string) =>
    Uint8Array.from(Buffer.from(line.slice("Program data: ".length), "base64"));
  const frame = (...lines: string[]) => [
    `Program ${BENCH_PROGRAM_ADDRESS} invoke [1]`,
    ...lines,
    `Program ${BENCH_PROGRAM_ADDRESS} success`,
  ];

  test("the discriminators are Anchor's, as PaidOut's generated one is", () => {
    expect(anchorDiscriminator("PaidOut")).toEqual(
      Array.from(PAID_OUT_EVENT_DISCRIMINATOR)
    );
    expect(Array.from(TOKENS_WAITING_EVENT_DISCRIMINATOR)).toEqual(
      anchorDiscriminator("TokensWaiting")
    );
    expect(Array.from(TOKENS_CLAIMED_EVENT_DISCRIMINATOR)).toEqual(
      anchorDiscriminator("TokensClaimed")
    );
    // The discriminator, two addresses and a u64; and the destination's address.
    expect(TOKENS_WAITING_EVENT_SIZE).toBe(80);
    expect(TOKENS_CLAIMED_EVENT_SIZE).toBe(112);
  });

  test("as the client generated from the program since reads them: the same discriminators, sizes and fields", () => {
    expect(Array.from(TOKENS_WAITING_EVENT_DISCRIMINATOR)).toEqual(
      Array.from(GENERATED_WAITING)
    );
    expect(Array.from(TOKENS_CLAIMED_EVENT_DISCRIMINATOR)).toEqual(
      Array.from(GENERATED_CLAIMED)
    );
    expect(getTokensWaitingEventDecoder().fixedSize).toBe(
      TOKENS_WAITING_EVENT_SIZE
    );
    expect(getTokensClaimedEventDecoder().fixedSize).toBe(
      TOKENS_CLAIMED_EVENT_SIZE
    );
    const waiting = bytesOf(tokensWaitingLine(WALLET, 123_456n));
    expect(decodeTokensWaiting(waiting)).toEqual(
      getTokensWaitingEventDecoder().decode(waiting)
    );
    const claimed = bytesOf(tokensClaimedLine(WALLET, 7n, ACCOUNT));
    expect(decodeTokensClaimed(claimed)).toEqual(
      getTokensClaimedEventDecoder().decode(claimed)
    );
  });

  test("each field from its place, and only an event of exactly its size", () => {
    const waiting = bytesOf(tokensWaitingLine(WALLET, (1n << 64n) - 1n));
    expect(decodeTokensWaiting(waiting)).toEqual({
      mint: MINT,
      depositor: WALLET,
      tokens: (1n << 64n) - 1n,
    });
    const claimed = bytesOf(tokensClaimedLine(WALLET, 7n, ACCOUNT));
    expect(decodeTokensClaimed(claimed)).toEqual({
      mint: MINT,
      depositor: WALLET,
      tokens: 7n,
      destination: ACCOUNT,
    });
    // A byte more or less, or the other's discriminator: none.
    expect(decodeTokensWaiting(waiting.subarray(0, 79))).toBeNull();
    expect(decodeTokensWaiting(Uint8Array.from([...waiting, 0]))).toBeNull();
    expect(decodeTokensClaimed(claimed.subarray(0, 111))).toBeNull();
    expect(decodeTokensClaimed(Uint8Array.from([...claimed, 0]))).toBeNull();
    expect(decodeTokensWaiting(claimed.subarray(0, 80))).toBeNull();
    expect(
      decodeTokensClaimed(Uint8Array.from([...waiting, ...new Uint8Array(32)]))
    ).toBeNull();
  });

  test("in a transaction's logs, in the order logged, beside PaidOut, from Bench's own frame only", () => {
    const logs = frame(
      paidOutLine(TICKET),
      tokensWaitingLine(WALLET, TICKET.tokens),
      tokensClaimedLine(OTHER.wallet, 5n, OTHER.account)
    );
    const { events, readable } = payoutEventsOf(logs);
    expect(readable).toBe(true);
    expect(events.map(({ kind }) => kind)).toEqual([
      "paid_out",
      "tokens_waiting",
      "tokens_claimed",
    ]);
    expect(events[1]).toEqual({
      kind: "tokens_waiting",
      mint: MINT,
      depositor: WALLET,
      tokens: TICKET.tokens,
    });
    // PaidOut's own reader sees PaidOut alone, as before.
    expect(paidOutEventsOf(logs).events).toHaveLength(1);
    // A look-alike in another program's frame isn't Bench's.
    const elsewhere = [
      `Program ${addressOf(7, 7)} invoke [1]`,
      tokensWaitingLine(WALLET, 1n),
      `Program ${addressOf(7, 7)} success`,
    ];
    expect(payoutEventsOf(elsewhere).events).toEqual([]);
  });

  test("a line with one of their discriminators and another length: nothing after it is trusted", () => {
    const short = tokensWaitingLine(WALLET, 1n).slice(0, -8);
    const { events, readable } = payoutEventsOf(
      frame(paidOutLine(TICKET), short, tokensWaitingLine(WALLET, 2n))
    );
    expect(readable).toBe(false);
    expect(events.map(({ kind }) => kind)).toEqual(["paid_out"]);
    expect(payoutEventsOf(null)).toEqual({ events: [], readable: false });
  });
});
