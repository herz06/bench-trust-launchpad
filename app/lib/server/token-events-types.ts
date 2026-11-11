import "server-only";
import type { Address, Signature } from "@solana/kit";

/**
 * What the reader of Bench's own events (token-events.ts) and the pull watch
 * (pull-watch.ts) share: the events as they are read from a transaction,
 * the rows as they are stored, and what the watch asks the chain
 * (docs/docs-index.md, step 8; docs/creator-withdrawal-model.md, Pull without
 * warning 7).
 *
 * Nothing here holds a wallet, a member or a lookup hash
 * (docs/connections-and-approvals.md, Storage, rule 6): a transaction is
 * named by its signature, and whoever signed it is found on the chain.
 */

// ---------------------------------------------------------------- events, as read from logs

/**
 * One of Bench's events, read from Bench's own call frame in a transaction's
 * logs (program-logs.ts). Only the kinds the reader stores, and only the
 * fields it uses.
 */
export type ParsedBenchEvent =
  | {
      kind: "pulled";
      mint: Address;
      /** The owner's pulls of this token so far, this one included. */
      pulls: number;
      /** Lamports paid into the owner's wallet. */
      paid: bigint;
      /** Lamports that are the owner's but stayed in the token's SOL vault. */
      kept: bigint;
      /** The position's fees this pull claimed, and Bench's half of them. */
      feesClaimed: bigint;
      benchFees: bigint;
      /** Vault tokens the price drop sold. */
      tokensSold: bigint;
      /** Whether the restart is owed to `reseed`. */
      restartPending: boolean;
    }
  | {
      kind: "reseeded";
      mint: Address;
      /** Vault tokens the finishing sell sold, and the lamports it brought. */
      tokensSold: bigint;
      lamports: bigint;
    }
  | {
      kind: "fees_claimed";
      mint: Address;
      /** The position's fees this claim took out of the pool, and Bench's half. */
      feesClaimed: bigint;
      benchFees: bigint;
      /** Lamports paid into the owner's wallet. */
      paid: bigint;
    }
  | {
      kind: "fees_collected";
      mint: Address;
      /** The position's fees this collection took out of the pool, and Bench's half. */
      feesClaimed: bigint;
      benchFees: bigint;
      /** The owner's half, left in the token's SOL vault. */
      kept: bigint;
    };

/** What a transaction's logs say of Bench's events. */
export type ParsedLogs = {
  /** The events from Bench's own frames, in the order they were logged. */
  events: ParsedBenchEvent[];
  /**
   * False if the logs were cut off or their frames don't add up: then
   * `events` holds what was read before that, and nothing can be concluded
   * from an event being absent.
   */
  readable: boolean;
};

/**
 * One instruction of Bench's that ran for a token in a landed transaction:
 * a pull, a restart `reseed` finished, a fee claim or a collection
 * (program-actions.ts).
 */
export type BenchAction = {
  kind: ParsedBenchEvent["kind"];
  /**
   * The event the program emitted for it. null where the transaction's logs
   * don't give it: they were cut off, or they don't say what the
   * instructions say. That it ran is known all the same. A collection is
   * the exception: where the logs don't give its event, this holds the
   * amounts of the transfers the instruction itself made, which are the
   * event's.
   */
  event: ParsedBenchEvent | null;
};

/** What Bench's program did for one token in one landed transaction. */
export type BenchActions = {
  /** In the order they ran. */
  actions: BenchAction[];
  /**
   * True if it can't be told: the node gave no instructions and the logs
   * can't vouch for themselves, or the logs show an event of the token that
   * no instruction accounts for. A person has to look at the transaction.
   */
  unreadable: boolean;
};

// ---------------------------------------------------------------- events, as stored

/**
 * A stored row's kind: what Bench's program did, or `unreadable` for a
 * transaction of which that can't be told (see `BenchActions`).
 */
export type TokenEventKind = ParsedBenchEvent["kind"] | "unreadable";

/**
 * One row of `token_events`. Amounts are lamports, tokens are base units.
 *
 * A row of one of the four kinds stands for an instruction that ran. Its
 * amounts are the program's own event's; all of them are null where the
 * logs didn't give that event, except a collection's, which are then what
 * its own transfers moved (`BenchAction`).
 */
export type StoredTokenEvent = {
  /** The token's mint. One transaction can hold rows of several tokens. */
  mint: Address;
  signature: Signature;
  /** The row's place among the token's rows of its transaction, from 0. */
  ordinal: number;
  kind: TokenEventKind;
  slot: bigint;
  /** Unix seconds, as the block has it. */
  blockTime: bigint;
  /** `pulled`: which pull of this token it was, from 1. */
  pullNumber: number | null;
  /** `pulled`, `fees_claimed`: lamports paid into the owner's wallet. */
  paidLamports: bigint | null;
  /** `pulled`, `fees_collected`: the owner's lamports left in the token's SOL vault. */
  keptLamports: bigint | null;
  /** `pulled`, `fees_claimed`, `fees_collected`: the position's fees taken out of the pool. */
  feesLamports: bigint | null;
  /** The same three: Bench's half of those fees. */
  benchFeesLamports: bigint | null;
  /** `pulled`, `reseeded`: vault tokens sold. */
  tokensSold: bigint | null;
  /** `reseeded`: lamports the finishing sell brought. */
  reseedLamports: bigint | null;
  /** `pulled`: whether the restart was left to `reseed`. */
  restartPending: boolean | null;
};

/**
 * How far a token's transactions have been read: every slot up to `slot`,
 * each of them whole. `signature` names a transaction of that slot, for a
 * person who looks; the reader goes by the slot alone.
 */
export type TokenEventCursor = {
  mint: Address;
  signature: Signature;
  slot: bigint;
};

// ---------------------------------------------------------------- the pull watch

/** A pull to check: a stored `pulled` event with its pool's vaults. */
export type PullToCheck = {
  signature: Signature;
  slot: bigint;
  /** Unix seconds. */
  blockTime: bigint;
  mint: Address;
  /** The pool's token vault (token A) and its wrapped-SOL vault (token B). */
  tokenVault: Address;
  solVault: Address;
  /** What the pull paid the owner and what it left for them in the token's SOL vault. */
  paidLamports: bigint;
  keptLamports: bigint;
};

/** A token account's amount before and after a transaction, by its index among the accounts. */
export type WatchTokenBalance = { accountIndex: number; amount: bigint };

/** One instruction that ran in a transaction: one of its own, or one another program called. */
export type WatchInstruction = {
  programAddress: Address;
  accounts: readonly Address[];
  data: Uint8Array;
};

/** A landed transaction, as far as the reader and the watch read it. */
export type WatchTransaction = {
  signature: Signature;
  slot: bigint;
  /** Unix seconds; null if the node doesn't say. */
  blockTime: bigint | null;
  failed: boolean;
  /**
   * Every account of the transaction in the order the balances index them:
   * the static keys, then the writable and the read-only ones loaded from
   * lookup tables. The first is the fee payer.
   */
  accountKeys: readonly Address[];
  /**
   * The token accounts' amounts before and after the transaction. A node
   * records them only for a transaction that names a token program, and
   * only for the accounts that are token accounts at that moment: an account
   * without an entry on either side had no amount the transaction could
   * have changed. null if the node gave no list at all, which says nothing.
   */
  preTokenBalances: readonly WatchTokenBalance[] | null;
  postTokenBalances: readonly WatchTokenBalance[] | null;
  /** null where the node gives none (a block read with accounts only). */
  logMessages: readonly string[] | null;
  /**
   * Every instruction that ran, the transaction's own and the ones other
   * programs called. Unlike the logs they are never cut off. null where the
   * node gives none: a block read with accounts only, or a transaction it
   * kept no inner instructions of.
   */
  instructions: readonly WatchInstruction[] | null;
};

/** A block, as far as the watch reads it. */
export type WatchBlock = {
  slot: bigint;
  /** Unix seconds; null if the node doesn't say. */
  blockTime: bigint | null;
  /** The validator that produced it, by identity; null if it can't be told. */
  leader: Address | null;
  /** Every transaction in the block's own order, without logs. */
  transactions: readonly WatchTransaction[];
};

/** One entry of an address's transaction list. */
export type WatchSignature = {
  signature: Signature;
  slot: bigint;
  /** Unix seconds; null if the node doesn't say. */
  blockTime: bigint | null;
  failed: boolean;
};

/**
 * What the watch asks the server's RPC, all of it finalized; tests replace
 * it. An RPC error is passed on as it is: the caller keeps its text out of
 * every answer and log (the server's RPC URL may carry an API key).
 */
export type PullWatchRpc = {
  /** The block of `slot` with every transaction's accounts and token balances; null if the node doesn't serve it. */
  block(slot: bigint): Promise<WatchBlock | null>;
  /** The slots that have a block, from `start` to `end` inclusive, ascending. */
  blockSlots(start: bigint, end: bigint): Promise<readonly bigint[]>;
  /** The transactions naming `address` that came before `before`, newest first, at most `limit`. */
  signaturesBefore(
    address: Address,
    before: Signature,
    limit: number
  ): Promise<readonly WatchSignature[]>;
  /** A transaction with its logs; null if the node doesn't serve it. */
  transaction(signature: Signature): Promise<WatchTransaction | null>;
  /** The validator that led `slot`, by identity; null if it can't be told anymore. */
  leader(slot: bigint): Promise<Address | null>;
};

/** A transaction that took SOL out of a pool before a pull. */
export type PullOutflow = {
  signature: Signature;
  slot: bigint;
  /** Unix seconds; null if the node doesn't say. */
  blockTime: bigint | null;
  /**
   * Its place in its block, where the check read that block whole: the
   * pull's own, or one of the window's where the window was read block by
   * block. null where it came from the SOL vault's transaction list, which
   * doesn't say.
   */
  txIndex: number | null;
  /** The validator that led its slot; null if it can't be told. */
  leader: Address | null;
  /**
   * Lamports that left the pool's SOL vault, less what Bench's own events in
   * the same transaction account for (a fee claim, a collection, a restart).
   * Always more than 0.
   */
  solOutLamports: bigint;
  /**
   * How the pool's token vault changed in the same transaction, in base
   * units: up for a sell, down where liquidity was withdrawn.
   */
  tokenDelta: bigint;
};

/** A finished check of one pull: the facts, from which the verdict is worked out when it is reported. */
export type PullCheck = {
  pullSignature: Signature;
  mint: Address;
  slot: bigint;
  /** The pull's place in its block. */
  txIndex: number;
  /** The validator that produced the pull's block; null if it can't be told. */
  leader: Address | null;
  /**
   * The first slot of the 151 blocks before the pull, as long as its
   * blockhash can have lived; null if the pull didn't come through Bench
   * (another fee payer), so nothing is known of how long it existed.
   */
  windowStartSlot: bigint | null;
  /**
   * Unix seconds: from when on everything before the pull was read. The
   * 10 minutes of context before it, or later where a limit cut the
   * context short or the window was read block by block.
   */
  contextStartTime: bigint;
  /**
   * Every outflow up to the pull, oldest first: from the context's start, or
   * from the window's where that reaches further back.
   */
  outflows: PullOutflow[];
};

/** Where Bench's events and the pull checks are kept; tests replace it. */
export type TokenEventStore = {
  /** null if nothing of this token was read yet. */
  cursor(mint: Address): Promise<TokenEventCursor | null>;
  /**
   * Stores a slot's events and moves the token's cursor to that slot, as
   * one step. Events already stored are left as they are, and the ones given
   * keep the order they are given in; the cursor never moves back. Returns
   * the events that were new.
   */
  record(
    cursor: TokenEventCursor,
    events: readonly StoredTokenEvent[]
  ): Promise<StoredTokenEvent[]>;
  /** A token's stored events, oldest first. */
  events(mint: Address): Promise<StoredTokenEvent[]>;
  /**
   * A token's newest pulls, at most `limit` of them, oldest first, and how
   * many of its pulls are stored in all.
   */
  pulls(
    mint: Address,
    limit: number
  ): Promise<{ pulls: StoredTokenEvent[]; stored: number }>;
  /**
   * The rows a person has to look at, oldest first: the `unreadable` ones,
   * and the events stored without their amounts.
   */
  flagged(): Promise<StoredTokenEvent[]>;
  /**
   * The stored pulls that have no check yet, oldest first. A check is of a
   * pull's transaction and its token's pool, so two pulls of one token in
   * one transaction come as one.
   */
  uncheckedPulls(): Promise<StoredTokenEvent[]>;
  /** Stores a finished check; a pull already checked keeps its first check. */
  recordCheck(check: PullCheck): Promise<void>;
  /** Every stored check with its pull, oldest first. */
  checks(): Promise<{ pull: StoredTokenEvent; check: PullCheck }[]>;
};
