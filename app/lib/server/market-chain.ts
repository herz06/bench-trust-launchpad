import "server-only";
import type { Address } from "@solana/kit";
import {
  getTokenDecoder,
  getTokenSize,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_POOL_DISCRIMINATOR,
  findTokenVaultPda,
  getDlmmPoolDecoder,
  getDlmmPoolSize,
  getLaunchRecordDecoder,
  getLaunchRecordSize,
  LAUNCH_RECORD_DISCRIMINATOR,
  type DlmmPool as DlmmPoolRecord,
  type LaunchRecord,
} from "../../generated/bench";
import { UnknownAmmError, venueOf, type TokenVenue } from "../amm/venue";
import {
  decodeDammPool,
  decodeDammPosition,
  type DammPool,
  type DammPosition,
} from "../damm-pool";
import {
  decodeDlmmPool,
  decodeDlmmTickArray,
  type DlmmPool,
} from "../dlmm/accounts";
import { findDlmmPoolRecordAddress } from "../dlmm/bench-addresses";
import {
  nobodyCanSell as nobodyCanSellOnDlmm,
  pullLamports,
} from "../dlmm/numbers";
import { benchPoolOf, dlmmPoolPaused } from "../dlmm/pool";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { tickArrayIndexOf } from "../dlmm/ticks";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import {
  nobodyCanSell,
  tokenMarketCapLamports,
  trustedWithLamports,
} from "../market/numbers";
import { findLaunchRecordAddress, type SaleSummary } from "./launch-chain";
import type { AccountReader, ChainAccount } from "./token-chain";

/**
 * Every live token's numbers, as the chain shows them to anyone: the price
 * and the market cap from the token's pool, what its owner is "trusted with"
 * (what a pull would take out of that pool for them) from the pool, the
 * program's position in it and the token's vault, and the pulls from its
 * launch record (docs/creator-withdrawal-model.md, Template and Fees).
 * Bench's market routes answer from one such snapshot (market-handlers.ts,
 * market-runtime.ts).
 *
 * A token's pool is on Meteora DAMM v2 or on Meteora DLMM Pro, as its
 * launch record says (app/lib/amm/venue.ts). Each AMM's pool is read with
 * that AMM's own code, and both give the same numbers: the price and the
 * market cap by the same formulas, "trusted with" as that AMM's pull would
 * pay it (app/lib/market/numbers.ts for DAMM v2, app/lib/dlmm/numbers.ts
 * for DLMM Pro).
 *
 * Nothing here signs or sends, and nothing is taken from a request: the
 * tokens are the ones the program's own accounts say are live.
 */

/** One live token's numbers. */
export type TokenMarket = {
  /** The token's number: the n in "TT n". */
  number: number;
  mint: Address;
  /** The token's pool, on whichever AMM, as its launch record names it. */
  pool: Address;
  /** The pool's price: sqrt(lamports per base unit) in Q64.64. */
  sqrtPrice: bigint;
  /**
   * The pool's own count of the fees it has taken in SOL, per unit of
   * liquidity (DAMM v2's `fee_b_per_liquidity`, DLMM Pro's
   * `fee_growth_global_y`). It only ever grows, with every trade that pays
   * the pool's liquidity part of its fee, so it tells that the pool was
   * traded on even where the price is back where it was (market-runtime.ts:
   * tradesMark). No figure for a page, and no route sends it.
   */
  feesTaken: bigint;
  /** The price times the fixed supply. */
  marketCapLamports: bigint;
  /** What the owner's pull would take out of the pool for them right now (app/lib/market/numbers.ts). */
  trustedWithLamports: bigint;
  /** Unix time of the launch, in seconds, by the program's clock. */
  launchedAt: number;
  /** The tokens the trusted sale bought at the launch, in base units. */
  presaleTokens: bigint;
  /** Depositors who haven't been paid their tokens yet: above 0 for the seconds after a launch. */
  unpaidTickets: number;
  /** The owner's pulls so far. */
  pulls: number;
  /** Unix time of the last pull, in seconds; null before the first. */
  lastPullAt: number | null;
  /** The last pull's restart is still owed (`reseed`). Never on DLMM Pro, where no restart is owed. */
  restartPending: boolean;
  /**
   * Nobody can sell right now: the price is the pool's minimum, or so
   * close above it that no sale would bring a lamport
   * (app/lib/market/numbers.ts and app/lib/dlmm/numbers.ts: nobodyCanSell).
   */
  atMinimum: boolean;
};

export type MarketSnapshot = {
  /** The live tokens, by number. */
  tokens: TokenMarket[];
  /**
   * Live tokens that aren't among them: an account of theirs was missing,
   * wasn't the program's, its AMM's or SPL Token's, or couldn't be decoded,
   * or their launch record names an AMM this app has no code for. They are
   * left out, never guessed.
   */
  leftOut: number;
};

export type MarketChainDependencies = {
  /** The chain's accounts (token-chain.ts: createAccountReader). */
  reader: Pick<AccountReader, "getAccounts">;
  /** Every token whose sale is stored as live: the live ones of the server's list of every token (market-runtime.ts; launch-chain.ts: listSales). */
  listLiveTokens(): Promise<Pick<SaleSummary, "number" | "mint">[]>;
  /** Default: Bench's program. */
  programAddress?: Address;
};

/** How many addresses one `getMultipleAccounts` call may name. */
const ACCOUNTS_PER_READ = 100;

/**
 * Where each mint's launch record, vault and DLMM Pro record are. The
 * addresses follow from the mint and never change, and working one out
 * takes about a millisecond, so each is worked out once: the snapshot is
 * read every few seconds.
 */
const knownAddresses = new Map<string, Promise<Address>>();

function addressOnce(
  key: string,
  find: () => Promise<Address>
): Promise<Address> {
  let found = knownAddresses.get(key);
  if (!found) {
    found = find();
    found.catch(() => knownAddresses.delete(key));
    knownAddresses.set(key, found);
  }
  return found;
}

const launchRecordAddress = (mint: Address, programAddress: Address) =>
  addressOnce(`launch/${programAddress}/${mint}`, () =>
    findLaunchRecordAddress(mint, programAddress)
  );

const tokenVaultAddress = (mint: Address, programAddress: Address) =>
  addressOnce(`vault/${programAddress}/${mint}`, async () => {
    const [vault] = await findTokenVaultPda({ mint }, { programAddress });
    return vault;
  });

const dlmmRecordAddress = (mint: Address, programAddress: Address) =>
  addressOnce(`dlmm/${programAddress}/${mint}`, () =>
    findDlmmPoolRecordAddress(mint, programAddress)
  );

/**
 * The DLMM Pro record (`["dlmm_pool", mint]`) of each DLMM Pro token read
 * so far, by program and mint. The first step of the token's launch writes
 * it and nothing changes it afterwards, so it is read once and kept for
 * good: it names the pool's two tick arrays, which every snapshot reads,
 * and the size of the pull's order, which "trusted with" follows. Only a
 * record that is the token's own (`dlmmRecordOf`) is kept; for any other
 * the next snapshot asks again.
 */
const keptDlmmRecords = new Map<string, DlmmPoolRecord>();

/** The launch record in `account` if it is the program's own, with a record's size and discriminator; else null. */
function launchRecordOf(
  account: ChainAccount | null,
  programAddress: Address
): LaunchRecord | null {
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getLaunchRecordSize() ||
    !LAUNCH_RECORD_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  try {
    return getLaunchRecordDecoder().decode(account.data);
  } catch {
    return null;
  }
}

/** `account`'s data decoded if DAMM v2 owns the account and it decodes; else null. */
function dammAccount<T>(
  account: ChainAccount | null,
  decode: (data: Uint8Array) => T
): T | null {
  if (!account || account.owner !== DAMM_V2_PROGRAM_ADDRESS) return null;
  try {
    return decode(account.data);
  } catch {
    return null;
  }
}

/**
 * Asks for `addresses` in one request. An answer that doesn't line up with
 * the question is no answer.
 */
async function read(
  reader: Pick<AccountReader, "getAccounts">,
  addresses: readonly Address[]
): Promise<(ChainAccount | null)[]> {
  const accounts = await reader.getAccounts(addresses);
  if (accounts.length !== addresses.length)
    throw new Error("The accounts read don't match the ones asked for");
  return accounts;
}

/**
 * The tokens in the token's vault, if `account` is an SPL Token account of
 * that mint (the program makes it at the vault's address when it creates
 * the token); else null.
 */
function vaultTokensOf(
  account: ChainAccount | null,
  mint: Address
): bigint | null {
  if (
    !account ||
    account.owner !== TOKEN_PROGRAM_ADDRESS ||
    account.data.length !== getTokenSize()
  )
    return null;
  try {
    const vault = getTokenDecoder().decode(account.data);
    return vault.mint === mint ? vault.amount : null;
  } catch {
    return null;
  }
}

/** A live token whose launch record was read, with the AMM it names and its vault's address. */
type Launched = {
  number: number;
  mint: Address;
  record: LaunchRecord;
  venue: TokenVenue;
  vault: Address;
};

/**
 * The token's numbers from its pool, position and vault, or null if they
 * aren't what the numbers take them for: the token's own pool, with the
 * token as token A and wrapped SOL as token B (the price is SOL per token
 * only then), the position in that pool, and the vault of that token.
 */
function marketOf(
  token: Launched,
  pool: DammPool | null,
  position: DammPosition | null,
  vaultTokens: bigint | null
): TokenMarket | null {
  if (
    !pool ||
    !position ||
    vaultTokens === null ||
    position.pool !== token.record.pool ||
    pool.tokenAMint !== token.mint ||
    pool.tokenBMint !== WSOL_MINT_ADDRESS ||
    pool.sqrtPrice < pool.sqrtMinPrice
  )
    return null;
  return {
    number: token.number,
    mint: token.mint,
    pool: token.record.pool,
    sqrtPrice: pool.sqrtPrice,
    feesTaken: pool.feeBPerLiquidity,
    marketCapLamports: tokenMarketCapLamports(pool.sqrtPrice),
    trustedWithLamports: trustedWithLamports({
      pool,
      position,
      vaultTokens,
      restartPending: token.record.restartPending,
    }),
    launchedAt: Number(token.record.launchedAt),
    presaleTokens: token.record.tokensBought,
    unpaidTickets: token.record.unpaidTickets,
    pulls: token.record.pulls,
    lastPullAt:
      token.record.pulls === 0 ? null : Number(token.record.lastPullAt),
    restartPending: token.record.restartPending,
    atMinimum: nobodyCanSell(pool),
  };
}

// ---------------------------------------------------------------- a token on DLMM Pro

/**
 * The tick arrays of a DLMM Pro record's range, the floor's and the top's;
 * null for ticks or a tick spacing no pool can have, which no record the
 * program wrote holds.
 */
function rangeTickArraysOf(
  record: Pick<DlmmPoolRecord, "floorTick" | "topTick" | "tickSpacing">
): readonly [number, number] | null {
  try {
    return [
      tickArrayIndexOf(record.floorTick, record.tickSpacing),
      tickArrayIndexOf(record.topTick, record.tickSpacing),
    ];
  } catch {
    return null;
  }
}

/**
 * The token's DLMM Pro record in `account` if it is the program's own
 * record of that token: of a record's size and discriminator, of its mint,
 * naming the pool its launch record names (the launch's second step took
 * that pool from this record), and with a range a pool can have; else null.
 */
function dlmmRecordOf(
  account: ChainAccount | null,
  token: Launched,
  programAddress: Address
): DlmmPoolRecord | null {
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getDlmmPoolSize() ||
    !DLMM_POOL_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  let record: DlmmPoolRecord;
  try {
    record = getDlmmPoolDecoder().decode(account.data);
  } catch {
    return null;
  }
  return record.mint === token.mint &&
    record.pool === token.record.pool &&
    rangeTickArraysOf(record)
    ? record
    : null;
}

/**
 * The DLMM Pro records of `tokens`, by mint: those kept from earlier
 * snapshots, and the others read now (`["dlmm_pool", mint]`), up to 100 a
 * request, in the order of `tokens`. A token whose record is missing or
 * isn't its own (`dlmmRecordOf`) has none, and is asked for again next time.
 */
async function readDlmmRecords(
  reader: Pick<AccountReader, "getAccounts">,
  tokens: readonly Launched[],
  programAddress: Address
): Promise<Map<Address, DlmmPoolRecord>> {
  const records = new Map<Address, DlmmPoolRecord>();
  const unread: Launched[] = [];
  for (const token of tokens) {
    const kept = keptDlmmRecords.get(`${programAddress}/${token.mint}`);
    if (kept) records.set(token.mint, kept);
    else unread.push(token);
  }
  const addresses = await Promise.all(
    unread.map(({ mint }) => dlmmRecordAddress(mint, programAddress))
  );
  for (let i = 0; i < unread.length; i += ACCOUNTS_PER_READ) {
    const accounts = await read(
      reader,
      addresses.slice(i, i + ACCOUNTS_PER_READ)
    );
    accounts.forEach((account, index) => {
      const token = unread[i + index];
      const record = dlmmRecordOf(account, token, programAddress);
      if (!record) return;
      keptDlmmRecords.set(`${programAddress}/${token.mint}`, record);
      records.set(token.mint, record);
    });
  }
  return records;
}

/**
 * The header of the token's own pool on DLMM Pro, whatever else it holds:
 * DLMM Pro's account, decoded, with the token as token X and wrapped SOL as
 * token Y (the price is SOL per token only then); else null.
 */
function tokensDlmmPool(
  account: ChainAccount | null,
  mint: Address
): DlmmPool | null {
  if (!account || account.owner !== DLMM_PRO_PROGRAM_ADDRESS) return null;
  let pool: DlmmPool;
  try {
    pool = decodeDlmmPool(account.data);
  } catch {
    return null;
  }
  return pool.tokenXMint === mint && pool.tokenYMint === WSOL_MINT_ADDRESS
    ? pool
    : null;
}

/** Whether `account` is DLMM Pro's tick array `index` of `pool`, whatever its ticks hold. */
function isTickArrayOf(
  account: ChainAccount | null,
  pool: Address,
  index: number
): boolean {
  if (!account || account.owner !== DLMM_PRO_PROGRAM_ADDRESS) return false;
  try {
    const array = decodeDlmmTickArray(account.data);
    return array.pool === pool && array.tickIndex === index;
  } catch {
    return false;
  }
}

/**
 * A DLMM Pro token's numbers from its pool, the pool's two tick arrays and
 * the token's vault, as they were read together, with its DLMM Pro record:
 *
 * - A pool that reads as Bench's (app/lib/dlmm/pool.ts: benchPoolOf), on
 *   the floor the record names (the program's pull refuses any other): the
 *   price and the market cap from it; "trusted with" what the program's
 *   pull would take (app/lib/dlmm/numbers.ts: pullLamports, with the order
 *   the record says a pull places; 0 for a pool DLMM Pro opened, whose pull
 *   the program refuses, and 0 while Meteora has adding liquidity switched
 *   off in it, when DLMM Pro refuses the pull: pool.ts, dlmmPoolPaused);
 *   nobody can sell where DLMM Pro's own quote says no sale would bring a
 *   lamport.
 * - The token's own pool that doesn't read as Bench's any more: a pull
 *   emptied it, holders bought it open and others joined it, or Meteora
 *   switched its swaps off. The token is shown all the same: the price from
 *   the pool's own header, "trusted with" 0 (such a pull takes nothing, or
 *   the program or DLMM Pro refuses it), and nobody can sell on or below
 *   the pool's starting price, its floor. Left out, such a token would
 *   leave the leaderboard incomplete for good. Its own means: DLMM Pro's
 *   account, decoded, of the token against wrapped SOL, read with the two
 *   tick arrays its record names, each DLMM Pro's tick array of that pool.
 *   DLMM Pro never closes a tick array, so an answer without them is no
 *   reading of the pool, and its "trusted with" would be a guess.
 * - Anything else, or a vault that isn't the token's: null.
 *
 * The launch record's figures are taken as for a DAMM v2 token
 * (`marketOf`); no restart is ever owed on DLMM Pro, and the program
 * records none.
 */
function dlmmMarketOf(
  token: Launched,
  record: DlmmPoolRecord,
  [pool, floorTickArray, topTickArray, vault]: readonly (ChainAccount | null)[]
): TokenMarket | null {
  const vaultTokens = vaultTokensOf(vault, token.mint);
  if (vaultTokens === null) return null;
  const launch = {
    number: token.number,
    mint: token.mint,
    pool: token.record.pool,
    launchedAt: Number(token.record.launchedAt),
    presaleTokens: token.record.tokensBought,
    unpaidTickets: token.record.unpaidTickets,
    pulls: token.record.pulls,
    lastPullAt:
      token.record.pulls === 0 ? null : Number(token.record.lastPullAt),
    restartPending: token.record.restartPending,
  };
  const header = tokensDlmmPool(pool, token.mint);
  const bench = benchPoolOf({
    address: record.pool,
    mint: token.mint,
    pool,
    floorTickArray,
    topTickArray,
  });
  if (header && bench && bench.floor.sqrtPrice === record.floorSqrtPrice)
    return {
      ...launch,
      sqrtPrice: bench.sqrtPrice,
      feesTaken: bench.feeGrowthGlobalY,
      marketCapLamports: tokenMarketCapLamports(bench.sqrtPrice),
      trustedWithLamports: dlmmPoolPaused(header)
        ? 0n
        : pullLamports(bench, {
            vaultTokens,
            orderLamports: record.orderLamports,
            orderSaleTokens: record.orderSaleTokens,
          }),
      atMinimum: nobodyCanSellOnDlmm(bench),
    };
  const arrays = rangeTickArraysOf(record);
  if (
    !header ||
    !arrays ||
    !isTickArrayOf(floorTickArray, record.pool, arrays[0]) ||
    !isTickArrayOf(topTickArray, record.pool, arrays[1])
  )
    return null;
  return {
    ...launch,
    sqrtPrice: header.sqrtPrice,
    feesTaken: header.feeGrowthGlobalY,
    marketCapLamports: tokenMarketCapLamports(header.sqrtPrice),
    trustedWithLamports: 0n,
    atMinimum: header.sqrtPrice <= header.initSqrtPrice,
  };
}

// ---------------------------------------------------------------- the snapshot

/** The token's venue as its launch record names it; null for an AMM this app has no code for. */
function venueOfRecord(record: LaunchRecord): TokenVenue | null {
  try {
    return venueOf(record);
  } catch (error) {
    if (error instanceof UnknownAmmError) return null;
    throw error;
  }
}

/** A token's accounts that are read in one request, and its numbers from them. */
type Group = {
  addresses: readonly Address[];
  marketOf(accounts: readonly (ChainAccount | null)[]): TokenMarket | null;
};

/**
 * `groups` as requests of at most 100 addresses, in their order: a group
 * joins the request before it while it fits there whole, and opens the
 * next one where it doesn't. A group is never split. Three addresses a
 * group make 33 tokens a request, 99 addresses.
 */
function packed(groups: readonly Group[]): Group[][] {
  const requests: Group[][] = [];
  let size = 0;
  for (const group of groups) {
    const last = requests[requests.length - 1];
    if (last && size + group.addresses.length <= ACCOUNTS_PER_READ) {
      last.push(group);
      size += group.addresses.length;
    } else {
      requests.push([group]);
      size = group.addresses.length;
    }
  }
  return requests;
}

/**
 * One snapshot of every live token, read at "confirmed":
 *
 * 1. the live tokens, from `listLiveTokens`;
 * 2. their launch records (`["launch", mint]`), up to 100 a request: each
 *    names the token's AMM, its pool and the program's position, counts its
 *    pulls and says whether a restart is owed;
 * 3. the DLMM Pro records (`["dlmm_pool", mint]`) of the DLMM Pro tokens
 *    not read before, up to 100 a request: each is read once and kept for
 *    good (`keptDlmmRecords`). A list without DLMM Pro tokens asks nothing
 *    here;
 * 4. each token's accounts: on DAMM v2 its pool, the program's position and
 *    the token's vault (`["token_vault", mint]`); on DLMM Pro its pool, the
 *    pool's two tick arrays as its DLMM Pro record names them (the floor's
 *    and the top's: under the pool's access rule the range's liquidity is
 *    the program's position, so the position itself isn't read), and the
 *    vault. Packed in the order listed, up to 100 addresses a request
 *    (`packed`): 33 DAMM v2 tokens a request, as before DLMM Pro.
 *
 * A token's accounts always come from one request, so they are one moment
 * of the chain (the rule in fee-chain.ts): read apart, a position could be
 * answered from a later slot than its pool, and just after a pull the old
 * price would meet the new liquidity. The launch record is read before
 * them, so right after a pull a snapshot can show the new price with the
 * old count of pulls; the next one has both.
 *
 * A token whose launch record names an AMM this app has no code for, or
 * whose record, DLMM Pro record, pool, position or vault is missing, isn't
 * the program's, its AMM's or SPL Token's, or doesn't decode is left out
 * and counted (`leftOut`). A DLMM Pro token whose pool no longer reads as
 * Bench's but is still the token's own is shown (`dlmmMarketOf`).
 *
 * Rejects if the tokens can't be listed or a request fails: a snapshot never
 * comes back short. Such an error can carry the RPC's own text, so callers
 * neither log nor return it.
 */
export async function readMarketSnapshot(
  deps: MarketChainDependencies
): Promise<MarketSnapshot> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const live = await deps.listLiveTokens();
  const [records, vaults] = await Promise.all([
    Promise.all(
      live.map(({ mint }) => launchRecordAddress(mint, programAddress))
    ),
    Promise.all(
      live.map(({ mint }) => tokenVaultAddress(mint, programAddress))
    ),
  ]);

  const launched: Launched[] = [];
  for (let i = 0; i < live.length; i += ACCOUNTS_PER_READ) {
    const accounts = await read(
      deps.reader,
      records.slice(i, i + ACCOUNTS_PER_READ)
    );
    accounts.forEach((account, index) => {
      const { number, mint } = live[i + index];
      const record = launchRecordOf(account, programAddress);
      if (!record || record.mint !== mint) return;
      const venue = venueOfRecord(record);
      if (venue)
        launched.push({
          number,
          mint,
          record,
          venue,
          vault: vaults[i + index],
        });
    });
  }

  const dlmmRecords = await readDlmmRecords(
    deps.reader,
    launched.filter(({ venue }) => venue.amm === "dlmm"),
    programAddress
  );

  const groups = launched.flatMap((token): Group[] => {
    if (token.venue.amm === "damm")
      return [
        {
          addresses: [token.record.pool, token.record.position, token.vault],
          marketOf: ([pool, position, vault]) =>
            marketOf(
              token,
              dammAccount(pool, decodeDammPool),
              dammAccount(position, decodeDammPosition),
              vaultTokensOf(vault, token.mint)
            ),
        },
      ];
    const record = dlmmRecords.get(token.mint);
    return record
      ? [
          {
            addresses: [
              record.pool,
              record.tickArrayLower,
              record.tickArrayUpper,
              token.vault,
            ],
            marketOf: (accounts) => dlmmMarketOf(token, record, accounts),
          },
        ]
      : [];
  });

  const tokens: TokenMarket[] = [];
  for (const request of packed(groups)) {
    const accounts = await read(
      deps.reader,
      request.flatMap(({ addresses }) => addresses)
    );
    let at = 0;
    for (const group of request) {
      const market = group.marketOf(
        accounts.slice(at, at + group.addresses.length)
      );
      at += group.addresses.length;
      if (market) tokens.push(market);
    }
  }

  tokens.sort((a, b) =>
    a.number !== b.number ? a.number - b.number : a.mint < b.mint ? -1 : 1
  );
  return { tokens, leftOut: live.length - tokens.length };
}
