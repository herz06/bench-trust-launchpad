import "server-only";
import {
  createSolanaRpc,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  getU64Decoder,
  type Address,
  type Base58EncodedBytes,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenVaultPda,
  PAYOUT_VAULT_SEED,
} from "../../generated/bench";
import { findDlmmReserveAddress } from "../dlmm/addresses";
import { DAMM_V2_PROGRAM_ADDRESS } from "../launch-addresses";
import type { PacedSender } from "./chain-history";
import { within } from "./within";

/**
 * Who holds a live token: read from the chain when a page asks, and kept for
 * everyone who asks, so that the server's RPC is asked the same whether one
 * person looks at a token or a thousand. The book stores nothing
 * (docs/docs-index.md, step 9: a token's page reads its holders from the
 * chain on demand). The job that stores every live token's holders for the
 * leaderboard reads each token with the book's own reader (`readHolders`;
 * index-holders.ts), so both count the same holders.
 *
 * Wallets and amounts, as the chain shows them to anyone, and never a
 * member: nothing here knows who is behind a wallet, and nothing here is
 * told (docs/connections-and-approvals.md, Storage 6 and Hidden wallets;
 * docs/docs-index.md, step 9: the two rules for every page).
 *
 * - **One request per read:** every token account of the mint, found among
 *   the SPL Token program's accounts by its size and its mint, neither of
 *   which ever changes. Only each account's owner and amount come back
 *   (`createHoldersRpc`). The answer is taken as the node gives it: reading
 *   every account again, as launch-chain.ts does for the lists that Bench
 *   acts on, would cost a request per hundred accounts for a list that is
 *   only shown. So what a node's index gets wrong shows here as it is: a
 *   local chain that forks a cluster can list what the fork has changed.
 * - **Holders are wallets:** a wallet's amount is the sum over all its
 *   token accounts of the mint. A wallet that holds nothing is no holder.
 *   The largest first, equal amounts in the order of the wallets' addresses
 *   (`holdersOf`).
 * - **The token's own accounts are no holders:** its pool's token account
 *   (DAMM v2's token vault and reward vaults, or DLMM Pro's reserve),
 *   Bench's token vault of the mint and its payout vault, each left out by
 *   its own address (`findOwnTokenAccounts`).
 * - **Read again only when the token has moved, and at most every 15
 *   seconds per token.** Whoever asks gives a mark (`moved`) that changes
 *   whenever the holders may have. It is only ever compared: while it is
 *   what it was when the holders in hand were read, they are served,
 *   however old. Once it differs they are read again, but not before 15
 *   seconds have passed since that token's last read began, whether that
 *   read worked or failed.
 * - **What the mark doesn't show isn't read.** The pool's price alone would
 *   miss tokens paid out to the depositors after the launch, a pull that
 *   ends at the very price the last read saw (a pull's price drop ends at
 *   exactly the pool's minimum), and tokens sent from one wallet to
 *   another, which move nothing of the token's own. So the mark the routes
 *   give is made of the price, the pulls, the payouts still owed and the
 *   time in steps of five minutes (market-runtime.ts: holdersMark).
 * - **One read in flight per token.** Whoever asks meanwhile waits for that
 *   read and gets its holders.
 * - **Nothing is read unless somebody asks**: no schedule and nothing in
 *   the background. A read begins with somebody's request.
 * - **A read that fails, or takes longer than 10 seconds, has failed.** The
 *   last holders are then served, marked stale, while they are younger than
 *   10 minutes, counted from when their own read began; after that there
 *   are none. So holders that were read longer ago, and served for as long
 *   as the pool stood still, don't stand in at all. A failed read is tried
 *   again by whoever asks once its 15 seconds are over, wherever the pool
 *   stands. It is logged as one fixed line, `[holders] unreadable`, once
 *   per failed read: what the read threw is dropped, because its text can
 *   carry the RPC URL's API key.
 * - **Bounded.** The holders of at most 500 tokens are kept: beyond that
 *   the token asked for least recently goes, and is read anew when somebody
 *   asks for it again. Of one token at most 10,000 holders are kept and
 *   returned, the largest, with the true count and a flag that the list was
 *   cut.
 * - **`holders` never rejects.**
 *
 * In memory, so per server instance, like the rate limits.
 */

/** A wallet and the token's base units it holds, across all its token accounts of the mint. */
export type Holder = { wallet: Address; amount: bigint };

export type HoldersRead = {
  /** The holders, the largest first; at most HOLDERS_KEPT of them. */
  holders: Holder[];
  /** How many wallets hold the token in all. */
  count: number;
  /** `holders` was cut at HOLDERS_KEPT. */
  cut: boolean;
  /** Unix time, in seconds, when this read began. */
  readAt: number;
  /** The read after this one failed: these are the last holders that could be read. */
  stale: boolean;
};

/** One token account of a mint, as the chain has it. */
export type TokenAccountOfMint = {
  address: Address;
  owner: Address;
  amount: bigint;
};

export type HoldersRpc = {
  /** Every token account of `mint`. May reject; its error may carry the RPC URL. */
  tokenAccountsOfMint(mint: Address): Promise<TokenAccountOfMint[]>;
};

/** The least time between two reads of one token's holders, counted from when a read begins. */
export const HOLDERS_MIN_INTERVAL_MS = 15_000;
/** How old the last holders may be served when the read after them failed. */
export const HOLDERS_STALE_MS = 600_000;
/**
 * How long the chain gets for one read. A node that hangs would otherwise
 * hold every visitor's request for as long as it likes: past this the read
 * counts as failed, and whatever it still brings is dropped.
 */
export const HOLDERS_READ_TIMEOUT_MS = 10_000;
/** The most holders kept and returned for one token: the largest. */
export const HOLDERS_KEPT = 10_000;
/** The most tokens whose holders are kept: beyond that, the least recently asked goes. */
export const HOLDERS_TOKENS_KEPT = 500;

// ---------------------------------------------------------------- the request

/**
 * A classic SPL token account: 165 bytes that begin with its mint (32
 * bytes), its owner (32) and its amount (a u64, little-endian). Bench's
 * tokens are classic SPL tokens, not Token-2022: `create_token` makes the
 * mint and its vault with the SPL Token program, and the read-back holds
 * every mint against it (token-chain.ts: verifyToken). So every token
 * account of a Bench token is one of these, and that program's.
 */
const TOKEN_ACCOUNT_SIZE = 165;
/** Where a token account names its mint. */
const TOKEN_ACCOUNT_MINT_OFFSET = 0;
/** Where a token account names its owner. */
const TOKEN_ACCOUNT_OWNER_OFFSET = 32;
/** Where a token account says how much it holds, straight after its owner. */
const TOKEN_ACCOUNT_AMOUNT_OFFSET = 64;
/** Where its amount ends: a read needs nothing behind it. */
const TOKEN_ACCOUNT_AMOUNT_END = 72;
/** The owner and the amount: the 40 bytes a read asks for of each account. */
const OWNER_AND_AMOUNT_SIZE =
  TOKEN_ACCOUNT_AMOUNT_END - TOKEN_ACCOUNT_OWNER_OFFSET;

/**
 * A request sent at once, straight to the node, with nothing that would end
 * it early: how a page's read goes out. (The signal is one that is never
 * aborted.)
 */
const sendAtOnce: PacedSender = (request) =>
  request(new AbortController().signal);

/**
 * The request above, on an RPC URL (which may carry an API key: never log it
 * or its errors).
 *
 * One `getProgramAccounts` call on the SPL Token program, at "confirmed":
 * the accounts of a token account's size that name `mint` as theirs, and of
 * each only the 40 bytes that hold its owner and its amount. A token account
 * never changes its size or its mint, so the filter names nothing that
 * changes.
 *
 * `send` is how the request goes out: at once by default, as a page's read
 * sends it. The job that stores every live token's holders sends it through
 * the process's paced line instead (index-holders-runtime.ts): the same
 * request, spaced out among the job's others, and asked again after a pause
 * when the node says too many.
 *
 * An error it passes on is its own, with nothing of what the node or the
 * network said: that could repeat the URL. An answer that isn't what was
 * asked for is no answer: a node that didn't cut the data as asked would
 * have an account's mint read as its owner.
 */
export function createHoldersRpc(
  rpcUrl: string,
  send: PacedSender = sendAtOnce
): HoldersRpc {
  const rpc = createSolanaRpc(rpcUrl);
  const base64 = getBase64Encoder();
  const key = getAddressDecoder();
  const u64 = getU64Decoder();
  return {
    async tokenAccountsOfMint(mint) {
      try {
        const found = await send((abortSignal) =>
          rpc
            .getProgramAccounts(TOKEN_PROGRAM_ADDRESS, {
              encoding: "base64",
              commitment: "confirmed",
              dataSlice: {
                offset: TOKEN_ACCOUNT_OWNER_OFFSET,
                length: OWNER_AND_AMOUNT_SIZE,
              },
              filters: [
                { dataSize: BigInt(TOKEN_ACCOUNT_SIZE) },
                {
                  memcmp: {
                    offset: BigInt(TOKEN_ACCOUNT_MINT_OFFSET),
                    // An address is the base58 of its 32 bytes.
                    bytes: mint as string as Base58EncodedBytes,
                    encoding: "base58",
                  },
                },
              ],
            })
            .send({ abortSignal })
        );
        return found.map(({ pubkey, account }) => {
          const data = base64.encode(account.data[0]);
          if (data.length !== OWNER_AND_AMOUNT_SIZE)
            throw new Error("Not the bytes asked for");
          return {
            address: pubkey,
            owner: key.decode(data, 0),
            amount: u64.decode(
              data,
              TOKEN_ACCOUNT_AMOUNT_OFFSET - TOKEN_ACCOUNT_OWNER_OFFSET
            ),
          };
        });
      } catch {
        // Whatever went wrong, its text stops here.
        throw new Error("The mint's token accounts can't be read");
      }
    },
  };
}

// ---------------------------------------------------------------- the token's own accounts

/**
 * The token accounts of a Bench token that belong to the token's own
 * machinery, not to holders. Pure address math: nothing here reads the chain.
 *
 * - Bench's token vault, `["token_vault", mint]` of Bench's program: the
 *   full supply until the launch, afterwards what a pull took out of the
 *   pool and its price drop didn't sell, until the restart puts it back.
 * - The payout vault, `["payout_vault", mint]` of Bench's program: the
 *   tokens the presale bought, until each depositor has theirs. The last
 *   payout closes it.
 * - The pool's token vault, `["token_vault", mint, pool]` of DAMM v2: the
 *   tokens nobody has bought, and those sold back.
 * - The pool's two reward vaults, `["reward_vault", pool, index]` of DAMM
 *   v2 for index 0 and 1: where a pool keeps what it pays those who put
 *   liquidity into it as a reward. Bench's program sets up no reward. Were
 *   a pool ever given one that is paid in the token itself, its vault would
 *   be the pool's, not a holder's.
 * - On DLMM Pro, the pool's reserve of the token, `["reserve", mint, pool]`
 *   of DLMM Pro: the tokens nobody has bought, and those sold back, as in
 *   DAMM v2's token vault.
 *
 * `pool` is the one the token's launch record names: its address depends on
 * the AMM's config the token was launched through, and the settings may
 * name another by now (app/lib/pull/accounts.ts). Bench's two and the pool's
 * token vault have the seeds of the launch and the pull
 * (app/lib/launch-addresses.ts), the reward vaults those of DAMM v2's IDL
 * (anchor/idls/cp_amm.json: `initialize_reward`), and DLMM Pro's reserve
 * those of its interface file (anchor/idls/dlmm_pro.json: `reserve_x` of
 * `initialize_pool_with_dynamic_config`; app/lib/dlmm/addresses.ts).
 *
 * These are the only token accounts that Bench's program and the token's
 * pool have for its mint. Somebody else's pool of the same token isn't
 * among them: what sits there is held by whoever put it there.
 *
 * Bench's two come first, then the pool's, AMM by AMM
 * (`POOL_TOKEN_ACCOUNTS`). Which AMM the pool is on isn't asked: each
 * AMM's addresses are its own program's, where nobody else can hold an
 * account, so naming an AMM's for a pool that isn't its own leaves out
 * nothing a holder could have.
 */
export async function findOwnTokenAccounts(token: {
  mint: Address;
  pool: Address;
}): Promise<Address[]> {
  const [bench, ...pools] = await Promise.all([
    benchTokenAccounts(token.mint),
    ...POOL_TOKEN_ACCOUNTS.map((find) => find(token)),
  ]);
  return [...bench, ...pools.flat()];
}

/** Bench's own two: the token vault and the payout vault of `mint` (see above). */
async function benchTokenAccounts(mint: Address): Promise<Address[]> {
  const found = await Promise.all([
    findTokenVaultPda({ mint }),
    getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [PAYOUT_VAULT_SEED, getAddressEncoder().encode(mint)],
    }),
  ]);
  return found.map(([address]) => address);
}

/** The token accounts a DAMM v2 pool has for the token: its token vault and its two reward vaults (see above). */
async function dammPoolTokenAccounts(token: {
  mint: Address;
  pool: Address;
}): Promise<Address[]> {
  const encoder = getAddressEncoder();
  const mint = encoder.encode(token.mint);
  const pool = encoder.encode(token.pool);
  const text = (value: string) => new TextEncoder().encode(value);
  const damm = (seeds: ReadonlyUint8Array[]) =>
    getProgramDerivedAddress({
      programAddress: DAMM_V2_PROGRAM_ADDRESS,
      seeds,
    });
  const found = await Promise.all([
    damm([text("token_vault"), mint, pool]),
    // A pool has two rewards at the most; the index is one byte.
    damm([text("reward_vault"), pool, Uint8Array.of(0)]),
    damm([text("reward_vault"), pool, Uint8Array.of(1)]),
  ]);
  return found.map(([address]) => address);
}

/** The token account a DLMM Pro pool has for the token: its reserve of it (see above). */
async function dlmmPoolTokenAccounts(token: {
  mint: Address;
  pool: Address;
}): Promise<Address[]> {
  return [await findDlmmReserveAddress({ mint: token.mint, pool: token.pool })];
}

/**
 * What each AMM's pool has for a token besides what holders hold, one
 * finder per AMM, in the order `findOwnTokenAccounts` gives them: DAMM v2's,
 * then DLMM Pro's.
 */
const POOL_TOKEN_ACCOUNTS: readonly ((token: {
  mint: Address;
  pool: Address;
}) => Promise<Address[]>)[] = [dammPoolTokenAccounts, dlmmPoolTokenAccounts];

// ---------------------------------------------------------------- holders from token accounts

/**
 * Holders from token accounts: pure. `own` are token-account addresses to
 * leave out.
 *
 * A wallet's amount is the sum of its accounts', and a wallet whose accounts
 * hold nothing is left out. The largest first; wallets that hold the same,
 * in the order of their addresses as text. `count` is every holder, `holders`
 * the largest HOLDERS_KEPT of them, and `cut` says whether that left any out.
 */
export function holdersOf(
  accounts: readonly TokenAccountOfMint[],
  own: ReadonlySet<Address>
): { holders: Holder[]; count: number; cut: boolean } {
  const amounts = new Map<Address, bigint>();
  for (const { address, owner, amount } of accounts) {
    // An emptied account stays on the chain until its owner closes it.
    if (amount === 0n || own.has(address)) continue;
    amounts.set(owner, (amounts.get(owner) ?? 0n) + amount);
  }
  const holders = Array.from(amounts, ([wallet, amount]) => ({
    wallet,
    amount,
  })).sort((a, b) =>
    a.amount !== b.amount
      ? a.amount > b.amount
        ? -1
        : 1
      : a.wallet < b.wallet
        ? -1
        : 1
  );
  return {
    holders: holders.slice(0, HOLDERS_KEPT),
    count: holders.length,
    cut: holders.length > HOLDERS_KEPT,
  };
}

/**
 * One read of a token's holders: the token's own accounts, then every token
 * account of its mint (the one request), and the holders from them
 * (`holdersOf`). The book reads a token this way, and so does the job that
 * stores every live token's holders (index-holders.ts): both count the same.
 *
 * No time limit of its own: whoever reads gives it one. May reject, with
 * what `ownTokenAccounts` or `rpc` throws (`createHoldersRpc`'s errors say
 * nothing of the node's).
 */
export async function readHolders(
  rpc: HoldersRpc,
  token: { mint: Address; pool: Address },
  ownTokenAccounts: (token: {
    mint: Address;
    pool: Address;
  }) => Promise<Address[]> = findOwnTokenAccounts
): Promise<{ holders: Holder[]; count: number; cut: boolean }> {
  const own = await ownTokenAccounts(token);
  return holdersOf(await rpc.tokenAccountsOfMint(token.mint), new Set(own));
}

// ---------------------------------------------------------------- the book

export type HoldersBook = {
  /**
   * A token's holders (see above); null if there are none to serve. Never
   * rejects. What it gives is kept for everyone who asks: don't change it.
   */
  holders(token: {
    mint: Address;
    pool: Address;
    moved: bigint;
  }): Promise<HoldersRead | null>;
};

/** What is kept of one token. */
type Kept = {
  /** The last holders that could be read. */
  last?: {
    read: HoldersRead;
    /** When their read began, in milliseconds. */
    beganAt: number;
    /** Where the pool stood, as whoever began their read said. */
    moved: bigint;
  };
  /** When the last read began, in milliseconds. */
  attemptedAt?: number;
  /** Whether the last read failed. */
  failed: boolean;
  /** The read under way, if there is one. */
  inFlight?: Promise<void>;
};

/**
 * The server's holders over an RPC; tests pass their own, and a clock they
 * move. The rules are at the top of this file.
 */
export function createHoldersBook(deps: {
  rpc: HoldersRpc;
  /** Default: findOwnTokenAccounts. */
  ownTokenAccounts?(token: {
    mint: Address;
    pool: Address;
  }): Promise<Address[]>;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: HOLDERS_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
}): HoldersBook {
  const now = deps.now ?? Date.now;
  const readTimeoutMs = deps.readTimeoutMs ?? HOLDERS_READ_TIMEOUT_MS;
  /**
   * What is kept, by mint. A map lists its keys in the order they were put
   * in, and a token asked for is put in again: the first is always the one
   * asked for least recently.
   */
  const tokens = new Map<Address, Kept>();

  /** What is kept of `mint`, which somebody asks for now. */
  function keptOf(mint: Address): Kept {
    const kept = tokens.get(mint) ?? { failed: false };
    tokens.delete(mint);
    tokens.set(mint, kept);
    if (tokens.size > HOLDERS_TOKENS_KEPT) {
      // A read of that token still in flight ends where it began: whoever
      // waits for it is answered, and the token's next asker starts anew.
      const [oldest] = tokens.keys();
      tokens.delete(oldest);
    }
    return kept;
  }

  /** Whether `kept`'s holders are to be read now, with the pool where `moved` says. */
  function due(kept: Kept, moved: bigint): boolean {
    if (kept.attemptedAt === undefined) return true;
    // The holders in hand are the ones of the pool as it stands.
    if (!kept.failed && kept.last?.moved === moved) return false;
    const since = now() - kept.attemptedAt;
    // A clock that was set back mustn't stop the reads.
    return since >= HOLDERS_MIN_INTERVAL_MS || since < 0;
  }

  /** One read of a token's holders into `kept`. Never rejects. */
  async function read(
    kept: Kept,
    token: { mint: Address; pool: Address; moved: bigint }
  ): Promise<void> {
    const beganAt = now();
    kept.attemptedAt = beganAt;
    try {
      // The token's own accounts, and then every token account of its mint:
      // the one request, within the read's time.
      const found = await within(
        readHolders(
          deps.rpc,
          { mint: token.mint, pool: token.pool },
          deps.ownTokenAccounts
        ),
        readTimeoutMs
      );
      kept.last = {
        read: {
          ...found,
          readAt: Math.floor(beganAt / 1000),
          stale: false,
        },
        beganAt,
        moved: token.moved,
      };
      kept.failed = false;
    } catch {
      // The error could name the RPC URL: a code only.
      console.error("[holders] unreadable");
      kept.failed = true;
    }
  }

  /** The last holders, if they are young enough to stand in for a read that failed. */
  function standIn(kept: Kept): HoldersRead | null {
    if (!kept.last) return null;
    const age = now() - kept.last.beganAt;
    // Holders from "later" than now are of no known age.
    return age >= 0 && age < HOLDERS_STALE_MS
      ? { ...kept.last.read, stale: true }
      : null;
  }

  return {
    async holders(token) {
      const kept = keptOf(token.mint);
      if (!kept.inFlight && due(kept, token.moved))
        kept.inFlight = read(kept, token).finally(() => {
          kept.inFlight = undefined;
        });
      if (kept.inFlight) await kept.inFlight;
      if (!kept.last) return null;
      return kept.failed ? standIn(kept) : kept.last.read;
    },
  };
}
