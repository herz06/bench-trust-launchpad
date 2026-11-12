import "server-only";
import {
  createSolanaRpc,
  getBase58Encoder,
  getBase64Encoder,
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_CLEANED_UP,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_NOT_AVAILABLE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_SLOT_SKIPPED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  type Address,
  type Signature,
} from "@solana/kit";
import type { TokenEventsRpc } from "./token-events";
import type {
  PullWatchRpc,
  WatchBlock,
  WatchInstruction,
  WatchSignature,
  WatchTokenBalance,
  WatchTransaction,
} from "./token-events-types";

/**
 * The chain's finalized history, as the reader of Bench's events
 * (token-events.ts) and the pull watch (pull-watch.ts) ask for it: an
 * address's transactions, a transaction with its logs, a block with every
 * transaction's accounts and token balances, a block with every transaction
 * whole, and who led a slot.
 *
 * - Everything is read at "finalized": what is stored from it is never
 *   rolled back.
 * - `maxSupportedTransactionVersion` is 1: Bench's own transactions are
 *   version 1, and other people's are legacy, version 0 or version 1. A
 *   lower number makes the node refuse the newer ones.
 * - A transaction's accounts are listed the way its token balances index
 *   them: the static keys, then the writable and the read-only addresses
 *   loaded from lookup tables. A block read with accounts only lists them
 *   in that order already (checked on mainnet 2026-11-10).
 * - A transaction comes with every instruction that ran in it, the ones
 *   other programs called included: they are kept whole where logs are cut
 *   off. A block read with accounts only has none; a block read whole has
 *   them for every transaction, as each would come by itself.
 * - Who led a slot is asked the same way for every slot: the leader
 *   schedule, and the block's fee reward once the schedule no longer names
 *   it. So two slots of one validator compare equal.
 * - Requests are spaced out, and a node that answers "too many requests" is
 *   asked again after a pause, a few times. The spacing is one for the
 *   whole process and each RPC URL: a plan's limit is shared by everything
 *   that reads, however many readings run at once.
 * - A node that doesn't answer a request within 30 seconds has failed it:
 *   requests go out one after the other, so one that hangs would hold every
 *   reading behind it.
 *
 * Nothing here logs. An RPC error is passed on as it is: the caller keeps
 * its text out of every answer and log (the server's RPC URL may carry an
 * API key).
 */

// ---------------------------------------------------------------- what the node returns

/** A token account's amount in a transaction's metadata. */
type RpcTokenBalance = {
  accountIndex: number;
  uiTokenAmount: { amount: string };
};

/** An instruction as the "json" encoding gives it: its accounts by index, its data in base58. */
type RpcInstruction = {
  programIdIndex: number;
  accounts: readonly number[];
  data: string;
};

/** A transaction's metadata, as far as it is read here. */
type RpcMeta = {
  err: unknown;
  preTokenBalances?: readonly RpcTokenBalance[] | null;
  postTokenBalances?: readonly RpcTokenBalance[] | null;
  logMessages?: readonly string[] | null;
  loadedAddresses?: {
    writable: readonly Address[];
    readonly: readonly Address[];
  } | null;
  /** The instructions other programs called, under the index of the transaction's own instruction they ran in. */
  innerInstructions?:
    | readonly { index: number; instructions: readonly RpcInstruction[] }[]
    | null;
};

/** `getTransaction` with the "json" encoding. */
export type RpcTransaction = {
  slot: bigint;
  blockTime: bigint | null;
  meta: RpcMeta | null;
  transaction: {
    message: {
      accountKeys: readonly Address[];
      instructions?: readonly RpcInstruction[] | null;
    };
  };
};

/** `getBlock` with `transactionDetails: "full"` and the "json" encoding: every transaction as `getTransaction` gives it. */
export type RpcFullBlock = {
  blockTime: bigint | null;
  transactions: readonly {
    meta: RpcMeta | null;
    transaction: RpcTransaction["transaction"] & {
      signatures: readonly Signature[];
    };
  }[];
};

/** `getBlock` with `transactionDetails: "accounts"` and rewards. */
export type RpcBlock = {
  blockTime: bigint | null;
  rewards?: readonly { pubkey: Address; rewardType: string | null }[] | null;
  transactions: readonly {
    meta: RpcMeta | null;
    transaction: {
      signatures: readonly Signature[];
      accountKeys: readonly { pubkey: Address }[];
    };
  }[];
};

/** A list the node didn't give stays null: it says nothing, where an empty one says there was nothing. */
const balances = (
  list: readonly RpcTokenBalance[] | null | undefined
): WatchTokenBalance[] | null =>
  list
    ? list.map((balance) => ({
        accountIndex: balance.accountIndex,
        amount: BigInt(balance.uiTokenAmount.amount),
      }))
    : null;

const base58 = getBase58Encoder();

/**
 * Every instruction that ran: each of the transaction's own, followed by
 * the ones called inside it. null if the node gave no list of the called
 * ones, or an instruction names an account the transaction doesn't have:
 * then what ran can't be told.
 */
function instructionsOf(
  accountKeys: readonly Address[],
  own: readonly RpcInstruction[] | null | undefined,
  inner: RpcMeta["innerInstructions"]
): WatchInstruction[] | null {
  if (!own || !inner) return null;
  const all: WatchInstruction[] = [];
  const add = (instruction: RpcInstruction): boolean => {
    const programAddress = accountKeys[instruction.programIdIndex];
    const accounts = instruction.accounts.map((index) => accountKeys[index]);
    if (!programAddress || accounts.some((account) => !account)) return false;
    let data: Uint8Array;
    try {
      data = new Uint8Array(base58.encode(instruction.data));
    } catch {
      return false;
    }
    all.push({ programAddress, accounts, data });
    return true;
  };
  for (let index = 0; index < own.length; index++) {
    if (!add(own[index])) return null;
    for (const group of inner)
      if (group.index === index)
        for (const called of group.instructions) if (!add(called)) return null;
  }
  return all;
}

function watchTransaction(
  signature: Signature,
  slot: bigint,
  blockTime: bigint | null,
  accountKeys: readonly Address[],
  meta: RpcMeta | null,
  instructions: WatchInstruction[] | null
): WatchTransaction {
  return {
    signature,
    slot,
    blockTime,
    // Without its metadata nothing can be said of it: not that it failed,
    // and nothing of its logs, balances or instructions either.
    failed: meta !== null && meta.err !== null,
    accountKeys,
    preTokenBalances: balances(meta?.preTokenBalances),
    postTokenBalances: balances(meta?.postTokenBalances),
    logMessages: meta?.logMessages ?? null,
    instructions,
  };
}

/** A transaction as `getTransaction` returned it, in the watch's and the reader's form. */
export function toWatchTransaction(
  signature: Signature,
  found: RpcTransaction
): WatchTransaction {
  const loaded = found.meta?.loadedAddresses;
  const accountKeys = [
    ...found.transaction.message.accountKeys,
    ...(loaded?.writable ?? []),
    ...(loaded?.readonly ?? []),
  ];
  return watchTransaction(
    signature,
    found.slot,
    found.blockTime,
    accountKeys,
    found.meta,
    found.meta
      ? instructionsOf(
          accountKeys,
          found.transaction.message.instructions,
          found.meta.innerInstructions
        )
      : null
  );
}

/**
 * Every transaction of a block as `getBlock` returned it whole, in the
 * block's own order, each as `toWatchTransaction` gives it.
 */
export function toWatchTransactions(
  slot: bigint,
  found: RpcFullBlock
): WatchTransaction[] {
  return found.transactions.map(({ meta, transaction }) =>
    toWatchTransaction(transaction.signatures[0], {
      slot,
      blockTime: found.blockTime,
      meta,
      transaction,
    })
  );
}

/**
 * A block as `getBlock` returned it with accounts only, in the watch's form.
 * `leader` is the account its fees were paid to: the validator that produced
 * it (`createChainHistory` asks the leader schedule first).
 */
export function toWatchBlock(slot: bigint, found: RpcBlock): WatchBlock {
  const fee = (found.rewards ?? []).find(
    (reward) => reward.rewardType === "Fee"
  );
  return {
    slot,
    blockTime: found.blockTime,
    leader: fee?.pubkey ?? null,
    transactions: found.transactions.map(({ transaction, meta }) => ({
      ...watchTransaction(
        transaction.signatures[0],
        slot,
        found.blockTime,
        // Static keys first, then the loaded ones, as the node lists them.
        transaction.accountKeys.map(({ pubkey }) => pubkey),
        meta,
        // A block read with accounts only carries no instructions…
        null
      ),
      // …and no logs.
      logMessages: null,
    })),
  };
}

// ---------------------------------------------------------------- asking the node

/** The node's ways of saying it has no block for a slot: skipped, not there yet, or pruned. */
const NO_BLOCK = [
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_NOT_AVAILABLE,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SLOT_SKIPPED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_LONG_TERM_STORAGE_SLOT_SKIPPED,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_CLEANED_UP,
] as const;

const isNoBlock = (error: unknown): boolean =>
  NO_BLOCK.some((code) => isSolanaError(error, code));

const isTooManyRequests = (error: unknown): boolean =>
  isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) &&
  error.context.statusCode === 429;

/** The least time between two requests: 8 a second, under what small RPC plans allow. */
export const REQUEST_SPACING_MS = 125;
/** The pauses before a request the node refused as one too many is sent again. */
export const TOO_MANY_REQUESTS_PAUSES_MS = [1_000, 2_000, 4_000, 8_000];
/** How long the node gets for one request. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** A request the node didn't answer in time. Its text names no URL. */
export class RequestTimeoutError extends Error {
  constructor() {
    super("The node didn't answer in time");
    this.name = "RequestTimeoutError";
  }
}

/** Sends a request; `abortSignal` ends it when its time is up. */
export type PacedSender = <T>(
  request: (abortSignal: AbortSignal) => Promise<T>
) => Promise<T>;

/**
 * Sends requests one after the other, spaced out, and sends one again after
 * a pause when the node answers "too many requests". Any other error, and
 * that one after the last pause, is passed on. A request the node doesn't
 * answer in time is given up (`RequestTimeoutError`), whether or not it
 * heeds its abort signal, so the ones behind it go on.
 */
export function createPacedSender(
  options: {
    spacingMs?: number;
    pausesMs?: readonly number[];
    timeoutMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): PacedSender {
  const spacingMs = options.spacingMs ?? REQUEST_SPACING_MS;
  const pausesMs = options.pausesMs ?? TOO_MANY_REQUESTS_PAUSES_MS;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  /** When the next request may leave. */
  let free = 0;
  /** One request at a time, in the order they were asked for. */
  let queue: Promise<unknown> = Promise.resolve();

  /** The request's answer, or `RequestTimeoutError` once its time is up. */
  async function inTime<T>(
    request: (abortSignal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new RequestTimeoutError());
        controller.abort();
      }, timeoutMs);
    });
    // Whoever waits for `late` waits for it in the race below. Should its
    // time ever run out with nobody waiting, that mustn't end the process.
    late.catch(() => {});
    try {
      // Inside the `try`: a request can throw before it returns a promise
      // (the RPC library does, for a slot too large to send), and the timer
      // has to be cleared then too. Left armed, it would reject `late` long
      // after the caller had its error.
      const answer = request(controller.signal);
      // What a request given up brings later mustn't end as an unhandled rejection.
      answer.catch(() => {});
      return await Promise.race([answer, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function attempt<T>(
    request: (abortSignal: AbortSignal) => Promise<T>
  ): Promise<T> {
    for (let tries = 0; ; tries++) {
      const wait = free - now();
      if (wait > 0) await sleep(wait);
      free = now() + spacingMs;
      try {
        return await inTime(request);
      } catch (error) {
        if (!isTooManyRequests(error) || tries >= pausesMs.length) throw error;
        await sleep(pausesMs[tries]);
      }
    }
  }

  return function send<T>(
    request: (abortSignal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const result = queue.then(() => attempt(request));
    // The next request waits for this one, whether it worked or not.
    queue = result.catch(() => {});
    return result;
  };
}

/** This process's sender for each RPC URL, made on first use. */
const senders = new Map<string, PacedSender>();

/**
 * The one sender this process has for `rpcUrl`: every reading that asks the
 * same node waits in the same line, so together they send no faster than
 * one would.
 */
export function sharedPacedSender(rpcUrl: string): PacedSender {
  let sender = senders.get(rpcUrl);
  if (!sender) {
    sender = createPacedSender();
    senders.set(rpcUrl, sender);
  }
  return sender;
}

/**
 * A sender that waits in `line` as one reader, however many readings use
 * it: its requests enter the line one at a time, each once the one before
 * it has been answered. So all that is read through it takes no more of the
 * line than any single other reading does.
 *
 * For readings that anyone can set off and make long: a token's trades are
 * read when a page asks, and every transaction that names a pool costs a
 * request (pool-trades.ts). Without this, many of them at once would leave
 * the line's other readings, Bench's own events and its pulls, a share
 * that shrinks with every token being read.
 */
export function asOneReader(line: PacedSender): PacedSender {
  /** One request of this reader's in the line at a time, in the order asked for. */
  let queue: Promise<unknown> = Promise.resolve();
  return function send<T>(
    request: (abortSignal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const result = queue.then(() => line(request));
    // The next one waits for this one, whether it worked or not.
    queue = result.catch(() => {});
    return result;
  };
}

const FINALIZED = { commitment: "finalized" } as const;
const VERSIONS = { maxSupportedTransactionVersion: 1 } as const;

/** An account as it is finalized. */
export type FinalizedAccount = { owner: Address; data: Uint8Array };

/** What the reader and the watch ask, and an account as it is finalized. */
export type ChainHistory = TokenEventsRpc &
  PullWatchRpc & {
    /**
     * An account at "finalized", the commitment everything else here is
     * read at: null if it doesn't exist. The app's other readers read at
     * "confirmed", which can be a few seconds ahead.
     */
    account(address: Address): Promise<FinalizedAccount | null>;
    /**
     * Several accounts at "finalized" in one request, in the order asked:
     * null where none exists. At most 100, the node's own limit.
     */
    accounts(
      addresses: readonly Address[]
    ): Promise<(FinalizedAccount | null)[]>;
  };

/**
 * The chain's history for SOLANA_RPC_URL (may carry an API key: never put
 * its errors in a log or a result). `send` is how its requests go out:
 * this process's one sender for the URL unless a test passes its own.
 */
export function createChainHistory(
  rpcUrl: string,
  send: PacedSender = sharedPacedSender(rpcUrl)
): ChainHistory {
  const rpc = createSolanaRpc(rpcUrl);
  const base64 = getBase64Encoder();

  async function signatures(
    address: Address,
    before: Signature | null,
    limit: number
  ): Promise<WatchSignature[]> {
    const found = await send((abortSignal) =>
      rpc
        .getSignaturesForAddress(address, {
          ...FINALIZED,
          limit,
          ...(before ? { before } : {}),
        })
        .send({ abortSignal })
    );
    return found.map((entry) => ({
      signature: entry.signature,
      slot: entry.slot,
      blockTime: entry.blockTime,
      failed: entry.err !== null,
    }));
  }

  /** A slot's leader from the leader schedule, which answers for the current epoch and the next; null otherwise. */
  async function leaderFromSchedule(slot: bigint): Promise<Address | null> {
    try {
      const [leader] = await send((abortSignal) =>
        rpc.getSlotLeaders(slot, 1).send({ abortSignal })
      );
      return leader ?? null;
    } catch (error) {
      // A node that is asked too much, or doesn't answer, hasn't said that
      // the schedule doesn't name the slot.
      if (isTooManyRequests(error) || error instanceof RequestTimeoutError)
        throw error;
      return null;
    }
  }

  /** The block's producer from its rewards alone; null if the node has no block there. */
  async function leaderFromBlock(slot: bigint): Promise<Address | null> {
    try {
      const block = await send((abortSignal) =>
        rpc
          .getBlock(slot, {
            ...FINALIZED,
            ...VERSIONS,
            transactionDetails: "none",
            rewards: true,
          })
          .send({ abortSignal })
      );
      if (!block) return null;
      return toWatchBlock(slot, {
        blockTime: block.blockTime,
        rewards: block.rewards,
        transactions: [],
      }).leader;
    } catch (error) {
      if (isNoBlock(error)) return null;
      throw error;
    }
  }

  return {
    signatures,
    signaturesBefore: (address, before, limit) =>
      signatures(address, before, limit),

    async account(address) {
      const { value } = await send((abortSignal) =>
        rpc
          .getAccountInfo(address, { ...FINALIZED, encoding: "base64" })
          .send({ abortSignal })
      );
      return value
        ? {
            owner: value.owner,
            data: new Uint8Array(base64.encode(value.data[0])),
          }
        : null;
    },

    async accounts(addresses) {
      if (addresses.length === 0) return [];
      const { value } = await send((abortSignal) =>
        rpc
          .getMultipleAccounts([...addresses], {
            ...FINALIZED,
            encoding: "base64",
          })
          .send({ abortSignal })
      );
      return value.map((account) =>
        account
          ? {
              owner: account.owner,
              data: new Uint8Array(base64.encode(account.data[0])),
            }
          : null
      );
    },

    async transaction(signature) {
      const found = await send((abortSignal) =>
        rpc
          .getTransaction(signature, {
            ...FINALIZED,
            ...VERSIONS,
            encoding: "json",
          })
          .send({ abortSignal })
      );
      return found
        ? toWatchTransaction(signature, found as unknown as RpcTransaction)
        : null;
    },

    async block(slot) {
      try {
        const found = await send((abortSignal) =>
          rpc
            .getBlock(slot, {
              ...FINALIZED,
              ...VERSIONS,
              transactionDetails: "accounts",
              rewards: true,
            })
            .send({ abortSignal })
        );
        if (!found) return null;
        const block = toWatchBlock(slot, found as unknown as RpcBlock);
        // Asked as `leader` asks for any other slot, so the validator of the
        // pull's block and of a slot before it are named the same way: the
        // schedule first, the block's fee reward once it no longer answers.
        return {
          ...block,
          leader: (await leaderFromSchedule(slot)) ?? block.leader,
        };
      } catch (error) {
        if (isNoBlock(error)) return null;
        throw error;
      }
    },

    async blockTransactions(slot) {
      try {
        const found = await send((abortSignal) =>
          rpc
            .getBlock(slot, {
              ...FINALIZED,
              ...VERSIONS,
              encoding: "json",
              transactionDetails: "full",
              rewards: false,
            })
            .send({ abortSignal })
        );
        return found
          ? toWatchTransactions(slot, found as unknown as RpcFullBlock)
          : null;
      } catch (error) {
        if (isNoBlock(error)) return null;
        throw error;
      }
    },

    async blockSlots(start, end) {
      return await send((abortSignal) =>
        rpc.getBlocks(start, end, FINALIZED).send({ abortSignal })
      );
    },

    async leader(slot) {
      // An older slot's producer, which the schedule no longer names, is
      // read from its block's fee reward.
      return (await leaderFromSchedule(slot)) ?? (await leaderFromBlock(slot));
    },
  };
}

/** How many transactions and how many whole blocks a run keeps of what it has read. */
export const KEPT_TRANSACTIONS = 2_000;
export const KEPT_BLOCKS = 4;

/**
 * The same history, with the transactions and whole blocks it has read kept
 * for as long as it is used: one run of the job.
 *
 * Anyone can name many tokens' launch records in one transaction, which
 * puts that transaction on each of those tokens' lists. Kept, it is asked
 * for once in a run and not once per token; the same goes for a block a
 * crowded slot is read from. What is finalized never changes, so a kept
 * answer is the node's answer. What the node didn't serve isn't kept: it
 * may serve it a moment later. The oldest answers go first once there are
 * more than the limits.
 */
export function withReadCache<
  History extends Pick<ChainHistory, "transaction" | "blockTransactions">,
>(
  history: History,
  limits: { transactions?: number; blocks?: number } = {}
): History {
  const keep = <Key, Value>(most: number) => {
    const kept = new Map<Key, Value>();
    return {
      get: (key: Key) => kept.get(key),
      set(key: Key, value: Value) {
        if (most <= 0) return;
        kept.set(key, value);
        if (kept.size > most) kept.delete(kept.keys().next().value as Key);
      },
    };
  };
  const transactions = keep<Signature, WatchTransaction>(
    limits.transactions ?? KEPT_TRANSACTIONS
  );
  const blocks = keep<bigint, readonly WatchTransaction[]>(
    limits.blocks ?? KEPT_BLOCKS
  );
  return {
    ...history,
    async transaction(signature: Signature) {
      const kept = transactions.get(signature);
      if (kept) return kept;
      const found = await history.transaction(signature);
      if (found) transactions.set(signature, found);
      return found;
    },
    async blockTransactions(slot: bigint) {
      const kept = blocks.get(slot);
      if (kept) return kept;
      const found = await history.blockTransactions(slot);
      if (found) blocks.set(slot, found);
      return found;
    },
  };
}
