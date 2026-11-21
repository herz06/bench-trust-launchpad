import "server-only";
import {
  AccountRole,
  createNoopSigner,
  createSolanaRpc,
  getAddressEncoder,
  getBase58Decoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Address,
  type Base58EncodedBytes,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  DLMM_POOL_DISCRIMINATOR,
  DLMM_SETTINGS_DISCRIMINATOR,
  findDlmmSettingsPda,
  findGlobalPda,
  findTokenStatePda,
  getDlmmPoolDecoder,
  getDlmmPoolSize,
  getDlmmSettingsDecoder,
  getDlmmSettingsSize,
  getCloseSaleInstructionAsync,
  getGlobalDecoder,
  getGlobalSize,
  getLaunchInstructionAsync,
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
  type LaunchRecord,
  type TokenState,
} from "../../generated/bench";
import { findDlmmPoolRecordAddress } from "../dlmm/bench-addresses";
import { findLaunchAddresses } from "../launch-addresses";
import type { PacedSender } from "./chain-history";
import type { AccountReader } from "./token-chain";

/**
 * The close, the launch and the payout as instructions
 * (docs/creator-withdrawal-model.md, Closing the trusted sale; Presale and
 * launch 3–4), and what Bench's backend reads to decide which one is due.
 * Nothing here signs or sends: `close_sale` is signed by the owner in their
 * browser and relayed; `launch` and `payout` are permissionless and sent by
 * Bench (bench-sender.ts), or by anyone if Bench is down.
 */

/**
 * The launch's budget, stated in its version 1 message config (on v1 an unset
 * limit means zero). Measured in LiteSVM on 2026-11-09 against mainnet's
 * DAMM v2 build: 188k–201k compute units, 213k with every future address
 * pre-funded (each costs two more calls), 218k against devnet's build.
 */
export const LAUNCH_COMPUTE_UNIT_LIMIT = 400_000;
/**
 * The launch loads DAMM v2 (2.2 MB of program data on mainnet), Token-2022,
 * Bench's program and the SPL Token program.
 */
export const LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 8 * 1024 * 1024;
/**
 * What the payer lends for DAMM v2's new accounts (about 0.0165 SOL of rent);
 * the launch returns whatever isn't used.
 */
export const LAUNCH_RENT_BUDGET_LAMPORTS = 50_000_000n;

/**
 * What a launch costs its payer once the unused budget is back: the rent of
 * DAMM v2's accounts, the launch record and the payout vault. About 0.0196
 * SOL on devnet (scripts/close-and-launch-devnet.ts), of which the payout
 * vault's rent comes back when the payouts complete. Rounded up.
 */
export const LAUNCH_COST_LAMPORTS = 20_000_000n;

/**
 * What bench_payer must hold before a launch is sent: what the launch costs,
 * and the 0.05 SOL it lends for DAMM v2's rent (`rent_budget`), which the
 * same instruction gives back unused. The launch really needs 0.0546 SOL at
 * its peak (the budget and three accounts of its own), so this also covers
 * the fees and leaves the payer's own account rent-exempt. An owner may only
 * close their sale while bench_payer holds this much (close-sale-relay.ts).
 */
export const LAUNCH_MIN_PAYER_LAMPORTS =
  LAUNCH_RENT_BUDGET_LAMPORTS + LAUNCH_COST_LAMPORTS;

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
 * `launch` for `owner`'s token `mint`, paid by `payer` (any fee payer: the
 * launch is permissionless). Every account follows from the mint and Bench's
 * DAMM v2 config.
 */
export async function buildLaunchInstruction(
  input: {
    payer: Address;
    owner: Address;
    mint: Address;
    dammConfig: Address;
    rentBudget?: bigint;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const [tokenState] = await findTokenStatePda(
    { owner: input.owner },
    { programAddress }
  );
  const a = await findLaunchAddresses(
    { mint: input.mint, dammConfig: input.dammConfig },
    { programAddress }
  );
  return await getLaunchInstructionAsync(
    {
      payer: createNoopSigner(input.payer),
      tokenState,
      launchRecord: a.launchRecord,
      mint: input.mint,
      tokenVault: a.tokenVault,
      saleVault: a.saleVault,
      payoutVault: a.payoutVault,
      launchPayer: a.launchPayer,
      launchWsol: a.launchWsol,
      poolCreator: a.poolCreator,
      positionNftMint: a.positionNftMint,
      positionNftAccount: a.positionNftAccount,
      dammConfig: input.dammConfig,
      poolAuthority: a.poolAuthority,
      pool: a.pool,
      position: a.position,
      dammTokenAVault: a.dammTokenAVault,
      dammTokenBVault: a.dammTokenBVault,
      dammEventAuthority: a.dammEventAuthority,
      rentBudget: input.rentBudget ?? LAUNCH_RENT_BUDGET_LAMPORTS,
    },
    { programAddress }
  );
}

/** One depositor's payout: their ticket, and a token account of theirs for this mint. */
export type PayoutPair = { ticket: Address; destination: Address };

/**
 * `payout` for a batch of tickets of `owner`'s token `mint`. Each pair goes
 * in as two writable remaining accounts; the destinations must exist already
 * (the sender adds an idempotent associated-token-account creation each).
 *
 * A payout names accounts of Bench's program only, which follow from the
 * owner and the mint: nothing of the token's pool or of the AMM it is on.
 */
export async function buildPayoutInstruction(
  input: {
    benchPayer: Address;
    owner: Address;
    mint: Address;
    pairs: readonly PayoutPair[];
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
  const instruction = getPayoutInstruction(
    {
      global,
      benchPayer: input.benchPayer,
      tokenState,
      launchRecord: await ofMint(LAUNCH_SEED),
      payoutVault: await ofMint(PAYOUT_VAULT_SEED),
      tokenVault: await ofMint(TOKEN_VAULT_SEED),
    },
    { programAddress }
  );
  return {
    ...instruction,
    accounts: [
      ...instruction.accounts,
      ...input.pairs.flatMap((pair) => [
        { address: pair.ticket, role: AccountRole.WRITABLE },
        { address: pair.destination, role: AccountRole.WRITABLE },
      ]),
    ],
  };
}

/** A depositor's ticket as the payout needs it. */
export type UnpaidTicket = {
  address: Address;
  depositor: Address;
  /** Lamports deposited. */
  amount: bigint;
};

/**
 * The tickets of `mint`'s trusted sale that still hold a deposit, in address
 * order: before the launch, the sale's depositors; after it, the tickets
 * not paid out yet.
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
  return tickets
    .map(({ address, data }) => ({ address, ticket: decoder.decode(data) }))
    .filter(({ ticket }) => ticket.mint === mint && ticket.amount > 0n)
    .map(({ address, ticket }) => ({
      address,
      depositor: ticket.depositor,
      amount: ticket.amount,
    }))
    .sort((a, b) => (a.address < b.address ? -1 : 1));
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

/** The program's global settings, as far as the launch and the payout read them. */
export type LaunchSettings = {
  /** Bench's payer as the settings name it: the tickets' rent goes back to it. */
  benchPayer: Address;
  launchesOpen: boolean;
  /** Bench's DAMM v2 config; null while the admin hasn't set one. */
  dammConfig: Address | null;
  /** The template's M0 in lamports; 0 while the template isn't set. */
  startingMarketCap: bigint;
};

/** The launch settings, read at "confirmed"; null if the global settings don't exist. */
export async function readLaunchSettings(
  reader: Pick<AccountReader, "getAccount">,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<LaunchSettings | null> {
  return (
    (await readLaunchConfiguration(reader, programAddress))?.settings ?? null
  );
}

/**
 * The launch settings with the switch that says where new launches go,
 * from one read of the global settings: `launchAmm` is `AMM_DAMM_V2` (0) or
 * `AMM_DLMM_PRO` (1), as `set_launch_amm` last set it (0 until then). Null
 * if the global settings don't exist.
 */
export type LaunchConfiguration = {
  settings: LaunchSettings;
  launchAmm: number;
};

/** The launch configuration, read at "confirmed"; null if the global settings don't exist. */
export async function readLaunchConfiguration(
  reader: Pick<AccountReader, "getAccount">,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<LaunchConfiguration | null> {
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
    settings: {
      benchPayer: global.benchPayer,
      launchesOpen: global.launchesOpen,
      dammConfig:
        global.dammConfig === UNSET_ADDRESS ? null : global.dammConfig,
      startingMarketCap: global.startingMarketCap,
    },
    launchAmm: global.launchAmm,
  };
}

/**
 * Bench's DLMM Pro settings (`["dlmm_settings"]`: its DLMM Pro config and
 * the DLMM Pro template), read at "confirmed"; null until the admin has set
 * either. Whether they are complete and match today's starting market cap
 * is app/lib/dlmm/bench-settings.ts's to say.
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

/**
 * A request sent at once, straight to the node, with nothing that would end
 * it early: how the jobs' listings go out. (The signal is one that is never
 * aborted.)
 */
const sendDirectly: PacedSender = (request) =>
  request(new AbortController().signal);

/** Where a token state's sale phase sits: after the discriminator (8), the owner (32), the mint (32) and the number (4). */
export const TOKEN_STATE_PHASE_OFFSET = 76;

/**
 * Every account of one kind (its size and discriminator) that the program
 * owns, each with its data as the account itself has it now.
 *
 * One `getProgramAccounts` call finds the candidates: filtered by size and
 * discriminator, and by `naming` (an address the account holds at a fixed
 * offset and never changes: a ticket's mint), and asking for the addresses
 * alone. Then each candidate is read again, directly (`getMultipleAccounts`,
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
  naming?: { offset: bigint; address: Address },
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
          // An address is the base58 of its 32 bytes.
          ...(naming
            ? [
                {
                  memcmp: {
                    offset: naming.offset,
                    bytes: naming.address as string as Base58EncodedBytes,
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
  return (
    states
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
      })
      .sort((a, b) =>
        a.closedAt !== b.closedAt
          ? a.closedAt < b.closedAt
            ? -1
            : 1
          : a.mint < b.mint
            ? -1
            : 1
      )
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

/** A live token whose last pull left its restart to `reseed`. */
export type PendingRestart = { mint: Address; pool: Address };

/**
 * The live tokens whose launch record says a restart is pending, in mint
 * order (docs/creator-withdrawal-model.md, Pull and restart 4). Every launch
 * record is found by its size and discriminator and read again, directly; the
 * flag is taken from that (see `readAccountsOfKind`).
 */
export async function listPendingRestarts(
  rpcUrl: string,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<PendingRestart[]> {
  const records = await readAccountsOfKind(
    rpcUrl,
    programAddress,
    getLaunchRecordSize(),
    LAUNCH_RECORD_DISCRIMINATOR
  );
  const decoder = getLaunchRecordDecoder();
  return records
    .map(({ data }) => decoder.decode(data))
    .filter((record) => record.restartPending)
    .map((record) => ({ mint: record.mint, pool: record.pool }))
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
 * Every empty ticket, of any token, in address order. A ticket's amount
 * changes, so it isn't filtered for: every ticket is found by its size and
 * discriminator and read again, directly, and the amount is taken from that
 * (see `readAccountsOfKind`).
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
  return tickets
    .map(({ address, data }) => ({ address, ticket: decoder.decode(data) }))
    .filter(({ ticket }) => ticket.amount === 0n)
    .map(({ address, ticket }) => ({
      address,
      mint: ticket.mint,
      depositor: ticket.depositor,
      lastApprovalExpiresAt: ticket.lastApprovalExpiresAt,
    }))
    .sort((a, b) => (a.address < b.address ? -1 : 1));
}

/** One depositor's lamports in one token's trusted sale. */
export type Deposit = { mint: Address; depositor: Address; amount: bigint };

/**
 * Every deposit above 0, of any token, in address order of its ticket: the
 * leaderboard counts a wallet's trusted-sale deposits at what was deposited
 * (docs/docs-index.md, step 9, part 9). Found and read again like the empty
 * tickets (`readAccountsOfKind`); a ticket of a sale that launched and isn't
 * paid out yet still holds its deposit, as it does on My Portfolio.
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
    .filter(({ ticket }) => ticket.amount > 0n)
    .sort((a, b) => (a.address < b.address ? -1 : 1))
    .map(({ ticket }) => ({
      mint: ticket.mint,
      depositor: ticket.depositor,
      amount: ticket.amount,
    }));
}
