import "server-only";
import {
  createSolanaRpc,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Address,
  type Signature,
} from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  TRANSFER_CHECKED_DISCRIMINATOR,
  TRANSFER_DISCRIMINATOR,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenVaultPda,
  getLaunchRecordDecoder,
  getLaunchRecordSize,
  LAUNCH_RECORD_DISCRIMINATOR,
  PAYOUT_VAULT_SEED,
} from "../../generated/bench";
import {
  toWatchTransaction,
  type PacedSender,
  type RpcTransaction,
} from "./chain-history";
import { findLaunchRecordAddress } from "./launch-chain";
import type { WatchInstruction, WatchSignature } from "./token-events-types";

/**
 * Who came by a live token through its trusted sale: the depositors, read
 * from the payout transactions after the launch, for the owner's list of
 * holders (my-token-handlers.ts; docs/docs-index.md, step 9, part 7).
 *
 * The payout (anchor/programs/bench/src/instructions/payout.rs) pays
 * `[ticket, destination]` pairs and then closes the tickets it paid, so
 * once the payouts are done no ticket is left to read. What stays is what
 * the payouts did, in their transactions:
 *
 * - **A depositor is the owner of a token account the payout vault paid.**
 *   The payout vault (`["payout_vault", mint]` of Bench's program) holds the
 *   tokens the presale bought, and its authority is the token's state, a
 *   program address only Bench's program can sign for. The program moves
 *   tokens out of it in `payout` alone: into each paid ticket's
 *   destination, which it has checked is a token account of the mint owned
 *   by the ticket's depositor, and, with the last batch, the flooring dust
 *   into Bench's token vault. So every Token-program transfer out of the
 *   payout vault, among the instructions that ran in a landed transaction
 *   (its own and the ones other programs called, which a node keeps whole
 *   where logs are cut off), is a payout, and nobody can write one that
 *   isn't. The destination's owner is taken from the transaction's own
 *   record of its token accounts, as they stood after it.
 * - **A pair alone proves nothing.** The program skips a pair whose ticket
 *   is closed, empty or no account at all, without looking at its
 *   destination, and anyone may send a payout: a pair can name any
 *   destination. Only a transfer counts.
 * - **Where the transactions are found:** the payout vault's own list of
 *   transactions. The program writes the vault in the launch (which creates
 *   it and fills it) and in each payout, and the last payout closes it.
 *   Anyone can put a transaction on any address's list; one that failed is
 *   skipped without being read, and one that landed and moved nothing out
 *   of the vault pays nobody.
 * - **One moment for both:** the launch record's count of unpaid tickets
 *   and the vault's list are read at "finalized", the record first. So
 *   every payout the record counts as made is on the list that follows.
 * - **When it is settled.** Once that record says no ticket is unpaid, no
 *   payout can land any more (the vault is closed), and the depositors
 *   found are all there will be: they are kept for good, and never read
 *   again. Every holder who isn't among them came by their tokens another
 *   way only if the depositors are known whole: every transaction of the
 *   list was read, every destination's owner told, and the transfers
 *   account for every ticket the sale had (the token state's `depositors`,
 *   which the launch counted the unpaid tickets from). Otherwise the
 *   depositors found still are depositors, and of everyone else nothing is
 *   said (`settled` stays false). While the payouts are under way it stays
 *   false too: a payout of the last seconds isn't final yet.
 * - **Read when the owner asks, at most once a minute** per token while it
 *   isn't settled, one read at a time, shared by whoever asks meanwhile.
 *   What a read found is kept by transaction, so a transaction is read once
 *   per server: a read after it asks for the list and for what is new on it.
 *   Nothing is read unless somebody asks.
 * - **Bounded:** a read looks at 2,000 entries of the list at the most (two
 *   requests; a sale of some 15,000 depositors), asks for nothing more once
 *   it has run a minute, and an answer waits 3 seconds for it at the most:
 *   past that it is answered with what is kept, and the read goes on. A
 *   longer list is never settled. The depositors of 100 tokens are kept,
 *   the token asked for least recently going first.
 * - **Every request goes through the server's line for its RPC** as other
 *   reads that visitors set off do (chain-history.ts: `sharedPacedSender`
 *   and `asOneReader`, in my-token-runtime.ts), and each has the line's own
 *   time limit.
 *
 * What it costs, for a sale with N depositors, paid out by Bench's launcher
 * 8 to a transaction (launcher.ts: PAYOUT_BATCH_SIZE): one request for the
 * record, one for the list (up to 1,000 entries), one for the launch's
 * transaction and one for each of the ceil(N / 8) payout transactions:
 * ceil(N / 8) + 3 in all (5 for 10 depositors, 16 for 100, 128 for 1,000),
 * once per server for a token whose payouts were done when it was read. A
 * batch the program refused, paid ticket by ticket, adds a transaction per
 * ticket; one that failed adds nothing.
 *
 * Wallets, and never a member: nothing here knows who is behind a wallet
 * (docs/connections-and-approvals.md, Storage 6 and Hidden wallets). A read
 * that fails is logged as one fixed line, `[my-token] payouts: unreadable`,
 * once per failed read: what it threw is dropped, because its text can
 * carry the RPC URL's API key. `depositors` never rejects.
 *
 * In memory, so per server instance, like the rate limits.
 */

// ---------------------------------------------------------------- what is read

/** A landed transaction, as far as its payouts are read from it. */
export type PayoutTransaction = {
  failed: boolean;
  /**
   * Every instruction that ran, the transaction's own and the ones other
   * programs called; null where the node gave none: then what ran can't be
   * told.
   */
  instructions: readonly WatchInstruction[] | null;
  /**
   * The transaction's token accounts as it recorded them: each one's mint,
   * and its owner where the record names one. After the transaction where
   * the account still was one, else before it.
   */
  tokenAccounts: ReadonlyMap<Address, { mint: Address; owner: Address | null }>;
};

/** What the payouts are read from; tests pass their own. Each may reject; an error may carry the RPC URL. */
export type PayoutRpc = {
  /** The token's launch record's count of unpaid tickets, at "finalized"; null while there is no such record there. */
  unpaidTickets(mint: Address): Promise<number | null>;
  /** The transactions naming `address`, newest first: those before `before`, or the newest. At most `limit`, at "finalized". */
  signatures(
    address: Address,
    before: Signature | null,
    limit: number
  ): Promise<readonly WatchSignature[]>;
  /** A transaction at "finalized"; null if the node doesn't serve it. */
  transaction(signature: Signature): Promise<PayoutTransaction | null>;
};

/** The depositors as far as the payouts tell them. Kept for everyone who asks: don't change it. */
export type SaleDepositors = {
  /** The wallets the payouts paid tokens to: each came by them through the trusted sale. */
  wallets: ReadonlySet<Address>;
  /**
   * Every payout there will ever be is among them: whoever holds the token
   * and isn't among `wallets` came by it another way.
   */
  settled: boolean;
};

export type SalePayouts = {
  /**
   * The depositors of a live token's trusted sale (see above). `depositors`
   * is the count of its token state: how many tickets the sale had at its
   * close. Never rejects.
   */
  depositors(token: {
    mint: Address;
    depositors: number;
  }): Promise<SaleDepositors>;
};

/** How many entries one request for a list names: the node's own limit. */
export const PAYOUTS_LIST_PAGE = 1_000;
/** The most entries of the payout vault's list a read looks at. */
export const PAYOUTS_MOST_LISTED = 2_000;
/** The least time between two reads of one token's payouts while they aren't settled. */
export const PAYOUTS_REFRESH_MS = 60_000;
/** How long a read asks for more: past it, it asks for nothing more and has failed. */
export const PAYOUTS_READ_TIMEOUT_MS = 60_000;
/** How long an answer waits for a read under way. */
export const PAYOUTS_WAIT_MS = 3_000;
/** The most tokens whose depositors are kept: beyond that, the one asked for least recently goes. */
export const PAYOUTS_TOKENS_KEPT = 100;

/** The one line a failed read is logged as. */
const UNREADABLE = "[my-token] payouts: unreadable";

// ---------------------------------------------------------------- the token's two vaults

/** The payout vault and Bench's token vault of `mint`: pure address math. */
export async function payoutVaultsOf(
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<{ payoutVault: Address; tokenVault: Address }> {
  const [[payoutVault], [tokenVault]] = await Promise.all([
    getProgramDerivedAddress({
      programAddress,
      seeds: [PAYOUT_VAULT_SEED, getAddressEncoder().encode(mint)],
    }),
    findTokenVaultPda({ mint }, { programAddress }),
  ]);
  return { payoutVault, tokenVault };
}

// ---------------------------------------------------------------- what one transaction paid out

/** What one landed transaction paid out of a token's payout vault. */
export type PaidOut = {
  /** The owners of the token accounts the vault paid, one per transfer, in the order they ran. */
  depositors: Address[];
  /** Transfers out of the vault into a token account whose owner the transaction doesn't record as one of the mint's. */
  unknown: number;
};

/**
 * The Token program's two transfers: the tag, the least data it takes (the
 * amount as a u64 after the tag; TransferChecked has the decimals after
 * that), and the places of the account paid from and the account paid.
 */
const TRANSFERS: readonly {
  tag: number;
  size: number;
  sourceAt: number;
  destinationAt: number;
}[] = [
  // Transfer: source, destination, authority.
  { tag: TRANSFER_DISCRIMINATOR, size: 9, sourceAt: 0, destinationAt: 1 },
  // TransferChecked: source, mint, destination, authority.
  {
    tag: TRANSFER_CHECKED_DISCRIMINATOR,
    size: 10,
    sourceAt: 0,
    destinationAt: 2,
  },
];

/**
 * What `transaction` paid out of the payout vault (see above): pure. Every
 * Token-program transfer out of the vault, wherever it ran, but the one
 * into Bench's token vault (the flooring dust). A transaction that failed
 * paid nothing; null where the node gave no instructions, so what ran
 * can't be told.
 */
export function paidOutOf(
  transaction: PayoutTransaction,
  token: { mint: Address; payoutVault: Address; tokenVault: Address }
): PaidOut | null {
  if (transaction.failed) return { depositors: [], unknown: 0 };
  if (!transaction.instructions) return null;
  const paid: PaidOut = { depositors: [], unknown: 0 };
  for (const { programAddress, accounts, data } of transaction.instructions) {
    // The vault is a classic SPL token account: only that program moves its tokens.
    if (programAddress !== TOKEN_PROGRAM_ADDRESS) continue;
    const transfer = TRANSFERS.find(({ tag }) => tag === data[0]);
    if (
      !transfer ||
      data.length < transfer.size ||
      accounts[transfer.sourceAt] !== token.payoutVault
    )
      continue;
    const destination = accounts[transfer.destinationAt];
    if (destination === token.tokenVault) continue;
    const recorded = destination
      ? transaction.tokenAccounts.get(destination)
      : undefined;
    if (recorded && recorded.mint === token.mint && recorded.owner)
      paid.depositors.push(recorded.owner);
    else paid.unknown += 1;
  }
  return paid;
}

// ---------------------------------------------------------------- the requests

/** A token account's record in a transaction's metadata, as the "json" encoding gives it. */
type RpcTokenBalance = {
  accountIndex: number;
  mint: Address;
  owner?: Address;
};

/** `getTransaction` with the "json" encoding, with the token accounts' mints and owners. */
type RpcPayoutTransaction = RpcTransaction & {
  meta:
    | (NonNullable<RpcTransaction["meta"]> & {
        preTokenBalances?: readonly RpcTokenBalance[] | null;
        postTokenBalances?: readonly RpcTokenBalance[] | null;
      })
    | null;
};

/** A transaction as `getTransaction` returned it, in the form it is read in here. */
export function toPayoutTransaction(
  signature: Signature,
  found: RpcPayoutTransaction
): PayoutTransaction {
  const watched = toWatchTransaction(signature, found);
  const tokenAccounts = new Map<
    Address,
    { mint: Address; owner: Address | null }
  >();
  // Before, then after: what the transaction left has the last word, and a
  // record that names no owner doesn't take the place of one that does.
  for (const list of [
    found.meta?.preTokenBalances,
    found.meta?.postTokenBalances,
  ])
    for (const balance of list ?? []) {
      const account = watched.accountKeys[balance.accountIndex];
      if (!account || typeof balance.mint !== "string") continue;
      const owner =
        typeof balance.owner === "string" && balance.owner !== ""
          ? balance.owner
          : null;
      const earlier = tokenAccounts.get(account);
      if (owner === null && earlier?.owner && earlier.mint === balance.mint)
        continue;
      tokenAccounts.set(account, { mint: balance.mint, owner });
    }
  return {
    failed: watched.failed,
    instructions: watched.instructions,
    tokenAccounts,
  };
}

const FINALIZED = { commitment: "finalized" } as const;

/**
 * The requests above on an RPC URL (which may carry an API key: never log
 * it or its errors), every one of them sent through `send`: the server's
 * line for its RPC, entered as one reader. All at "finalized", the
 * commitment the record and the list are compared at, with transactions of
 * every version Bench sends (chain-history.ts).
 */
export function createPayoutRpc(
  rpcUrl: string,
  send: PacedSender,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): PayoutRpc {
  const rpc = createSolanaRpc(rpcUrl);
  const base64 = getBase64Encoder();
  return {
    async unpaidTickets(mint) {
      const record = await findLaunchRecordAddress(mint, programAddress);
      const { value } = await send((abortSignal) =>
        rpc
          .getAccountInfo(record, { ...FINALIZED, encoding: "base64" })
          .send({ abortSignal })
      );
      if (!value || value.owner !== programAddress) return null;
      const data = new Uint8Array(base64.encode(value.data[0]));
      if (
        data.length !== getLaunchRecordSize() ||
        !LAUNCH_RECORD_DISCRIMINATOR.every((byte, i) => data[i] === byte)
      )
        return null;
      const decoded = getLaunchRecordDecoder().decode(data);
      return decoded.mint === mint ? decoded.unpaidTickets : null;
    },

    async signatures(address, before, limit) {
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
    },

    async transaction(signature) {
      const found = await send((abortSignal) =>
        rpc
          .getTransaction(signature, {
            ...FINALIZED,
            maxSupportedTransactionVersion: 1,
            encoding: "json",
          })
          .send({ abortSignal })
      );
      return found
        ? toPayoutTransaction(
            signature,
            found as unknown as RpcPayoutTransaction
          )
        : null;
    },
  };
}

// ---------------------------------------------------------------- what is kept

/** What is kept of one token. */
type Kept = {
  /** What each landed transaction of the vault's list that has been read paid out, by signature. */
  read: Map<Signature, PaidOut>;
  /** Everyone the payouts read so far paid. */
  wallets: Set<Address>;
  /** The record said no ticket is unpaid, and every landed transaction of the list was read: nothing is read again. */
  final: boolean;
  /** Final, and every payout is accounted for (see above). */
  settled: boolean;
  /** When the last read began, in milliseconds. */
  attemptedAt?: number;
  /** The read under way, if there is one. Never rejects. */
  inFlight?: Promise<void>;
};

/** Whether `done` has ended, or `ms` have passed. */
async function waitAtMost(done: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([done, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The server's depositors over a PayoutRpc; tests pass their own, and a
 * clock they move. The rules are at the top of this file.
 */
export function createSalePayouts(deps: {
  rpc: PayoutRpc;
  /** Default: Bench's program. */
  programAddress?: Address;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: PAYOUTS_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
  /** Default: PAYOUTS_WAIT_MS. */
  waitMs?: number;
}): SalePayouts {
  const now = deps.now ?? Date.now;
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const readTimeoutMs = deps.readTimeoutMs ?? PAYOUTS_READ_TIMEOUT_MS;
  const waitMs = deps.waitMs ?? PAYOUTS_WAIT_MS;
  /**
   * What is kept, by mint. A map lists its keys in the order they were put
   * in, and a token asked for is put in again: the first is always the one
   * asked for least recently.
   */
  const tokens = new Map<Address, Kept>();

  /** What is kept of `mint`, which somebody asks for now. */
  function keptOf(mint: Address): Kept {
    const kept: Kept = tokens.get(mint) ?? {
      read: new Map(),
      wallets: new Set(),
      final: false,
      settled: false,
    };
    tokens.delete(mint);
    tokens.set(mint, kept);
    if (tokens.size > PAYOUTS_TOKENS_KEPT) {
      // A read of that token still under way ends where it began: whoever
      // waits for it is answered, and the token's next asker starts anew.
      const [oldest] = tokens.keys();
      tokens.delete(oldest);
    }
    return kept;
  }

  /** Whether `kept` is to be read now. */
  function due(kept: Kept): boolean {
    if (kept.final || kept.inFlight) return false;
    if (kept.attemptedAt === undefined) return true;
    const since = now() - kept.attemptedAt;
    // A clock that was set back mustn't stop the reads.
    return since >= PAYOUTS_REFRESH_MS || since < 0;
  }

  /** One read into `kept`. Rejects if a request fails or the read's time is up. */
  async function read(
    kept: Kept,
    token: { mint: Address; depositors: number },
    late: () => boolean
  ): Promise<void> {
    const ask = <T>(request: () => Promise<T>): Promise<T> => {
      if (late()) return Promise.reject(new Error("The read's time is up"));
      return request();
    };
    const { payoutVault, tokenVault } = await payoutVaultsOf(
      token.mint,
      programAddress
    );
    // The record first: whatever payout it counts is on the list after it.
    const unpaid = await ask(() => deps.rpc.unpaidTickets(token.mint));

    const listed: WatchSignature[] = [];
    let wholeList = true;
    let before: Signature | null = null;
    for (;;) {
      const page = await ask(() =>
        deps.rpc.signatures(payoutVault, before, PAYOUTS_LIST_PAGE)
      );
      listed.push(...page);
      if (page.length < PAYOUTS_LIST_PAGE) break;
      if (listed.length >= PAYOUTS_MOST_LISTED) {
        wholeList = false;
        break;
      }
      before = page[page.length - 1].signature;
    }

    // The oldest first: the launch and the payouts came before whatever
    // anyone put on the list since.
    let unreadable = false;
    for (const entry of listed.slice(0, PAYOUTS_MOST_LISTED).reverse()) {
      if (entry.failed || kept.read.has(entry.signature)) continue;
      const transaction = await ask(() =>
        deps.rpc.transaction(entry.signature)
      );
      const paid = transaction
        ? paidOutOf(transaction, { mint: token.mint, payoutVault, tokenVault })
        : null;
      // Not served, or served without what ran: asked for again next time.
      if (!paid) {
        unreadable = true;
        continue;
      }
      kept.read.set(entry.signature, paid);
      for (const wallet of paid.depositors) kept.wallets.add(wallet);
    }

    if (unpaid !== 0 || unreadable) return;
    // Every transfer out of the vault paid one ticket, and every ticket the
    // sale had has been paid: as many depositors as tickets, each told.
    let told = 0;
    let unknown = 0;
    for (const paid of kept.read.values()) {
      told += paid.depositors.length;
      unknown += paid.unknown;
    }
    kept.settled = wholeList && unknown === 0 && told >= token.depositors;
    kept.final = true;
    // Nothing is read again: what each transaction paid needn't be kept.
    kept.read.clear();
  }

  /** Begins a read into `kept`. Only called while none is under way. */
  function begin(kept: Kept, token: { mint: Address; depositors: number }) {
    kept.attemptedAt = now();
    let late = false;
    const timer = setTimeout(() => {
      late = true;
    }, readTimeoutMs);
    kept.inFlight = read(kept, token, () => late)
      .catch(() => {
        // The error could name the RPC URL: a code only.
        console.error(UNREADABLE);
      })
      .finally(() => {
        clearTimeout(timer);
        kept.inFlight = undefined;
      });
  }

  return {
    async depositors(token) {
      const kept = keptOf(token.mint);
      if (due(kept)) begin(kept, token);
      // A read never rejects (`begin`), and neither does this wait.
      if (kept.inFlight) await waitAtMost(kept.inFlight, waitMs);
      // Settled is only ever set with final, by a read that ended.
      return { wallets: kept.wallets, settled: kept.settled };
    },
  };
}
