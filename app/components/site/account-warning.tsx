"use client";

import { address, type Address } from "@solana/kit";
import { useTradeSetup } from "@/app/lib/hooks/use-trade";
import type { AccountWarnings } from "@/app/lib/portfolio/account-warnings";
import {
  accountFixErrorMessage,
  openTokenAccount,
  receiveTokens,
  revokeDelegates,
  type AccountFixDeps,
} from "@/app/lib/trade/revoke";
import type { TradeStage } from "@/app/lib/trade/send";
import { useToast } from "./bench-ui";
import { useTransactionPopup } from "./transaction-popup-provider";
import type { TransactionStage } from "./transaction-popup";

/** Where a fix stands, as the pop-up says it: as a trade's stages are said (trade-box.tsx). */
const stageOf = (stage: TradeStage): TransactionStage =>
  stage === "simulating"
    ? "preparing"
    : stage === "signing"
      ? "signing"
      : "confirming";

/**
 * What a member can put right on their accounts from a page, in one
 * signature of their wallet in the pop-up, the way a trade is made
 * (app/lib/trade/revoke.ts): Revoke, opening their account of a token, and
 * receiving a trusted sale's tokens that wait in a new account of theirs.
 * `done` runs once it has ended, whichever way: the page reads the chain
 * again.
 */
export function useAccountFix(wallet: string | null, done: () => void) {
  const { setup } = useTradeSetup(wallet !== null);
  const popup = useTransactionPopup();
  const toast = useToast();

  function run(
    label: string,
    action: "revoke" | "open" | "receive",
    fix: (deps: AccountFixDeps, owner: Address) => Promise<unknown>,
    confirmed: string
  ) {
    if (!setup || !wallet) return;
    popup
      .run({
        label,
        async run(reached) {
          reached("preparing");
          // Loaded here, not with the page: Turnkey's client is large.
          const turnkey = await import("@/app/lib/turnkey/client");
          await fix(
            {
              network: setup.network,
              sign: turnkey.signWithTurnkey,
              onStage: (stage) => reached(stageOf(stage)),
            },
            address(wallet)
          );
        },
        explain: (error) => accountFixErrorMessage(error, action),
      })
      .then(
        () => toast(confirmed),
        // The pop-up has said what went wrong.
        () => {}
      )
      .finally(done);
  }

  return {
    /** A fix can be started: the chain can be reached, and nothing else is in the pop-up. */
    ready: setup !== null && wallet !== null && !popup.busy,
    /** Takes back every delegate on `accounts`, which the member holds. */
    revoke(accounts: readonly Address[]) {
      run(
        "Revoke",
        "revoke",
        (deps, owner) => revokeDelegates(deps, { wallet: owner, accounts }),
        "Revoked."
      );
    },
    /** Opens the member's account of `mint`. */
    open(mint: Address, label: string) {
      run(
        `Open your account of ${label}`,
        "open",
        (deps, owner) => openTokenAccount(deps, { wallet: owner, mint }),
        "Account opened."
      );
    },
    /**
     * Pays the tokens that wait for the member in `mint`'s sale, whose token
     * state is `tokenState`, into a new account of theirs.
     */
    receive(mint: Address, label: string, tokenState: Address) {
      if (!setup) return;
      run(
        `Receive your ${label} tokens`,
        "receive",
        (deps, owner) =>
          receiveTokens(
            { ...deps, reader: setup.reader },
            {
              wallet: owner,
              programId: setup.config.programId,
              mint,
              tokenState,
              rent: setup.rents.tokenAccount,
            }
          ),
        "Your tokens are in your new account."
      );
    },
  };
}

/**
 * The warning of what stands on a member's accounts
 * (app/lib/portfolio/account-warnings.ts), with Revoke where a delegate
 * does. Nothing where nothing stands.
 */
export function AccountWarning({
  warnings,
  wallet,
  onDone,
}: {
  warnings: AccountWarnings;
  wallet: string | null;
  /** Runs once a Revoke has ended, whichever way. */
  onDone: () => void;
}) {
  const fix = useAccountFix(wallet, onDone);
  if (warnings.lines.length === 0) return null;
  return (
    <div className="owner-warning" role="status">
      {warnings.lines.map((line) => (
        <span key={line}>{line}</span>
      ))}
      {warnings.revoke.length > 0 && (
        <div>
          <button
            type="button"
            className="btn sm"
            disabled={!fix.ready}
            onClick={() => fix.revoke(warnings.revoke)}
          >
            Revoke
          </button>
        </div>
      )}
    </div>
  );
}
