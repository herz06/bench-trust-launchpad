/**
 * A token's trusted sale as a page shows it, from what the chain says of it
 * (docs/creator-withdrawal-model.md: Template, Presale and launch, Closing
 * the trusted sale; docs/connections-and-approvals.md, section 1): where the
 * sale stands, and what the launch would open at with what is committed.
 *
 * Bench's backend works both out for its market routes
 * (app/lib/server/market-handlers.ts), and a page works out the same from a
 * token state it has read itself, or for an amount someone is typing.
 * Integer math only, with the launch template's own functions.
 *
 * Pure arithmetic. No server-only code.
 */
import { CLOSE_LAPSE, REOPEN_WAIT, SalePhase } from "../../generated/bench";
import {
  dlmmLaunchTemplate,
  dlmmOpeningSqrtPrice,
  dlmmPresaleTokens,
} from "../dlmm/launch-template";
import { tokenMarketCapLamports } from "./numbers";

/**
 * Where a token's trusted sale stands for whoever looks at it at
 * `nowSeconds` (unix time), from its token state's `phase` and `closedAt`:
 *
 * - "open": deposits, and depositors can take theirs back;
 * - "closed": the owner closed it and the launch is on its way. Deposits
 *   and withdrawals are frozen;
 * - "lapsed": closed, and not launched 7 days later: open again. The
 *   program keeps such a sale stored as closed until the first deposit,
 *   withdrawal or close resets it, and treats it as open from the second
 *   the 7 days are over (`CLOSE_LAPSE`: the rule of `close_lapsed` in the
 *   program, and of `effectivePhase` in app/lib/server/launch-chain.ts);
 * - "live": launched. The sale is over for good.
 *
 * A phase this client doesn't know is "closed": nothing can be done in it
 * from here, and it is never shown as open.
 */
export function salePhaseOf(
  state: { phase: SalePhase; closedAt: bigint },
  nowSeconds: bigint
): "open" | "closed" | "lapsed" | "live" {
  switch (state.phase) {
    case SalePhase.Open:
      return "open";
    case SalePhase.Closed:
      return nowSeconds >= state.closedAt + CLOSE_LAPSE ? "lapsed" : "closed";
    case SalePhase.Live:
      return "live";
    default:
      return "closed";
  }
}

/**
 * From when (unix time) the owner may close the sale again: not within
 * `REOPEN_WAIT` (a day) of a lapse that reopened it, so depositors get that
 * day to take their SOL back (docs/creator-withdrawal-model.md, Closing the
 * trusted sale, rule 5; `TokenState::may_close` in the program). The lapse
 * counts, not whichever transaction settles it: a sale the program still
 * stores as closed reopened at `closedAt + CLOSE_LAPSE`. 0 when nothing holds
 * a close back.
 */
export function closableFrom(state: {
  phase: SalePhase;
  closedAt: bigint;
  reopenedAt: bigint;
}): bigint {
  const reopened =
    state.phase === SalePhase.Closed
      ? state.closedAt + CLOSE_LAPSE
      : state.reopenedAt;
  return reopened === 0n ? 0n : reopened + REOPEN_WAIT;
}

/**
 * What the launch would open at if the sale were closed with
 * `committedLamports` in it, under the template that follows from
 * `startingMarketCap` (M0, in lamports; docs/creator-withdrawal-model.md,
 * Template, Transparency) in Meteora DLMM Pro pools of `tickSpacing`
 * (app/lib/server/sale-book.ts: SaleTemplate). The launch opens on DLMM
 * Pro's curve, from the floor its price grid puts nearest the starting
 * market cap (app/lib/dlmm/launch-template.ts):
 *
 * - `tokens`: what the sale would buy, in base units (`dlmmPresaleTokens`).
 *   Its share of the fixed supply is the share the depositors would hold;
 * - `marketCapLamports`: the market cap at the pool's price right after
 *   that buy (`dlmmOpeningSqrtPrice`), which is where public trading starts.
 *
 * The buy pays the pool's 1.5% fee, so slightly less than what is committed
 * reaches the position. With nothing committed, or too little to leave
 * anything after the fee, the price is the floor's, and the market cap the
 * snapped start itself (`saleStartingMarketCap`: the same arithmetic).
 *
 * Throws for a starting market cap that is no template's, a tick spacing
 * no DLMM Pro template can have, and a negative amount.
 */
export function projectedOpening(
  startingMarketCap: bigint,
  committedLamports: bigint,
  tickSpacing: number
): { marketCapLamports: bigint; tokens: bigint } {
  if (committedLamports < 0n) throw new Error("An amount can't be negative");
  const template = dlmmLaunchTemplate(startingMarketCap, tickSpacing);
  return {
    marketCapLamports: tokenMarketCapLamports(
      dlmmOpeningSqrtPrice(template, committedLamports)
    ),
    tokens: dlmmPresaleTokens(template, committedLamports),
  };
}

/**
 * The starting market cap a sale shows, in lamports: the market cap at the
 * floor DLMM Pro's price grid, in pools of `tickSpacing`, puts nearest the
 * template's M0 (`startingMarketCap`), which is where a token really
 * starts: 100.017 SOL (100,017,488,818 lamports) for 100 SOL at tick
 * spacing 32 (docs/dlmm-pro.md, section 2, item 1).
 *
 * Throws for a tick spacing or a starting market cap that no DLMM Pro
 * template can have.
 */
export function saleStartingMarketCap(
  startingMarketCap: bigint,
  tickSpacing: number
): bigint {
  return dlmmLaunchTemplate(startingMarketCap, tickSpacing)
    .snappedStartingMarketCap;
}
