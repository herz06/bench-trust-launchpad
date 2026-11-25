/**
 * The reader of what Bench's program did (program-actions.ts) on DLMM Pro
 * transactions that really ran: Bench's collection sent by the settle job,
 * the owner's claim and a pull of one token, recorded from the DLMM Pro
 * end-to-end run on a surfnet with mainnet's DLMM Pro build
 * (tests/dlmm-e2e/pull.e2e.test.ts with DLMM_E2E_RECORD set). The node cut
 * the pull's log; its event is read whole from the program's call to
 * itself. No network:
 *   bun test --conditions=react-server app/lib/server/program-actions.dlmm.fixture.test.ts
 */
import "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import recorded from "./test-fixtures/program-actions/dlmm-e2e.json";
import { readBenchActions } from "./program-actions";
import { readBenchEvents } from "./program-logs";
import { toWatchTransaction, type RpcTransaction } from "../chain/transactions";

type Recorded = {
  mint: string;
  events: {
    kind: string;
    signature: string;
    paidLamports: number | null;
    feesLamports: number | null;
    benchFeesLamports: number | null;
  }[];
  transactions: Record<
    string,
    {
      slot: number;
      blockTime: number | null;
      meta: unknown;
      transaction: unknown;
    }
  >;
};
const RECORDED = recorded as unknown as Recorded;
const MINT = RECORDED.mint as Address;

/** A recorded transaction as transactions.ts gives it. */
const watched = (signature: string) => {
  const found = RECORDED.transactions[signature];
  return toWatchTransaction(signature as Signature, {
    slot: BigInt(found.slot),
    blockTime: found.blockTime === null ? null : BigInt(found.blockTime),
    meta: found.meta as RpcTransaction["meta"],
    transaction: found.transaction as RpcTransaction["transaction"],
  });
};
const big = (value: number | null) => (value === null ? null : BigInt(value));

describe("what Bench's program did, on DLMM Pro transactions that ran", () => {
  test("a collection, a claim and a pull: one action each, with the amounts the reader stored on the chain, and nothing to look at", () => {
    expect(RECORDED.events.map((event) => event.kind)).toEqual([
      "fees_collected",
      "fees_claimed",
      "pulled",
    ]);
    for (const stored of RECORDED.events) {
      const { actions, unreadable } = readBenchActions(
        watched(stored.signature),
        { mint: MINT }
      );
      expect(unreadable).toBe(false);
      expect(actions).toHaveLength(1);
      const [action] = actions;
      expect(action.kind).toBe(stored.kind as never);
      const event = action.event!;
      expect(event).not.toBeNull();
      expect(event.mint).toBe(MINT);
      switch (event.kind) {
        case "fees_collected":
          expect(event.benchFees).toBe(big(stored.benchFeesLamports)!);
          break;
        case "fees_claimed":
          expect(event.paid).toBe(big(stored.paidLamports)!);
          expect(event.benchFees).toBe(big(stored.benchFeesLamports)!);
          break;
        case "pulled":
          expect(event.paid).toBe(big(stored.paidLamports)!);
          expect(event.benchFees).toBe(big(stored.benchFeesLamports)!);
          expect(event.restartPending).toBe(false);
          break;
        default:
          throw new Error(`unexpected ${(event as { kind: string }).kind}`);
      }
    }
  });

  test("the node cut the pull's log: the log can't be read whole, and the pull's event comes from the program's call to itself all the same", () => {
    const pull = RECORDED.events.find((event) => event.kind === "pulled")!;
    const transaction = watched(pull.signature);
    expect(transaction.logMessages?.at(-1)).toBe("Log truncated");
    expect(
      readBenchEvents(transaction.logMessages!, { mint: MINT }).readable
    ).toBe(false);
    const { actions } = readBenchActions(transaction, { mint: MINT });
    expect(actions[0].event?.kind).toBe("pulled");
  });

  test("another token's mint finds nothing in them", () => {
    for (const stored of RECORDED.events) {
      const { actions } = readBenchActions(watched(stored.signature), {
        mint: "11111111111111111111111111111112" as Address,
      });
      expect(actions).toEqual([]);
    }
  });

  test("the same transaction without its instructions, as a node might answer: marked for a look, never read as nothing having run", () => {
    for (const stored of RECORDED.events) {
      const { actions, unreadable } = readBenchActions(
        { ...watched(stored.signature), instructions: null },
        { mint: MINT }
      );
      expect(actions).toEqual([]);
      expect(unreadable).toBe(true);
    }
  });
});
