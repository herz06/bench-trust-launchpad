import "server-only";
import {
  AccountRole,
  createNoopSigner,
  createSolanaRpc,
  getAddressEncoder,
  getBase58Decoder,
  getI64Encoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Address,
  type Base58EncodedBytes,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  DLMM_POOL_DISCRIMINATOR,
  DLMM_SETTINGS_DISCRIMINATOR,
  FILL_BOOK_DISCRIMINATOR,
  FILL_BOOK_SEED,
  FILL_ORDERS_SEED,
  findDlmmSettingsPda,
  findGlobalPda,
  findTokenStatePda,
  getDlmmPoolDecoder,
  getDlmmPoolSize,
  getDlmmSettingsDecoder,
  getDlmmSettingsSize,
  getFillBookDecoder,
  getFillBookSize,
  getClaimTokensInstruction,
  getCloseSaleInstructionAsync,
  getGlobalDecoder,
  getGlobalSize,
  getLaunchRecordDecoder,
  getLaunchRecordSize,
  getPayoutInstruction,
  getTicketDecoder,
  getTicketSize,
  getTokenStateDecoder,
  getTokenStateSize,
  GLOBAL_DISCRIMINATOR,
  LAUNCH_RECORD_DISCRIMINATOR,
  LAUNCH_SEED,
  PAYOUT_VAULT_SEED,
  SalePhase,
  TICKET_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
  TOKEN_VAULT_SEED,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
  type FillBook,
  type LaunchRecord,
  type TokenState,
} from "../../generated/bench";
import {
  REFUND_WAITING_SEAL,
  refundWaits,
  TOKENS_WAITING_PREFIX,
  tokensWaitingIn,
} from "../chain/ticket-seal";
import { findDlmmPoolRecordAddress } from "../dlmm/bench-addresses";
import type { PacedSender } from "./chain-history";
import { inTime } from "./relay-rpc";
import type { AccountReader } from "./token-chain";

/**
 * The close, the launch and the payout as instructions
 * (docs/creator-withdrawal-model.md, Closing the trusted sale; Presale and
 * launch 3–4), and what Bench's backend reads to decide which one is due.
 * Nothing here signs or sends: `close_sale` is signed by the owner in their
 * browser and relayed; `dlmm_create_pool`, `dlmm_launch` and `payout` are
 * permissionless and sent by Bench (bench-sender.ts), or by anyone if Bench
 * is down.
 */

/** A sale's phase as the program treats it at `now`: a lapsed close counts as open. */
export function effectivePhase(
  state: { phase: SalePhase; closedAt: bigint },
  now: bigint
): SalePhase {
  return state.phase === SalePhase.Closed && now >= state.closedAt + CLOSE_LAPSE
    ? SalePhase.Open
    : state.phase;
}

/** `close_sale` for the owner's own token. The owner's wallet is its only signer. */
export async function buildCloseSaleInstruction(
  owner: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  return await getCloseSaleInstructionAsync(
    { owner: createNoopSigner(owner) },
    { programAddress }
  );
}

/**
 * One depositor's payout: their ticket, their wallet (which gets the
 * refund) and their associated token account of this mint (which gets the
 * tokens).
 */
export type PayoutEntry = {
  ticket: Address;
  wallet: Address;
  destination: Address;
};

/**
 * `payout` for a batch of tickets of `owner`'s token `mint`, launched from
 * the close at `closedAt` (its fill book holds the orders' fills and the
 * refunds). Each entry goes in as three writable remaining accounts. The
 * destination is the depositor's associated token account, which the
 * depositor opened with their first deposit (the second review's H-11):
 * nothing creates one here. Where it isn't there any more, is held by
 * another wallet, or has a delegate or a close authority, the program
 * parks that ticket's tokens in the payout vault for `claim_tokens` (H-04);
 * only another address than the associated one fails the batch
 * (`WrongPayoutDestination`).
 *
 * A payout names accounts of Bench's program only, which follow from the
 * owner, the mint and the close: nothing of the token's pool or of the AMM
 * it is on.
 */
export async function buildPayoutInstruction(
  input: {
    benchPayer: Address;
    owner: Address;
    mint: Address;
    closedAt: bigint;
    entries: readonly PayoutEntry[];
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const [global] = await findGlobalPda({ programAddress });
  const [tokenState] = await findTokenStatePda(
    { owner: input.owner },
    { programAddress }
  );
  // The token's three accounts a payout names, each seeded by the mint.
  const mint = getAddressEncoder().encode(input.mint);
  const ofMint = async (seed: ReadonlyUint8Array) => {
    const [found] = await getProgramDerivedAddress({
      programAddress,
      seeds: [seed, mint],
    });
    return found;
  };
  // The close's fill book and orders, seeded by the mint and the close.
  const close = getI64Encoder().encode(input.closedAt);
  const ofClose = async (seed: ReadonlyUint8Array) => {
    const [found] = await getProgramDerivedAddress({
      programAddress,
      seeds: [seed, mint, close],
    });
    return found;
  };
  const instruction = getPayoutInstruction(
    {
      global,
      benchPayer: input.benchPayer,
      tokenState,
      launchRecord: await ofMint(LAUNCH_SEED),
      payoutVault: await ofMint(PAYOUT_VAULT_SEED),
      tokenVault: await ofMint(TOKEN_VAULT_SEED),
      fillBook: await ofClose(FILL_BOOK_SEED),
      fillOrders: await ofClose(FILL_ORDERS_SEED),
    },
    { programAddress }
  );
  return {
    ...instruction,
    accounts: [
      ...instruction.accounts,
      ...input.entries.flatMap((entry) => [
        { address: entry.ticket, role: AccountRole.WRITABLE },
        { address: entry.wallet, role: AccountRole.WRITABLE },
        { address: entry.destination, role: AccountRole.WRITABLE },
      ]),
    ],
  };
}

/**
 * `claim_tokens` (the second review's H-04): the tokens that wait in
 * `ticket` of `owner`'s token `mint`, paid into `destination`, its
 * depositor's associated token account, which anyone may send: the
 * depositor doesn't sign (a claim into any other account of theirs would
 * need them to). `benchPayer`, the one the settings name, gets the ticket's
 * rent back, and the payout vault's after the last claim. The depositor is
 * named for the program to check that their wallet is still the System
 * Program's.
 */
export async function buildClaimTokensInstruction(
  input: {
    benchPayer: Address;
    owner: Address;
    mint: Address;
    ticket: Address;
    depositor: Address;
    destination: Address;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const [global] = await findGlobalPda({ programAddress });
  const [tokenState] = await findTokenStatePda(
    { owner: input.owner },
    { programAddress }
  );
  const mint = getAddressEncoder().encode(input.mint);
  const ofMint = async (seed: ReadonlyUint8Array) => {
    const [found] = await getProgramDerivedAddress({
      programAddress,
      seeds: [seed, mint],
    });
    return found;
  };
  return getClaimTokensInstruction(
    {
      global,
      benchPayer: input.benchPayer,
      tokenState,
      launchRecord: await ofMint(LAUNCH_SEED),
      payoutVault: await ofMint(PAYOUT_VAULT_SEED),
      tokenVault: await ofMint(TOKEN_VAULT_SEED),
      ticket: input.ticket,
      depositor: input.depositor,
      destination: input.destination,
    },
    { programAddress }
  );
}

/**
 * Two addresses in the order of their 32 bytes, as the chain holds them:
 * the payouts' fixed public order (the first audit's H023, decided
 * 2026-11-27: tickets are paid in the byte order of their addresses). Never
 * the order of their base58 text, which differs: a 43-character address
 * sorts after a 44-character one whose bytes are larger, and a leading zero
 * byte is a "1" of its own.
 */
export function compareAddresses(a: Address, b: Address): number {
  if (a === b) return 0;
  const encoder = getAddressEncoder();
  return compareBytes(encoder.encode(a), encoder.encode(b));
}

function compareBytes(x: ReadonlyUint8Array, y: ReadonlyUint8Array): number {
  const length = Math.min(x.length, y.length);
  for (let i = 0; i < length; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/**
 * `items` in the byte order of the address `addressOf` gives each
 * (`compareAddresses`), each address decoded once. A new array; `items`
 * stays as it was.
 */
export function inAddressOrder<T>(
  items: readonly T[],
  addressOf: (item: T) => Address
): T[] {
  const encoder = getAddressEncoder();
  return items
    .map((item) => ({ item, bytes: encoder.encode(addressOf(item)) }))
    .sort((a, b) => compareBytes(a.bytes, b.bytes))
    .map(({ item }) => item);
}

/** A depositor's ticket as the reveal and the payout need it. */
export type UnpaidTicket = {
  address: Address;
  depositor: Address;
  /** Lamports deposited; a waiting refund's lamports where its seal says so. */
  amount: bigint;
  /**
   * The seal of the order's level: all zero for a ticket from before levels.
   * After its payout, the state the payout left (app/lib/chain/ticket-seal.ts):
   * all 0xFF where a refund waits, 24 bytes of 0xFE and the tokens where its
   * tokens wait.
   */
  seal: Uint8Array;
};

/**
 * The tickets of `mint`'s trusted sale that still hold lamports, in the byte
 * order of their addresses (`compareAddresses`): before the launch, the
 * sale's depositors; after it, the tickets not paid out yet, and those whose
 * refund waits in them, alone or beside tokens that wait (the seal says
 * which: app/lib/chain/ticket-seal.ts; the payout counts both as paid).
 *
 * A ticket never changes its mint, so the node's index is asked for that mint
 * (it sits at offset 40 of a ticket). Its amount does change, so that is
 * taken from the account itself, read again directly (`readAccountsOfKind`).
 *
 * `send` is how the requests go out: straight to the node, or, for a read
 * that a visitor's request sets off, through the server's line for its RPC
 * (chain-history.ts).
 */
export async function listUnpaidTickets(
  rpcUrl: string,
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS,
  send: PacedSender = sendDirectly
): Promise<UnpaidTicket[]> {
  const tickets = await readAccountsOfKind(
    rpcUrl,
    programAddress,
    getTicketSize(),
    TICKET_DISCRIMINATOR,
    { offset: 40n, address: mint },
    send
  );
  const decoder = getTicketDecoder();
  // In the byte order of the addresses, not of their base58 text: the
  // payouts go in this order (compareAddresses).
  return inAddressOrder(
    tickets
      .map(({ address, data }) => ({ address, ticket: decoder.decode(data) }))
      .filter(({ ticket }) => ticket.mint === mint && ticket.amount > 0n)
      .map(({ address, ticket }) => ({
        address,
        depositor: ticket.depositor,
        amount: ticket.amount,
        seal: new Uint8Array(ticket.seal),
      })),
    (ticket) => ticket.address
  );
}

// ---------------------------------------------------------------- one token's accounts

/** Pubkey::default(), as an unset key in the global settings reads. */
const UNSET_ADDRESS = "11111111111111111111111111111111" as Address;

/** The data of `address`'s account if it is the program's own, with this size and discriminator; else null. */
export async function readProgramAccount(
  reader: Pick<AccountReader, "getAccount">,
  address: Address,
  programAddress: Address,
  size: number,
  discriminator: ReadonlyUint8Array
): Promise<Uint8Array | null> {
  const account = await reader.getAccount(address);
  if (
    !account ||
    account.owner !== programAddress ||
    account.data.length !== size ||
    !discriminator.every((byte, i) => account.data[i] === byte)
  )
    return null;
  return account.data;
}

/** A token's launch record, `["launch", mint]`: it exists once the token is live. */
export async function findLaunchRecordAddress(
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  const [record] = await getProgramDerivedAddress({
    programAddress,
    seeds: [LAUNCH_SEED, getAddressEncoder().encode(mint)],
  });
  return record;
}

/** `owner`'s token state, read at "confirmed"; null if the wallet has no token. */
export async function readTokenState(
  reader: Pick<AccountReader, "getAccount">,
  owner: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<TokenState | null> {
  const [address] = await findTokenStatePda({ owner }, { programAddress });
  const data = await readProgramAccount(
    reader,
    address,
    programAddress,
    getTokenStateSize(),
    TOKEN_STATE_DISCRIMINATOR
  );
  return data ? getTokenStateDecoder().decode(data) : null;
}

/** `mint`'s launch record, read at "confirmed"; null while the token isn't live. */
export async function readLaunchRecord(
  reader: AccountReader,
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<LaunchRecord | null> {
  const data = await readProgramAccount(
    reader,
    await findLaunchRecordAddress(mint, programAddress),
    programAddress,
    getLaunchRecordSize(),
    LAUNCH_RECORD_DISCRIMINATOR
  );
  return data ? getLaunchRecordDecoder().decode(data) : null;
}

/**
 * The program's global settings, as far as the close, the launch and the
 * payout read them. The template, with the starting market cap, is in
 * Bench's DLMM Pro settings (`readDlmmSettings`).
 */
export type LaunchSettings = {
  /** Bench's payer as the settings name it: the tickets' rent goes back to it. */
  benchPayer: Address;
  launchesOpen: boolean;
};

/** The launch settings, read at "confirmed"; null if the global settings don't exist. */
export async function readLaunchSettings(
  reader: Pick<AccountReader, "getAccount">,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<LaunchSettings | null> {
  const [address] = await findGlobalPda({ programAddress });
  const data = await readProgramAccount(
    reader,
    address,
    programAddress,
    getGlobalSize(),
    GLOBAL_DISCRIMINATOR
  );
  if (!data) return null;
  const global = getGlobalDecoder().decode(data);
  return {
    benchPayer: global.benchPayer,
    launchesOpen: global.launchesOpen,
  };
}

/**
 * Bench's DLMM Pro settings (`["dlmm_settings"]`: the template, with the
 * starting market cap), read at "confirmed"; null until the admin has set
 * one. Whether they hold a template is app/lib/dlmm/bench-settings.ts's to
 * say.
 */
export async function readDlmmSettings(
  reader: Pick<AccountReader, "getAccount">,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<DlmmSettings | null> {
  const [address] = await findDlmmSettingsPda({ programAddress });
  const data = await readProgramAccount(
    reader,
    address,
    programAddress,
    getDlmmSettingsSize(),
    DLMM_SETTINGS_DISCRIMINATOR
  );
  return data ? getDlmmSettingsDecoder().decode(data) : null;
}

/**
 * `mint`'s DLMM Pro record (`["dlmm_pool", mint]`), read at "confirmed":
 * written by the first step of a DLMM Pro launch and never changed, it
 * names the token's pool and every account of it the program checks. Null
 * before that step ran, or if the account there isn't the program's record
 * of this mint.
 */
export async function readDlmmPoolRecord(
  reader: Pick<AccountReader, "getAccount">,
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<DlmmPoolRecord | null> {
  const data = await readProgramAccount(
    reader,
    await findDlmmPoolRecordAddress(mint, programAddress),
    programAddress,
    getDlmmPoolSize(),
    DLMM_POOL_DISCRIMINATOR
  );
  if (!data) return null;
  const record = getDlmmPoolDecoder().decode(data);
  return record.mint === mint ? record : null;
}

/**
 * The treasury in the settings, where `sweep_treasury` sends Bench's share
 * of the fees: null while the admin hasn't set one, undefined if the global
 * settings don't exist. Read at "confirmed".
 */
export async function readTreasury(
  reader: AccountReader,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address | null | undefined> {
  const [address] = await findGlobalPda({ programAddress });
  const data = await readProgramAccount(
    reader,
    address,
    programAddress,
    getGlobalSize(),
    GLOBAL_DISCRIMINATOR
  );
  if (!data) return undefined;
  const { treasury } = getGlobalDecoder().decode(data);
  return treasury === UNSET_ADDRESS ? null : treasury;
}

// ---------------------------------------------------------------- what the catch-up job lists

/** How many addresses one `getMultipleAccounts` call may name. */
const ACCOUNTS_PER_READ = 100;

/** How long one request of a listing may take: a search, or a read of a hundred accounts. */
export const LISTING_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Requests sent at once, straight to the node: how the jobs' listings go
 * out, and the launcher's list of a sale's unpaid tickets. Each is given up
 * at `timeoutMs` (relay-rpc.ts: inTime), aborted then whether or not it
 * heeds that, so a node that hangs can't hold the close's follow-up or a job
 * (the second review's H-33).
 */
export function createDirectSender(
  timeoutMs: number = LISTING_REQUEST_TIMEOUT_MS
): PacedSender {
  return (request) => inTime(timeoutMs, request);
}

const sendDirectly = createDirectSender();

/** Where a token state's sale phase sits: after the discriminator (8), the owner (32), the mint (32) and the number (4). */
export const TOKEN_STATE_PHASE_OFFSET = 76;

/**
 * Every account of one kind (its size and discriminator) that the program
 * owns, each with its data as the account itself has it now.
 *
 * One `getProgramAccounts` call finds the candidates: filtered by size and
 * discriminator, and by `naming` (an address, or other bytes, the account
 * holds at a fixed offset: a ticket's mint, which never changes, or the
 * state a payout left in its seal), and asking for the addresses alone. Then each candidate is read again, directly (`getMultipleAccounts`,
 * at "confirmed"), and only what the account itself says counts: it must
 * still be the program's, of this size, with this discriminator. A node's
 * program-account index can trail its accounts, and a local chain that forks
 * a cluster still lists accounts the fork has closed or changed (seen on
 * Surfpool). So nothing that changes (a sale's phase, a ticket's amount, a
 * record's count) is ever part of the filter: the callers decide from the
 * data returned here.
 *
 * Every request goes out through `send`, one after the other: the search,
 * then a read per hundred candidates.
 */
async function readAccountsOfKind(
  rpcUrl: string,
  programAddress: Address,
  size: number,
  discriminator: ReadonlyUint8Array,
  naming?:
    | { offset: bigint; address: Address }
    | { offset: bigint; bytes: ReadonlyUint8Array },
  send: PacedSender = sendDirectly
): Promise<{ address: Address; data: Uint8Array }[]> {
  const rpc = createSolanaRpc(rpcUrl);
  const found = await send((abortSignal) =>
    rpc
      .getProgramAccounts(programAddress, {
        encoding: "base64",
        commitment: "confirmed",
        // The addresses are all this call is for.
        dataSlice: { offset: 0, length: 0 },
        filters: [
          { dataSize: BigInt(size) },
          {
            memcmp: {
              offset: 0n,
              bytes: getBase58Decoder().decode(
                discriminator
              ) as Base58EncodedBytes,
              encoding: "base58",
            },
          },
          // An address is the base58 of its 32 bytes; other bytes (a
          // seal's prefix) are written in base58 here.
          ...(naming
            ? [
                {
                  memcmp: {
                    offset: naming.offset,
                    bytes: ("address" in naming
                      ? naming.address
                      : getBase58Decoder().decode(
                          naming.bytes
                        )) as string as Base58EncodedBytes,
                    encoding: "base58" as const,
                  },
                },
              ]
            : []),
        ],
      })
      .send({ abortSignal })
  );
  const candidates = found.map(({ pubkey }) => pubkey);

  const base64 = getBase64Encoder();
  const accounts: { address: Address; data: Uint8Array }[] = [];
  for (let i = 0; i < candidates.length; i += ACCOUNTS_PER_READ) {
    const addresses = candidates.slice(i, i + ACCOUNTS_PER_READ);
    const { value } = await send((abortSignal) =>
      rpc
        .getMultipleAccounts(addresses, {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send({ abortSignal })
    );
    value.forEach((account, index) => {
      if (!account || account.owner !== programAddress) return;
      const data = new Uint8Array(base64.encode(account.data[0]));
      if (
        data.length !== size ||
        !discriminator.every((byte, at) => data[at] === byte)
      )
        return;
      accounts.push({ address: addresses[index], data });
    });
  }
  return accounts;
}

/**
 * A token and its trusted sale, as the catch-up job needs them, and the
 * market's list of every token (market-runtime.ts): the live ones for its
 * snapshot (market-chain.ts), the others for a token's page while its sale
 * runs.
 */
export type SaleSummary = {
  owner: Address;
  mint: Address;
  /** The token's number: the n in "TT n". */
  number: number;
  phase: SalePhase;
  /** Unix time of the owner's close; 0 while the sale is open. */
  closedAt: bigint;
  /** Lamports in the sale: frozen once it's closed. */
  presaleTotal: bigint;
  /** Tickets holding more than 0. */
  depositors: number;
};

/**
 * The mints of the retired tokens: those whose launch record doesn't name
 * DLMM Pro (app/lib/amm/venue.ts: RetiredTokenError). Read once per RPC URL
 * and program, from one scan of the launch records, and kept for the
 * process: every launch now is DLMM Pro's, so the set can't grow. A scan
 * that fails isn't kept; the next call reads again.
 */
const retiredMints = new Map<string, Promise<ReadonlySet<Address>>>();

export function listRetiredMints(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<ReadonlySet<Address>> {
  const key = `${programAddress} ${rpcUrl}`;
  const kept = retiredMints.get(key);
  if (kept) return kept;
  const read = readAccountsOfKind(
    rpcUrl,
    programAddress,
    getLaunchRecordSize(),
    LAUNCH_RECORD_DISCRIMINATOR
  ).then((records) => {
    const decoder = getLaunchRecordDecoder();
    return new Set(
      records
        .map(({ data }) => decoder.decode(data))
        .filter((record) => record.amm !== AMM_DLMM_PRO)
        .map((record) => record.mint)
    );
  });
  retiredMints.set(key, read);
  read.catch(() => retiredMints.delete(key));
  return read;
}

/** Forgets the scans so far, as a new process would: for tests. */
export function forgetRetiredMints(): void {
  retiredMints.clear();
}

/**
 * Every token with its trusted sale, in whatever phase its token state
 * stores now (a lapsed close is still stored as closed: see
 * `effectivePhase`). In the order of their closes, the oldest first, and in
 * mint order where that is the same: a sale that is open has no close, so
 * the open ones come first.
 *
 * The phase changes, so it isn't filtered for: every token state is found by
 * its size and discriminator and read again, directly, and the phase is taken
 * from that (see `readAccountsOfKind`). A token state in a phase this client
 * doesn't know is left out: what such a sale allows isn't known here.
 *
 * A live token that is retired (`listRetiredMints`) is left out too: this
 * is the one place that hides them, so the market's lists, the token pages,
 * the leaderboard, the portfolio, the settle job and the index jobs never
 * see them. Open and closed sales are never left out.
 */
export async function listSales(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<SaleSummary[]> {
  const states = await readAccountsOfKind(
    rpcUrl,
    programAddress,
    getTokenStateSize(),
    TOKEN_STATE_DISCRIMINATOR
  );
  const decoder = getTokenStateDecoder();
  const sales = states
    // The byte first: a phase this client doesn't know is another phase, not an error.
    .filter(({ data }) => data[TOKEN_STATE_PHASE_OFFSET] in SalePhase)
    .map(({ data }) => {
      const state = decoder.decode(data);
      return {
        owner: state.owner,
        mint: state.mint,
        number: state.number,
        phase: state.phase,
        closedAt: state.closedAt,
        presaleTotal: state.presaleTotal,
        depositors: state.depositors,
      };
    });
  const retired = sales.some(({ phase }) => phase === SalePhase.Live)
    ? await listRetiredMints(rpcUrl, programAddress)
    : new Set<Address>();
  return sales
    .filter(({ phase, mint }) => phase !== SalePhase.Live || !retired.has(mint))
    .sort((a, b) =>
      a.closedAt !== b.closedAt
        ? a.closedAt < b.closedAt
          ? -1
          : 1
        : a.mint < b.mint
          ? -1
          : 1
    );
}

/**
 * Every token whose sale is in `phase` as its token state stores it now (a
 * lapsed close is still stored as closed: see `effectivePhase`), the oldest
 * close first: `listSales`, and of it the sales in that phase.
 */
export async function listSalesInPhase(
  rpcUrl: string,
  phase: SalePhase,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<SaleSummary[]> {
  return (await listSales(rpcUrl, programAddress)).filter(
    (sale) => sale.phase === phase
  );
}

/** A live token whose depositors aren't all paid yet. */
export type UnpaidLaunch = { mint: Address; unpaidTickets: number };

/**
 * The live tokens whose launch record still counts unpaid tickets, in mint
 * order. Every launch record is found by its size and discriminator and read
 * again, directly; the count is taken from that (see `readAccountsOfKind`).
 */
export async function listUnpaidLaunches(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<UnpaidLaunch[]> {
  const records = await readAccountsOfKind(
    rpcUrl,
    programAddress,
    getLaunchRecordSize(),
    LAUNCH_RECORD_DISCRIMINATOR
  );
  const decoder = getLaunchRecordDecoder();
  return records
    .map(({ data }) => decoder.decode(data))
    .filter((record) => record.unpaidTickets > 0)
    .map((record) => ({
      mint: record.mint,
      unpaidTickets: record.unpaidTickets,
    }))
    .sort((a, b) => (a.mint < b.mint ? -1 : 1));
}

/** A ticket that holds nothing: left by a withdrawal while its last approval was still valid. */
export type EmptyTicket = {
  address: Address;
  mint: Address;
  depositor: Address;
  /** `close_ticket` works once the cluster's clock is past this. */
  lastApprovalExpiresAt: bigint;
};

/**
 * Every empty ticket, of any token, in the byte order of their addresses. A
 * ticket's amount changes, so it isn't filtered for: every ticket is found by
 * its size and discriminator and read again, directly, and the amount is
 * taken from that (see `readAccountsOfKind`).
 *
 * A ticket whose tokens wait (its payout parked them: the seal's 0xFE
 * prefix, app/lib/chain/ticket-seal.ts) is no empty ticket, whatever its
 * amount: it is kept for `claim_tokens`, and the program refuses to close
 * it (`TokensStillWaiting`).
 */
export async function listEmptyTickets(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<EmptyTicket[]> {
  const tickets = await readAccountsOfKind(
    rpcUrl,
    programAddress,
    getTicketSize(),
    TICKET_DISCRIMINATOR
  );
  const decoder = getTicketDecoder();
  return inAddressOrder(
    tickets
      .map(({ address, data }) => ({ address, ticket: decoder.decode(data) }))
      .filter(
        ({ ticket }) =>
          ticket.amount === 0n && tokensWaitingIn(ticket.seal) === null
      )
      .map(({ address, ticket }) => ({
        address,
        mint: ticket.mint,
        depositor: ticket.depositor,
        lastApprovalExpiresAt: ticket.lastApprovalExpiresAt,
      })),
    (ticket) => ticket.address
  );
}

/** A refund that waits in its ticket for the depositor's wallet (`claim_refund`). */
export type WaitingRefund = {
  address: Address;
  mint: Address;
  depositor: Address;
  /** Lamports the refund is. */
  amount: bigint;
};

/** Where a ticket keeps its seal: after the discriminator (8), the depositor and the mint (32 each), the amount and the last approval's expiry (8 each) and the bump (1). */
export const TICKET_SEAL_OFFSET = 89n;

/**
 * Every ticket whose refund waits in it, of any token, in the byte order of
 * their addresses: the payout worked the refund out, and the wallet couldn't
 * take it then (it would have held less than its rent minimum, or it wasn't
 * a plain wallet any more: app/lib/chain/plain-wallet.ts). Either the
 * tokens were paid and the seal is `REFUND_WAITING`, or the tokens wait too
 * (the seal's 0xFE prefix, app/lib/chain/ticket-seal.ts) and the amount is
 * the refund beside them; `claim_refund` pays both kinds. Found by the
 * seal, at offset 89 of a ticket: two searches, one per kind, each read
 * again, and only a refund above 0 counts.
 */
export async function listWaitingRefunds(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<WaitingRefund[]> {
  const search = (bytes: ReadonlyUint8Array) =>
    readAccountsOfKind(
      rpcUrl,
      programAddress,
      getTicketSize(),
      TICKET_DISCRIMINATOR,
      { offset: TICKET_SEAL_OFFSET, bytes }
    );
  const found = [
    ...(await search(REFUND_WAITING_SEAL)),
    ...(await search(TOKENS_WAITING_PREFIX)),
  ];
  const decoder = getTicketDecoder();
  const seen = new Set<Address>();
  return inAddressOrder(
    found
      .map(({ address, data }) => ({ address, ticket: decoder.decode(data) }))
      .filter(({ address, ticket }) => {
        // Read again, the seal must still say so (a node's index can trail).
        if (seen.has(address) || ticket.amount === 0n) return false;
        seen.add(address);
        return (
          refundWaits(ticket.seal) || tokensWaitingIn(ticket.seal) !== null
        );
      })
      .map(({ address, ticket }) => ({
        address,
        mint: ticket.mint,
        depositor: ticket.depositor,
        amount: ticket.amount,
      })),
    (refund) => refund.address
  );
}

/** Tokens that wait in a ticket for `claim_tokens` (the second review's H-04). */
export type WaitingTokens = {
  address: Address;
  mint: Address;
  depositor: Address;
  /** The tokens that wait, in base units. */
  tokens: bigint;
  /** A refund that waits beside them, in lamports; 0 for none. */
  refund: bigint;
};

/**
 * Every ticket whose tokens wait, of any token, in the byte order of their
 * addresses: the payout couldn't pay them into the depositor's associated
 * token account (it wasn't there, was held by another wallet, or had a
 * delegate or a close authority, or the wallet wasn't the System Program's
 * any more), and they wait in the payout vault for `claim_tokens`. Found by
 * the seal's prefix of 24 bytes of 0xFE at offset 89, each read again: the
 * seal must still say so (app/lib/chain/ticket-seal.ts).
 */
export async function listWaitingTokens(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<WaitingTokens[]> {
  const tickets = await readAccountsOfKind(
    rpcUrl,
    programAddress,
    getTicketSize(),
    TICKET_DISCRIMINATOR,
    { offset: TICKET_SEAL_OFFSET, bytes: TOKENS_WAITING_PREFIX }
  );
  const decoder = getTicketDecoder();
  return inAddressOrder(
    tickets.flatMap(({ address, data }) => {
      const ticket = decoder.decode(data);
      const tokens = tokensWaitingIn(ticket.seal);
      return tokens === null
        ? []
        : [
            {
              address,
              mint: ticket.mint,
              depositor: ticket.depositor,
              tokens,
              refund: ticket.amount,
            },
          ];
    }),
    (waiting) => waiting.address
  );
}

/** Every close's fill book, of any token (step 15): the settle job closes those of closes that lapsed. */
export async function listFillBooks(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<{ address: Address; book: FillBook }[]> {
  const books = await readAccountsOfKind(
    rpcUrl,
    programAddress,
    getFillBookSize(),
    FILL_BOOK_DISCRIMINATOR
  );
  const decoder = getFillBookDecoder();
  return books
    .map(({ address, data }) => ({ address, book: decoder.decode(data) }))
    .sort((a, b) => (a.address < b.address ? -1 : 1));
}

/** One depositor's lamports in one token's trusted sale. */
export type Deposit = { mint: Address; depositor: Address; amount: bigint };

/**
 * Every deposit above 0, of any token, in address order of its ticket: the
 * leaderboard counts a wallet's trusted-sale deposits at what was deposited
 * (docs/docs-index.md, step 9, part 9). Found and read again like the empty
 * tickets (`readAccountsOfKind`); a ticket of a sale that launched and isn't
 * paid out yet still holds its deposit, as it does on My Portfolio. What
 * waits in a ticket after its payout is no deposit, as on My Portfolio too
 * (app/lib/portfolio/holdings.ts): a refund (REFUND_WAITING), or tokens,
 * with a refund beside them or not (the second review's H-04);
 * app/lib/chain/ticket-seal.ts says which by the seal.
 */
export async function listDeposits(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS,
  send: PacedSender = sendDirectly
): Promise<Deposit[]> {
  const tickets = await readAccountsOfKind(
    rpcUrl,
    programAddress,
    getTicketSize(),
    TICKET_DISCRIMINATOR,
    undefined,
    send
  );
  const decoder = getTicketDecoder();
  return tickets
    .map(({ address, data }) => ({ address, ticket: decoder.decode(data) }))
    .filter(
      ({ ticket }) =>
        ticket.amount > 0n &&
        !refundWaits(ticket.seal) &&
        tokensWaitingIn(ticket.seal) === null
    )
    .sort((a, b) => (a.address < b.address ? -1 : 1))
    .map(({ ticket }) => ({
      mint: ticket.mint,
      depositor: ticket.depositor,
      amount: ticket.amount,
    }));
}
