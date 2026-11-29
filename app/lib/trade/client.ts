/**
 * A trade from the press of the button to its confirmation, in the member's
 * own browser (docs/docs-index.md, step 9: no server of Bench's is in a
 * trade's path).
 *
 * 1. The chain is read once more: the pool with the program's records of
 *    the token, the wallet, the member's accounts, the referral account
 *    (chain.ts).
 * 2. The checks that ran on the screen run again on that state, for the
 *    same amount (plan.ts). What they refuse isn't built: a wallet that
 *    isn't a plain wallet any more among them (the second review's H-23),
 *    and a buy into an account someone else may move its tokens out of
 *    (H-04).
 * 3. The trade is built for the amount the member saw, for at least their
 *    slippage less than the quote that was on their screen
 *    (docs/creator-withdrawal-model.md, Fees: Slippage). If the price has
 *    moved further against them, the program refuses the trade in the
 *    simulation, and nothing is signed.
 *    - **And for at least their slippage less than what the pool quotes
 *      now,** where that is more: the minimum is the higher of the two. A
 *      screen can be old (a tab that was in the background, a trade tried
 *      again from the pop-up a minute later), and a minimum far below what
 *      the pool gives is room for whoever orders transactions around the
 *      trade to take the difference. The member's own minimum is never
 *      lowered.
 * 4. **A large trade goes privately,** where the cluster sends those
 *    through Jito (docs/creator-withdrawal-model.md, Fees: large trades):
 *    whether it is large is decided here, from the pool and the quote of
 *    this moment (protection.ts). It then carries a tip, drawn now, which
 *    the simulation, the limits and the signature all cover, and goes to
 *    Jito's block engines first (send.ts). Every other trade goes as it
 *    always has. Nothing of it is shown.
 * 5. It is built with a wrapped-SOL account of its own, at an address
 *    from a seed drawn for this trade (instructions.ts: wrapTradeSwap), and
 *    simulated, signed by the member's wallet, sent and followed (send.ts).
 *
 * Rejects with a `TradeRefusedError` (refusal.ts) for a trade the checks
 * refuse, with a `TradeSendError` (send.ts) for one that didn't go through
 * after that, and with whatever the chain's reader threw if the chain
 * couldn't be read: nothing was built then either.
 */
import type { Address, Signature } from "@solana/kit";
import { getTradeInstructionsFor } from "../amm/trade-instructions";
import type { BlockEngineClient } from "../jito/block-engine";
import { loadTradeState, type TradeChainReader } from "./chain";
import type { TradeProtectionConfig } from "./config";
import {
  findReceiveAccount,
  findSeededTokenAccount,
  findTraderAccounts,
  newReceiveSeed,
  newTradeWsolSeed,
  receiveSeedOf,
  type PoolRef,
} from "./instructions";
import { checkTrade, type TradeOrder, type TradeRents } from "./plan";
import { protectionFor } from "./protection";
import { DEFAULT_SLIPPAGE_BPS, minimumOut } from "./quote";
import { NOT_TRADED_HERE, TradeRefusedError, type TradeWords } from "./refusal";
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
  /**
   * Where large trades go privately (the trade config, config.ts): the band
   * a private trade's tip is drawn from. Null or absent where every trade
   * goes the normal way: the scripts', the tests' and a withdrawal's.
   */
  protection?: TradeProtectionConfig | null;
  /**
   * Jito's block engines, which a private trade is offered to
   * (jito/block-engine.ts). Without them every trade goes the normal way,
   * and carries no tip.
   */
  blockEngine?: BlockEngineClient | null;
  /** Draws the seed of the trade's own wrapped-SOL account. Default: a random one (instructions.ts: newTradeWsolSeed). */
  wsolSeed?(): string;
  /** Draws the seed of a new account a buy opens after a hand-over. Default: a random one (instructions.ts: newReceiveSeed). */
  receiveSeed?(): string;
};

export type TradeRequest = {
  /** Bench's program (the trade config). */
  programId: Address;
  /** The token's number, its mint and its pool, as Bench's route names them: held against the chain before anything is built. */
  number: number;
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
  /** How a refusal writes an amount of SOL: a least amount up, a most amount down (refusal.ts). */
  words: TradeWords;
};

/** Makes one trade (see above). Resolves with its signature once it is confirmed. */
export async function makeTrade(
  deps: TradeDeps,
  request: TradeRequest
): Promise<Signature> {
  const { token, wallet, order } = request;
  const [accounts, other] = await Promise.all([
    findTraderAccounts(wallet, token.mint),
    findReceiveAccount(wallet, token.mint),
  ]);
  const state = await loadTradeState(deps.reader, {
    programId: request.programId,
    number: request.number,
    mint: token.mint,
    pool: token.pool,
    member: { wallet, ...accounts, other },
    treasury: request.treasury,
  });
  if (!state || !state.member) throw new TradeRefusedError(NOT_TRADED_HERE);
  const { member, referralAccount } = state;
  // Where the token trades, as its launch record says (chain.ts): the AMM
  // builds the trade and is the one whose refusals the words are for.
  const { venue } = state;
  // A trade goes privately only where there is somewhere to send it so:
  // without the block engines it goes the normal way and costs no tip.
  const engine = deps.blockEngine ?? null;
  const protection = engine ? (deps.protection ?? null) : null;

  const { quote, refusal } = checkTrade({
    side: order.side,
    amountIn: order.amountIn,
    pool: state.pool,
    member,
    ownToken: request.ownToken || member.ownsToken,
    rents: request.rents,
    words: request.words,
    protection,
  });
  if (refusal) throw new TradeRefusedError(refusal);
  // No refusal means there is a quote; a trade without one isn't built.
  if (!quote) throw new TradeRefusedError(NOT_TRADED_HERE);
  // The member's minimum, or the pool's own of this moment if that is
  // higher: never lower than what they saw.
  const least = minimumOut(
    quote.amountOut,
    order.slippageBps ?? DEFAULT_SLIPPAGE_BPS
  );
  const minimum = least > order.minimumOut ? least : order.minimumOut;
  // The check above counted the most a tip can be; the one drawn here is
  // never more.
  const tip = protectionFor({
    pool: state.pool,
    side: order.side,
    quote,
    config: protection,
  });

  // A sale sells from the account the state names: the member's associated
  // one, or their other account of the token where only that holds some
  // (chain.ts: sellFrom). A sale of everything closes it, and its rent is
  // theirs again: unless someone else holds its close authority, who alone
  // can close it then. The sale goes through all the same, and leaves the
  // account empty.
  const sellsAll =
    order.side === "sell" &&
    order.amountIn === member.holding &&
    member.sellFromClosable;
  // The trade's own wrapped-SOL account, opened with a token account's rent.
  const wsol = {
    seed: (deps.wsolSeed ?? newTradeWsolSeed)(),
    rent: request.rents.tokenAccount,
  };
  // A buy where another wallet holds the member's associated account goes
  // into another account of theirs (R-H-04-V1; chain.ts: buyInto), at an
  // address worked out here from the wallet, never one the browser's RPC
  // listed (the follow-up round's 05-3): the receive address, opened by the
  // buy where it is empty; or a new one at a seed drawn now, opened by the
  // buy. One the buy doesn't open, it revokes first (instructions.ts:
  // wrapTradeSwap), so the chain refuses the trade unless the wallet holds it.
  const into = order.side === "buy" ? (member.buyInto ?? null) : null;
  let buyInto: { account: Address; open: { seed: string } | null } | null =
    null;
  if (into?.at === "receive")
    buyInto = {
      account: other,
      open: into.opens ? { seed: receiveSeedOf(token.mint) } : null,
    };
  else if (into?.at === "new") {
    const seed = (deps.receiveSeed ?? newReceiveSeed)();
    buyInto = {
      account: await findSeededTokenAccount(wallet, seed),
      open: { seed },
    };
  }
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
        getTradeInstructionsFor(venue, state.pool, {
          trader,
          side: order.side,
          amountIn: order.amountIn,
          minimumOut: minimum,
          referralAccount,
          wsol,
          tokenAccount: order.side === "sell" ? member.sellFrom : undefined,
          buyInto,
          sellsAll,
          protection: tip,
        }),
      privately: tip && engine ? { engine } : null,
    }
  );
}
