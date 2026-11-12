/**
 * A withdrawal from the press of the button to its confirmation, in the
 * member's own browser: SOL from their Bench wallet to an outside address.
 * The member's wallet pays the fee and signs alone, and no server of Bench's
 * is in the path (docs/creator-withdrawal-model.md, Who pays transaction fees
 * and rent: sending SOL out is the member's to pay).
 *
 * 1. The chain is read once more, in one request: the wallet and the
 *    destination (loadWithdrawalState).
 * 2. The checks that ran on the screen run again on that moment, for the
 *    same amount (amounts.ts: withdrawalRefusal). What they refuse isn't
 *    built.
 * 3. It is one System Program transfer of exactly that amount from the
 *    wallet, sent as a trade is (trade/send.ts: simulated before anything is
 *    signed, signed by the member's wallet, sent and followed until it is
 *    confirmed).
 *
 * Rejects with a `WithdrawRefusedError` for a withdrawal the checks refuse,
 * with a `TradeSendError` (trade/send.ts) for one that didn't go through
 * after that, and with whatever the chain's reader threw if the chain
 * couldn't be read: nothing was built then either.
 */
import type { Address, Signature } from "@solana/kit";
import type { TradeChainAccount, TradeChainReader } from "../trade/chain";
import type { TradeDeps } from "../trade/client";
import { getTransferInstruction } from "../trade/instructions";
import { sendTrade } from "../trade/send";
import { withdrawalRefusal, type WithdrawalRefusal } from "./amounts";

/** A withdrawal the page refused: nothing was built, signed or sent. */
export class WithdrawRefusedError extends Error {
  constructor(readonly refusal: WithdrawalRefusal) {
    super(`The withdrawal was refused: ${refusal.code}`);
    this.name = "WithdrawRefusedError";
  }
}

/** What a withdrawal is checked against: one moment of the chain. */
export type WithdrawalState = {
  /** The SOL in the member's wallet, in lamports: 0 where it holds none. */
  walletLamports: bigint;
  /** The account at the destination; null where nothing lives there yet. */
  destinationAccount: TradeChainAccount | null;
};

/**
 * The member's wallet and the account at the destination, in one request,
 * so the balance and what lives at the address are one moment of the
 * chain. The dialog reads it for the address typed, and withdrawSol once
 * more at the press.
 */
export async function loadWithdrawalState(
  reader: TradeChainReader,
  input: { wallet: Address; destination: Address }
): Promise<WithdrawalState> {
  const accounts = await reader.accounts([input.wallet, input.destination]);
  if (accounts.length !== 2)
    throw new Error("The accounts read don't match the ones asked for");
  const [wallet, destination] = accounts;
  return {
    walletLamports: wallet?.lamports ?? 0n,
    destinationAccount: destination,
  };
}

/** What a withdrawal is made with: what a trade is made with (trade/client.ts). Tests replace each. */
export type WithdrawDeps = TradeDeps;

export type WithdrawRequest = {
  /** The member's wallet: it sends, pays the fee and signs. */
  wallet: Address;
  /** Where the SOL goes (amounts.ts: parseDestination). */
  destination: Address;
  /** What the member saw when they pressed the button, in lamports: exactly this leaves the wallet, besides the fee. */
  lamports: bigint;
  /**
   * What a wallet must hold to exist: the cluster's rent-exempt minimum for
   * an account without data (hooks/use-trade.ts: `rents.wallet`).
   */
  walletMinimum: bigint;
  /** How a refusal writes an amount of SOL. */
  money(lamports: bigint): string;
};

/** Makes one withdrawal (see above). Resolves with its signature once it is confirmed. */
export async function withdrawSol(
  deps: WithdrawDeps,
  request: WithdrawRequest
): Promise<Signature> {
  const { wallet, destination, lamports } = request;
  const state = await loadWithdrawalState(deps.reader, {
    wallet,
    destination,
  });
  const refusal = withdrawalRefusal({
    wallet,
    walletLamports: state.walletLamports,
    destination,
    destinationAccount: state.destinationAccount,
    amount: lamports,
    walletMinimum: request.walletMinimum,
    money: request.money,
  });
  if (refusal) throw new WithdrawRefusedError(refusal);

  return sendTrade(
    {
      network: deps.network,
      sign: deps.sign,
      onStage: deps.onStage,
      sleep: deps.sleep,
      now: deps.now,
    },
    {
      wallet,
      instructions: async (from) => [
        getTransferInstruction({ from, to: destination, lamports }),
      ],
    }
  );
}
