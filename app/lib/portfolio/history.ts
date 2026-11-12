import {
  createSolanaRpc,
  isSolanaError,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  type Address,
  type Signature,
} from "@solana/kit";
import {
  toChainTransaction,
  type ChainTransaction,
  type RpcTransaction,
  type WatchSignature,
} from "../chain/transactions";

/**
 * A wallet's history of its token accounts, read in the member's own
 * browser through the browser's RPC (the public one of the trade config),
 * for what their tokens cost (cost.ts, load-costs.ts; docs/docs-index.md,
 * step 9, part 8). Never through Bench: Bench's server works nothing out
 * from a member's wallet.
 *
 * - **The reader** sends one request per call: an address's list of
 *   transactions (`getSignaturesForAddress`), or one transaction
 *   (`getTransaction`, "json", every version up to 1: Bench's own
 *   transactions are version 1). Both at "confirmed", the commitment the
 *   page reads balances at, so the history reaches as far as the balances
 *   it is held against. Every request gets 15 seconds, as the trade box's
 *   reads do (app/lib/trade/chain.ts).
 * - **Paced and quiet** (`pacedReader`): requests go out one at a time,
 *   250 ms apart at the least. That keeps one page within what the public
 *   devnet endpoint takes for one method (40 requests in 10 seconds), and
 *   the page's other reads go on beside it. A request the node refuses as
 *   one too many is sent again after 1, 2 and 4 seconds. **Before every
 *   request, the first and each one again, it asks `paused()`,** and sends
 *   nothing once that is true: the site's quiet switch (app/lib/quiet.ts)
 *   is on from the press of Pull until the pull has ended, and the site
 *   must then start no request at all (docs/creator-withdrawal-model.md,
 *   Pull without warning 2 and 3). It throws `HistoryStopped` instead: a
 *   load that stopped hasn't failed.
 * - **An address's list** (`listNewer`) is read from its newest entry down,
 *   1,000 entries a request, to its end (only an empty page is the end: a
 *   node may give fewer than asked for), or, with what an earlier visit
 *   took in, down to that visit's newest entry: `until` asks the node for
 *   the newer ones only. The list is the node's, and isn't trusted further
 *   than it shows: one that isn't newest first by slot, repeats an entry or
 *   gives more than asked for can't be read. The entry taken in itself,
 *   where a node gives it, ends the list there. An entry in a slot the
 *   earlier visit had taken in whole is one the node should have left out
 *   (a node that doesn't know the entry taken in): the list is "behind"
 *   what was kept. More entries than the caller allows: the read stops one
 *   entry past them, and says so.
 *
 * The RPC URL is the browser's own: nothing here logs, and an error is
 * passed on as it is.
 */

/** One entry of an address's list, as the browser reads it. */
export type HistoryEntry = WatchSignature & {
  /** The node says it is finalized: what it did can't change any more. */
  finalized: boolean;
  /** Its place in its block, where the node says (Agave 4.0 on); null where it doesn't. */
  index: number | null;
};

/** What the browser asks its RPC for a wallet's history; tests pass their own. Each call is one request. */
export type TokenHistoryReader = {
  /**
   * The transactions naming `address`, the newest first, at most `limit`:
   * those before `before`, and newer than `until`, where they are given.
   */
  signatures(
    address: Address,
    page: { before: Signature | null; until: Signature | null; limit: number }
  ): Promise<readonly HistoryEntry[]>;
  /** A transaction, in the browser's form; null if the node doesn't serve it. */
  transaction(signature: Signature): Promise<ChainTransaction | null>;
};

/** How long the browser's RPC gets for one request, as for the trade box's reads. */
export const HISTORY_READ_TIMEOUT_MS = 15_000;
/** The least time between two requests: 4 a second, what the public devnet endpoint takes for one method. */
export const HISTORY_REQUEST_SPACING_MS = 250;
/** The pauses before a request the node refused as one too many is sent again. */
export const HISTORY_TOO_MANY_PAUSES_MS: readonly number[] = [
  1_000, 2_000, 4_000,
];
/** How many entries one request for a list asks for: the node's own limit. */
export const HISTORY_LIST_PAGE = 1_000;

const CONFIRMED = { commitment: "confirmed" } as const;

/**
 * The reader for the browser's RPC URL. Every request gets `readTimeoutMs`
 * and is given up after it.
 */
export function createTokenHistoryReader(
  rpcUrl: string,
  readTimeoutMs: number = HISTORY_READ_TIMEOUT_MS
): TokenHistoryReader {
  const rpc = createSolanaRpc(rpcUrl);
  /** Ends a request the node doesn't answer in time. */
  const inTime = () => ({
    abortSignal: AbortSignal.timeout(readTimeoutMs),
  });
  return {
    async signatures(address, { before, until, limit }) {
      const found = await rpc
        .getSignaturesForAddress(address, {
          ...CONFIRMED,
          limit,
          ...(before ? { before } : {}),
          ...(until ? { until } : {}),
        })
        .send(inTime());
      return found.map((entry) => ({
        signature: entry.signature,
        slot: entry.slot,
        blockTime: entry.blockTime,
        failed: entry.err !== null,
        finalized: entry.confirmationStatus === "finalized",
        index:
          typeof entry.transactionIndex === "number"
            ? entry.transactionIndex
            : null,
      }));
    },
    async transaction(signature) {
      const found = await rpc
        .getTransaction(signature, {
          ...CONFIRMED,
          maxSupportedTransactionVersion: 1,
          encoding: "json",
        })
        .send(inTime());
      return found
        ? toChainTransaction(signature, found as unknown as RpcTransaction)
        : null;
    },
  };
}

// ---------------------------------------------------------------- paced, and quiet when the site is

/** A load stopped because the site went quiet: no request was sent after it. */
export class HistoryStopped extends Error {
  constructor() {
    super("The site went quiet: the history wasn't read on");
    this.name = "HistoryStopped";
  }
}

const isTooManyRequests = (error: unknown): boolean =>
  isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) &&
  error.context.statusCode === 429;

/**
 * `reader`, with every request asking `paused()` first and sent only while
 * it is false, one at a time and spaced out (see above). One paced reader
 * is one line: a load makes one and sends everything through it.
 */
export function pacedReader(
  reader: TokenHistoryReader,
  pacing: {
    paused(): boolean;
    now(): number;
    sleep(ms: number): Promise<void>;
  }
): TokenHistoryReader {
  /** When the next request may leave. */
  let free = Number.NEGATIVE_INFINITY;
  /** One request at a time, in the order they were asked for. */
  let line: Promise<unknown> = Promise.resolve();

  async function attempt<T>(request: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries++) {
      const wait = free - pacing.now();
      if (wait > 0) await pacing.sleep(wait);
      // Asked right before the request leaves: nothing goes out once the
      // site is quiet, however long the wait before was.
      if (pacing.paused()) throw new HistoryStopped();
      free = pacing.now() + HISTORY_REQUEST_SPACING_MS;
      try {
        return await request();
      } catch (error) {
        if (
          !isTooManyRequests(error) ||
          tries >= HISTORY_TOO_MANY_PAUSES_MS.length
        )
          throw error;
        await pacing.sleep(HISTORY_TOO_MANY_PAUSES_MS[tries]);
      }
    }
  }

  function ask<T>(request: () => Promise<T>): Promise<T> {
    const result = line.then(() => attempt(request));
    // The next request waits for this one, whether it worked or not.
    line = result.catch(() => {});
    return result;
  }

  return {
    signatures: (address, page) => ask(() => reader.signatures(address, page)),
    transaction: (signature) => ask(() => reader.transaction(signature)),
  };
}

// ---------------------------------------------------------------- an address's list

/** Why an address's list can't be used. */
export type ListRefusal =
  /** More entries newer than what was taken in than the caller allows. */
  | "too-long"
  /** Not newest first by slot, an entry twice, or more than asked for. */
  | "unreadable"
  /** An entry in a slot that was taken in whole before. */
  | "behind";

/**
 * The entries of `address`'s list newer than `known.until` (the newest
 * entry an earlier visit took in) and in a later slot than `known.after`
 * (the last slot it took in whole), or all of them without those, the
 * oldest first; at most `most` of them (see above).
 */
export async function listNewer(
  reader: TokenHistoryReader,
  address: Address,
  known: { until: Signature | null; after: bigint | null },
  most: number
): Promise<HistoryEntry[] | ListRefusal> {
  const newestFirst: HistoryEntry[] = [];
  const seen = new Set<Signature>();
  let before: Signature | null = null;
  for (;;) {
    // One entry past what is allowed tells whether the list goes on.
    const limit = Math.min(HISTORY_LIST_PAGE, most + 1 - newestFirst.length);
    const page = await reader.signatures(address, {
      before,
      until: known.until,
      limit,
    });
    if (page.length === 0) break;
    if (page.length > limit) return "unreadable";
    let reached = false;
    for (const entry of page) {
      if (entry.signature === known.until) {
        // A node that gave the entry taken in: the list is new down to it.
        reached = true;
        break;
      }
      const above = newestFirst.at(-1);
      if (
        seen.has(entry.signature) ||
        (above !== undefined && entry.slot > above.slot)
      )
        return "unreadable";
      if (known.after !== null && entry.slot <= known.after) return "behind";
      seen.add(entry.signature);
      newestFirst.push(entry);
    }
    if (newestFirst.length > most) return "too-long";
    if (reached) break;
    before = page[page.length - 1].signature;
  }
  return newestFirst.reverse();
}
