"use client";

import { address, type Address } from "@solana/kit";
import { useMemo } from "react";
import useSWR from "swr";
import {
  createBlockEngineClient,
  JITO_MAINNET_ENDPOINTS,
  type BlockEngineClient,
} from "../jito/block-engine";
import {
  createTradeChainReader,
  loadTradeState,
  loadTreasury,
  type TradeChainReader,
  type TradeState,
} from "../trade/chain";
import { fetchTradeConfig, type TradeConfig } from "../trade/config";
import {
  findReceiveAccount,
  findTraderAccounts,
  type PoolRef,
} from "../trade/instructions";
import type { TradeRents } from "../trade/plan";
import { createTradeNetwork, type TradeNetwork } from "../trade/send";
import { retryWithNextPoll } from "./use-market";

/** How often the trade box reads the chain again while it is open. */
export const TRADE_STATE_POLL_MS = 5_000;

/** The sizes of the two kinds of account a trade touches: a token account, and a wallet. */
const TOKEN_ACCOUNT_SIZE = 165;
const WALLET_SIZE = 0;

/**
 * What trading needs besides a token, read once per visit: where the
 * browser reaches the chain, Bench's treasury as the trade config pins it,
 * and what the cluster asks an account to hold.
 */
export type TradeSetup = {
  config: TradeConfig;
  reader: TradeChainReader;
  network: TradeNetwork;
  /**
   * Jito's block engines, which large trades go to privately
   * (docs/creator-withdrawal-model.md, Fees: large trades): made at the
   * first trade, once per visit, and only where the config sends large
   * trades that way. Null elsewhere.
   */
  blockEngine(): BlockEngineClient | null;
  treasury: Address | null;
  rents: TradeRents;
};

async function loadSetup(): Promise<TradeSetup> {
  // The program in it is the one this page was built with: a route's answer
  // that names another is refused there (app/lib/trade/config.ts).
  const config = await fetchTradeConfig();
  const reader = createTradeChainReader(config.rpcUrl);
  const [treasury, tokenAccount, wallet] = await Promise.all([
    // Pinned in Bench's code, never the browser's RPC's word (N-05); a
    // local chain's own settings name it there.
    config.treasury === "chain"
      ? loadTreasury(reader, config.programId)
      : config.treasury,
    reader.minimumBalance(TOKEN_ACCOUNT_SIZE),
    reader.minimumBalance(WALLET_SIZE),
  ]);
  let blockEngine: BlockEngineClient | null = null;
  return {
    config,
    reader,
    network: createTradeNetwork(config.rpcUrl),
    blockEngine() {
      if (!config.protection) return null;
      blockEngine ??= createBlockEngineClient({
        endpoints: JITO_MAINNET_ENDPOINTS,
      });
      return blockEngine;
    },
    treasury,
    rents: { tokenAccount, wallet },
  };
}

/**
 * `token` as addresses; null if it names none. The mint and the pool are a
 * route's word here: nothing is quoted from them until the chain's launch
 * record of the mint names the pool (app/lib/trade/chain.ts: the state's
 * `venue`).
 */
function refOf(token: { mint: string; pool: string }): PoolRef | null {
  try {
    return { mint: address(token.mint), pool: address(token.pool) };
  } catch {
    return null;
  }
}

/**
 * What reading the chain from this browser needs (`TradeSetup`), read once
 * per visit and shared by everything on the page that reads the chain: the
 * trade box, and a member's own position in a trusted sale.
 *
 * `setup` is null until it is there. `failed` says the last read didn't
 * come through; it is tried again. With `enabled` false nothing is read:
 * what only a member needs isn't loaded for a visitor.
 */
export function useTradeSetup(enabled: boolean = true) {
  const setup = useSWR(enabled ? "trade-setup" : null, loadSetup, {
    revalidateOnFocus: false,
    revalidateIfStale: false,
    onErrorRetry: retryWithNextPoll,
  });
  return { setup: setup.data ?? null, failed: Boolean(setup.error) };
}

/**
 * What the trade box works from, kept up to date: the pool, and for a
 * signed-in member their wallet, their tokens and their accounts, read by
 * their own browser from the chain (app/lib/trade/chain.ts). Bench's
 * server is asked for nothing but where the chain is reached.
 *
 * - `state` is undefined until the first read, and null if the number,
 *   the mint and the pool aren't one token's as the chain has it: then it
 *   isn't traded here.
 * - `failed` says the last read didn't come through. `state` is then what
 *   was read before, of unknown age: nothing to quote from.
 */
export function useTrade(
  token: { number: number; mint: string; pool: string },
  wallet: string | null
) {
  const ref = useMemo(
    () => refOf({ mint: token.mint, pool: token.pool }),
    [token.mint, token.pool]
  );
  const { setup: ready, failed: setupFailed } = useTradeSetup();
  const state = useSWR<TradeState | null>(
    ready && ref
      ? ["trade-state", token.number, ref.mint, ref.pool, wallet]
      : null,
    async () => {
      if (!ready || !ref) throw new Error("Not ready to read the chain");
      const member = wallet ? address(wallet) : null;
      const accounts = member
        ? {
            ...(await findTraderAccounts(member, ref.mint)),
            // Where a sale sells from when the associated account holds none.
            other: await findReceiveAccount(member, ref.mint),
          }
        : null;
      return loadTradeState(ready.reader, {
        programId: ready.config.programId,
        number: token.number,
        mint: ref.mint,
        pool: ref.pool,
        member: member && accounts ? { wallet: member, ...accounts } : null,
        treasury: ready.treasury,
      });
    },
    {
      refreshInterval: TRADE_STATE_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  return {
    ref,
    setup: ready,
    state: state.data,
    failed: setupFailed || Boolean(state.error),
    /** Reads the chain again now: after a trade. */
    refresh: state.mutate,
  };
}
