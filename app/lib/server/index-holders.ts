import "server-only";
import type { Address } from "@solana/kit";
import { HOLDERS_KEPT, type Holder } from "./holders-book";
import type { TokenHoldersStore } from "./token-holders-store";
import { within } from "./within";

/**
 * The job that keeps every live token's holders (scripts/index-holders.ts;
 * docs/docs-index.md, step 9, part 9): what the leaderboard is answered from
 * once there are more live tokens than it reads on demand. Like settle-sales
 * and index-tokens, it only helps if it runs regularly; scheduling it is
 * left to go-live.
 *
 * - **Every live token,** listed from the chain, each with the pool its
 *   launch record names.
 * - **One token at a time.** A token's holders are read as a token's page
 *   reads them (holders-book.ts: `readHolders`): one request for every
 *   token account of its mint, the pool's and Bench's own accounts left
 *   out, the amounts summed per wallet, the largest 10,000 kept. Every
 *   request goes out through the process's paced line
 *   (index-holders-runtime.ts). A token gets a minute for its launch record
 *   and its holders; past that its read has failed, and what it still
 *   brings is dropped.
 * - **A run** replaces each token's stored holders as soon as they are
 *   read, in one transaction per token (token-holders-store.ts): a token's
 *   rows are all of one read, and a token that fails keeps what an earlier
 *   run stored, with that run's time.
 * - **A dry run** reads and counts the same, and stores nothing.
 * - A token that fails (its launch record or its holders can't be read, or
 *   they can't be stored) is counted and passed over. After three in a row
 *   the job takes it for the cluster's or the database's problem and reads
 *   no more tokens in that run.
 * - **Counts only** (docs/connections-and-approvals.md, Hidden wallets 1):
 *   tokens read, holders stored, tokens cut, failures. Never a wallet, a
 *   token's holders or its mint, and nothing of an error: an RPC error's
 *   text can carry the server's RPC URL with its API key, and a database
 *   error the wallets it was asked to store.
 *
 * It needs the server's RPC, the database for a run, and no key: it sends
 * nothing.
 */

export type IndexHoldersOptions = { mode: "dry-run" | "run" };

/** A token's holders as one read found them (holders-book.ts: `readHolders`). */
export type HoldersFound = { holders: Holder[]; count: number; cut: boolean };

export type IndexHoldersDependencies = {
  /** Every live token, from the chain. */
  listLiveTokens(): Promise<readonly { mint: Address }[]>;
  /** The pool a live token's launch record names; null if the record can't be read. */
  poolOf(mint: Address): Promise<Address | null>;
  /** One read of a token's holders. May reject; its error may carry the RPC URL. */
  readHolders(token: { mint: Address; pool: Address }): Promise<HoldersFound>;
  store: TokenHoldersStore;
  /** The wall clock: when a token's holders begin to be read. */
  now(): Date;
  print(line: string): void;
  /** How long one token gets for its launch record and its holders. Default: HOLDERS_JOB_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
};

/** After this many tokens in a row that fail, a run reads no more. */
export const MAX_FAILURES_IN_A_ROW = 3;

/**
 * How long one token gets for its launch record and its holders. A minute:
 * the job waits for nobody, so a token with many holders isn't cut off at
 * the 10 seconds a page's read gets (holders-book.ts:
 * HOLDERS_READ_TIMEOUT_MS), and a request the node doesn't answer is given
 * up after 30 seconds anyway (chain-history.ts: REQUEST_TIMEOUT_MS).
 */
export const HOLDERS_JOB_READ_TIMEOUT_MS = 60_000;

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** One token's read: the pool its launch record names, then its holders, and when their read began. */
async function readToken(
  deps: IndexHoldersDependencies,
  mint: Address
): Promise<{ readAt: Date; found: HoldersFound }> {
  const pool = await deps.poolOf(mint);
  if (!pool) throw new Error("no launch record");
  const readAt = deps.now();
  return { readAt, found: await deps.readHolders({ mint, pool }) };
}

/** Runs the job in one of its two modes. `ok` is the exit code: no token failed. */
export async function indexHolders(
  deps: IndexHoldersDependencies,
  options: IndexHoldersOptions
): Promise<{ ok: boolean }> {
  const storing = options.mode === "run";
  deps.print(
    storing
      ? "[index-holders] run"
      : "[index-holders] dry run: nothing is stored"
  );
  const tokens = await deps.listLiveTokens();
  const readTimeoutMs = deps.readTimeoutMs ?? HOLDERS_JOB_READ_TIMEOUT_MS;
  const totals = { tried: 0, read: 0, holders: 0, cut: 0 };
  let unreadable = 0;
  let unstored = 0;
  let failuresInARow = 0;
  for (const { mint } of tokens) {
    if (failuresInARow >= MAX_FAILURES_IN_A_ROW) break;
    totals.tried += 1;
    let token: { readAt: Date; found: HoldersFound };
    try {
      token = await within(readToken(deps, mint), readTimeoutMs);
    } catch {
      // Nothing of the error: its text can carry the RPC URL.
      unreadable += 1;
      failuresInARow += 1;
      continue;
    }
    if (storing) {
      try {
        await deps.store.replace(mint, {
          readAt: token.readAt,
          holders: token.found.holders,
          cut: token.found.cut,
        });
      } catch {
        // Nothing of the error: its text can carry the wallets.
        unstored += 1;
        failuresInARow += 1;
        continue;
      }
    }
    failuresInARow = 0;
    totals.read += 1;
    totals.holders += token.found.holders.length;
    if (token.found.cut) totals.cut += 1;
  }

  const kept = HOLDERS_KEPT.toLocaleString("en-US");
  deps.print(
    `live tokens: ${tokens.length}, ${storing ? "read and stored" : "read"}: ${totals.read}`
  );
  deps.print(
    `${storing ? "holders stored" : "holders a run would store"}: ${totals.holders}`
  );
  deps.print(
    `tokens with more holders than are kept: ${totals.cut} (of each, only the largest ${kept} are ${storing ? "stored" : "kept"})`
  );
  deps.print(`tokens that couldn't be read: ${unreadable}`);
  if (storing)
    deps.print(`tokens whose holders couldn't be stored: ${unstored}`);
  // Three failures in a row are the only reason to leave tokens unread.
  const left = tokens.length - totals.tried;
  if (left > 0)
    deps.print(
      `stopped after three failures in a row: ${count(left, "token")} not read`
    );
  return { ok: unreadable + unstored === 0 };
}

// ---------------------------------------------------------------- the command line

export const INDEX_HOLDERS_USAGE = `Keeps every live token's holders in the database: what the leaderboard is
answered from once there are more live tokens than it reads on demand.

  npm run index-holders -- --dry-run
  npm run index-holders -- --run

  --dry-run  reads every live token's holders and counts them; stores nothing
  --run      reads every live token's holders, one token at a time, and
             replaces what is stored of each token as soon as it is read

It prints counts only: no wallet, no token and no amount. The exit code is 0
when no token failed, 1 otherwise, 2 for a usage error.`;

export class IndexHoldersUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IndexHoldersUsageError";
  }
}

/** The command line's options; throws IndexHoldersUsageError for anything else. */
export function parseIndexHoldersArguments(
  args: readonly string[]
): { help: true } | { help: false; options: IndexHoldersOptions } {
  let mode: IndexHoldersOptions["mode"] | undefined;
  for (const arg of args) {
    switch (arg) {
      case "--help":
      case "-h":
        return { help: true };
      case "--dry-run":
      case "--run": {
        const chosen = arg.slice(2) as IndexHoldersOptions["mode"];
        if (mode && mode !== chosen)
          throw new IndexHoldersUsageError("Choose one of --dry-run and --run");
        mode = chosen;
        break;
      }
      default:
        throw new IndexHoldersUsageError(`Unknown argument: ${arg}`);
    }
  }
  if (!mode) throw new IndexHoldersUsageError("Choose --dry-run or --run");
  return { help: false, options: { mode } };
}
