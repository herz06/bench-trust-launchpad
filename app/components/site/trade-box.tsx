"use client";

import { address } from "@solana/kit";
import { useMemo, useState, useSyncExternalStore } from "react";
import { useSWRConfig } from "swr";
import { tradeErrorMessageOn } from "@/app/lib/amm/trade-errors";
import { refreshHoldings } from "@/app/lib/hooks/use-portfolio";
import { useTrade } from "@/app/lib/hooks/use-trade";
import { supplyShareLabel } from "@/app/lib/market/token-page";
import type { MarketLiveTokenPayload } from "@/app/lib/market/types";
import { formatSol, lamportsLabel } from "@/app/lib/money";
import { tradeBoxWarnings } from "@/app/lib/portfolio/account-warnings";
import { useSession } from "@/app/lib/session/session";
import { useLogin } from "@/app/lib/session/use-login";
import {
  formatFee,
  formatTokens,
  formatTokensFine,
  lamportsAsTyped,
  tokensAsTyped,
  tokensToOneDecimal,
  typedLamports,
  type AmountUnit,
} from "@/app/lib/trade/amounts";
import { buyWarningHidden, hideBuyWarning } from "@/app/lib/trade/buy-warning";
import { makeTrade, type TradeDeps } from "@/app/lib/trade/client";
import { tradeMayBeRetried } from "@/app/lib/trade/errors";
import {
  maxBuyLamports,
  orderOf,
  planTrade,
  type TradeOrder,
  type TradePlan,
} from "@/app/lib/trade/plan";
import {
  DEFAULT_SLIPPAGE_BPS,
  SLIPPAGE_PRESETS_BPS,
} from "@/app/lib/trade/quote";
import {
  saysRefusal,
  tradeWords,
  type TradeRefusalCode,
} from "@/app/lib/trade/refusal";
import { resendTrade, sameTradeOnRetry } from "@/app/lib/trade/send";
import {
  SLIPPAGE_WARNING_ABOVE_BPS,
  slippageFromPercent,
  slippageLabel,
  slippageSetting,
} from "@/app/lib/trade/slippage-setting";
import { AccountWarning } from "./account-warning";
import { Modal, useToast } from "./bench-ui";
import { useTransactionPopup } from "./transaction-popup-provider";

/** The amounts one press fills in for a buy: dollars with a rate, SOL without. */
export const AMOUNT_CHIPS: Record<AmountUnit, readonly number[]> = {
  usd: [50, 100, 500, 1000],
  sol: [0.1, 0.5, 1, 5],
};

/**
 * The shares of the member's tokens one press fills in for a sale, in
 * percent; Max stands beside them (the user, 2026-12-02: "suggested fields
 * should be 10%, 25%, 50%, 75% and Max").
 */
export const SELL_SHARES: readonly number[] = [10, 25, 50, 75];

/**
 * What the amount field holds: money for a buy, the token itself for a
 * sale (the user, 2026-12-02: "for all sells, the field should be in the
 * token that is sold").
 */
type FieldUnit = AmountUnit | "token";

/**
 * The reasons a member reads as a fact about the token or themselves, not
 * as something wrong with what they typed: written grey, the others red.
 * Not "Insufficient liquidity", which the user asked for in red
 * (2026-12-02).
 */
const STANDING: readonly TradeRefusalCode[] = [
  "own_token",
  "wallet_not_plain",
  "account_handed_away",
  "account_delegated",
  "not_traded_here",
  "nothing_held",
  "nobody_can_buy",
];

/**
 * The reasons the box's warning of the member's accounts says already
 * (app/lib/portfolio/account-warnings.ts), with Revoke beside it where it
 * helps: the button is only off.
 */
const WARNED: readonly TradeRefusalCode[] = [
  "account_handed_away",
  "account_delegated",
];

/**
 * The pop-up before a buy, with the wording the spec gives for buyers
 * (docs/creator-withdrawal-model.md, Consequences; the user's shorter words
 * since 2026-11-30, UI round 10). Nothing is built or signed until "I
 * understand, buy". "Don't show this again", ticked, skips it from then on
 * in this browser (app/lib/trade/buy-warning.ts), until sign-out.
 */
function BuyConfirmation({
  open,
  label,
  plan,
  slippageBps,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  label: string;
  /** The buy as it stands now: what the member reads here is what is sent. */
  plan: TradePlan | null;
  /** The member's slippage (slippage-setting.ts). */
  slippageBps: bigint;
  onCancel: () => void;
  /** `dontShowAgain`: the box under the warning was ticked. */
  onConfirm: (dontShowAgain: boolean) => void;
}) {
  const quote = plan && orderOf(plan, slippageBps) ? plan.quote : null;
  const [dontShowAgain, setDontShowAgain] = useState(false);
  return (
    <Modal open={open} onClose={onCancel} title={`Buy ${label}?`}>
      <div className="owner-warning" role="alert">
        <span>
          The creator can withdraw all liquidity in the pool at once, which
          drops the price to near zero.
        </span>
      </div>
      <label className="tb-dont-show">
        <input
          type="checkbox"
          checked={dontShowAgain}
          onChange={(event) => setDontShowAgain(event.target.checked)}
        />
        Don&apos;t show this again
      </label>
      {!quote && (
        <p>
          {plan?.refusal?.message ?? "This amount can't be bought right now."}
        </p>
      )}
      <div className="modal-acts">
        <button type="button" className="btn rd" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary rd"
          disabled={!quote}
          onClick={() => onConfirm(dontShowAgain)}
        >
          I understand, buy
        </button>
      </div>
    </Modal>
  );
}

function SignInButton() {
  const { login, pending } = useLogin();
  return (
    <button
      type="button"
      className="btn primary"
      style={{ justifyContent: "center", height: 44 }}
      disabled={pending}
      onClick={() => void login()}
    >
      {pending ? "Connecting…" : "Sign in to trade"}
    </button>
  );
}

/**
 * Buying and selling a live token (docs/docs-index.md, step 9).
 *
 * A buy is typed as money: what it pays, in dollars or in SOL. A sale is
 * typed in the token: how many tokens to sell, or a share of the member's
 * own with one press (step 34; until 2026-12-02 a sale was typed as the
 * money it should bring). The box quotes it from the token's pool as the
 * member's own browser read it from the chain, and says why a trade can't
 * be sent before anything is built (app/lib/trade/plan.ts). A press sends
 * the trade as it stood on the screen at that moment, for at least the
 * member's slippage less than that quote (app/lib/trade/client.ts): built,
 * signed and sent in this browser, with no server of Bench's in its path.
 * The slippage is the member's to set beside the quote, 2.5% until they do
 * (app/lib/trade/slippage-setting.ts).
 */
export function TradeBox({ market }: { market: MarketLiveTokenPayload }) {
  const { token } = market;
  const { me } = useSession();
  const wallet = me?.wallet ?? null;
  const toast = useToast();
  const popup = useTransactionPopup();
  const { mutate } = useSWRConfig();
  const { ref, setup, state, failed, refresh } = useTrade(token, wallet);

  const solUsd = market.solUsd?.usd ?? null;
  const unit: AmountUnit = solUsd === null ? "sol" : "usd";
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const fieldUnit: FieldUnit = side === "sell" ? "token" : unit;
  // What was typed counts only in the unit it was typed in: 100 dollars
  // must never become 100 SOL because the rate went away, nor 100 tokens
  // because the member turned to Sell.
  const [typed, setTyped] = useState<{ text: string; unit: FieldUnit }>({
    text: "",
    unit: fieldUnit,
  });
  const text = typed.unit === fieldUnit ? typed.text : "";
  // Max was pressed, for the side shown: all the wallet can pay for a buy,
  // as many tokens as can be sold for a sale.
  const [all, setAll] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // The member's slippage as this browser keeps it; the default until the
  // page has read it, as on the server.
  const slippageBps = useSyncExternalStore(
    slippageSetting.subscribe,
    slippageSetting.read,
    () => DEFAULT_SLIPPAGE_BPS
  );
  // The choice of another slippage is open, with what is typed into it.
  const [choosingSlippage, setChoosingSlippage] = useState(false);
  const [slippageText, setSlippageText] = useState("");

  const label = `TT ${token.number}`;
  const ownToken = me !== null && me.tokenNumber === token.number;
  const plan = useMemo(() => {
    if (!setup || !state || failed) return null;
    return planTrade({
      form: {
        side,
        text,
        unit,
        sellAll: side === "sell" && all,
        buyAll: side === "buy" && all,
      },
      pool: state.pool,
      member: state.member,
      ownToken: ownToken || state.member?.ownsToken === true,
      solUsd,
      rents: setup.rents,
      words: tradeWords(solUsd),
      protection: setup.config.protection,
    });
  }, [all, failed, ownToken, setup, side, solUsd, state, text, unit]);
  // What a trade pays or brings: the dollars are worked out with a rate
  // that isn't the chain's, so the SOL that moves stands beside them, to
  // three decimals.
  const moved = (lamports: bigint) =>
    solUsd === null
      ? formatSol(lamports)
      : `${lamportsLabel(lamports, solUsd)} (${formatSol(lamports)})`;

  function type(next: string) {
    setAll(false);
    setTyped({ text: next, unit: fieldUnit });
  }

  function send(order: TradeOrder) {
    if (!setup || !ref || !wallet || !state) return;
    const bought = order.side === "buy";
    // The pop-up's Retry, after a trade that expired or wasn't taken, sends
    // that same signed trade again, never a new one beside it (N-05).
    const trade = sameTradeOnRetry<TradeDeps>(
      (deps) =>
        makeTrade(deps, {
          programId: setup.config.programId,
          number: token.number,
          token: ref,
          wallet: address(wallet),
          treasury: setup.treasury,
          rents: setup.rents,
          ownToken,
          order,
          words: tradeWords(solUsd),
        }),
      (deps, signed) =>
        resendTrade(
          deps,
          signed,
          deps.blockEngine ? { engine: deps.blockEngine } : null
        )
    );
    popup
      .run({
        label: `${bought ? "Buy" : "Sell"} ${label}`,
        async run(reached) {
          reached("preparing");
          // Loaded here, not with the page: Turnkey's client is large.
          const turnkey = await import("@/app/lib/turnkey/client");
          await trade({
            reader: setup.reader,
            network: setup.network,
            sign: turnkey.signWithTurnkey,
            onStage: (stage) =>
              reached(
                stage === "simulating"
                  ? "preparing"
                  : stage === "signing"
                    ? "signing"
                    : "confirming"
              ),
            // Where large trades go privately: never shown.
            protection: setup.config.protection,
            blockEngine: setup.blockEngine(),
          });
        },
        // In the words of DLMM Pro, which numbers its own errors.
        explain: (error) => tradeErrorMessageOn(error),
        mayRetry: tradeMayBeRetried,
      })
      .then(
        () => {
          toast(`${bought ? "Bought" : "Sold"} ${label}.`);
          setAll(false);
          setTyped({ text: "", unit: fieldUnit });
        },
        // The pop-up has said what went wrong.
        () => {}
      )
      .finally(() => {
        // Whatever became of it, the chain is read again.
        void refresh();
        void refreshHoldings();
        void mutate(["market", "token", token.number]);
      });
  }

  function submit() {
    if (!plan) return;
    if (plan.refusal?.code === "no_amount") {
      toast(
        side === "sell"
          ? "Enter the number of tokens to sell"
          : `Enter an amount in ${unit === "usd" ? "dollars" : "SOL"}`
      );
      return;
    }
    const order = orderOf(plan, slippageBps);
    if (!order) return;
    // The warning before a buy, unless this browser was told not to show it again.
    if (order.side === "buy" && !buyWarningHidden()) setConfirming(true);
    else send(order);
  }

  function confirmBuy(dontShowAgain: boolean) {
    setConfirming(false);
    if (dontShowAgain) hideBuyWarning();
    // The buy as it stands on the screen at this press.
    const order =
      plan && plan.side === "buy" ? orderOf(plan, slippageBps) : null;
    if (order) send(order);
  }

  /** Keeps a slippage chosen with one press, and closes the choice. */
  function chooseSlippage(bps: bigint) {
    slippageSetting.write(bps);
    setSlippageText("");
    setChoosingSlippage(false);
  }

  if (state === null || !ref)
    return (
      <div className="trade-box">
        <p className="note" style={{ margin: 0 }}>
          This token can&apos;t be traded on Bench right now.
        </p>
      </div>
    );

  const member = state?.member ?? null;
  const quote = plan?.quote ?? null;
  const refusal = plan?.refusal ?? null;
  // A refusal stops the button, and its words show; but for a buy the
  // wallet can't pay for, where the button is only off and Max says what
  // is possible (refusal.ts: saysRefusal). A sale the wallet can't pay for
  // says why (decided 2026-12-02).
  const shownRefusal = refusal && refusal.code !== "no_amount" ? refusal : null;
  const saidRefusal =
    shownRefusal &&
    saysRefusal(shownRefusal.code, side) &&
    !WARNED.includes(shownRefusal.code)
      ? shownRefusal
      : null;
  // What stands on the member's accounts the trade uses (the second
  // review's H-04): said whatever is typed, with Revoke where it helps.
  const warnings = tradeBoxWarnings(member);
  const mostToBuy =
    setup && state
      ? maxBuyLamports(member, setup.rents, {
          pool: state.pool,
          protection: setup.config.protection,
        })
      : null;
  // The SOL a trade moves: what a sale's quote brings; what a buy pays, or
  // what was typed for it until the chain has been read.
  const lamportsMoved =
    side === "sell"
      ? (quote?.amountOut ?? null)
      : plan
        ? plan.amountIn
        : text.trim() !== ""
          ? typedLamports(text, unit, solUsd)
          : null;
  // The member's tokens a share stands for, in base units, rounded down to
  // one decimal (amounts.ts: tokensToOneDecimal), which is what it then
  // sells; null where they hold none, or so few that the share is none.
  const shareOfHolding = (percent: number) => {
    const tokens = ((member?.holding ?? 0n) * BigInt(percent)) / 100n;
    return tokens > 0n ? tokensToOneDecimal(tokens) : null;
  };
  // With Max the field shows the amount it stands for, as it stands now:
  // a sale's tokens, to one decimal while it sells every one of them, the
  // decimals not shown too (plan.ts: sellAll); a buy's money.
  const fieldValue = !all
    ? text
    : side === "sell"
      ? plan && plan.amountIn !== null
        ? tokensAsTyped(tokensToOneDecimal(plan.amountIn))
        : text
      : lamportsMoved !== null
        ? lamportsAsTyped(lamportsMoved, unit, solUsd)
        : text;
  const tokensMoved =
    quote === null ? null : side === "buy" ? quote.amountOut : quote.amountIn;
  // The amount the button names: for a buy in dollars the field's own
  // figure, so they never differ from it by a cent (Max rounds the field
  // down), then the SOL; for a sale what its quote brings.
  const typedDollars =
    side === "buy" && unit === "usd" ? Number(fieldValue) : Number.NaN;
  const buttonAmount =
    quote === null || lamportsMoved === null || lamportsMoved <= 0n
      ? null
      : Number.isFinite(typedDollars) && typedDollars > 0
        ? `$${typedDollars.toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })} (${formatSol(lamportsMoved)})`
        : moved(lamportsMoved);

  return (
    <div className="trade-box">
      <div className="seg" role="group" aria-label="Side">
        <button
          type="button"
          aria-pressed={side === "buy"}
          onClick={() => {
            setSide("buy");
            setAll(false);
          }}
        >
          Buy
        </button>
        <button
          type="button"
          aria-pressed={side === "sell"}
          onClick={() => {
            setSide("sell");
            setAll(false);
          }}
        >
          Sell
        </button>
      </div>
      <label className="in">
        {fieldUnit === "usd" && <span className="note">$</span>}
        <input
          type="text"
          inputMode="decimal"
          aria-label={
            fieldUnit === "token"
              ? `Tokens to sell, in ${label}`
              : fieldUnit === "usd"
                ? "Amount to pay, in dollars"
                : "Amount to pay, in SOL"
          }
          placeholder="0"
          value={fieldValue}
          onChange={(event) => {
            // Figures only (decided 2026-11-14): a letter isn't taken. A
            // comma is, so that its refusal can say why (amounts.ts).
            if (/^[0-9.,]*$/.test(event.target.value)) type(event.target.value);
          }}
        />
        {/* In dollars, the SOL they come to; in SOL or in the token, the unit. */}
        <span className="note num">
          {fieldUnit === "token"
            ? label
            : fieldUnit === "sol"
              ? "SOL"
              : lamportsMoved !== null && lamportsMoved > 0n
                ? `~${formatSol(lamportsMoved)}`
                : ""}
        </span>
      </label>
      {/* What the amount comes to, right under it: the tokens a buy buys,
          the money a sale brings; nothing while there is no amount, so the
          amounts follow the field closely. */}
      {(!plan || tokensMoved !== null) && (
        <div className="note num tb-est" aria-live="polite">
          {!plan
            ? failed
              ? "The network can't be read right now. Trying again."
              : "Loading…"
            : side === "sell" && quote !== null
              ? `≈ ${moved(quote.amountOut)}`
              : `≈ ${formatTokensFine(tokensMoved ?? 0n)} ${label}`}
        </div>
      )}
      <div className="chips">
        {side === "sell"
          ? // A share of the member's tokens, typed into the field for them.
            SELL_SHARES.map((share) => {
              const tokens = shareOfHolding(share);
              return (
                <button
                  key={share}
                  type="button"
                  className="chip"
                  disabled={tokens === null}
                  aria-pressed={
                    !all && tokens !== null && plan?.amountIn === tokens
                  }
                  onClick={() => {
                    if (tokens !== null) type(tokensAsTyped(tokens));
                  }}
                >
                  {share}%
                </button>
              );
            })
          : AMOUNT_CHIPS[unit].map((chip) => (
              <button
                key={chip}
                type="button"
                className="chip"
                onClick={() => type(String(chip))}
              >
                {unit === "usd" ? `$${chip}` : `${chip} SOL`}
              </button>
            ))}
        {/* A buy's Max only where the wallet can pay for one; a sale's
            beside the shares, off like them where nothing is held. */}
        {(side === "sell" || mostToBuy !== null) && (
          <button
            type="button"
            className="chip"
            aria-pressed={all}
            disabled={side === "sell" && shareOfHolding(100) === null}
            onClick={() => setAll(true)}
          >
            Max
          </button>
        )}
      </div>
      {quote !== null && tokensMoved !== null && (
        // What the trade comes to, once there is an amount (decided 2026-11-14).
        <>
          <dl className="tb-sum">
            <div>
              <dt>You receive</dt>
              <dd className="num">
                {side === "buy"
                  ? `≈ ${formatTokensFine(quote.amountOut)} ${label}`
                  : `≈ ${moved(quote.amountOut)}`}
              </dd>
            </div>
            <div>
              <dt>Share of supply</dt>
              <dd className="num">
                {supplyShareLabel(tokensMoved.toString())}
              </dd>
            </div>
            <div>
              <dt>Fee</dt>
              <dd className="num">{formatFee(quote.feeNumerator)}</dd>
            </div>
            {/* The member's own (decided 2026-11-19): a press opens the choice, in a pop-up since 2026-11-30 (UI round 10). */}
            <div>
              <dt>Slippage</dt>
              <dd className="num">
                <button
                  type="button"
                  className="linkish"
                  aria-haspopup="dialog"
                  onClick={() => {
                    setSlippageText("");
                    setChoosingSlippage(true);
                  }}
                >
                  {slippageLabel(slippageBps)}
                </button>
              </dd>
            </div>
          </dl>
          {slippageBps > SLIPPAGE_WARNING_ABOVE_BPS && (
            <div className="note" role="status">
              With {slippageLabel(slippageBps)} slippage, a bot can take up to{" "}
              {slippageLabel(slippageBps)} of this trade.
            </div>
          )}
        </>
      )}
      {market.solUsd?.stale && (
        <div className="note" role="status">
          The live dollar rate is unavailable. Dollar amounts use the last known
          rate and may be off: the SOL beside them is what the trade moves.
        </div>
      )}
      <AccountWarning
        warnings={warnings}
        wallet={wallet}
        onDone={() => {
          // Whatever became of it, the chain is read again.
          void refresh();
          void refreshHoldings();
        }}
      />
      {saidRefusal && (
        <div
          className="note"
          role="status"
          style={
            STANDING.includes(saidRefusal.code)
              ? undefined
              : { color: "var(--down)" }
          }
        >
          {saidRefusal.message}
        </div>
      )}
      {wallet ? (
        <button
          type="button"
          className={`btn primary ${side === "sell" ? "sell" : ""}`}
          style={{ justifyContent: "center", height: 44 }}
          disabled={popup.busy || !plan || shownRefusal !== null}
          onClick={submit}
        >
          {side === "sell" ? "Sell " : "Buy "}
          {label}
          {/* With an amount, what it comes to (decided 2026-11-14). */}
          {buttonAmount ? ` | ${buttonAmount}` : ""}
        </button>
      ) : (
        <SignInButton />
      )}
      {member !== null && member.holding > 0n && (
        // tb-hold: the token page's chart is taller by this line (bench.css).
        <div className="note num tb-hold">
          You hold {formatTokens(member.holding)} tokens.
        </div>
      )}
      <BuyConfirmation
        open={confirming}
        label={label}
        plan={plan && plan.side === "buy" ? plan : null}
        slippageBps={slippageBps}
        onCancel={() => setConfirming(false)}
        onConfirm={confirmBuy}
      />
      {/* The slippage, chosen in a pop-up (since 2026-11-30, UI round 10). */}
      <Modal
        open={choosingSlippage}
        onClose={() => setChoosingSlippage(false)}
        title="Slippage"
      >
        <div className="chips" role="group" aria-label="Slippage">
          {SLIPPAGE_PRESETS_BPS.map((bps) => (
            <button
              key={bps.toString()}
              type="button"
              className="chip"
              aria-pressed={bps === slippageBps}
              onClick={() => chooseSlippage(bps)}
            >
              {slippageLabel(bps)}
            </button>
          ))}
          <label
            className="chip"
            style={{ display: "inline-flex", alignItems: "center" }}
          >
            <input
              type="text"
              inputMode="decimal"
              aria-label="Slippage, in percent, from 0.1 to 25"
              placeholder="Other"
              value={slippageText}
              onChange={(event) => {
                // Figures and a point only, as in the amount field.
                const next = event.target.value;
                if (!/^[0-9.]*$/.test(next)) return;
                setSlippageText(next);
                const bps = slippageFromPercent(next);
                if (bps !== null) slippageSetting.write(bps);
              }}
              style={{
                width: "3.5em",
                border: 0,
                padding: 0,
                background: "none",
                font: "inherit",
                color: "inherit",
                outline: "none",
              }}
            />
            %
          </label>
        </div>
        {slippageText.trim() !== "" &&
          slippageFromPercent(slippageText) === null && (
            <p className="note" role="status" style={{ color: "var(--down)" }}>
              Slippage is from 0.1% to 25%.
            </p>
          )}
        <div className="modal-acts">
          <button
            type="button"
            className="btn primary rd"
            onClick={() => setChoosingSlippage(false)}
          >
            Done
          </button>
        </div>
      </Modal>
    </div>
  );
}
