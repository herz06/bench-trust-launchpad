import "server-only";
import { createSolanaRpc, getBase64Encoder, type Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS, type SalePhase } from "../../generated/bench";
import type { PacedSender } from "./chain-history";
import {
  listUnpaidTickets,
  readLaunchSettings,
  readTokenState,
} from "./launch-chain";
import type { AccountReader, ChainAccount } from "./token-chain";
import { within } from "./within";

/**
 * A token's trusted sale while it runs: read from the chain when a page
 * asks, and kept for everyone who asks, so that the server's RPC is asked
 * the same whether one person looks at a sale or a thousand
 * (docs/docs-index.md, step 9; docs/creator-withdrawal-model.md, Presale
 * and launch). Bench stores no deposits: the chain's are the record
 * (docs/connections-and-approvals.md, Storage 7).
 *
 * Three things are read, each as the chain shows it to anyone:
 * - **A sale's figures:** the token's state (`["token_state", owner]`): its
 *   phase, the time of its close, what is committed and how many depositors
 *   hold a deposit. One request, at most every 5 seconds per token.
 * - **A sale's participants:** the tickets of its mint that hold a deposit
 *   (launch-chain.ts: listUnpaidTickets), the largest first, tickets that
 *   hold the same in the order of their addresses. One search and a read
 *   per hundred tickets, at most every 10 seconds per token. Of one token
 *   the 100 largest are kept, with the count of all.
 * - **The template's starting market cap,** from the program's global
 *   settings: one request, at most once a minute.
 *
 * Wallets and amounts, and never a member: nothing here knows who is behind
 * a wallet, and nothing here is told (docs/docs-index.md, step 9: the two
 * rules for every page). Which token number a depositor's wallet owns is
 * for trader-numbers.ts to say.
 *
 * The routes that ask are open to everyone, for any token, as often as
 * anyone likes. So what one request can set off is held to this:
 * - **One read per token at a time,** shared by everyone who asks
 *   meanwhile. Nothing is read unless somebody asks: no schedule, nothing
 *   in the background.
 * - **No sooner than its interval** after that token's last read began,
 *   whether that read worked or failed: a node that is down isn't asked
 *   once per visitor.
 * - **A read gets 10 seconds.** Past that it has failed for whoever waited
 *   for it, and it asks for nothing more. A request of its own that is
 *   still with the node is left to end, and no other read of that token
 *   begins before it has: so one token never has two requests waiting.
 *   What that request still brings is kept, if it completes the read, for
 *   those who ask after it. (The line gives a request 30 seconds once it
 *   is sent, so a read does end.)
 * - **If a read fails, the last one is served** while it is younger than a
 *   minute, counted from when its own read began; after that there is
 *   nothing to serve. The starting market cap changes only when the admin
 *   sets the template, and never once that is frozen: its last reading is
 *   served for up to ten minutes.
 * - **At most 200 tokens are kept** of each kind: beyond that the one asked
 *   for longest ago goes, and is read anew when somebody asks for it again.
 *   A token that is being read is never the one to go, so a token gets
 *   nothing while all 200 are being read.
 * - **Every request waits in the server's line for its RPC** as one reader
 *   (`createSaleRpc` with chain-history.ts's `asOneReader`), so however
 *   many sales are looked at, Bench's own readings keep their turn.
 * Together: of each of the three, no more requests wait in that line than
 * tokens are kept, one per token.
 *
 * A read that fails is logged as one fixed line, once per failed read, and
 * never with what it threw: the error's text can carry the RPC URL's API
 * key. Nothing here rejects.
 *
 * In memory, so per server instance, like the rate limits.
 */

// ---------------------------------------------------------------- what is served

/** A trusted sale as its token state has it. */
export type SaleFigures = {
  /** The phase as it is stored: a close that has lapsed is still stored as closed (app/lib/market/sale.ts: salePhaseOf). */
  phase: SalePhase;
  /** Unix time of the owner's close; 0 while the sale is open. */
  closedAt: bigint;
  /** Lamports committed: frozen once the sale is closed. */
  presaleTotal: bigint;
  /** Tickets holding more than 0. */
  depositors: number;
};

/** When something was read, and whether the read after it failed. */
type Read = {
  /** Unix time, in seconds, when this read began. */
  readAt: number;
  /** The read after this one failed: this is the last that could be read. */
  stale: boolean;
};

export type SaleFiguresRead = SaleFigures & Read;

/** A depositor's wallet and the lamports their ticket holds. */
export type SaleParticipant = { wallet: Address; lamports: bigint };

export type SaleParticipantsRead = Read & {
  /** The largest deposit first; at most SALE_PARTICIPANTS_KEPT of them. */
  participants: SaleParticipant[];
  /** How many tickets hold a deposit in all. */
  total: number;
};

/** A token whose sale runs, as the server's list names it (market-runtime.ts). */
export type BookedSale = { number: number; mint: Address; owner: Address };

export type SaleBook = {
  /**
   * The sale's figures (see above); null if there are none to serve. Never
   * rejects.
   */
  figures(sale: BookedSale): Promise<SaleFiguresRead | null>;
  /**
   * The sale's participants (see above); null if there are none to serve.
   * Never rejects. What it gives is kept for everyone who asks: don't
   * change it.
   */
  participants(sale: BookedSale): Promise<SaleParticipantsRead | null>;
  /**
   * The template's starting market cap, in lamports; null while no
   * template is set, or none can be told. Never rejects.
   */
  startingMarketCap(): Promise<bigint | null>;
};

// ---------------------------------------------------------------- the limits

/** The least time between two reads of one sale's figures, counted from when a read begins. */
export const SALE_FIGURES_REFRESH_MS = 5_000;
/** The least time between two reads of one sale's participants. */
export const SALE_PARTICIPANTS_REFRESH_MS = 10_000;
/** The least time between two reads of the template's starting market cap. */
export const SALE_TEMPLATE_REFRESH_MS = 60_000;
/**
 * How soon the starting market cap is read again after a read that failed
 * and left nothing to serve: without it no sale has a projection.
 */
export const SALE_TEMPLATE_RETRY_MS = 5_000;
/** How old a sale's last figures and participants may be served when the read after them failed. */
export const SALE_STALE_MS = 60_000;
/** How old the last starting market cap may be served when the read after it failed. */
export const SALE_TEMPLATE_STALE_MS = 600_000;
/**
 * How long the chain gets for one read. A node that hangs would otherwise
 * hold every visitor's request for as long as it likes: past this the read
 * has failed for whoever waited for it.
 */
export const SALE_READ_TIMEOUT_MS = 10_000;
/** The most tokens whose figures, and whose participants, are kept. */
export const SALE_TOKENS_KEPT = 200;
/** The most participants kept and returned for one token: the largest. */
export const SALE_PARTICIPANTS_KEPT = 100;

// ---------------------------------------------------------------- the requests

/** A token's state, as far as a sale's figures are read from it. */
export type SaleState = SaleFigures & { mint: Address; number: number };

/** A ticket that holds a deposit. */
export type SaleTicket = {
  address: Address;
  depositor: Address;
  amount: bigint;
};

/** A read under way, as its requests see it. */
export type SaleReading = {
  /** Whether the read's time is up: it asks for nothing more. */
  late(): boolean;
};

/** What the book asks of the chain. Each may reject; an error may carry the RPC URL. */
export type SaleRpc = {
  /** `owner`'s token state as it is now; null if that wallet has none. */
  tokenState(owner: Address): Promise<SaleState | null>;
  /** The tickets of `mint`'s trusted sale that hold a deposit. */
  tickets(mint: Address, reading: SaleReading): Promise<readonly SaleTicket[]>;
  /** The template's starting market cap, in lamports; null while the settings have none. */
  startingMarketCap(): Promise<bigint | null>;
};

/**
 * The chain's accounts at "confirmed", as the app's other readers read them
 * (token-chain.ts: createAccountReader), each request sent through `send`.
 * A deposit shows in a sale's figures as soon as it is confirmed, as it
 * does in the depositor's own browser.
 */
function createPacedAccounts(
  rpcUrl: string,
  send: PacedSender
): Pick<AccountReader, "getAccount" | "getAccounts"> {
  const rpc = createSolanaRpc(rpcUrl);
  const base64 = getBase64Encoder();
  return {
    async getAccount(address) {
      const { value } = await send((abortSignal) =>
        rpc
          .getAccountInfo(address, {
            encoding: "base64",
            commitment: "confirmed",
          })
          .send({ abortSignal })
      );
      if (!value) return null;
      return {
        address,
        owner: value.owner,
        lamports: value.lamports,
        executable: value.executable,
        data: new Uint8Array(base64.encode(value.data[0])),
      };
    },
    async getAccounts(addresses) {
      if (addresses.length === 0) return [];
      const { value } = await send((abortSignal) =>
        rpc
          .getMultipleAccounts([...addresses], {
            encoding: "base64",
            commitment: "confirmed",
          })
          .send({ abortSignal })
      );
      return value.map((account, index) =>
        account
          ? {
              address: addresses[index],
              owner: account.owner,
              lamports: account.lamports,
              executable: account.executable,
              data: new Uint8Array(base64.encode(account.data[0])),
            }
          : null
      );
    },
  };
}

/**
 * The requests above on an RPC URL (which may carry an API key: never log
 * it or its errors), every one of them sent through `send`: the server's
 * line for its RPC, entered as one reader (chain-history.ts: `asOneReader`
 * over `sharedPacedSender`). All at "confirmed".
 *
 * With them, `accounts`: several accounts in one request through the same
 * line, for whoever tells which token a depositor's wallet owns
 * (trader-numbers.ts).
 */
export function createSaleRpc(
  rpcUrl: string,
  send: PacedSender,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): SaleRpc & {
  /** In the order asked; null where no account exists. At most 100, the node's own limit. */
  accounts(addresses: readonly Address[]): Promise<(ChainAccount | null)[]>;
} {
  const reader = createPacedAccounts(rpcUrl, send);
  return {
    tokenState: (owner) => readTokenState(reader, owner, programAddress),
    tickets: (mint, reading) =>
      listUnpaidTickets(rpcUrl, mint, programAddress, (request) =>
        // A read whose time is up doesn't enter the line again.
        reading.late()
          ? Promise.reject(new Error("The read's time is up"))
          : send(request)
      ),
    async startingMarketCap() {
      const settings = await readLaunchSettings(reader, programAddress);
      // 0 while the admin hasn't set a template.
      return settings && settings.startingMarketCap > 0n
        ? settings.startingMarketCap
        : null;
    },
    accounts: (addresses) => reader.getAccounts(addresses),
  };
}

// ---------------------------------------------------------------- participants from tickets

/**
 * A sale's participants from its tickets that hold a deposit: pure. The
 * largest deposit first; tickets that hold the same, in the order of their
 * addresses as text. `total` is every one of them, `participants` the
 * largest SALE_PARTICIPANTS_KEPT.
 *
 * A depositor has one ticket per sale (its address follows from the mint
 * and their wallet), so a ticket is a participant.
 */
export function participantsOf(tickets: readonly SaleTicket[]): {
  participants: SaleParticipant[];
  total: number;
} {
  const held = tickets
    .filter((ticket) => ticket.amount > 0n)
    .sort((a, b) =>
      a.amount !== b.amount
        ? a.amount > b.amount
          ? -1
          : 1
        : a.address < b.address
          ? -1
          : a.address > b.address
            ? 1
            : 0
    );
  return {
    participants: held
      .slice(0, SALE_PARTICIPANTS_KEPT)
      .map((ticket) => ({ wallet: ticket.depositor, lamports: ticket.amount })),
    total: held.length,
  };
}

// ---------------------------------------------------------------- what is kept

/** What is kept under one key. */
type Kept<Value> = {
  /** The last value that could be read, and when its read began, in milliseconds. */
  last?: { value: Value; beganAt: number };
  /** When the last read began, in milliseconds. */
  attemptedAt?: number;
  /** Whether the last read failed, or hasn't ended in its time. */
  failed: boolean;
  /** Whether a read hasn't ended: a request of its own may still be with the node, and no other read begins. */
  reading: boolean;
  /** The last read as whoever asks waits for it: over once it has ended or its time is up. Never rejects. */
  waited?: Promise<void>;
};

/**
 * Values read under keys and kept for everyone who asks, by the rules at
 * the top of this file: one read per key at a time, no sooner than
 * `refreshMs` after the last began, `timeoutMs` for those who wait, the
 * last value for `staleMs` after a read that failed, and `most` keys.
 */
function createKeptReads<Value>(options: {
  refreshMs: number;
  /** The wait before the next read when one has failed and nothing is left to serve. Default: `refreshMs`. */
  retryMs?: number;
  staleMs: number;
  timeoutMs: number;
  most: number;
  now: () => number;
  /** The fixed line a failed read is logged as. */
  failure: string;
}) {
  const { refreshMs, staleMs, timeoutMs, most, now, failure } = options;
  const retryMs = options.retryMs ?? refreshMs;
  /**
   * What is kept, by key. A map lists its keys in the order they were put
   * in, and a key asked for is put in again: the first is always the one
   * asked for longest ago.
   */
  const kept = new Map<string, Kept<Value>>();

  /**
   * What is kept under `key`, which somebody asks for now. A key that isn't
   * kept yet takes the place of the one asked for longest ago; null if
   * every key kept is being read.
   */
  function keptOf(key: string): Kept<Value> | null {
    const found = kept.get(key);
    if (found) {
      kept.delete(key);
      kept.set(key, found);
      return found;
    }
    if (kept.size >= most) {
      // Not one that is being read: its request would wait beside the
      // next one's, and the line would hold more than one per key kept.
      let idle: string | undefined;
      for (const [candidate, entry] of kept) {
        if (!entry.reading) {
          idle = candidate;
          break;
        }
      }
      if (idle === undefined) return null;
      kept.delete(idle);
    }
    const entry: Kept<Value> = { failed: false, reading: false };
    kept.set(key, entry);
    return entry;
  }

  /** The last value, if it is young enough to stand in for a read that failed. */
  function standIn(
    entry: Kept<Value>
  ): { value: Value; beganAt: number } | null {
    if (!entry.last) return null;
    const age = now() - entry.last.beganAt;
    // A value from "later" than now is of no known age.
    return age >= 0 && age < staleMs ? entry.last : null;
  }

  /** Whether `entry` is to be read now. */
  function due(entry: Kept<Value>): boolean {
    if (entry.attemptedAt === undefined) return true;
    const since = now() - entry.attemptedAt;
    const wait = entry.failed && !standIn(entry) ? retryMs : refreshMs;
    // A clock that was set back mustn't stop the reads.
    return since >= wait || since < 0;
  }

  /** Begins a read into `entry`. Only called while none is under way. */
  function begin(
    entry: Kept<Value>,
    read: (reading: SaleReading) => Promise<Value>
  ) {
    const beganAt = now();
    entry.attemptedAt = beganAt;
    entry.reading = true;
    let late = false;
    let logged = false;
    const fail = () => {
      entry.failed = true;
      // Once per failed read, and never what it threw: that could name the RPC URL.
      if (!logged) console.error(failure);
      logged = true;
    };
    const ended = (async () => {
      try {
        const value = await read({ late: () => late });
        // Kept even where it comes after its time: it is what the chain
        // said, and those who ask next are served by it.
        entry.last = { value, beganAt };
        entry.failed = false;
      } catch {
        fail();
      } finally {
        // Only now may another read of this key begin.
        entry.reading = false;
      }
    })();
    entry.waited = within(ended, timeoutMs).catch(() => {
      // Its time is up: it asks for nothing more, and has failed for
      // whoever waited for it.
      late = true;
      fail();
    });
  }

  return {
    /**
     * The value under `key`, read first with `read` where that is due; null
     * if there is none to serve. Never rejects.
     */
    async get(
      key: string,
      read: (reading: SaleReading) => Promise<Value>
    ): Promise<({ value: Value } & Read) | null> {
      const entry = keptOf(key);
      if (!entry) return null;
      if (!entry.reading && due(entry)) begin(entry, read);
      if (entry.waited) await entry.waited;
      const served = entry.failed ? standIn(entry) : (entry.last ?? null);
      return (
        served && {
          value: served.value,
          readAt: Math.floor(served.beganAt / 1000),
          stale: entry.failed,
        }
      );
    },
  };
}

// ---------------------------------------------------------------- the book

/**
 * The server's sales over an RPC; tests pass their own, and a clock they
 * move. The rules are at the top of this file.
 */
export function createSaleBook(deps: {
  rpc: SaleRpc;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: SALE_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
}): SaleBook {
  const { rpc } = deps;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.readTimeoutMs ?? SALE_READ_TIMEOUT_MS;
  const figures = createKeptReads<SaleFigures>({
    refreshMs: SALE_FIGURES_REFRESH_MS,
    staleMs: SALE_STALE_MS,
    timeoutMs,
    most: SALE_TOKENS_KEPT,
    now,
    failure: "[market] sale: unreadable",
  });
  const participants = createKeptReads<ReturnType<typeof participantsOf>>({
    refreshMs: SALE_PARTICIPANTS_REFRESH_MS,
    staleMs: SALE_STALE_MS,
    timeoutMs,
    most: SALE_TOKENS_KEPT,
    now,
    failure: "[market] participants: unreadable",
  });
  const template = createKeptReads<bigint | null>({
    refreshMs: SALE_TEMPLATE_REFRESH_MS,
    retryMs: SALE_TEMPLATE_RETRY_MS,
    staleMs: SALE_TEMPLATE_STALE_MS,
    timeoutMs,
    most: 1,
    now,
    failure: "[market] template: unreadable",
  });

  return {
    async figures(sale) {
      const read = await figures.get(sale.mint, async () => {
        const state = await rpc.tokenState(sale.owner);
        // The list named this token as that wallet's. A wallet without a
        // state, or with another token's, is no reading of this sale.
        if (!state || state.mint !== sale.mint || state.number !== sale.number)
          throw new Error("Not the token's state");
        // Written out field by field: nothing else of the state is kept.
        return {
          phase: state.phase,
          closedAt: state.closedAt,
          presaleTotal: state.presaleTotal,
          depositors: state.depositors,
        };
      });
      return read && { ...read.value, readAt: read.readAt, stale: read.stale };
    },
    async participants(sale) {
      const read = await participants.get(sale.mint, async (reading) =>
        participantsOf(await rpc.tickets(sale.mint, reading))
      );
      return read && { ...read.value, readAt: read.readAt, stale: read.stale };
    },
    async startingMarketCap() {
      const read = await template.get("template", () =>
        rpc.startingMarketCap()
      );
      return read ? read.value : null;
    },
  };
}
