import "server-only";
import type { Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenStatePda,
  getTokenStateDecoder,
  getTokenStateSize,
  TOKEN_STATE_DISCRIMINATOR,
} from "../../generated/bench";
import { within } from "./within";

/**
 * The number of the Bench token a trader's wallet owns, for a token's trade
 * list (docs/docs-index.md, step 9: a row's party is a TT number where the
 * wallet owns a Bench token, else the bare wallet, and never a name).
 *
 * A wallet gets a number here only where two things agree:
 * - **the chain:** the program's token state of that wallet
 *   (`["token_state", wallet]`) names it as its owner, with the token's
 *   number. That is what the chain shows anyone;
 * - **Bench's database:** the wallet is the wallet of the member whose
 *   token number that is, found through the wallet's keyed hash
 *   (wallets.ts; docs/connections-and-approvals.md, Storage 6).
 * Where they don't, the wallet stays a wallet. The lists of people go by
 * token number (app/lib/people/types.ts), so a page puts a person to a
 * number: that must only happen for a number that is confirmed theirs, as
 * with a live token's owner (token-directory.ts).
 *
 * What is kept, in memory and per server instance: a wallet's number for
 * good (it never changes), and that a wallet has none for a minute (a
 * member's token is opened at their first connection). At most 5,000
 * wallets, the oldest going first. Nothing here leaves the server but the
 * number.
 *
 * How it reads. Anyone can ask for a token's trades, as often as they like,
 * so what one request sets off is held to this:
 * - **One read at a time.** An answer that needs wallets told while a read
 *   is under way waits for that read, and then asks only for what is still
 *   untold. 200 requests for one page make one read of the node and one of
 *   the database, not 200 of each.
 * - **An answer waits 3 seconds at most,** and no longer than until the
 *   read it waits for is 3 seconds old: a slow read holds up the answers
 *   that came in its first seconds, and none after them. What it brings
 *   late is still kept, for the requests that follow.
 * - **After a read that failed nothing is read for 5 seconds,** whoever
 *   asks: a node or a database that is down isn't asked once per request.
 * - **A read that hasn't ended after a minute is given up,** so that the
 *   next can start: the database has no time limit of its own.
 * The node is asked through the server's line for its RPC, where this
 * waits with the trades as one reader (market-runtime.ts).
 *
 * Never rejects: a wallet whose number can't be told now is absent, and a
 * page shows the wallet. A read that fails is logged as one fixed line,
 * never with the error's text.
 */
export type TraderNumbers = {
  /** By wallet: the number of the token it owns. A wallet without a confirmed one is absent. */
  numbers(wallets: readonly Address[]): Promise<Map<Address, number>>;
};

/** How many wallets are kept. */
export const TRADER_NUMBERS_KEPT = 5_000;
/** How long "this wallet has no token" is kept. */
export const TRADER_NO_NUMBER_MS = 60_000;
/** How long an answer waits for a read: a trade list doesn't wait for a slow node or database. */
export const TRADER_NUMBERS_TIMEOUT_MS = 3_000;
/** How long nothing is read after a read that failed. */
export const TRADER_UNREADABLE_MS = 5_000;
/** How long a read gets before it is given up and the next may start. */
export const TRADER_READ_GIVE_UP_MS = 60_000;
/** How many accounts one request to the node names (its own limit). */
const ACCOUNTS_PER_READ = 100;

/** What is read of an account: the program that owns it, and what it holds. */
export type TraderAccount = { owner: Address; data: Uint8Array };

/** A read under way, and when it began. `done` never rejects. */
type Flight = { done: Promise<void>; at: number };

/** The number in `account` if it is the program's token state owned by `wallet`; else null. */
function numberOf(
  account: TraderAccount | null,
  wallet: Address,
  programAddress: Address
): number | null {
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTokenStateSize() ||
    !TOKEN_STATE_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  )
    return null;
  try {
    const state = getTokenStateDecoder().decode(account.data);
    return state.owner === wallet ? state.number : null;
  } catch {
    return null;
  }
}

/** Whether `done` ends within `ms`. */
function endsWithin(done: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  return Promise.race([done.then(() => true), late]).finally(() =>
    clearTimeout(timer)
  );
}

export function createTraderNumbers(deps: {
  /** Several accounts in one request, in the order asked; null where none exists. */
  accounts(addresses: readonly Address[]): Promise<(TraderAccount | null)[]>;
  /** The members that wallets belong to (wallets.ts): by wallet, their token number. */
  membersForWallets(
    wallets: readonly string[]
  ): Promise<ReadonlyMap<string, { tokenNumber: number }>>;
  /** Default: Bench's program. */
  programAddress?: Address;
  /** Default: the wall clock. */
  now?: () => number;
  /** How long an answer waits for a read. Default: TRADER_NUMBERS_TIMEOUT_MS. */
  readTimeoutMs?: number;
  /** How long a read gets. Default: TRADER_READ_GIVE_UP_MS. */
  giveUpMs?: number;
}): TraderNumbers {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.readTimeoutMs ?? TRADER_NUMBERS_TIMEOUT_MS;
  const giveUpMs = deps.giveUpMs ?? TRADER_READ_GIVE_UP_MS;
  /** By wallet: its number, or null for none, and when that was read. */
  const kept = new Map<Address, { number: number | null; at: number }>();
  /** The read under way: there is one at a time. */
  let flight: Flight | null = null;
  /** When a read last failed. */
  let failedAt: number | null = null;

  const known = (wallet: Address): boolean => {
    const entry = kept.get(wallet);
    if (!entry) return false;
    if (entry.number !== null) return true;
    const age = now() - entry.at;
    // A clock that was set back mustn't keep a "none" for good.
    return age >= 0 && age < TRADER_NO_NUMBER_MS;
  };

  /** Whether a read failed so short a time ago that none is started. */
  const resting = (): boolean => {
    if (failedAt === null) return false;
    const age = now() - failedAt;
    // A clock that was set back mustn't keep the reads from starting for good.
    return age >= 0 && age < TRADER_UNREADABLE_MS;
  };

  async function read(wallets: readonly Address[]): Promise<void> {
    const states = await Promise.all(
      wallets.map(async (owner) => {
        const [state] = await findTokenStatePda({ owner }, { programAddress });
        return state;
      })
    );
    const onChain = new Map<Address, number>();
    for (let from = 0; from < wallets.length; from += ACCOUNTS_PER_READ) {
      const asked = states.slice(from, from + ACCOUNTS_PER_READ);
      const accounts = await deps.accounts(asked);
      if (accounts.length !== asked.length)
        throw new Error("The accounts read don't match the ones asked for");
      accounts.forEach((account, index) => {
        const wallet = wallets[from + index];
        const number = numberOf(account, wallet, programAddress);
        if (number !== null) onChain.set(wallet, number);
      });
    }
    // Whose wallets these are is only asked for the ones the chain names.
    const members =
      onChain.size > 0
        ? await deps.membersForWallets([...onChain.keys()])
        : new Map<string, { tokenNumber: number }>();
    const at = now();
    for (const wallet of wallets) {
      // A number is kept for good: a read that was given up and ends after
      // a later one has told the number doesn't take it back.
      if ((kept.get(wallet)?.number ?? null) !== null) continue;
      const number = onChain.get(wallet);
      const confirmed =
        number !== undefined && members.get(wallet)?.tokenNumber === number;
      kept.delete(wallet);
      kept.set(wallet, { number: confirmed ? number : null, at });
    }
    for (const oldest of kept.keys()) {
      if (kept.size <= TRADER_NUMBERS_KEPT) break;
      kept.delete(oldest);
    }
  }

  /** Starts the one read under way. Only called while there is none. */
  function begin(wallets: readonly Address[]): Flight {
    const mine: Flight = {
      at: now(),
      done: within(read(wallets), giveUpMs)
        .catch(() => {
          failedAt = now();
          console.error("[market] traders: unreadable");
        })
        .finally(() => {
          if (flight === mine) flight = null;
        }),
    };
    flight = mine;
    return mine;
  }

  return {
    async numbers(wallets) {
      const asked = [...new Set(wallets)];
      const until = now() + timeoutMs;
      let began = false;
      for (;;) {
        const untold = asked.filter((wallet) => !known(wallet));
        if (untold.length === 0 || resting()) break;
        let under = flight;
        if (!under) {
          // An answer starts one read of its own: what that didn't tell
          // stays untold for this answer.
          if (began) break;
          began = true;
          under = begin(untold);
        }
        // Not beyond this answer's own time, and not for a read that has
        // been under way for longer than an answer waits.
        const left = Math.min(until, under.at + timeoutMs) - now();
        if (left <= 0 || !(await endsWithin(under.done, left))) break;
      }
      const numbers = new Map<Address, number>();
      for (const wallet of asked) {
        const entry = kept.get(wallet);
        if (entry && entry.number !== null) numbers.set(wallet, entry.number);
      }
      return numbers;
    },
  };
}
