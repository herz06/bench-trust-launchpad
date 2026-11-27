"use client";

import { address } from "@solana/kit";
import { useCallback } from "react";
import useSWR from "swr";
import { fetchSaleParticipants, MarketRequestError } from "../market/client";
import {
  fetchOwnLevel,
  ownLevelState,
  type OwnLevel,
  type OwnLevelState,
} from "../trusted-sale/own-level";
import { toHex } from "../trusted-sale/seal";
import {
  loadOwnPosition,
  sealKind,
  type OwnPosition,
} from "../trusted-sale/ticket";
import { retryWithNextPoll } from "./use-market";
import { useTradeSetup } from "./use-trade";

/** How often a member's own position in a sale is read again while its page is open. */
export const SALE_POSITION_POLL_MS = 5_000;

/** How often a sale's participants are asked for again: as often as Bench's server reads them. */
export const SALE_PARTICIPANTS_POLL_MS = 10_000;

/**
 * Who has deposited into a token's trusted sale, the largest deposit
 * first, kept up to date (GET /api/market/tokens/<number>/participants):
 * each a token number or a bare wallet, never a name. Who is behind a
 * number is for the lists of people to say (app/lib/people/join.ts).
 *
 * `list` is null until the first answer. While Bench can't be asked it
 * keeps the last answer, and `error` says why. `refresh()` asks again now:
 * after a deposit or a take-back.
 */
export function useSaleParticipants(number: number) {
  const { data, error, mutate } = useSWR(
    ["market", "participants", number] as const,
    ([, , asked]) => fetchSaleParticipants(asked),
    {
      refreshInterval: SALE_PARTICIPANTS_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);
  return {
    list: data ?? null,
    error: error as MarketRequestError | undefined,
    refresh,
  };
}

/**
 * A signed-in member's own side of a trusted sale, kept up to date: the SOL
 * in their wallet, what they have deposited and the seal of its trust
 * level, whether the chain keeps the sale's mint under its token's number,
 * and whether their token account of the mint is open (a deposit opens it
 * otherwise), read by their own browser in one request
 * (app/lib/trusted-sale/ticket.ts). Bench's server is asked for nothing but
 * where the chain is reached.
 *
 * - Nothing is read without a member, or while `mint` isn't an address.
 * - `position` is null until the first read. `failed` says the last read
 *   didn't come through: `position` is then what was read before, of
 *   unknown age, and the page offers nothing that depends on it.
 * - `walletMinimum` is what the cluster asks a wallet to hold, and
 *   `tokenAccountRent` what it asks a token account to hold: what a deposit
 *   that opens the member's token account takes for it.
 * - `refresh()` reads again now: after a deposit or a take-back.
 */
export function useOwnPosition(
  sale: { number: number; mint: string } | null,
  wallet: string | null
) {
  const { setup, failed: setupFailed } = useTradeSetup();
  const number = sale?.number ?? null;
  const mint = sale?.mint ?? null;
  const { data, error, mutate } = useSWR<OwnPosition>(
    setup && mint && wallet && number !== null
      ? ["own-position", number, mint, wallet]
      : null,
    async () => {
      if (!setup || !mint || !wallet || number === null)
        throw new Error("Not ready to read the chain");
      return loadOwnPosition(setup.reader, {
        programId: setup.config.programId,
        mint: address(mint),
        wallet: address(wallet),
        number,
      });
    },
    {
      refreshInterval: SALE_POSITION_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);
  return {
    position: data ?? null,
    walletMinimum: setup?.rents.wallet ?? null,
    tokenAccountRent: setup?.rents.tokenAccount ?? null,
    failed: setupFailed || Boolean(error),
    refresh,
  };
}

/**
 * A signed-in member's own trust level in a sale (app/lib/trusted-sale/
 * own-level.ts), for the seal their ticket holds (`useOwnPosition`): asked
 * of Bench once per seal, so again after each deposit or level change that
 * sealed the order anew, and never where there is nothing to ask (no
 * order, or a ticket from before levels existed: no limit). Nobody else's
 * level is ever asked for.
 *
 * `state` says where it stands (`OwnLevelState`). A failed answer is asked
 * again with the next poll; `refresh()` asks again now.
 */
export function useOwnLevel(
  mint: string | null,
  seal: Uint8Array | null
): { state: OwnLevelState; refresh: () => Promise<void> } {
  const hex = seal && sealKind(seal) === "sealed" ? toHex(seal) : null;
  const { data, error, mutate } = useSWR<OwnLevel | null>(
    mint && hex && seal ? ["own-level", mint, hex] : null,
    () => {
      if (!mint || !seal) throw new Error("No seal to ask about");
      return fetchOwnLevel(mint, seal);
    },
    {
      revalidateOnFocus: false,
      revalidateIfStale: false,
      onErrorRetry: retryWithNextPoll,
    }
  );
  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);
  return {
    state: ownLevelState(seal, { answer: data, failed: Boolean(error) }),
    refresh,
  };
}
