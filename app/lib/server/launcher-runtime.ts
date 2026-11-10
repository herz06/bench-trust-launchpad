import "server-only";
import { SalePhase } from "../../generated/bench";
import { benchPayer, type MessageSigner } from "./bench-payer";
import { createSenderRpc } from "./bench-sender";
import { serverEnv } from "./env";
import {
  listEmptyTickets,
  listPendingRestarts,
  listSalesInPhase,
  listUnpaidLaunches,
  listUnpaidTickets,
} from "./launch-chain";
import type {
  LauncherDependencies,
  PendingCloses,
  SettleDependencies,
} from "./launcher";
import { createAccountReader } from "./token-chain";

/**
 * What the launch, the payouts and the catch-up job run on, from the server's
 * settings: the chain on SOLANA_RPC_URL (it may carry an API key: never log
 * it or its errors) and bench_payer, which sends and pays for everything
 * here. No database: which sales are closed and which tickets are unpaid is
 * read from the chain alone.
 */

export type LauncherRuntimeOptions = {
  /** Default: bench_payer from BENCH_PAYER_KEYPAIR_PATH. */
  benchPayer?: MessageSigner;
  /** Default: SOLANA_RPC_URL. */
  rpcUrl?: string;
};

/** `launchToken` and `payOutToken`'s dependencies: for the close's own follow-up, and the job. */
export async function createLauncherDependencies(
  options: LauncherRuntimeOptions = {}
): Promise<LauncherDependencies> {
  const payer = options.benchPayer ?? (await benchPayer());
  const rpcUrl = options.rpcUrl ?? serverEnv.SOLANA_RPC_URL;
  return {
    accounts: createAccountReader(rpcUrl),
    sender: { rpc: createSenderRpc(rpcUrl), benchPayer: payer },
    listUnpaidTickets: (mint) => listUnpaidTickets(rpcUrl, mint),
  };
}

/**
 * The catch-up job's dependencies (scripts/settle-sales.ts). The owners'
 * pending closes come from the close flow, which keeps them; everything else
 * is listed from the chain.
 */
export async function createSettleDependencies(
  options: LauncherRuntimeOptions & {
    pendingCloses: PendingCloses;
    print(line: string): void;
  }
): Promise<SettleDependencies> {
  const rpcUrl = options.rpcUrl ?? serverEnv.SOLANA_RPC_URL;
  return {
    ...(await createLauncherDependencies({ ...options, rpcUrl })),
    pendingCloses: options.pendingCloses,
    listClosedSales: () => listSalesInPhase(rpcUrl, SalePhase.Closed),
    listUnpaidLaunches: () => listUnpaidLaunches(rpcUrl),
    listEmptyTickets: () => listEmptyTickets(rpcUrl),
    listPendingRestarts: () => listPendingRestarts(rpcUrl),
    listLiveTokens: () => listSalesInPhase(rpcUrl, SalePhase.Live),
    print: options.print,
  };
}
