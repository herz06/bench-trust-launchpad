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
import {
  maxWithdrawal,
  parseDestination,
  parseSolAmount,
  withdrawalRefusal,
} from "@/app/lib/withdraw/amounts";
import { loadWithdrawalState, withdrawSol } from "@/app/lib/withdraw/client";
import { withdrawalErrorMessage } from "@/app/lib/withdraw/errors";
import { useToast } from "./bench-ui";
import { useTransactionPopup } from "./transaction-popup-provider";
import { ResponsiveDialog } from "./ui/responsive-dialog";

const INPUT_CLASS =
  "w-full rounded-xl border border-[#002B2F]/10 bg-[#F4F8F7] px-4 py-3 text-sm text-[#002B2F] outline-none transition placeholder:text-[#002B2F]/40 focus:border-[#008B7F]/50 focus:bg-white";

/** "devnet" as a name: "Devnet". */
function clusterName(cluster: string): string {
  return cluster.charAt(0).toUpperCase() + cluster.slice(1);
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
    popup
      .run({
        label,
        async run(reached) {
          reached("preparing");
          // Loaded here, not with the page: Turnkey's client is large.
          const turnkey = await import("@/app/lib/turnkey/client");
          await withdrawSol(
            {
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
            },
            {
              wallet,
              destination: target,
              lamports,
              walletMinimum: setup.rents.wallet,
              money,
            }
          );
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
      <label className="flex flex-col gap-1.5 text-sm font-medium text-[#002B2F]">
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
          <span className="text-xs font-normal text-[#002B2F]/60">
            Nothing lives at this address yet: check it before you send.
          </span>
        )}
      </label>

      <div className="flex flex-col gap-1.5">
        <label
          htmlFor="withdraw-amount"
          className="text-sm font-medium text-[#002B2F]"
        >
          Amount in SOL
        </label>
        <div className="relative">
          <input
            id="withdraw-amount"
            className={`${INPUT_CLASS} num pr-16`}
            value={amount}
            onChange={(event) => {
              setAmount(event.target.value);
              setPressed(false);
            }}
            placeholder="0.00"
            inputMode="decimal"
            autoComplete="off"
          />
          <button
            type="button"
            className="absolute right-3 top-1/2 -translate-y-1/2 text-sm font-medium text-[#00766C] disabled:opacity-40"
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
        <p className="m-0 text-xs text-[#002B2F]/60">
          {balance === null
            ? "Loading your balance…"
            : `Available: ${money(balance)}`}
          {lamports !== null && lamports > 0n && solUsd !== null
            ? ` · Sending ${lamportsLabel(lamports, solUsd)}`
            : ""}
        </p>
      </div>

      {shown && (
        <p role="alert" className="m-0 text-sm text-[#B4322B]">
          {shown}
        </p>
      )}

      <p className="m-0 text-xs text-[#002B2F]/60">
        Withdrawals can&apos;t be undone, so check the address before you send.
        The network fee of 0.000005 SOL comes out of your wallet.
      </p>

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
  const cluster = setup?.config.cluster ?? null;
  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={cluster ? `Withdraw ${cluster} SOL` : "Withdraw SOL"}
      description={
        cluster
          ? `Send SOL on Solana ${clusterName(cluster)} from your Bench wallet to another wallet.`
          : "Send SOL on Solana from your Bench wallet to another wallet."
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
