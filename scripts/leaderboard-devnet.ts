/**
 * The leaderboard on a real cluster (devnet), worked out three ways and held
 * against each other to the lamport (build step 9, part 9;
 * docs/docs-index.md):
 *
 *   npm run index-holders -- --run    (first: stores every live token's holders)
 *   npm run leaderboard:devnet
 *
 * 1. **On demand:** the server's own ranking (market-runtime.ts,
 *    leaderboard-runtime.ts), as the routes serve it while there are at most
 *    LEADERBOARD_LIVE_TOKENS live tokens: each live token's holders read
 *    from the chain through the holders book.
 * 2. **Stored:** the same ranking from what the holders job stored in the
 *    database, as the routes serve it above that many (or with the setting
 *    at 0).
 * 3. **Its own sum**, through none of the app's readers: every token state
 *    of Bench's program (the live ones, and each owner's number), each live
 *    token's pool price from its launch record and its pool, every token
 *    account of each live mint whose owner is a wallet, as the node parses
 *    it ("jsonParsed"), and every ticket above 0. A wallet is an address on
 *    the curve: the pool's vaults and Bench's own are owned by program
 *    addresses, which are off it. A token counts at the market's price,
 *    rounded as My Portfolio rounds it (part 8): the price down to 15
 *    decimals of a SOL per whole token, the value down to the lamport.
 *
 * The three must give the same rows, in the same order, to the lamport.
 * A TT number is the chain's in the script's own sum; the server gives one
 * only where Bench's database confirms it too (trader-numbers.ts), so a
 * row of the server's may have none where the sum has one: the script
 * counts those, and any other difference fails. So does a run in which
 * Bench confirms no owner's number at all while owners hold something.
 * Bench's confirmations are read once, whole, before the two rankings, so
 * both ask them alike (an answer waits 3 seconds for them at the most).
 *
 * Read-only: it sends nothing and writes nothing. Settings come from
 * .env.local (SOLANA_RPC_URL, DATABASE_URL). It prints the ranking, each
 * row a wallet with its TT number and figures: public chain data, never a
 * name (it reads none). Nothing here prints an error's own text: the RPC
 * URL may carry an API key.
 */
import {
  createSolanaRpc,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  isOffCurveAddress,
  type Address,
  type Base58EncodedBytes,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getLaunchRecordDecoder,
  getTicketDecoder,
  getTicketSize,
  getTokenStateDecoder,
  getTokenStateSize,
  LAUNCH_SEED,
  SalePhase,
  TICKET_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
} from "../app/generated/bench";
import { decodeDlmmPool } from "../app/lib/dlmm/accounts";
import { serverEnv } from "../app/lib/server/env";
import {
  createLeaderboard,
  type LeaderboardRead,
} from "../app/lib/server/leaderboard-runtime";
import { serverLeaderboardSources } from "../app/lib/server/market-runtime";

const TAG = "leaderboard:devnet";
const say = (line: string) => console.log(`[${TAG}] ${line}`);

function refuse(message: string): never {
  console.error(`[${TAG}] ${message}`);
  process.exit(1);
}

/** A failure in words that can't carry the RPC URL. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;
/** A classic SPL token account's size. */
const TOKEN_ACCOUNT_SIZE = 165n;

const rpc = createSolanaRpc(serverEnv.SOLANA_RPC_URL);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const base64 = getBase64Encoder();
const bytes = (data: readonly [string, string]) =>
  new Uint8Array(base64.encode(data[0]));
const sameBytes = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  a.length === b.length && Array.from(a).every((byte, at) => byte === b[at]);

/** Every account of Bench's program of `size` bytes that begins with `discriminator`, decoded. */
async function benchAccounts<T>(
  size: number,
  discriminator: ArrayLike<number>,
  decode: (data: Uint8Array) => T
): Promise<T[]> {
  const found = await rpc
    .getProgramAccounts(BENCH_PROGRAM_ADDRESS, {
      encoding: "base64",
      commitment: "confirmed",
      filters: [{ dataSize: BigInt(size) }],
    })
    .send();
  return found
    .map(({ account }) => bytes(account.data))
    .filter((data) => sameBytes(data.subarray(0, 8), discriminator))
    .map(decode);
}

/** A token account as the node parses it. */
type ParsedTokenAccount = {
  account: {
    data: {
      parsed: {
        info: { owner: string; tokenAmount: { amount: string } };
      };
    };
  };
};

/** Every token account of `mint`: its owner and amount, as the node parses them. */
async function tokenAccountsOf(
  mint: Address
): Promise<{ owner: Address; amount: bigint }[]> {
  const found = (await rpc
    .getProgramAccounts(TOKEN_PROGRAM, {
      encoding: "jsonParsed",
      commitment: "confirmed",
      filters: [
        { dataSize: TOKEN_ACCOUNT_SIZE },
        {
          memcmp: {
            offset: 0n,
            bytes: mint as string as Base58EncodedBytes,
            encoding: "base58",
          },
        },
      ],
    })
    .send()) as unknown as ParsedTokenAccount[];
  return found.map(({ account }) => ({
    owner: account.data.parsed.info.owner as Address,
    amount: BigInt(account.data.parsed.info.tokenAmount.amount),
  }));
}

/** A row as the three ways are held against each other. */
type Row = { wallet: Address; tt: number | null; lamports: bigint };

/** The script's own sum (see the top). */
async function ownSum(): Promise<{
  rows: Row[];
  liveTokens: number;
  holdings: number;
  tickets: number;
  offCurve: number;
}> {
  const [states, tickets] = await Promise.all([
    benchAccounts(getTokenStateSize(), TOKEN_STATE_DISCRIMINATOR, (data) =>
      getTokenStateDecoder().decode(data)
    ),
    benchAccounts(getTicketSize(), TICKET_DISCRIMINATOR, (data) =>
      getTicketDecoder().decode(data)
    ),
  ]);

  // Each owner's number, where the owner owns one token and no other token
  // has its number: the rule the server's list keeps (market-runtime.ts,
  // `ownersOf`), a decision rather than a sum.
  const timesNumbered = new Map<number, number>();
  const timesOwning = new Map<Address, number>();
  for (const state of states) {
    timesNumbered.set(state.number, (timesNumbered.get(state.number) ?? 0) + 1);
    timesOwning.set(state.owner, (timesOwning.get(state.owner) ?? 0) + 1);
  }
  const numberOf = new Map<Address, number>();
  for (const state of states)
    if (
      timesNumbered.get(state.number) === 1 &&
      timesOwning.get(state.owner) === 1
    )
      numberOf.set(state.owner, state.number);

  const worth = new Map<Address, bigint>();
  const add = (wallet: Address, lamports: bigint) => {
    if (lamports > 0n) worth.set(wallet, (worth.get(wallet) ?? 0n) + lamports);
  };
  const live = states.filter((state) => state.phase === SalePhase.Live);
  let holdings = 0;
  let offCurve = 0;
  for (const state of live) {
    const [launchRecord] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [LAUNCH_SEED, getAddressEncoder().encode(state.mint)],
    });
    const record = (
      await rpc
        .getAccountInfo(launchRecord, {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send()
    ).value;
    if (!record) refuse(`no launch record for TT ${state.number}`);
    const pool = getLaunchRecordDecoder().decode(bytes(record.data)).pool;
    const poolAccount = (
      await rpc
        .getAccountInfo(pool, { encoding: "base64", commitment: "confirmed" })
        .send()
    ).value;
    if (!poolAccount) refuse(`no pool for TT ${state.number}`);
    const { sqrtPrice } = decodeDlmmPool(bytes(poolAccount.data));
    // lamports per base unit = (sqrtPrice / 2^64)^2. A whole token is 10^6
    // base units and a SOL 10^9 lamports: SOL per token, in 10^-15 SOL,
    // is sqrtPrice^2 · 10^12 / 2^128, rounded down; a holding of `amount`
    // base units is then amount · that / 10^12 lamports, rounded down.
    const pricePerToken = (sqrtPrice * sqrtPrice * 10n ** 12n) / (1n << 128n);
    for (const { owner, amount } of await tokenAccountsOf(state.mint)) {
      if (amount === 0n) continue;
      if (isOffCurveAddress(owner)) {
        offCurve += 1;
        continue;
      }
      holdings += 1;
      add(owner, (amount * pricePerToken) / 10n ** 12n);
    }
  }
  let open = 0;
  for (const ticket of tickets)
    if (ticket.amount > 0n) {
      open += 1;
      add(ticket.depositor, ticket.amount);
    }

  const rows = [...worth]
    .sort(([walletA, a], [walletB, b]) =>
      a !== b ? (a > b ? -1 : 1) : walletA < walletB ? -1 : 1
    )
    .map(([wallet, lamports]) => ({
      wallet,
      tt: numberOf.get(wallet) ?? null,
      lamports,
    }));
  return { rows, liveTokens: live.length, holdings, tickets: open, offCurve };
}

/** A ranking's rows as they are held against each other. */
const rowsOf = (ranking: LeaderboardRead): Row[] =>
  ranking.rows.map(({ wallet, tt, lamports }) => ({ wallet, tt, lamports }));

const sameRow = (a: Row | undefined, b: Row | undefined) =>
  a !== undefined &&
  b !== undefined &&
  a.wallet === b.wallet &&
  a.tt === b.tt &&
  a.lamports === b.lamports;

/** The server's row against the script's own: the same, but for a number the server doesn't confirm. */
const sameAsOwn = (server: Row | undefined, own: Row | undefined) =>
  server !== undefined &&
  own !== undefined &&
  server.wallet === own.wallet &&
  server.lamports === own.lamports &&
  (server.tt === own.tt || server.tt === null);

async function main() {
  if (process.argv.length > 2) refuse("usage: npm run leaderboard:devnet");
  const sources = serverLeaderboardSources();
  // Bench's confirmations of the owners' numbers, read whole first: an
  // answer waits 3 seconds for them, and what comes later is kept.
  const owners = await sources.owners();
  if (!owners) refuse("no list of the tokens' owners");
  const ownerWallets = [...owners.keys()];
  let confirmed = (await sources.confirmedNumbers(ownerWallets)).size;
  for (let tries = 0; tries < 5; tries += 1) {
    await pause(4_000);
    const again = (await sources.confirmedNumbers(ownerWallets)).size;
    if (again === confirmed) break;
    confirmed = again;
  }
  say(
    `token owners on the chain's list: ${ownerWallets.length}, of them confirmed by Bench: ${confirmed}`
  );
  // The same sources twice: everything read from the chain through the
  // holders book, and everything taken from what the job stored.
  const onDemand = await createLeaderboard({
    ...sources,
    liveTokensAtMost: Number.MAX_SAFE_INTEGER,
  }).ranking();
  if (!onDemand) refuse("no ranking on demand");
  const stored = await createLeaderboard({
    ...sources,
    liveTokensAtMost: 0,
  }).ranking();
  if (!stored) refuse("no ranking from what was stored");
  const own = await ownSum();

  say(
    `live tokens: ${own.liveTokens} · holdings by wallets: ${own.holdings}` +
      ` · token accounts of program addresses (the vaults) holding any: ${own.offCurve}` +
      ` · open deposits: ${own.tickets}`
  );
  say(
    `on demand: ${onDemand.rows.length} rows, ${onDemand.complete ? "complete" : "NOT complete"}` +
      ` · stored: ${stored.rows.length} rows, ${stored.complete ? "complete" : "NOT complete"}` +
      `, the oldest read ${stored.storedSince === null ? "none" : new Date(stored.storedSince * 1000).toISOString()}` +
      ` · own sum: ${own.rows.length} rows`
  );

  const demandRows = rowsOf(onDemand);
  const storedRows = rowsOf(stored);
  const longest = Math.max(
    demandRows.length,
    storedRows.length,
    own.rows.length
  );
  let differences = 0;
  let unconfirmed = 0;
  for (let at = 0; at < longest; at += 1) {
    const row = demandRows[at] ?? storedRows[at] ?? own.rows[at];
    const trusted = onDemand.rows[at]?.trustedWithLamports ?? null;
    const sameTrusted =
      (stored.rows[at]?.trustedWithLamports ?? null) === trusted;
    const same =
      sameRow(demandRows[at], storedRows[at]) &&
      sameAsOwn(demandRows[at], own.rows[at]) &&
      sameTrusted;
    if (!same) differences += 1;
    const notConfirmed =
      same && demandRows[at].tt === null && own.rows[at].tt !== null;
    if (notConfirmed) unconfirmed += 1;
    say(
      `#${at + 1} ${row.tt === null ? "no token" : `TT ${row.tt}`} · ${row.lamports} lamports` +
        `${trusted === null ? "" : ` · trusted with ${trusted}`} · ${row.wallet}` +
        ` · ${same ? (notConfirmed ? `SAME, but the chain's TT ${own.rows[at].tt} isn't confirmed by Bench` : "SAME") : `DIFFERENT (stored: ${storedRows[at]?.lamports ?? "none"}, own sum: ${own.rows[at]?.lamports ?? "none"}, TT ${own.rows[at]?.tt ?? "none"})`}`
    );
  }
  if (unconfirmed > 0)
    say(
      `${unconfirmed} wallets own a token on the chain that Bench doesn't confirm: shown without a number`
    );
  const ownersHolding = own.rows.filter((row) => row.tt !== null).length;
  if (ownersHolding > 0 && unconfirmed === ownersHolding)
    refuse(
      "Bench confirmed no owner's number: check the database the script reads (DATABASE_URL)"
    );
  if (!onDemand.complete || !stored.complete)
    refuse(
      "a ranking isn't complete: run `npm run index-holders -- --run` first, and check the holders book's reads"
    );
  if (differences > 0) refuse(`${differences} of ${longest} rows differ`);
  say(`all ${longest} rows the same three ways`);
}

// The database's pool would keep the process alive: it ends here.
main().then(
  () => process.exit(0),
  (error: unknown) => refuse(`failed: ${reasonOf(error)}`)
);
