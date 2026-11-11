/**
 * A trade from the press of the button to its confirmation, in the member's
 * own browser (docs/docs-index.md, step 9: no server of Bench's is in a
 * trade's path).
 *
 * 1. The chain is read once more: the pool with its launch record, the
 *    wallet, the member's accounts, the referral account (chain.ts).
 * 2. The checks that ran on the screen run again on that state, for the
 *    same amount (plan.ts). What they refuse isn't built.
 * 3. The trade is built for the order as the member saw it: its amount,
 *    for at least 2.5% less than the quote that was on their screen
 *    (docs/creator-withdrawal-model.md, Fees: Slippage). A newer quote
 *    changes neither. If the price has moved further against them, the
 *    program refuses the trade in the simulation, and nothing is signed.
 * 4. It is simulated, signed by the member's wallet, sent and followed
 *    (send.ts).
 *
 * Rejects with a `TradeRefusedError` (refusal.ts) for a trade the checks
 * refuse, with a `TradeSendError` (send.ts) for one that didn't go through
 * after that, and with whatever the chain's reader threw if the chain
 * couldn't be read: nothing was built then either.
 */
import type { Address, Signature } from "@solana/kit";
import { loadTradeState, type TradeChainReader } from "./chain";
import {
  findTraderAccounts,
  getTradeInstructions,
  type PoolRef,
} from "./instructions";
import { checkTrade, type TradeOrder, type TradeRents } from "./plan";
import { NOT_TRADED_HERE, TradeRefusedError } from "./refusal";
import { sendTrade, type TradeNetwork, type TradeStage } from "./send";

/** What a trade is made with; tests replace each. */
export type TradeDeps = {
  /** The chain, through the browser's RPC. */
  reader: TradeChainReader;
  network: TradeNetwork;
  /** Signs a wire transaction with the member's wallet (turnkey/client.ts: signWithTurnkey). */
  sign(wallet: Address, transaction: Uint8Array): Promise<Uint8Array>;
  /** Told where the trade stands, from its simulation on. */
  onStage?(stage: TradeStage): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
};

export type TradeRequest = {
  /** Bench's program (the trade config). */
  programId: Address;
  /** The token and its pool, as Bench's route names them: held against the chain before anything is built. */
  token: PoolRef;
  /** The member's wallet: it pays, signs and trades. */
  wallet: Address;
  /** The treasury in Bench's settings (chain.ts: loadTreasury); null if there is none. */
  treasury: Address | null;
  rents: TradeRents;
  /**
   * The token is the member's own by what Bench knows of them. Whether it
   * is by the chain is read here: either refuses the trade.
   */
  ownToken: boolean;
  /** The trade as the member saw it when they pressed the button (plan.ts: orderOf). */
  order: TradeOrder;
  /** How a refusal writes an amount of SOL. */
  money(lamports: bigint): string;
};

/** Makes one trade (see above). Resolves with its signature once it is confirmed. */
export async function makeTrade(
  deps: TradeDeps,
  request: TradeRequest
): Promise<Signature> {
  const { token, wallet, order } = request;
  const accounts = await findTraderAccounts(wallet, token.mint);
  const state = await loadTradeState(deps.reader, {
    programId: request.programId,
    mint: token.mint,
    pool: token.pool,
    member: { wallet, ...accounts },
    treasury: request.treasury,
  });
  if (!state || !state.member) throw new TradeRefusedError(NOT_TRADED_HERE);
  const { member, referralAccount } = state;

  const { refusal } = checkTrade({
    side: order.side,
    amountIn: order.amountIn,
    pool: state.pool,
    member,
    ownToken: request.ownToken || member.ownsToken,
    rents: request.rents,
    money: request.money,
  });
  if (refusal) throw new TradeRefusedError(refusal);

  // A sale of everything closes the member's token account, and its rent is
  // theirs again.
  const sellsAll = order.side === "sell" && order.amountIn === member.holding;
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
      instructions: (trader) =>
        getTradeInstructions(token, {
          trader,
          side: order.side,
          amountIn: order.amountIn,
          minimumOut: order.minimumOut,
          referralAccount,
          sellsAll,
        }),
    }
  );
}
