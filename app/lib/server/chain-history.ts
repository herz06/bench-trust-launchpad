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
 * transaction's accounts and token balances, and who led a slot.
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
 *   off. A block read with accounts only has none.
 * - Who led a slot is asked the same way for every slot: the leader
 *   schedule, and the block's fee reward once the schedule no longer names
 *   it. So two slots of one validator compare equal.
 * - Requests are spaced out, and a node that answers "too many requests" is
 *   asked again after a pause, a few times.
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

/**
 * Sends requests one after the other, spaced out, and sends one again after
 * a pause when the node answers "too many requests". Any other error, and
 * that one after the last pause, is passed on.
 */
export function createPacedSender(
  options: {
    spacingMs?: number;
    pausesMs?: readonly number[];
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {}
) {
  const spacingMs = options.spacingMs ?? REQUEST_SPACING_MS;
  const pausesMs = options.pausesMs ?? TOO_MANY_REQUESTS_PAUSES_MS;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  /** When the next request may leave. */
  let free = 0;
  /** One request at a time, in the order they were asked for. */
  let queue: Promise<unknown> = Promise.resolve();

  async function attempt<T>(request: () => Promise<T>): Promise<T> {
    for (let tries = 0; ; tries++) {
      const wait = free - now();
      if (wait > 0) await sleep(wait);
      free = now() + spacingMs;
      try {
        return await request();
      } catch (error) {
        if (!isTooManyRequests(error) || tries >= pausesMs.length) throw error;
        await sleep(pausesMs[tries]);
      }
    }
  }

  return function send<T>(request: () => Promise<T>): Promise<T> {
    const result = queue.then(() => attempt(request));
    // The next request waits for this one, whether it worked or not.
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
  };

/** The chain's history for SOLANA_RPC_URL (may carry an API key: never put its errors in a log or a result). */
export function createChainHistory(rpcUrl: string): ChainHistory {
  const rpc = createSolanaRpc(rpcUrl);
  const send = createPacedSender();
  const base64 = getBase64Encoder();

  async function signatures(
    address: Address,
    before: Signature | null,
    limit: number
  ): Promise<WatchSignature[]> {
    const found = await send(() =>
      rpc
        .getSignaturesForAddress(address, {
          ...FINALIZED,
          limit,
          ...(before ? { before } : {}),
        })
        .send()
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
      const [leader] = await send(() => rpc.getSlotLeaders(slot, 1).send());
      return leader ?? null;
    } catch (error) {
      if (isTooManyRequests(error)) throw error;
      return null;
    }
  }

  /** The block's producer from its rewards alone; null if the node has no block there. */
  async function leaderFromBlock(slot: bigint): Promise<Address | null> {
    try {
      const block = await send(() =>
        rpc
          .getBlock(slot, {
            ...FINALIZED,
            ...VERSIONS,
            transactionDetails: "none",
            rewards: true,
          })
          .send()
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
      const { value } = await send(() =>
        rpc.getAccountInfo(address, { ...FINALIZED, encoding: "base64" }).send()
      );
      return value
        ? {
            owner: value.owner,
            data: new Uint8Array(base64.encode(value.data[0])),
          }
        : null;
    },

    async transaction(signature) {
      const found = await send(() =>
        rpc
          .getTransaction(signature, {
            ...FINALIZED,
            ...VERSIONS,
            encoding: "json",
          })
          .send()
      );
      return found
        ? toWatchTransaction(signature, found as unknown as RpcTransaction)
        : null;
    },

    async block(slot) {
      try {
        const found = await send(() =>
          rpc
            .getBlock(slot, {
              ...FINALIZED,
              ...VERSIONS,
              transactionDetails: "accounts",
              rewards: true,
            })
            .send()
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

    async blockSlots(start, end) {
      return await send(() => rpc.getBlocks(start, end, FINALIZED).send());
    },

    async leader(slot) {
      // An older slot's producer, which the schedule no longer names, is
      // read from its block's fee reward.
      return (await leaderFromSchedule(slot)) ?? (await leaderFromBlock(slot));
    },
  };
}
