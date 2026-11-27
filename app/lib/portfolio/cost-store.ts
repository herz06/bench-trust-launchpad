import {
  isAddress,
  isSignature,
  type Address,
  type Signature,
} from "@solana/kit";
import type { CostState, WaitingCost } from "./cost";

/**
 * What a member's browser keeps between visits of what their tokens cost
 * (docs/docs-index.md, step 9, part 8: the history of each token account,
 * kept in the browser), so that a later visit reads only what is new.
 *
 * - **Where:** `localStorage`, one item per cluster, program and wallet,
 *   with the version of this form in its name and in its contents. Every
 *   access is in try/catch: storage can be missing or blocked (a private
 *   window, a browser's settings), and a visit then reads everything, as a
 *   first one does.
 * - **What, per mint:** where the replay stood (cost.ts: the tokens held,
 *   what they cost, whether some came from elsewhere, what each of the
 *   wallet's accounts of the mint held, and a trusted sale's tokens that
 *   wait for the wallet with what they cost), the pool its swaps were read
 *   from, the last slot it had taken in whole, and for each account whose
 *   list was read the newest entry taken in, from which a later visit reads
 *   on. A few hundred bytes a mint: no transaction is kept.
 * - **Only what can't change any more:** load-costs.ts keeps a replay only
 *   up to the end of a slot whose transactions the node says are
 *   finalized, never one that failed to add up, and never a failure.
 * - **Anything unexpected is ignored:** an item that isn't JSON, is of
 *   another version, or holds anything this form doesn't (an address that
 *   isn't one, an amount that isn't a whole number, a replay whose
 *   accounts don't add up to what it holds) counts as nothing kept, and is
 *   written anew with the next mint kept.
 * - **Small:** at most 200 mints; the one written longest ago goes first.
 */

/** What is kept of one mint. */
export type StoredCost = {
  /** The pool whose swaps the replay read. */
  pool: Address;
  /** The replay holds every transaction up to the end of this slot, and none after it. */
  slot: bigint;
  /** Each account whose list was read, with the newest of its entries taken in; null where none was. */
  accounts: ReadonlyMap<Address, Signature | null>;
  /** Where the replay stood then. */
  state: CostState;
};

/** What a load keeps between visits; tests pass their own. Never throws. */
export type CostStore = {
  /** What is kept of `mint`; null if nothing (usable) is. */
  get(mint: Address): StoredCost | null;
  /** Keeps `kept` for `mint`, in place of what was kept. */
  set(mint: Address, kept: StoredCost): void;
  /** Keeps nothing of `mint` any more. */
  drop(mint: Address): void;
};

/**
 * The version of the stored form: another one is ignored. A replay is kept
 * with its cost and taken up again as it was (load-costs.ts), so this must
 * change whenever the replay's rules change (cost.ts), not only when the
 * stored form does: what was kept under the old rules is then read anew.
 */
export const COST_STORE_VERSION = 2;
/** The most mints kept: beyond that, the one written longest ago goes. */
export const COST_STORE_MINTS = 200;

/** The item's name: the version, the cluster, the program and the wallet. */
export function costStoreKey(key: {
  cluster: string;
  programId: Address;
  wallet: Address;
}): string {
  return `bench:portfolio-costs:v${COST_STORE_VERSION}:${key.cluster}:${key.programId}:${key.wallet}`;
}

/** What the store needs of `localStorage`: tests pass their own. */
export type StorageLike = Pick<Storage, "getItem" | "setItem">;

// ---------------------------------------------------------------- the stored form

/** A mint's entry as it is written: amounts as decimal text. */
type Written = {
  pool: string;
  slot: string;
  accounts: Record<string, string | null>;
  quantity: string;
  cost: string;
  received: boolean;
  held: Record<string, string>;
  /** The replay's tokens that wait (cost.ts: CostState.waiting); left out where none do. */
  waiting?: { tokens: string; lamports: string }[];
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A whole number written the one way there is, as no amount ever is otherwise. */
const WHOLE = /^(0|[1-9][0-9]{0,38})$/;

const whole = (value: unknown): bigint | null =>
  typeof value === "string" && WHOLE.test(value) ? BigInt(value) : null;

/** Exactly these keys, and no others. */
const hasKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));

const ENTRY_KEYS = [
  "pool",
  "slot",
  "accounts",
  "quantity",
  "cost",
  "received",
  "held",
] as const;

/**
 * The tokens that wait as they were written: a list, each with exactly its
 * tokens (more than 0) and what they cost; null if it is anything else.
 */
function readWaiting(value: unknown): WaitingCost[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const waiting: WaitingCost[] = [];
  for (const each of value) {
    if (!isObject(each) || !hasKeys(each, ["tokens", "lamports"])) return null;
    const tokens = whole(each.tokens);
    const lamports = whole(each.lamports);
    if (tokens === null || tokens === 0n || lamports === null) return null;
    waiting.push({ tokens, lamports });
  }
  return waiting;
}

/** A mint's entry as it was written; null if it is anything but one. */
function readEntry(value: unknown): StoredCost | null {
  if (
    !isObject(value) ||
    !(hasKeys(value, ENTRY_KEYS) || hasKeys(value, [...ENTRY_KEYS, "waiting"]))
  )
    return null;
  const waiting = value.waiting === undefined ? [] : readWaiting(value.waiting);
  if (waiting === null) return null;
  const { pool, accounts, held, received } = value;
  const slot = whole(value.slot);
  const quantity = whole(value.quantity);
  const cost = whole(value.cost);
  if (
    typeof pool !== "string" ||
    !isAddress(pool) ||
    slot === null ||
    quantity === null ||
    cost === null ||
    typeof received !== "boolean" ||
    !isObject(accounts) ||
    !isObject(held)
  )
    return null;
  const read = new Map<Address, Signature | null>();
  for (const [address, newest] of Object.entries(accounts)) {
    if (!isAddress(address)) return null;
    if (newest !== null && (typeof newest !== "string" || !isSignature(newest)))
      return null;
    read.set(address, newest);
  }
  const holding = new Map<Address, bigint>();
  let total = 0n;
  for (const [address, written] of Object.entries(held)) {
    const amount = whole(written);
    if (!isAddress(address) || amount === null || amount === 0n) return null;
    holding.set(address, amount);
    total += amount;
  }
  // A replay that holds what its accounts hold, and nothing invested or
  // received where it holds nothing (cost.ts).
  if (total !== quantity || (quantity === 0n && (cost !== 0n || received)))
    return null;
  return {
    pool,
    slot,
    accounts: read,
    state: {
      quantity,
      cost,
      received,
      held: holding,
      ...(waiting.length > 0 ? { waiting } : {}),
    },
  };
}

function writeEntry(kept: StoredCost): Written {
  const waiting = kept.state.waiting ?? [];
  return {
    pool: kept.pool,
    slot: kept.slot.toString(),
    accounts: Object.fromEntries(kept.accounts),
    quantity: kept.state.quantity.toString(),
    cost: kept.state.cost.toString(),
    received: kept.state.received,
    held: Object.fromEntries(
      [...kept.state.held].map(([address, amount]) => [
        address,
        amount.toString(),
      ])
    ),
    ...(waiting.length > 0
      ? {
          waiting: waiting.map(({ tokens, lamports }) => ({
            tokens: tokens.toString(),
            lamports: lamports.toString(),
          })),
        }
      : {}),
  };
}

/** Every mint's entry in an item; an empty map if the item is missing, or anything but this form. */
function readItem(text: string | null): Map<Address, StoredCost> {
  const mints = new Map<Address, StoredCost>();
  if (text === null) return mints;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return mints;
  }
  if (
    !isObject(parsed) ||
    !hasKeys(parsed, ["version", "mints"]) ||
    parsed.version !== COST_STORE_VERSION ||
    !isObject(parsed.mints)
  )
    return mints;
  const entries = Object.entries(parsed.mints);
  if (entries.length > COST_STORE_MINTS) return new Map();
  for (const [mint, value] of entries) {
    const entry = readEntry(value);
    // One entry that isn't this form, and nothing of the item is trusted.
    if (!isAddress(mint) || !entry) return new Map();
    mints.set(mint, entry);
  }
  return mints;
}

function writeItem(mints: ReadonlyMap<Address, StoredCost>): string {
  return JSON.stringify({
    version: COST_STORE_VERSION,
    mints: Object.fromEntries(
      [...mints].map(([mint, kept]) => [mint, writeEntry(kept)])
    ),
  });
}

// ---------------------------------------------------------------- the store

/**
 * The store over `storage`, in the item `key` (costStoreKey). The item is
 * read again on every access and written whole. Two tabs of the same
 * member that load at once can at worst write over each other's newest
 * progress, which the next visit then reads again.
 */
export function createCostStore(storage: StorageLike, key: string): CostStore {
  const read = (): Map<Address, StoredCost> => {
    try {
      return readItem(storage.getItem(key));
    } catch {
      return new Map();
    }
  };
  const write = (mints: ReadonlyMap<Address, StoredCost>) => {
    try {
      storage.setItem(key, writeItem(mints));
    } catch {
      // Full or blocked: nothing is kept, and the next visit reads anew.
    }
  };
  return {
    get(mint) {
      return read().get(mint) ?? null;
    },
    set(mint, kept) {
      const mints = read();
      // The one written last goes to the end, and the first ones go.
      mints.delete(mint);
      mints.set(mint, kept);
      for (const oldest of mints.keys()) {
        if (mints.size <= COST_STORE_MINTS) break;
        mints.delete(oldest);
      }
      write(mints);
    },
    drop(mint) {
      const mints = read();
      if (mints.delete(mint)) write(mints);
    },
  };
}

/**
 * The store in this browser's `localStorage` for one wallet on one cluster
 * and program; null where the browser has none, or won't give it.
 */
export function browserCostStore(key: {
  cluster: string;
  programId: Address;
  wallet: Address;
}): CostStore | null {
  let storage: Storage | undefined;
  try {
    storage = globalThis.localStorage;
  } catch {
    return null;
  }
  if (!storage) return null;
  return createCostStore(storage, costStoreKey(key));
}
