import "server-only";
import { SalePhase } from "../../generated/bench";
import { benchPayer, type MessageSigner } from "./bench-payer";
import { createSenderRpc } from "./bench-sender";
import { serverEnv } from "./env";
import {
  listEmptyTickets,
  listFillBooks,
  listSalesInPhase,
  listUnpaidLaunches,
  listUnpaidTickets,
  listWaitingRefunds,
  listWaitingTokens,
} from "./launch-chain";
import type { LauncherDependencies, SettleDependencies } from "./launcher";
import {
  confirmedAddressesOf,
  createLevelPublicNotice,
} from "./level-public-notice";
import { serverMailer } from "./outside-runtime";
import { createJobDayCeiling } from "./payer-budget";
import { createSlotReader, RELAY_READ_TIMEOUT_MS } from "./relay-rpc";
import { checkDatabaseRoleAtStart } from "./server-keys-start";
import { createAccountReader } from "./token-chain";
import { databaseTrustLevels, type TrustLevelStore } from "./trust-levels";

/**
 * What the launch, the payouts and the catch-up job run on, from the server's
 * settings: the chain on SOLANA_RPC_URL (it may carry an API key: never log
 * it or its errors) and bench_payer, which sends and pays for everything
 * here. Which sales are closed and which tickets are unpaid is read from
 * the chain alone. The database (DATABASE_URL, and WALLET_ENCRYPTION_KEY to
 * open what it keeps) holds one thing the launch needs: the orders' trust
 * levels, which Bench reveals after a close and deletes once the token's
 * payouts are done (trust-levels.ts). The job also mails the depositors of a
 * close that lapsed after its reveals (level-public-notice.ts): their
 * confirmed addresses come from the database, the mail through Bench's
 * mailer (RESEND_API_KEY, MAIL_FROM).
 */

export type LauncherRuntimeOptions = {
  /** Default: bench_payer from BENCH_PAYER_KEYPAIR_PATH. */
  benchPayer?: MessageSigner;
  /** Default: SOLANA_RPC_URL. */
  rpcUrl?: string;
  /** Default: the levels on Bench's database. */
  trustLevels?: TrustLevelStore;
};

/** `launchToken` and `payOutToken`'s dependencies: for the close's own follow-up, and the job. */
export async function createLauncherDependencies(
  options: LauncherRuntimeOptions = {}
): Promise<LauncherDependencies> {
  const payer = options.benchPayer ?? (await benchPayer());
  const rpcUrl = options.rpcUrl ?? serverEnv.SOLANA_RPC_URL;
  const levels = options.trustLevels ?? databaseTrustLevels();
  return {
    // Each read and each of the sender's calls within its time limit (the
    // second review's H-33).
    accounts: createAccountReader(rpcUrl, { timeoutMs: RELAY_READ_TIMEOUT_MS }),
    // What the sender's verdicts read, held to their slot (N-17).
    accountsAt: createSlotReader(rpcUrl),
    sender: { rpc: createSenderRpc(rpcUrl), benchPayer: payer },
    listUnpaidTickets: (mint) => listUnpaidTickets(rpcUrl, mint),
    levels: (mint, seals) => levels.forSeals(mint, seals),
    // The store's check value for bench_payer's chain (H-18).
    checkLevels: () => levels.readCheck(payer.address),
    forgetLevels: async (mint) => {
      await levels.deleteOfMint(mint);
    },
  };
}

/**
 * The catch-up job's dependencies (scripts/settle-sales.ts): everything it
 * works on is listed from the chain. Made only once the database's role is
 * checked, as the server checks it at start (server-keys-start.ts:
 * checkDatabaseRoleAtStart; the follow-up round's 04-14): in production a
 * job that connects as the tables' owner or a superuser, or whose database
 * doesn't answer, rejects here and sends nothing. `checkDatabase`: tests
 * pass their own.
 */
export async function createSettleDependencies(
  options: LauncherRuntimeOptions & {
    print(line: string): void;
    checkDatabase?: () => Promise<unknown>;
  }
): Promise<SettleDependencies> {
  await (options.checkDatabase ?? (() => checkDatabaseRoleAtStart()))();
  const rpcUrl = options.rpcUrl ?? serverEnv.SOLANA_RPC_URL;
  return {
    ...(await createLauncherDependencies({ ...options, rpcUrl })),
    listClosedSales: () => listSalesInPhase(rpcUrl, SalePhase.Closed),
    listUnpaidLaunches: () => listUnpaidLaunches(rpcUrl),
    listEmptyTickets: () => listEmptyTickets(rpcUrl),
    listLiveTokens: () => listSalesInPhase(rpcUrl, SalePhase.Live),
    listWaitingRefunds: () => listWaitingRefunds(rpcUrl),
    listWaitingTokens: () => listWaitingTokens(rpcUrl),
    listFillBooks: () => listFillBooks(rpcUrl),
    // The depositors a lapsed close revealed are told their level is public
    // (N-08): through Bench's mailer, to their confirmed addresses.
    tellLevelsPublic: createLevelPublicNotice({
      mailer: () => serverMailer(),
      addressesOf: (wallets) => confirmedAddressesOf(wallets),
      appUrl: serverEnv.APP_ORIGIN,
    }),
    // Every run of a day together, under SETTLE_SALES_DAILY_MAX_SOL (decided
    // 2026-11-28; payer-budget.ts): in production, and wherever it is set.
    ...(serverEnv.SETTLE_SALES_DAILY_MAX_LAMPORTS === null
      ? {}
      : {
          dayCeiling: createJobDayCeiling(
            serverEnv.SETTLE_SALES_DAILY_MAX_LAMPORTS
          ),
        }),
    print: options.print,
  };
}
