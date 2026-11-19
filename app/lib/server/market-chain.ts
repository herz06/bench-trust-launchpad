import "server-only";
import type { Address } from "@solana/kit";
import {
  getTokenDecoder,
  getTokenSize,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenVaultPda,
  getLaunchRecordDecoder,
  getLaunchRecordSize,
  LAUNCH_RECORD_DISCRIMINATOR,
  type LaunchRecord,
} from "../../generated/bench";
import {
  decodeDammPool,
  decodeDammPosition,
  type DammPool,
  type DammPosition,
} from "../damm-pool";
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
 * Nothing here signs or sends, and nothing is taken from a request: the
 * tokens are the ones the program's own accounts say are live.
 */

/** One live token's numbers. */
export type TokenMarket = {
  /** The token's number: the n in "TT n". */
  number: number;
  mint: Address;
  /** The token's DAMM v2 pool, as its launch record names it. */
  pool: Address;
  /** The pool's price: sqrt(lamports per base unit) in Q64.64. */
  sqrtPrice: bigint;
  /**
   * The pool's own count of the fees it has taken in SOL, per unit of
   * liquidity (DAMM v2's `fee_b_per_liquidity`). It only ever grows, with
   * every trade that pays a fee, so it tells that the pool was traded on
   * even where the price is back where it was (market-runtime.ts:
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
  /** The last pull's restart is still owed (`reseed`). */
  restartPending: boolean;
  /**
   * Nobody can sell right now: the price is the pool's minimum, or so
   * close above it that no sale would bring a lamport
   * (app/lib/market/numbers.ts: nobodyCanSell).
   */
  atMinimum: boolean;
};

export type MarketSnapshot = {
  /** The live tokens, by number. */
  tokens: TokenMarket[];
  /**
   * Live tokens that aren't among them: an account of theirs was missing,
   * wasn't the program's or DAMM v2's, or couldn't be decoded. They are left
   * out, never guessed.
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
/** A token's pool, its position and its vault always go into the same call. */
const TOKENS_PER_READ = Math.floor(ACCOUNTS_PER_READ / 3);

/**
 * Where each mint's launch record and vault are. The addresses follow from
 * the mint and never change, and working one out takes about a
 * millisecond, so each is worked out once: the snapshot is read every few
 * seconds.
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

/** A live token whose launch record was read, with its vault's address. */
type Launched = {
  number: number;
  mint: Address;
  record: LaunchRecord;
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

/**
 * One snapshot of every live token, read at "confirmed":
 *
 * 1. the live tokens, from `listLiveTokens`;
 * 2. their launch records (`["launch", mint]`), up to 100 a request: each
 *    names the token's pool and the program's position, counts its pulls and
 *    says whether a restart is owed;
 * 3. each token's pool, position and vault (`["token_vault", mint]`), up to
 *    33 tokens a request.
 *
 * A token's pool, position and vault always come from one request, so they
 * are one moment of the chain (the rule in fee-chain.ts): read apart, a
 * position could be answered from a later slot than its pool, and just
 * after a pull the old price would meet the new liquidity. The launch
 * record is read before them, so right after a pull a snapshot can show the
 * new price with the old count of pulls; the next one has both.
 *
 * A token whose record, pool, position or vault is missing, isn't the
 * program's, DAMM v2's or SPL Token's, or doesn't decode is left out and
 * counted (`leftOut`).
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
      if (record && record.mint === mint)
        launched.push({ number, mint, record, vault: vaults[i + index] });
    });
  }

  const tokens: TokenMarket[] = [];
  for (let i = 0; i < launched.length; i += TOKENS_PER_READ) {
    const batch = launched.slice(i, i + TOKENS_PER_READ);
    const accounts = await read(
      deps.reader,
      batch.flatMap(({ record, vault }) => [
        record.pool,
        record.position,
        vault,
      ])
    );
    batch.forEach((token, index) => {
      const market = marketOf(
        token,
        dammAccount(accounts[3 * index], decodeDammPool),
        dammAccount(accounts[3 * index + 1], decodeDammPosition),
        vaultTokensOf(accounts[3 * index + 2], token.mint)
      );
      if (market) tokens.push(market);
    });
  }

  tokens.sort((a, b) =>
    a.number !== b.number ? a.number - b.number : a.mint < b.mint ? -1 : 1
  );
  return { tokens, leftOut: live.length - tokens.length };
}
