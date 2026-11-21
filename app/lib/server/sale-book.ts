import "server-only";
import { createSolanaRpc, getBase64Encoder, type Address } from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  findTokenStatePda,
  getTokenStateDecoder,
  getTokenStateSize,
  SalePhase,
  TOKEN_STATE_DISCRIMINATOR,
} from "../../generated/bench";
import { dlmmSettingsReadiness } from "../dlmm/bench-settings";
import type { PacedSender } from "./chain-history";
import {
  listUnpaidTickets,
  readDlmmSettings,
  readLaunchConfiguration,
  readLaunchSettings,
  TOKEN_STATE_PHASE_OFFSET,
} from "./launch-chain";
import type { AccountReader, ChainAccount } from "./token-chain";
import { within } from "./within";

/**
 * A token's trusted sale while it runs: read from the chain when a page
 * asks, and kept for everyone who asks, so that what the server asks of its
 * RPC doesn't grow with the visitors (docs/docs-index.md, step 9;
 * docs/creator-withdrawal-model.md, Presale and launch). Bench stores no
 * deposits: the chain's are the record (docs/connections-and-approvals.md,
 * Storage 7).
 *
 * Three things are read, each as the chain shows it to anyone:
 * - **The sales' figures:** each token's state (`["token_state", owner]`):
 *   its phase, the time of its close, what is committed and how many
 *   depositors hold a deposit. Every sale's at once, one request per
 *   hundred (`readSalesFigures`): the server reads them so at most every 5
 *   seconds, for all sales together (market-runtime.ts).
 * - **A sale's participants:** the tickets of its mint that hold a deposit
 *   (launch-chain.ts: listUnpaidTickets), the largest first, tickets that
 *   hold the same in the order of their addresses. One search through the
 *   program's accounts, which the node bills dearly, and a read per hundred
 *   tickets. Of one token the 100 largest are kept, with the count of all.
 * - **The template's starting market cap,** from the program's global
 *   settings: one request, at most once a minute. While those say that new
 *   launches go to Meteora DLMM Pro, Bench's DLMM Pro settings
 *   (`["dlmm_settings"]`) in a second request: a sale then launches on DLMM
 *   Pro's curve, in pools of their tick spacing (`SaleTemplate`).
 *
 * Wallets and amounts, and never a member: nothing here knows who is behind
 * a wallet, and nothing here is told (docs/docs-index.md, step 9: the two
 * rules for every page). Which token number a depositor's wallet owns is
 * for trader-numbers.ts to say.
 *
 * The routes that ask are open to everyone, for any token, as often as
 * anyone likes. So what one request can set off is held to this:
 * - **A sale's participants are read again only when its figures change:**
 *   its phase, what is committed or how many depositors hold a deposit
 *   aren't what they were when its kept list was read. A sale where
 *   nothing happens is read once, however long and by however many it is
 *   looked at.
 * - **No sooner than 10 seconds after that sale's last read began,**
 *   whether that read worked or failed: a node that is down isn't asked
 *   once per visitor.
 * - **At most one participants read begins per second, over all sales**
 *   (SALE_PARTICIPANTS_READS_PER_SECOND). A read that is due beyond that
 *   isn't begun: so whoever asks for every sale in turn costs one search a
 *   second at the most.
 * - **Until a newer list is in, the kept one is served, marked stale:**
 *   while the read that is due hasn't begun, has failed, or is past its
 *   time. A sale with no list kept has none to serve.
 * - **One read per token at a time,** shared by everyone who asks while it
 *   runs and needs it. Nothing is read unless somebody asks: no schedule,
 *   nothing in the background.
 * - **A read gets 10 seconds.** Past that it has failed for whoever waited
 *   for it, and it asks for nothing more. A request of its own that is
 *   still with the node is left to end, and no other read of that token
 *   begins before it has: so one token never has two requests waiting.
 *   What that request still brings is kept, if it completes the read, for
 *   those who ask after it. (The line gives a request 30 seconds once it
 *   is sent, so a read does end.)
 * - **At most 200 tokens' lists are kept:** beyond that the one asked for
 *   longest ago goes, and is read anew when somebody asks for it again. A
 *   token that is being read is never the one to go, so a token gets
 *   nothing while all 200 are being read.
 * - **Every request waits in the server's line for its RPC** as one reader
 *   (`createSaleRpc` with chain-history.ts's `asOneReader`), so however
 *   many sales are looked at, Bench's own readings keep their turn. No more
 *   participants requests wait in that line than tokens are kept, one per
 *   token.
 * - **The starting market cap** changes only when the admin sets the
 *   template, and never once that is frozen; where new launches go, only
 *   when the admin moves the switch. One read at a time, at most once a
 *   minute, 10 seconds for it; if a read fails, its last reading is served
 *   for up to ten minutes, and with none to serve it is tried again five
 *   seconds later.
 *
 * A read that fails is logged as one fixed line, once per failed read, and
 * never with what it threw: the error's text can carry the RPC URL's API
 * key. Nothing here rejects but `readSalesFigures`, whose caller logs.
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

/** When something was read, and whether it stands for the chain as it is now. */
type Read = {
  /** Unix time, in seconds, when this read began. */
  readAt: number;
  /** A newer read was due and isn't in (it failed, or hasn't begun): this is the last that could be read. */
  stale: boolean;
};

/** A sale's figures as the server serves them (market-runtime.ts). */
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

/** The launch template as the program's settings have it. */
export type SaleTemplate = {
  /** Its starting market cap, in lamports; null while the settings have no template: nothing can launch then. */
  startingMarketCap: bigint | null;
  /**
   * DLMM Pro's tick spacing, while new launches go to Meteora DLMM Pro and
   * Bench's DLMM Pro settings are ready for this starting market cap (the
   * program's own condition for such a launch: app/lib/dlmm/bench-settings.ts,
   * dlmmSettingsReadiness). A sale then opens on DLMM Pro's curve
   * (app/lib/market/sale.ts: projectedOpening, saleStartingMarketCap).
   * Absent while launches go to DAMM v2, and while the DLMM Pro settings
   * aren't ready: what a sale shows is then DAMM v2's, as before DLMM Pro.
   */
  dlmmTickSpacing?: number;
};

export type SaleBook = {
  /**
   * The sale's participants as they stand at `figures`, its figures as the
   * server read them last (see above): the kept list, read again first
   * where it was read at other figures and a read may begin; null if there
   * is none to serve. Never rejects. What it gives is kept for everyone who
   * asks: don't change it.
   */
  participants(
    sale: BookedSale,
    figures: SaleFigures
  ): Promise<SaleParticipantsRead | null>;
  /** The launch template; null while it can't be told. Never rejects. */
  template(): Promise<SaleTemplate | null>;
};

// ---------------------------------------------------------------- the limits

/** The least time between two reads of the sales' figures, counted from when a read begins (market-runtime.ts). */
export const SALE_FIGURES_REFRESH_MS = 5_000;
/** How old the last figures may be served when the read after them failed (market-runtime.ts). */
export const SALE_STALE_MS = 60_000;
/** The least time between two reads of one sale's participants, counted from when a read begins. */
export const SALE_PARTICIPANTS_REFRESH_MS = 10_000;
/** How many participants reads may begin in a second, over all sales together. */
export const SALE_PARTICIPANTS_READS_PER_SECOND = 1;
/** The least time between two reads of the template's starting market cap. */
export const SALE_TEMPLATE_REFRESH_MS = 60_000;
/**
 * How soon the starting market cap is read again after a read that failed
 * and left nothing to serve: without it no sale has a projection.
 */
export const SALE_TEMPLATE_RETRY_MS = 5_000;
/** How old the last starting market cap may be served when the read after it failed. */
export const SALE_TEMPLATE_STALE_MS = 600_000;
/**
 * How long the chain gets for one read. A node that hangs would otherwise
 * hold every visitor's request for as long as it likes: past this the read
 * has failed for whoever waited for it.
 */
export const SALE_READ_TIMEOUT_MS = 10_000;
/** The most tokens whose participants are kept. */
export const SALE_TOKENS_KEPT = 200;
/** The most participants kept and returned for one token: the largest. */
export const SALE_PARTICIPANTS_KEPT = 100;
/** How many token states one request names: the node's own limit for `getMultipleAccounts`. */
export const SALE_STATES_PER_READ = 100;

// ---------------------------------------------------------------- the sales' figures

/**
 * Where each owner's token state is. The address follows from the wallet
 * and never changes, and working one out takes about a millisecond, so each
 * is worked out once: the figures are read every few seconds.
 */
const stateAddresses = new Map<string, Promise<Address>>();

function tokenStateAddress(
  owner: Address,
  programAddress: Address
): Promise<Address> {
  const key = `${programAddress}/${owner}`;
  let found = stateAddresses.get(key);
  if (!found) {
    found = findTokenStatePda({ owner }, { programAddress }).then(
      ([address]) => address
    );
    found.catch(() => stateAddresses.delete(key));
    stateAddresses.set(key, found);
  }
  return found;
}

/**
 * `sale`'s figures from `account`, if it is the program's token state of
 * that very token; else null.
 */
function figuresIn(
  account: ChainAccount | null,
  sale: BookedSale,
  programAddress: Address
): SaleFigures | null {
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== getTokenStateSize() ||
    !TOKEN_STATE_DISCRIMINATOR.every((byte, i) => account.data[i] === byte) ||
    // A phase this client doesn't know is no phase it can show: it is
    // never taken for an open sale.
    !(account.data[TOKEN_STATE_PHASE_OFFSET] in SalePhase)
  )
    return null;
  let state;
  try {
    state = getTokenStateDecoder().decode(account.data);
  } catch {
    return null;
  }
  // The list named this token as that wallet's. A state of another token
  // is no reading of this sale.
  if (state.mint !== sale.mint || state.number !== sale.number) return null;
  // Written out field by field: nothing else of the state is kept.
  return {
    phase: state.phase,
    closedAt: state.closedAt,
    presaleTotal: state.presaleTotal,
    depositors: state.depositors,
  };
}

/**
 * The figures of every sale in `sales`, by mint, from their token states as
 * the chain has them now: one request for every hundred of them, through
 * `reader` (the reader the live tokens' snapshot is read with:
 * market-runtime.ts). A token state is found by the wallet the list names
 * as the token's owner.
 *
 * A sale whose state is missing, isn't the program's token state, is in a
 * phase this client doesn't know, or is another token's (its number or its
 * mint) has null: nothing is guessed for it, and the others are read all
 * the same.
 *
 * Rejects if a request fails or answers something else than was asked.
 * Such an error can carry the RPC's own text: callers neither log nor
 * return it.
 */
export async function readSalesFigures(
  reader: Pick<AccountReader, "getAccounts">,
  sales: readonly BookedSale[],
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Map<Address, SaleFigures | null>> {
  const addresses = await Promise.all(
    sales.map((sale) => tokenStateAddress(sale.owner, programAddress))
  );
  const figures = new Map<Address, SaleFigures | null>();
  for (let i = 0; i < sales.length; i += SALE_STATES_PER_READ) {
    const asked = addresses.slice(i, i + SALE_STATES_PER_READ);
    const accounts = await reader.getAccounts(asked);
    // An answer that doesn't line up with the question is no answer.
    if (accounts.length !== asked.length)
      throw new Error("The accounts read don't match the ones asked for");
    accounts.forEach((account, at) => {
      const sale = sales[i + at];
      figures.set(sale.mint, figuresIn(account, sale, programAddress));
    });
  }
  return figures;
}

// ---------------------------------------------------------------- the requests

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
  /** The tickets of `mint`'s trusted sale that hold a deposit. */
  tickets(mint: Address, reading: SaleReading): Promise<readonly SaleTicket[]>;
  /** The template's starting market cap, in lamports; null while the settings have none. */
  startingMarketCap(): Promise<bigint | null>;
  /**
   * The launch template with where new launches go (`SaleTemplate`), from
   * the same read of the settings, and Bench's DLMM Pro settings where those
   * say DLMM Pro. The book asks this where it is there, and else
   * `startingMarketCap` alone: DAMM v2's template.
   */
  launchTemplate?(): Promise<SaleTemplate>;
};

/**
 * The chain's accounts at "confirmed", as the app's other readers read them
 * (token-chain.ts: createAccountReader), each request sent through `send`.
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
 * over `sharedPacedSender`). All at "confirmed": a deposit shows as soon as
 * it is confirmed, as it does in the depositor's own browser.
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
  /** Always there on the chain's RPC (see `SaleRpc`). */
  launchTemplate(): Promise<SaleTemplate>;
  /** In the order asked; null where no account exists. At most 100, the node's own limit. */
  accounts(addresses: readonly Address[]): Promise<(ChainAccount | null)[]>;
} {
  const reader = createPacedAccounts(rpcUrl, send);
  return {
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
    async launchTemplate() {
      const configuration = await readLaunchConfiguration(
        reader,
        programAddress
      );
      // 0 while the admin hasn't set a template.
      const startingMarketCap =
        configuration && configuration.settings.startingMarketCap > 0n
          ? configuration.settings.startingMarketCap
          : null;
      // Launches go to DAMM v2: one request, as `startingMarketCap` makes.
      if (
        startingMarketCap === null ||
        configuration?.launchAmm !== AMM_DLMM_PRO
      )
        return { startingMarketCap };
      const dlmm = await readDlmmSettings(reader, programAddress);
      // A DLMM Pro launch runs only on settings that are ready for this
      // starting market cap. Until they are, no launch runs at all, and
      // nothing tells which curve the next one will take: DAMM v2's
      // figures are shown, as before the switch.
      return dlmm && dlmmSettingsReadiness(dlmm, startingMarketCap) === "ready"
        ? { startingMarketCap, dlmmTickSpacing: dlmm.tickSpacing }
        : { startingMarketCap };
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
type Kept<Value, Mark> = {
  /**
   * The last value that could be read, what it was read for (`Mark`: a
   * sale's figures, say), and when its read began, in milliseconds.
   */
  last?: { value: Value; mark: Mark; beganAt: number };
  /** When the last read began, in milliseconds. */
  attemptedAt?: number;
  /** Whether the last read failed, or hasn't ended in its time. */
  failed: boolean;
  /** Whether a read hasn't ended: a request of its own may still be with the node, and no other read begins. */
  reading: boolean;
  /** The last read as whoever asks waits for it: over once it has ended or its time is up. Never rejects. */
  waited?: Promise<void>;
};

/** A value as it is served: the value, when its read began, and whether a newer one was due. */
type Served<Value> = { value: Value } & Read;

/** When a kind of read is due, and what is served of it. */
type Rules<Value, Mark> = {
  /**
   * Whether a read is to begin now for whoever asks with `mark`. Asked only
   * while none is under way; a key that isn't kept comes as an empty entry.
   */
  due(entry: Kept<Value, Mark>, mark: Mark): boolean;
  /** Whether whoever asks with `mark` waits for the read under way. */
  waits(entry: Kept<Value, Mark>, mark: Mark): boolean;
  /** What is served to whoever asks with `mark`, once they have waited; null for nothing. */
  served(entry: Kept<Value, Mark>, mark: Mark): Served<Value> | null;
};

/**
 * Values read under keys and kept for everyone who asks, by the rules at
 * the top of this file: one read per key at a time, `timeoutMs` for those
 * who wait, `most` keys, and `rules` for when a read is due and what is
 * served.
 */
function createKeptReads<Value, Mark>(options: {
  rules: Rules<Value, Mark>;
  timeoutMs: number;
  most: number;
  now: () => number;
  /** The fixed line a failed read is logged as. */
  failure: string;
  /** Told whenever a read begins. */
  began?: () => void;
}) {
  const { rules, timeoutMs, most, now, failure } = options;
  /**
   * What is kept, by key. A map lists its keys in the order they were put
   * in, and a key asked for is put in again: the first is always the one
   * asked for longest ago.
   */
  const kept = new Map<string, Kept<Value, Mark>>();

  /**
   * A place for `key`, which a read is about to begin for: the key asked
   * for longest ago goes for it where all places are taken; null if every
   * key kept is being read.
   */
  function place(key: string): Kept<Value, Mark> | null {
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
    const entry: Kept<Value, Mark> = { failed: false, reading: false };
    kept.set(key, entry);
    return entry;
  }

  /** Begins a read into `entry`, for `mark`. Only called while none is under way. */
  function begin(
    entry: Kept<Value, Mark>,
    mark: Mark,
    read: (reading: SaleReading) => Promise<Value>
  ) {
    const beganAt = now();
    entry.attemptedAt = beganAt;
    entry.reading = true;
    options.began?.();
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
        entry.last = { value, mark, beganAt };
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
     * What is served under `key` to whoever asks with `mark`, read first
     * with `read` where that is due; null if there is none to serve. Never
     * rejects.
     */
    async get(
      key: string,
      mark: Mark,
      read: (reading: SaleReading) => Promise<Value>
    ): Promise<Served<Value> | null> {
      let entry = kept.get(key) ?? null;
      if (entry) {
        // Asked for now: the last to go.
        kept.delete(key);
        kept.set(key, entry);
      }
      if (
        !entry?.reading &&
        rules.due(entry ?? { failed: false, reading: false }, mark)
      ) {
        entry ??= place(key);
        if (entry) begin(entry, mark, read);
      }
      if (!entry) return null;
      if (entry.waited && rules.waits(entry, mark)) await entry.waited;
      return rules.served(entry, mark);
    },
  };
}

/** Whether `ms` have passed since `since`, or nothing was begun yet. A clock that was set back mustn't stop the reads. */
function spaced(since: number | undefined, ms: number, now: number): boolean {
  if (since === undefined) return true;
  const passed = now - since;
  return passed >= ms || passed < 0;
}

// ---------------------------------------------------------------- the book

/** What a sale's participants are read again for: the figures that change with a deposit, a take-back, a close or a launch. */
type ParticipantsMark = Pick<
  SaleFigures,
  "phase" | "presaleTotal" | "depositors"
>;

const sameMark = (a: ParticipantsMark, b: ParticipantsMark) =>
  a.phase === b.phase &&
  a.presaleTotal === b.presaleTotal &&
  a.depositors === b.depositors;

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

  /** When the last participants read began, of whichever sale. */
  let participantsBegan: number | undefined;
  /** Whether the kept list was read at other figures than `mark`, or there is none. */
  const outdated = (
    entry: Kept<ReturnType<typeof participantsOf>, ParticipantsMark>,
    mark: ParticipantsMark
  ) => !entry.last || !sameMark(entry.last.mark, mark);
  const participants = createKeptReads<
    ReturnType<typeof participantsOf>,
    ParticipantsMark
  >({
    rules: {
      due: (entry, mark) =>
        outdated(entry, mark) &&
        spaced(entry.attemptedAt, SALE_PARTICIPANTS_REFRESH_MS, now()) &&
        spaced(
          participantsBegan,
          1_000 / SALE_PARTICIPANTS_READS_PER_SECOND,
          now()
        ),
      // A list that stands for the figures needs no read to wait for.
      waits: outdated,
      served: (entry, mark) =>
        entry.last
          ? {
              value: entry.last.value,
              readAt: Math.floor(entry.last.beganAt / 1000),
              stale: outdated(entry, mark),
            }
          : null,
    },
    timeoutMs,
    most: SALE_TOKENS_KEPT,
    now,
    failure: "[market] participants: unreadable",
    began: () => {
      participantsBegan = now();
    },
  });

  /** The last template, if it is young enough to stand in for a read that failed. */
  const standIn = (entry: Kept<SaleTemplate, undefined>) => {
    if (!entry.last) return null;
    const age = now() - entry.last.beganAt;
    // A value from "later" than now is of no known age.
    return age >= 0 && age < SALE_TEMPLATE_STALE_MS ? entry.last : null;
  };
  const template = createKeptReads<SaleTemplate, undefined>({
    rules: {
      due: (entry) =>
        spaced(
          entry.attemptedAt,
          entry.failed && !standIn(entry)
            ? SALE_TEMPLATE_RETRY_MS
            : SALE_TEMPLATE_REFRESH_MS,
          now()
        ),
      waits: () => true,
      served: (entry) => {
        const last = entry.failed ? standIn(entry) : entry.last;
        return last
          ? {
              value: last.value,
              readAt: Math.floor(last.beganAt / 1000),
              stale: entry.failed,
            }
          : null;
      },
    },
    timeoutMs,
    most: 1,
    now,
    failure: "[market] template: unreadable",
  });

  return {
    async participants(sale, figures) {
      // Written out: the figures' own times don't make another list.
      const mark: ParticipantsMark = {
        phase: figures.phase,
        presaleTotal: figures.presaleTotal,
        depositors: figures.depositors,
      };
      const read = await participants.get(sale.mint, mark, async (reading) =>
        participantsOf(await rpc.tickets(sale.mint, reading))
      );
      return read && { ...read.value, readAt: read.readAt, stale: read.stale };
    },
    async template() {
      const read = await template.get("template", undefined, async () =>
        rpc.launchTemplate
          ? await rpc.launchTemplate()
          : { startingMarketCap: await rpc.startingMarketCap() }
      );
      return read && { ...read.value };
    },
  };
}
