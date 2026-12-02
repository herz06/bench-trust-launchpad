"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useSWRConfig } from "swr";
import { refreshHoldings } from "@/app/lib/hooks/use-portfolio";
import {
  useOwnLevel,
  useOwnPosition,
  useSaleParticipants,
} from "@/app/lib/hooks/use-sale";
import type { KnownPerson } from "@/app/lib/identity/types";
import { supplyShareLabel } from "@/app/lib/market/token-page";
import type {
  MarketParticipantsPayload,
  MarketSaleTokenPayload,
} from "@/app/lib/market/types";
import { agoLabel, formatSol, lamportsLabel, money } from "@/app/lib/money";
import { handleOf, tokenLabel, type People } from "@/app/lib/people/join";
import { useSession } from "@/app/lib/session/session";
import { useLogin } from "@/app/lib/session/use-login";
import { lamportsAsTyped, type AmountUnit } from "@/app/lib/trade/amounts";
import {
  depositWarningHidden,
  hideDepositWarning,
} from "@/app/lib/trade/buy-warning";
import {
  depositIntoTrustedSale,
  withdrawFromTrustedSale,
} from "@/app/lib/trusted-sale/client";
import {
  DEPOSIT_DISCLOSURE,
  depositBoxOf,
  depositMost,
  depositPlan,
  depositWords,
  figuresTooOld,
  levelPhrase,
  mayTakeBack,
  notOpenedOf,
  orderPlan,
  orderSentence,
  saleViewerOf,
  shareLabel,
  tokenAccountNote,
  tokenAccountRentDue,
  typedLevelLabel,
  type DepositBox as DepositBoxState,
  type LevelForm,
  type OrderAction,
} from "@/app/lib/trusted-sale/decisions";
import {
  runSaleAction,
  saleErrorMessage,
  saleMayBeRetried,
  type SaleAction,
} from "@/app/lib/trusted-sale/errors";
import type { OwnLevelState } from "@/app/lib/trusted-sale/own-level";
import { NO_LIMIT } from "@/app/lib/trusted-sale/seal";
import {
  AnonAvatar,
  Avatar,
  CopyAddress,
  Modal,
  useToast,
  XLink,
} from "./bench-ui";
import { TokenAvatar } from "./token-avatar";
import { BackLink, type From } from "./token-back-link";
import { AMOUNT_CHIPS } from "./trade-box";
import { useTransactionPopup } from "./transaction-popup-provider";

/** An amount as a route writes it, a whole number in full; 0 for anything else. */
const units = (text: string): bigint =>
  /^[0-9]+$/.test(text) ? BigInt(text) : 0n;

/** A member's own side of a sale, as the page holds it (app/lib/hooks/use-sale.ts). */
type Own = ReturnType<typeof useOwnPosition>;

/** The time, in Unix seconds, kept up to date while the page is open: what "how old" counts from. */
function useNowSeconds(): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const timer = window.setInterval(tick, 5_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/**
 * The pop-up before a deposit, with the wording the spec gives for
 * depositors (docs/creator-withdrawal-model.md, Presale and launch 6), in
 * grey since 2026-12-02 where a red box stood. Nothing is asked of Bench
 * until "I understand, deposit". "Don't show this again", ticked, skips it
 * from then on in this browser (app/lib/trade/buy-warning.ts), until
 * sign-out, as before a buy; the form says the rest above its button.
 */
function DepositConfirmation({
  label,
  sentence,
  opening,
  onCancel,
  onConfirm,
}: {
  label: string;
  /** What this deposit does, its SOL and its order's level, as the member reads it; null while none is asked for. */
  sentence: string | null;
  /** That the deposit opens the member's token account, and what that takes; null where it is open already. */
  opening: string | null;
  onCancel: () => void;
  /** `dontShowAgain`: the box above the buttons was ticked. */
  onConfirm: (dontShowAgain: boolean) => void;
}) {
  const [dontShowAgain, setDontShowAgain] = useState(false);
  return (
    <Modal
      open={sentence !== null}
      onClose={onCancel}
      title={`Deposit into ${label}'s Trusted Sale?`}
    >
      <p>{sentence ?? ""}</p>
      {opening && <p className="note">{opening}</p>}
      <p className="note">{DEPOSIT_DISCLOSURE}</p>
      <label className="tb-dont-show">
        <input
          type="checkbox"
          checked={dontShowAgain}
          onChange={(event) => setDontShowAgain(event.target.checked)}
        />
        Don&apos;t show this again
      </label>
      <div className="modal-acts">
        <button type="button" className="btn rd" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary rd"
          onClick={() => onConfirm(dontShowAgain)}
        >
          I understand, deposit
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
      {pending ? "Connecting…" : "Sign in with X"}
    </button>
  );
}

/** A box's link in the look of its button. */
function BoxLink({ href, children }: { href: string; children: string }) {
  return (
    <Link
      className="btn primary"
      href={href}
      style={{ justifyContent: "center", height: 44, textDecoration: "none" }}
    >
      {children}
    </Link>
  );
}

/** A box with one sentence and, where there is one, the way on. */
function BoxNote({
  text,
  children,
}: {
  text: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="trade-box">
      <p className="note" style={{ margin: 0 }}>
        {text}
      </p>
      {children}
    </div>
  );
}

/**
 * Depositing into a trusted sale and taking the deposit back
 * (docs/connections-and-approvals.md, section 1; docs/docs-index.md, step 9,
 * part 5).
 *
 * What the box shows is decided in app/lib/trusted-sale/decisions.ts
 * (`depositBoxOf`), in an order that never contradicts the sale: a launch
 * that has happened and a closed sale first, for everyone; then who is
 * looking; and for a connection, whether their wallet, their own side of the
 * sale and the token's number on the chain have been read, and whether the
 * sale's figures are fresh enough to act on.
 *
 * - A deposit is typed as an amount of money, at least 0.001 SOL, from the
 *   member's own wallet as their own browser read it from the chain. The
 *   spec's wording stands before every deposit, and what its pop-up names
 *   is what is sent: the browser holds what Bench prepares to it before the
 *   wallet signs (app/lib/trusted-sale/client.ts).
 * - Where the member's token account of the token isn't open yet, the
 *   deposit opens it, paid by their wallet (the second review's H-11): the
 *   box says so, with what that takes, and counts it in the balance check
 *   and in Max.
 * - A deposit is an order with a trust level (step 15): the biggest the
 *   sale may grow while the member still buys. A new order starts at No
 *   limit; a level is typed in the amount's own unit, and fixed in SOL at
 *   the deposit. An order that holds SOL keeps its level when SOL is added
 *   (the same level, the same seal), and shows it as its member typed it;
 *   "Change level" gives it a new one, with SOL or alone (a deposit of 0
 *   SOL). Nobody else's level is ever shown.
 * - A take-back returns the whole deposit: the program knows no part of one.
 *
 * Bench prepares and relays all three, and pays their fees.
 */
function DepositBox({
  market,
  box,
  owner,
  label,
  own,
  level: ownLevel,
  onMoved,
}: {
  market: MarketSaleTokenPayload;
  box: DepositBoxState;
  /** Who is behind the token, where the viewer may see them. */
  owner: KnownPerson | null;
  label: string;
  own: Own;
  /** Where the member's own trust level stands (app/lib/hooks/use-sale.ts). */
  level: OwnLevelState;
  /** Something of the sale may have changed: read it again. */
  onMoved: () => void;
}) {
  const { sale } = market;
  const { me } = useSession();
  const toast = useToast();
  const popup = useTransactionPopup();
  const solUsd = market.solUsd?.usd ?? null;
  const unit: AmountUnit = solUsd === null ? "sol" : "usd";
  const [side, setSide] = useState<SaleAction>("deposit");
  // What was typed counts only in the unit it was typed in: 100 dollars
  // must never become 100 SOL because the rate went away.
  const [typed, setTyped] = useState<{ text: string; unit: AmountUnit }>({
    text: "",
    unit,
  });
  const text = typed.unit === unit ? typed.text : "";
  const [all, setAll] = useState(false);
  /**
   * The level part: null while an order that holds SOL keeps its level
   * (a new order's starts at No limit). A level typed counts only in the
   * unit it was typed in, as the amount.
   */
  const [levelEdit, setLevelEdit] = useState<LevelForm | null>(null);
  const levelForm: LevelForm | null =
    levelEdit?.kind === "typed" && levelEdit.unit !== unit
      ? { kind: "typed", text: "", unit }
      : levelEdit;
  /** The deposit its pop-up asks about. */
  const [asking, setAsking] = useState<OrderAction | null>(null);

  // The dollars are worked out with a rate that isn't the chain's, so the
  // SOL that moves stands beside them, to three decimals (decided
  // 2026-11-14).
  const moved = (lamports: bigint) =>
    solUsd === null
      ? formatSol(lamports)
      : `${lamportsLabel(lamports, solUsd)} (${formatSol(lamports)})`;

  switch (box.kind) {
    case "launched":
      return (
        <BoxNote text="The token has launched. The depositors' tokens, and the SOL their orders didn't use, are being paid out to their wallets, and this page turns into the token's own page within a minute." />
      );
    case "closed":
      return (
        <BoxNote text="The owner has closed this sale, and the token is launching. Nothing can be deposited or withdrawn now.">
          {box.deposit !== null && box.deposit > 0n && (
            <p className="note" style={{ margin: 0 }}>
              Your order of {moved(box.deposit)}
              {ownLevel.kind === "known"
                ? `, with ${levelPhrase(ownLevel.level)},`
                : ""}{" "}
              buys at the launch. Its tokens, and the SOL it doesn&apos;t use,
              arrive in your wallet shortly after it.
            </p>
          )}
        </BoxNote>
      );
    case "visitor":
      return (
        <BoxNote text="Only the owner's connections can deposit into a Trusted Sale.">
          <SignInButton />
        </BoxNote>
      );
    case "loading":
      return <BoxNote text="Loading…" />;
    case "owner":
      return (
        <BoxNote text="This is your own Trusted Sale. Closing it launches your token: that is done on your profile, once Bench has opened launches, and it needs your passkey set up for pulls in Settings.">
          <BoxLink href="/profile">Go to Profile</BoxLink>
        </BoxNote>
      );
    case "stranger":
      return (
        <BoxNote
          text={
            box.ownerKnown && owner
              ? `Only @${handleOf(owner)}'s connections can deposit, and you aren't connected with them.`
              : "Only the owner's connections can deposit. Who that is isn't public."
          }
        >
          {box.ownerKnown &&
            owner &&
            (me?.network ? (
              <BoxLink href={`/?invite=${encodeURIComponent(owner.xHandle)}`}>
                Invite them
              </BoxLink>
            ) : (
              <p className="note" style={{ margin: 0 }}>
                You can invite people once someone in the network has invited
                you.
              </p>
            ))}
        </BoxNote>
      );
    case "no_wallet":
      return (
        <BoxNote text="Your wallet is still being created. Try again in a moment." />
      );
    case "reading":
      return (
        <BoxNote
          text={
            own.failed
              ? "Your wallet can't be read right now. Trying again."
              : "Loading…"
          }
        />
      );
    case "unconfirmed":
      return (
        <BoxNote
          text={`The network doesn't keep this sale's token under the number TT ${sale.number}, so this page offers no deposit.`}
        />
      );
    case "form":
    case "stale":
      break;
  }

  // A connection of the owner's, with everything read.
  const { position, walletMinimum, tokenAccountRent } = own;
  if (!position || walletMinimum === null || tokenAccountRent === null)
    return <BoxNote text="Loading…" />;
  const deposit = position.deposit;
  const depositsPaused = box.kind === "stale";
  // What a deposit takes to open the member's token account, where it
  // isn't open yet (H-11), and all that can go beside it (Max).
  const opensFor = tokenAccountRentDue(position.tokenAccount, tokenAccountRent);
  const opening = tokenAccountNote(opensFor, solUsd);
  const most = depositMost(position.walletLamports, opensFor);

  const words = depositWords(solUsd);
  const amountPlan = depositPlan({
    phase: sale.phase,
    form: { text, unit, all },
    solUsd,
    walletLamports: position.walletLamports,
    walletMinimum,
    tokenAccountRent: opensFor,
    words,
  });
  const hasOrder = deposit > 0n;
  // The level part as it shows: a new order's starts at No limit; an
  // order that holds SOL shows its own level until "Change level".
  const shownLevelForm: LevelForm | null = hasOrder
    ? levelForm
    : (levelForm ?? { kind: "none" });
  const plan = orderPlan({
    amount: amountPlan,
    deposit,
    seal: position.seal,
    own: ownLevel,
    form: levelForm,
    solUsd,
    words,
    opening: {
      rent: opensFor,
      walletLamports: position.walletLamports,
      walletMinimum,
    },
  });
  const refusal = plan.refusal;
  // What is still to be typed is said on the press; where the order's own
  // level stands, the level part says.
  const saidElsewhere = new Set([
    "no_amount",
    "no_level",
    "level_reading",
    "level_unreadable",
    "level_missing",
  ]);
  const shownRefusal =
    refusal && !saidElsewhere.has(refusal.code) ? refusal : null;
  const blocked =
    refusal !== null &&
    refusal.code !== "no_amount" &&
    refusal.code !== "no_level";
  // With Max the field shows all that can go, as the wallet stands now: the
  // whole of it, less what opening the token account takes.
  const fieldValue = all ? lamportsAsTyped(most, unit, solUsd) : text;
  // What the deposit button names, as the buy button does (decided
  // 2026-11-18): in dollars the field's own figure, so the two never differ
  // by a cent, then the SOL.
  const typedDollars = unit === "usd" ? Number(fieldValue) : Number.NaN;
  const buttonAmount =
    amountPlan.lamports === null || amountPlan.lamports <= 0n
      ? null
      : Number.isFinite(typedDollars) && typedDollars > 0
        ? `$${typedDollars.toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })} (${formatSol(amountPlan.lamports)})`
        : moved(amountPlan.lamports);
  // The order's own level, while the level part isn't being edited.
  const ownLevelText =
    ownLevel.kind === "known"
      ? `Your order has ${levelPhrase(ownLevel.level)}.`
      : ownLevel.kind === "reading"
        ? "Reading your trust level…"
        : ownLevel.kind === "failed"
          ? "Your trust level can't be read right now. Trying again."
          : ownLevel.kind === "missing"
            ? "Bench can't find your trust level. Set it again with Change level."
            : "";

  function type(next: string) {
    setAll(false);
    setTyped({ text: next, unit });
  }

  /** "Change level": the level part opens with the order's own level as it was typed, where it was typed in this unit. */
  function changeLevel() {
    if (ownLevel.kind === "known" && ownLevel.level.level === NO_LIMIT)
      setLevelEdit({ kind: "none" });
    else if (ownLevel.kind === "known" && ownLevel.level.typed?.unit === unit)
      setLevelEdit({ kind: "typed", text: ownLevel.level.typed.text, unit });
    else setLevelEdit({ kind: "typed", text: "", unit });
  }

  /** A deposit, a level change (a deposit of 0 SOL) or a take-back, in the pop-up. */
  function act(action: OrderAction | "withdraw") {
    const what = action === "withdraw" ? "withdraw" : action.kind;
    const lamports =
      action !== "withdraw" && action.kind === "deposit" ? action.lamports : 0n;
    const order = action === "withdraw" ? null : action.order;
    // A level change fails, and is told, as a deposit does.
    const errorsAs: SaleAction = what === "withdraw" ? "withdraw" : "deposit";
    popup
      .run({
        label:
          what === "withdraw"
            ? `Withdraw from ${label}'s Trusted Sale`
            : what === "level"
              ? `Change your trust level in ${label}'s Trusted Sale`
              : `Deposit into ${label}'s Trusted Sale`,
        run: (reached) =>
          runSaleAction(
            errorsAs,
            (onStage) =>
              order
                ? depositIntoTrustedSale(sale.mint, lamports, {
                    ...order,
                    onStage,
                    wallet: me?.wallet ?? undefined,
                  })
                : withdrawFromTrustedSale(sale.mint, {
                    onStage,
                    wallet: me?.wallet ?? undefined,
                  }),
            reached
          ),
        explain: (error) => saleErrorMessage(errorsAs, error),
        mayRetry: (error) => saleMayBeRetried(errorsAs, error),
      })
      .then(
        () => {
          toast(
            what === "withdraw"
              ? "Your deposit is back in your wallet."
              : what === "level"
                ? "Your trust level is changed."
                : `Deposited into ${label}'s Trusted Sale.`
          );
          setAll(false);
          setTyped({ text: "", unit });
          setLevelEdit(null);
        },
        // The pop-up has said what went wrong.
        () => {}
      )
      // Whatever became of it, the chain is read again.
      .finally(onMoved);
  }

  function submit() {
    if (depositsPaused) return;
    if (refusal?.code === "no_amount") {
      toast(`Enter an amount in ${unit === "usd" ? "dollars" : "SOL"}`);
      return;
    }
    if (refusal?.code === "no_level") {
      toast("Enter a trust level, or choose No limit");
      return;
    }
    const action = plan.action;
    if (!action) return;
    // A level change moves no SOL, and its button names all it does.
    if (action.kind === "level") {
      act(action);
      return;
    }
    // The deposit as it stands on the screen at this press: straight on
    // where this browser was told not to show the pop-up again.
    if (depositWarningHidden()) act(action);
    else setAsking(action);
  }

  function confirmDeposit(dontShowAgain: boolean) {
    const action = asking;
    setAsking(null);
    if (dontShowAgain) hideDepositWarning();
    if (action) act(action);
  }

  return (
    <div className="trade-box">
      <div className="seg" role="group" aria-label="Deposit or withdraw">
        <button
          type="button"
          aria-pressed={side === "deposit"}
          onClick={() => setSide("deposit")}
        >
          Deposit
        </button>
        <button
          type="button"
          aria-pressed={side === "withdraw"}
          onClick={() => setSide("withdraw")}
        >
          Withdraw
        </button>
      </div>
      {box.kind === "form" && box.lapsed && (
        <div className="note" role="status">
          This sale was closed and didn&apos;t launch within 7 days, so it is
          open again.
        </div>
      )}
      {side === "deposit" ? (
        depositsPaused ? (
          <p className="note" style={{ margin: 0 }} role="status">
            The sale&apos;s figures can&apos;t be read right now, so deposits
            wait until they can. Withdrawing a deposit still works.
          </p>
        ) : (
          <>
            <label className="in">
              {unit === "usd" && <span className="note">$</span>}
              <input
                type="text"
                inputMode="decimal"
                aria-label={
                  unit === "usd"
                    ? "Amount to deposit, in dollars"
                    : "Amount to deposit, in SOL"
                }
                placeholder="0"
                value={fieldValue}
                onChange={(event) => {
                  // Figures only, as in the trade box.
                  if (/^[0-9.,]*$/.test(event.target.value))
                    type(event.target.value);
                }}
              />
              {/* In dollars, the SOL they come to; in SOL, the unit. */}
              <span className="note num">
                {unit === "sol"
                  ? "SOL"
                  : amountPlan.lamports !== null && amountPlan.lamports > 0n
                    ? `~${formatSol(amountPlan.lamports)}`
                    : ""}
              </span>
            </label>
            <div className="chips">
              {AMOUNT_CHIPS[unit].map((chip) => (
                <button
                  key={chip}
                  type="button"
                  className="chip"
                  onClick={() => type(String(chip))}
                >
                  {unit === "usd" ? `$${chip}` : `${chip} SOL`}
                </button>
              ))}
              {most > 0n && (
                <button
                  type="button"
                  className="chip"
                  aria-pressed={all}
                  onClick={() => setAll(true)}
                >
                  Max
                </button>
              )}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <span className="note">Trust level</span>
                {hasOrder && (
                  <button
                    type="button"
                    className="chip"
                    onClick={levelForm ? () => setLevelEdit(null) : changeLevel}
                  >
                    {levelForm ? "Keep my level" : "Change level"}
                  </button>
                )}
              </div>
              {shownLevelForm === null ? (
                <p
                  className="note num"
                  style={{ margin: 0 }}
                  aria-live="polite"
                >
                  {ownLevelText}
                </p>
              ) : (
                <>
                  <div className="seg" role="group" aria-label="Trust level">
                    <button
                      type="button"
                      aria-pressed={shownLevelForm.kind === "none"}
                      onClick={() => setLevelEdit({ kind: "none" })}
                    >
                      No limit
                    </button>
                    <button
                      type="button"
                      aria-pressed={shownLevelForm.kind === "typed"}
                      onClick={() => {
                        if (shownLevelForm.kind !== "typed")
                          setLevelEdit({ kind: "typed", text: "", unit });
                      }}
                    >
                      Set a level
                    </button>
                  </div>
                  {shownLevelForm.kind === "typed" && (
                    <label className="in">
                      {unit === "usd" && <span className="note">$</span>}
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label={
                          unit === "usd"
                            ? "Trust level, in dollars"
                            : "Trust level, in SOL"
                        }
                        placeholder="0"
                        value={shownLevelForm.text}
                        onChange={(event) => {
                          // Figures only, as in the amount's field.
                          if (/^[0-9.,]*$/.test(event.target.value))
                            setLevelEdit({
                              kind: "typed",
                              text: event.target.value,
                              unit,
                            });
                        }}
                      />
                      {/* In SOL, the unit. In dollars nothing: setting a level doesn't show the SOL it is fixed at (UI round 10). */}
                      {unit === "sol" && <span className="note num">SOL</span>}
                    </label>
                  )}
                  <p className="note" style={{ margin: 0 }}>
                    {shownLevelForm.kind === "none"
                      ? "Your order buys in full, whatever the sale's total."
                      : "The biggest the Trusted Sale may grow while you still buy."}
                  </p>
                </>
              )}
            </div>
            <div className="note num" aria-live="polite">
              {plan.action
                ? orderSentence(plan.action, moved, opening !== null)
                : ""}
            </div>
            {plan.note && (
              <div className="note" role="status">
                {plan.note}
              </div>
            )}
            {opening && (
              <div className="note" role="status">
                {opening}
              </div>
            )}
            {market.solUsd?.stale && (
              <div className="note" role="status">
                The live dollar rate is unavailable. Dollar amounts use the last
                known rate and may be off: the SOL beside them is what the
                deposit moves. A trust level typed in dollars is fixed in SOL at
                that rate.
              </div>
            )}
            {shownRefusal && (
              <div
                className="note"
                role="status"
                style={{ color: "var(--down)" }}
              >
                {shownRefusal.message}
              </div>
            )}
            <button
              type="button"
              className="btn primary"
              style={{ justifyContent: "center", height: 44 }}
              disabled={popup.busy || blocked}
              onClick={submit}
            >
              {plan.action?.kind === "level"
                ? `Change level | ${typedLevelLabel(plan.action.order)}`
                : `Deposit${buttonAmount ? ` | ${buttonAmount}` : ""}`}
            </button>
          </>
        )
      ) : (
        <>
          <p className="note" style={{ margin: 0 }} aria-live="polite">
            {deposit > 0n
              ? `You have ${moved(deposit)} in this sale. Withdrawing returns all of it to your wallet, and you can deposit again afterwards.`
              : "You have no deposit in this sale."}
          </p>
          <button
            type="button"
            className="btn primary sell"
            style={{ justifyContent: "center", height: 44 }}
            disabled={
              popup.busy || !mayTakeBack({ phase: sale.phase, deposit })
            }
            onClick={() => act("withdraw")}
          >
            {/* What is deposited, as the buy button names its amount (decided 2026-11-18). */}
            {deposit > 0n ? `Withdraw | ${moved(deposit)}` : "Withdraw"}
          </button>
        </>
      )}
      <DepositConfirmation
        label={label}
        sentence={
          asking ? orderSentence(asking, moved, opening !== null) : null
        }
        opening={opening}
        onCancel={() => setAsking(null)}
        onConfirm={confirmDeposit}
      />
    </div>
  );
}

/**
 * Who has deposited, the largest deposit first, as the chain has it
 * (GET /api/market/tokens/<number>/participants): each a token number, with
 * the person behind it where the viewer may see them, or a bare wallet.
 */
function Participants({
  list,
  failed,
  committed,
  people,
  nowSeconds,
}: {
  list: MarketParticipantsPayload | null;
  /** The list couldn't be asked for: what is shown is the last answer, if any. */
  failed: boolean;
  /** What the sale holds in all, in lamports: what a share is a share of. */
  committed: bigint;
  people: People;
  nowSeconds: number | null;
}) {
  const { me } = useSession();
  const behind =
    list !== null &&
    nowSeconds !== null &&
    (failed || list.stale === true) &&
    nowSeconds - list.readAt >= 10;
  return (
    <div className="ts-parts">
      <h2>Participants</h2>
      <div className="tablewrap">
        <table className="trades ts-part">
          <thead>
            <tr>
              <th>Participant</th>
              <th>Committed</th>
              <th>Share</th>
            </tr>
          </thead>
          <tbody>
            {list?.participants.map((participant) => {
              const { party } = participant;
              const person = "tt" in party ? people.get(party.tt) : undefined;
              const mine =
                me !== null &&
                ("tt" in party
                  ? party.tt === me.tokenNumber
                  : party.wallet === me.wallet);
              return (
                <tr key={"tt" in party ? `tt-${party.tt}` : party.wallet}>
                  <td>
                    <div className="tok">
                      {person ? (
                        <Avatar
                          handle={`@${handleOf(person)}`}
                          url={person.avatarUrl}
                          size="sm"
                        />
                      ) : (
                        <AnonAvatar size="sm" />
                      )}
                      <div>
                        <b>
                          {"tt" in party ? (
                            tokenLabel(party.tt, person)
                          ) : (
                            <CopyAddress
                              address={party.wallet}
                              label="Wallet"
                            />
                          )}
                          {(mine || person?.relation === "connection") && (
                            <>
                              {" "}
                              <span
                                className="pill live plain"
                                style={{ fontSize: 10.5 }}
                              >
                                {mine ? "You" : "Connection"}
                              </span>
                            </>
                          )}
                        </b>
                      </div>
                    </div>
                  </td>
                  <td className="num">{money(participant.amount)}</td>
                  <td className="num">
                    {shareLabel(units(participant.amount.lamports), committed)}
                  </td>
                </tr>
              );
            })}
            {(list === null || list.participants.length === 0) && (
              <tr>
                <td
                  colSpan={3}
                  style={{
                    textAlign: "center",
                    color: "var(--muted)",
                    padding: 28,
                  }}
                >
                  {list
                    ? "Nobody has deposited yet."
                    : failed
                      ? "The participants can't be read right now. Trying again."
                      : "Loading…"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {behind && nowSeconds !== null && (
        <span className="note" role="status">
          Read {agoLabel(list.readAt, nowSeconds)}: the newest can&apos;t be
          read right now.
        </span>
      )}
      {list !== null && list.total > list.participants.length && (
        <span className="note">
          The {list.participants.length} largest of{" "}
          {list.total.toLocaleString("en-US")} deposits.
        </span>
      )}
    </div>
  );
}

/**
 * A token's page while its trusted sale runs (docs/docs-index.md, step 9,
 * part 5): what is committed, by how many, what the launch would open at
 * with it and how much of the supply the sale would hold (the two figures
 * the spec demands: creator-withdrawal-model.md, Template, Transparency),
 * who has deposited, and the box to deposit and take back.
 *
 * Since step 15 the two figures are the most they can be: each order buys
 * until it is full or the sale reaches its trust level, which nobody but
 * its member sees, so they assume every order fills. The participants list
 * stays as it is: who is in, and with how much.
 *
 * The sale's figures are the chain's, the same for everyone; where they are
 * older than they should be, the page says how old. A member's own deposit
 * and level are read by their own browser (app/lib/hooks/use-sale.ts).
 */
export function SalePage({
  market,
  owner,
  people,
  mineLoaded,
  failing,
  from,
}: {
  market: MarketSaleTokenPayload;
  /** Who is behind the token, where the viewer may see them. */
  owner: KnownPerson | null;
  people: People;
  /** Whether the signed-in viewer's own list of people has come. */
  mineLoaded: boolean;
  /** The last request for the token failed: what is shown is the answer before it. */
  failing: boolean;
  from: From;
}) {
  const { sale } = market;
  const { me } = useSession();
  const { mutate } = useSWRConfig();
  const own = useOwnPosition(
    { number: sale.number, mint: sale.mint },
    me?.wallet ?? null
  );
  const ownLevel = useOwnLevel(sale.mint, own.position?.seal ?? null);
  const participants = useSaleParticipants(sale.number);
  const nowSeconds = useNowSeconds();
  const solUsd = market.solUsd?.usd ?? null;
  const label = tokenLabel(sale.number, owner ?? undefined);
  const viewer = saleViewerOf({
    myTokenNumber: me?.tokenNumber ?? null,
    number: sale.number,
    owner: owner ?? undefined,
  });
  const launched = sale.launched === true;
  const tooOld =
    nowSeconds !== null && figuresTooOld({ readAt: market.readAt, nowSeconds });
  const box = depositBoxOf({
    phase: sale.phase,
    launched,
    viewer,
    peopleLoaded: mineLoaded,
    hasWallet: Boolean(me?.wallet),
    position: own.position,
    positionFailed: own.failed,
    stale: tooOld,
  });
  const behind =
    nowSeconds !== null &&
    (failing || market.stale === true) &&
    nowSeconds - market.readAt >= 10;
  const deposit = own.position?.deposit ?? null;
  const closed = sale.phase === "closed";
  const who = owner ? `@${handleOf(owner)}` : "the owner";
  const whose = owner ? `${who}'s` : "the owner's";

  function readAgain() {
    void own.refresh();
    void participants.refresh();
    void refreshHoldings();
    void mutate(["market", "token", sale.number]);
  }

  return (
    <div className="tp">
      <BackLink from={from} />
      <div className="tp-head">
        <TokenAvatar owner={owner} pulls={0} size="lg" />
        <div className="tp-id">
          <h1>
            {label}
            {owner && <XLink handle={owner.xHandle} />}
          </h1>
          {/* The owner's display name on Bench (the title holds their handle), where the viewer may see it, and no address (UI round 10: the token's address beside the name read as their wallet's). */}
          <div className="note">
            {owner?.name ? `${owner.name} · ` : ""}
            <span className="pill presale" style={{ fontSize: 11 }}>
              {launched ? "Launched" : closed ? "Launching" : "Trusted Sale"}
            </span>
          </div>
        </div>
      </div>
      {behind && (
        <div className="callout" role="status">
          These figures were read {agoLabel(market.readAt, nowSeconds)}: the
          newest can&apos;t be read right now.
          {tooOld ? " Deposits wait until they can." : ""}
        </div>
      )}
      <div className="tp-strip five">
        <div>
          <small>Your deposit</small>
          <b className="num">
            {launched || deposit === null
              ? "—"
              : lamportsLabel(deposit, solUsd)}
          </b>
        </div>
        <div>
          <small>Committed in total</small>
          <b className="num">{money(sale.committed)}</b>
        </div>
        <div>
          <small>Depositors</small>
          <b className="num">{sale.depositors.toLocaleString("en-US")}</b>
        </div>
        <div>
          <small>Max opening market cap</small>
          <b className="num">
            {sale.projected ? money(sale.projected.marketCap) : "—"}
          </b>
        </div>
        <div>
          <small>Max sold in Trusted Sale</small>
          <b className="num">
            {sale.projected
              ? `${supplyShareLabel(sale.projected.tokens)} of supply`
              : "—"}
          </b>
        </div>
      </div>
      <div className="tp-grid">
        <div className="ts-main">
          <Participants
            list={participants.list}
            failed={participants.error !== undefined}
            committed={units(sale.committed.lamports)}
            people={people}
            nowSeconds={nowSeconds}
          />
        </div>
        <aside className="tp-side">
          <DepositBox
            // A box per token and member: nothing typed for one stays for another.
            key={`${sale.number}-${me?.tokenNumber ?? "visitor"}`}
            market={market}
            box={box}
            owner={owner}
            label={label}
            own={own}
            level={ownLevel.state}
            onMoved={readAgain}
          />
          {/* Under the deposit box (decided 2026-11-14), the participants first on the left. */}
          <div className="panel ts-panel">
            <h3 className="ts-head">
              <svg
                viewBox="0 0 24 24"
                width="18"
                height="18"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="9.5" />
                <path d="M12 11v5.5M12 7.6h.01" />
              </svg>
              Trusted Sale
            </h3>
            <p className="note ts-info" style={{ margin: 0 }}>
              {launched
                ? "The token has launched: each order bought what the sale's fill gave it at the opening, and each depositor's tokens and the SOL their order didn't use are being paid out to their wallet."
                : closed
                  ? `The owner closed this sale${sale.closedAt === null ? "" : ` ${agoLabel(sale.closedAt, market.readAt)}`}. The token is launching: nothing can be deposited or withdrawn now, and this page becomes the token's page once it is live. If the launch hasn't happened 7 days after the close, deposits can be withdrawn again.`
                  : // The user's words, 2026-11-30 (UI round 10). How an order's trust level buys is said under the level's choice, and the figures above say "Max".
                    `Only ${whose} connections can deposit. When ${who} closes the sale, the token launches. Deposits can be withdrawn in full until the owner closes the sale.`}
            </p>
          </div>
        </aside>
      </div>
      {market.solUsd === null && (
        <span className="note">Amounts are shown in SOL for now.</span>
      )}
    </div>
  );
}

/**
 * A token's page for a number Bench's server knows no token of. A member's
 * token is opened at their first connection, by Bench: the page says so
 * where the viewer can know that one is on its way (their own, or a
 * connection's), and otherwise that Bench knows no such token right now.
 */
export function SaleNotOpen({
  number,
  people,
  mineLoaded,
  from,
}: {
  number: number;
  people: People;
  /** Whether the signed-in viewer's own list of people has come. */
  mineLoaded: boolean;
  from: From;
}) {
  const { me } = useSession();
  if (!mineLoaded)
    return (
      <div className="tp">
        <BackLink from={from} />
        <div className="empty">Loading…</div>
      </div>
    );
  const person = people.get(number);
  const mine = me !== null && me.tokenNumber === number;
  const state = notOpenedOf({
    myTokenNumber: me?.tokenNumber ?? null,
    number,
    person,
    haveConnection: [...people.values()].some(
      (known) => known.relation === "connection"
    ),
  });
  if (state === "none")
    return (
      <div className="tp">
        <BackLink from={from} />
        <div className="empty">
          Bench knows no TT {number} right now. A member&apos;s token is opened
          at their first connection.
        </div>
      </div>
    );
  const shown = person ?? null;
  return (
    <div className="tp">
      <BackLink from={from} />
      <div className="tp-head">
        <TokenAvatar owner={shown} pulls={0} size="lg" />
        <div className="tp-id">
          <h1>
            {tokenLabel(number, person)}
            {person && <XLink handle={person.xHandle} />}
          </h1>
          <div className="note">
            {person?.name ? `${person.name} · ` : ""}
            <span className="pill off" style={{ fontSize: 11 }}>
              {state === "opening" ? "Being opened" : "Not open yet"}
            </span>
          </div>
        </div>
      </div>
      <div className="tp-grid">
        <div className="panel ts-panel">
          <h3>Trusted Sale</h3>
          <p className="note" style={{ margin: 0 }} role="status">
            {state === "opening"
              ? `Bench is opening ${mine ? "your token" : "this token"} and its Trusted Sale. That can take a few minutes, and this page shows the sale once Bench has it.`
              : "Your token isn't open yet. A member's token is opened at their first connection, and its Trusted Sale with it."}
          </p>
        </div>
        <aside className="tp-side">
          <div className="trade-box">
            {state === "own_unopened" ? (
              <>
                <p className="note" style={{ margin: 0 }}>
                  {me?.network
                    ? "Invite someone on the Connections page, or accept an invitation."
                    : "The network is invite-only: someone in it has to invite you first. Your token opens once you are connected with them."}
                </p>
                <BoxLink href="/">Go to Connections</BoxLink>
              </>
            ) : (
              <p className="note" style={{ margin: 0 }}>
                {mine
                  ? "Your connections can deposit as soon as your sale is open."
                  : "You can deposit as soon as the sale is open."}
              </p>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
