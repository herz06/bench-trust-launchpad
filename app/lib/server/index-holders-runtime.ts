import "server-only";
import { SalePhase } from "../../generated/bench";
import { sharedPacedSender } from "./chain-history";
import { serverEnv } from "./env";
import { createHoldersRpc, readHolders } from "./holders-book";
import type { IndexHoldersDependencies } from "./index-holders";
import { listSalesInPhase, readLaunchRecord } from "./launch-chain";
import { createAccountReader, type AccountReader } from "./token-chain";
import {
  createTokenHoldersStore,
  type TokenHoldersStore,
} from "./token-holders-store";

/**
 * What the job that keeps every live token's holders runs on
 * (scripts/index-holders.ts), from the server's settings: the chain on
 * SOLANA_RPC_URL (it may carry an API key: never log it or its errors) and
 * Bench's database. No key: nothing is sent.
 *
 * - The live tokens are listed as the other jobs list them
 *   (launch-chain.ts: `listSalesInPhase`), at "confirmed".
 * - Each token's pool comes from its launch record, and its holders from
 *   the request a token's page sends (holders-book.ts: `createHoldersRpc`),
 *   both at "confirmed", where the token was listed as live.
 * - Every request about a token goes out through this process's paced line
 *   for the RPC (chain-history.ts: `sharedPacedSender`): one after the
 *   other, spaced out, asked again after a pause when the node answers "too
 *   many requests", and given up after 30 seconds.
 */

export type IndexHoldersRuntimeOptions = {
  /** Default: SOLANA_RPC_URL. */
  rpcUrl?: string;
  /** Default: the tables of migration 0012 in Bench's database. */
  store?: TokenHoldersStore;
};

/**
 * The job's dependencies. Nothing is read from the chain or the database to
 * make them, and the database is only asked when a run stores a token's
 * holders: a dry run never connects to it.
 */
export function createIndexHoldersDependencies(
  options: IndexHoldersRuntimeOptions & { print(line: string): void }
): IndexHoldersDependencies {
  const rpcUrl = options.rpcUrl ?? serverEnv.SOLANA_RPC_URL;
  const send = sharedPacedSender(rpcUrl);
  const direct = createAccountReader(rpcUrl);
  // A launch record is read by `getAccount` alone: through the line.
  const accounts: AccountReader = {
    ...direct,
    getAccount: (address) => send(() => direct.getAccount(address)),
  };
  const holders = createHoldersRpc(rpcUrl, send);
  return {
    listLiveTokens: () => listSalesInPhase(rpcUrl, SalePhase.Live),
    poolOf: async (mint) =>
      (await readLaunchRecord(accounts, mint))?.pool ?? null,
    readHolders: (token) => readHolders(holders, token),
    store: options.store ?? createTokenHoldersStore(),
    now: () => new Date(),
    print: options.print,
  };
}
