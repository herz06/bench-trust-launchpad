import { getBase58Encoder, type Address, type Signature } from "@solana/kit";

/**
 * A landed transaction as `getTransaction` gives it with the "json"
 * encoding, and the form Bench reads it in: on the server, for the reader of
 * Bench's events, the pull watch and a pool's trades
 * (app/lib/server/chain-history.ts), and in a member's own browser, for what
 * their tokens cost (app/lib/portfolio/history.ts; docs/docs-index.md,
 * step 9: a member's own figures are read by their own browser).
 *
 * - A transaction's accounts are listed the way its token balances index
 *   them: the static keys, then the writable and the read-only addresses
 *   loaded from lookup tables.
 * - A transaction comes with every instruction that ran in it, the ones
 *   other programs called included: they are kept whole where logs are cut
 *   off.
 * - Two forms of its token balances. The server's (`WatchTransaction`) keeps
 *   each account's amount and nothing else of what the node records. The
 *   browser's (`ChainTransaction`) also keeps the mint and the owner the node
 *   recorded for each, before and after: whose tokens moved is read from
 *   there.
 *
 * Pure, and no server-only code: the server and the browser convert the
 * same way.
 */

// ---------------------------------------------------------------- what the node returns

/** A token account's amount in a transaction's metadata, with the mint and the owner the node records for it. */
export type RpcTokenBalance = {
  accountIndex: number;
  mint?: Address;
  owner?: Address;
  uiTokenAmount: { amount: string };
};

/** An instruction as the "json" encoding gives it: its accounts by index, its data in base58. */
export type RpcInstruction = {
  programIdIndex: number;
  accounts: readonly number[];
  data: string;
};

/** A transaction's metadata, as far as it is read here. */
export type RpcMeta = {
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

// ---------------------------------------------------------------- the form it is read in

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
   * How many of `accountKeys`, from the first, signed the transaction: one
   * per signature, since a message lists its signers first. Absent where the
   * node's answer didn't say.
   */
  signerCount?: number;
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

/** One entry of an address's transaction list. */
export type WatchSignature = {
  signature: Signature;
  slot: bigint;
  /** Unix seconds; null if the node doesn't say. */
  blockTime: bigint | null;
  failed: boolean;
};

/**
 * A token account's amount, with the mint it is of and the wallet that owns
 * it as the node recorded them at that moment; null where the node didn't
 * say.
 */
export type ChainTokenBalance = WatchTokenBalance & {
  mint: Address | null;
  owner: Address | null;
};

/** A landed transaction as the browser reads it: the server's form, with the token balances' mints and owners. */
export type ChainTransaction = Omit<
  WatchTransaction,
  "preTokenBalances" | "postTokenBalances"
> & {
  /** As `WatchTransaction`'s, each with its mint and owner. */
  preTokenBalances: readonly ChainTokenBalance[] | null;
  postTokenBalances: readonly ChainTokenBalance[] | null;
};

// ---------------------------------------------------------------- the conversion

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

/** An address the node recorded, or null where it recorded none (an empty text is none either). */
const recorded = (value: unknown): Address | null =>
  typeof value === "string" && value !== "" ? (value as Address) : null;

/** The same, with each account's mint and owner. */
const balancesWithOwners = (
  list: readonly RpcTokenBalance[] | null | undefined
): ChainTokenBalance[] | null =>
  list
    ? list.map((balance) => ({
        accountIndex: balance.accountIndex,
        amount: BigInt(balance.uiTokenAmount.amount),
        mint: recorded(balance.mint),
        owner: recorded(balance.owner),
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

/** A transaction in the watch's and the reader's form, from what the node gave for it. */
export function watchTransaction(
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
 * A transaction as `getTransaction` returned it, in the browser's form: the
 * server's, with the mint and the owner the node recorded for each token
 * balance. Throws where an amount isn't a number, as the server's does.
 */
export function toChainTransaction(
  signature: Signature,
  found: RpcTransaction
): ChainTransaction {
  return {
    ...toWatchTransaction(signature, found),
    preTokenBalances: balancesWithOwners(found.meta?.preTokenBalances),
    postTokenBalances: balancesWithOwners(found.meta?.postTokenBalances),
  };
}
