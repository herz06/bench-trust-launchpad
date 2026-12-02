"use client";

import { address } from "@solana/kit";
import { useState } from "react";
import useSWR from "swr";
import { useMarketTokens } from "@/app/lib/hooks/use-market";
import { refreshHoldings, useHoldings } from "@/app/lib/hooks/use-portfolio";
import { useTradeSetup } from "@/app/lib/hooks/use-trade";
import { lamportsLabel } from "@/app/lib/money";
import { shortAddress } from "@/app/lib/short-address";
import { tradeMayBeRetried } from "@/app/lib/trade/errors";
import { resendTrade, sameTradeOnRetry } from "@/app/lib/trade/send";
import {
  maxWithdrawal,
  parseDestination,
  parseSolAmount,
  withdrawalRefusal,
} from "@/app/lib/withdraw/amounts";
import {
  loadWithdrawalState,
  withdrawSol,
  type WithdrawDeps,
} from "@/app/lib/withdraw/client";
import { withdrawalErrorMessage } from "@/app/lib/withdraw/errors";
import { useToast } from "./bench-ui";
import { useTransactionPopup } from "./transaction-popup-provider";
import { ResponsiveDialog } from "./ui/responsive-dialog";

const INPUT_CLASS =
  "w-full rounded-xl border border-ink/10 bg-field px-4 py-3 text-sm text-ink outline-none transition placeholder:text-ink/40 focus:border-brand/50 focus:bg-raised";

/** "devnet" as a name: "Devnet". */
function clusterName(cluster: string): string {
  return cluster.charAt(0).toUpperCase() + cluster.slice(1);
}

/**
 * The cluster a dialog names: a test cluster's, so nobody sends real SOL to
 * a devnet wallet. Mainnet isn't named: its SOL is simply SOL (decided
 * 2026-11-30, when mainnet became a cluster of the app).
 */
function namedCluster(cluster: string | null): string | null {
  return cluster === null || cluster === "mainnet" ? null : cluster;
}

/** Lamports as SOL, exactly and without the unit: what the amount field takes ("0.0375"). */
function solDigits(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const fraction = (lamports % 1_000_000_000n)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}

function WithdrawForm({
  walletAddress,
  onClose,
}: {
  walletAddress: string;
  onClose: () => void;
}) {
  const { setup } = useTradeSetup();
  const { holdings } = useHoldings(walletAddress);
  const { market } = useMarketTokens();
  const popup = useTransactionPopup();
  const toast = useToast();
  const [destination, setDestination] = useState("");
  const [amount, setAmount] = useState("");
  // A refusal is said once the member has pressed Withdraw, until they change something.
  const [pressed, setPressed] = useState(false);

  const solUsd = market?.solUsd?.usd ?? null;
  const wallet = address(walletAddress);
  // The field is in SOL, so every amount is said in SOL to the lamport, the
  // dollars beside it.
  const money = (lamports: bigint) =>
    solUsd === null
      ? `${solDigits(lamports)} SOL`
      : `${solDigits(lamports)} SOL (${lamportsLabel(lamports, solUsd)})`;

  // What lives at the address typed, read with the wallet in one request
  // once it is an address: what only the chain can say (amounts.ts).
  const target = parseDestination(destination);
  const read = useSWR(
    setup && target && target !== wallet
      ? (["withdraw-destination", wallet, target] as const)
      : null,
    ([, from, to]) =>
      loadWithdrawalState(setup!.reader, { wallet: from, destination: to }),
    { revalidateOnFocus: false }
  );
  const state = read.data;
  const balance = state?.walletLamports ?? holdings?.lamports ?? null;
  const most = balance === null ? null : maxWithdrawal(balance);
  const lamports = parseSolAmount(amount);

  const refusal =
    setup && balance !== null
      ? withdrawalRefusal({
          wallet,
          walletLamports: balance,
          destination,
          destinationAccount:
            target && state && read.data ? state.destinationAccount : undefined,
          amount,
          walletMinimum: setup.rents.wallet,
          money,
        })
      : null;
  const newAddress = Boolean(target && state && !state.destinationAccount);

  function submit() {
    setPressed(true);
    if (!setup || balance === null || refusal || !target || lamports === null)
      return;
    onClose();
    const label = `Withdraw ${solDigits(lamports)} SOL to ${shortAddress(target)}`;
    // The pop-up's Retry, after a withdrawal that expired or wasn't taken,
    // sends that same signed withdrawal again, never a second one (N-05).
    const withdrawal = sameTradeOnRetry<WithdrawDeps>(
      (deps) =>
        withdrawSol(deps, {
          wallet,
          destination: target,
          lamports,
          walletMinimum: setup.rents.wallet,
          money,
        }),
      (deps, signed) => resendTrade(deps, signed)
    );
    popup
      .run({
        label,
        async run(reached) {
          reached("preparing");
          // Loaded here, not with the page: Turnkey's client is large.
          const turnkey = await import("@/app/lib/turnkey/client");
          await withdrawal({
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
          });
        },
        explain: withdrawalErrorMessage,
        mayRetry: tradeMayBeRetried,
      })
      .then(
        () =>
          toast(`Sent ${solDigits(lamports)} SOL to ${shortAddress(target)}.`),
        // The pop-up has said what went wrong.
        () => {}
      )
      // Whatever became of it, the balance is read again.
      .finally(() => void refreshHoldings());
  }

  const shown = pressed
    ? !setup || balance === null
      ? "Your balance is still loading. Try again in a moment."
      : (refusal?.message ?? null)
    : null;

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label className="flex flex-col gap-1.5 text-sm font-medium text-ink">
        To address
        <input
          className={`${INPUT_CLASS} font-mono`}
          value={destination}
          onChange={(event) => {
            setDestination(event.target.value);
            setPressed(false);
          }}
          placeholder="Solana wallet address"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
        />
        {newAddress && (
          <span className="text-xs font-normal text-ink/60">
            Nothing lives at this address yet: check it before you send.
          </span>
        )}
      </label>

      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="withdraw-amount"
          className="text-sm font-medium text-ink"
        >
          Amount in SOL
        </label>
        <div className="relative">
          <input
            id="withdraw-amount"
            className={`${INPUT_CLASS} num pr-16`}
            value={amount}
            onChange={(event) => {
              // Figures only, as in the trade box (UI round 10): a letter
              // isn't taken; a comma is, so that its refusal can say why.
              if (!/^[0-9.,]*$/.test(event.target.value)) return;
              setAmount(event.target.value);
              setPressed(false);
            }}
            placeholder="0.00"
            inputMode="decimal"
            autoComplete="off"
          />
          <button
            type="button"
            className="absolute right-3 top-1/2 -translate-y-1/2 text-sm font-medium text-brand-strong disabled:opacity-40"
            disabled={most === null || most === 0n}
            onClick={() => {
              if (most === null) return;
              setAmount(solDigits(most));
              setPressed(false);
            }}
          >
            Max
          </button>
        </div>
        <p className="m-0 text-xs text-ink/60">
          {balance === null
            ? "Loading your balance…"
            : `Available: ${money(balance)}`}
          {lamports !== null && lamports > 0n && solUsd !== null
            ? ` · Sending ${lamportsLabel(lamports, solUsd)}`
            : ""}
        </p>
      </div>

      {shown && (
        <p role="alert" className="m-0 text-sm text-error">
          {shown}
        </p>
      )}

      <button
        type="submit"
        className="btn primary"
        style={{ justifyContent: "center", height: 44 }}
      >
        Withdraw
      </button>
    </form>
  );
}

/**
 * Withdraw (docs/README__Bench.md, Header): SOL from the member's Bench wallet
 * to an outside address, built in their own browser, signed through their
 * Turnkey session and sent like a trade (app/lib/withdraw/). No server of
 * Bench's is in its path, and it asks for no confirmation besides the press:
 * on Bench only pulling liquidity does. It names the cluster the app runs
 * on.
 */
export function WithdrawDialog({
  open,
  onOpenChange,
  walletAddress,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  walletAddress: string;
}) {
  const { setup } = useTradeSetup();
  const named = namedCluster(setup?.config.cluster ?? null);
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={named ? `Withdraw ${named} SOL` : "Withdraw SOL"}
      description={
        named
          ? `Send SOL on Solana ${clusterName(named)} from Bench to another wallet.`
          : // The user's words, 2026-12-02 ("from your Bench wallet" until then).
            "Send SOL on Solana from Bench to another wallet."
      }
    >
      {open && (
        <WithdrawForm
          walletAddress={walletAddress}
          onClose={() => onOpenChange(false)}
        />
      )}
    </ResponsiveDialog>
  );
}
