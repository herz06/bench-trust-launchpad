"use client";

import { useEffect, useState } from "react";
import useSWR from "swr";
import { address, createSolanaRpc, type Address } from "@solana/kit";
import {
  createFeeChainReader,
  loadClaimable,
} from "../../lib/claim-fees/chain";
import { claimFees, ClaimFeesRequestError } from "../../lib/claim-fees/client";
import { CLAIM_MIN_PAYOUT_LAMPORTS } from "../../lib/claim-fees/preview";
import type { DlmmPoolAccounts } from "../../lib/dlmm/bench-addresses";
import {
  createPullChainReader,
  loadPullInput,
  type PullReadiness,
} from "../../lib/pull/chain";
import {
  pullLiquidity,
  PullRequestError,
  type PullPageConfig,
} from "../../lib/pull/client";
import {
  signingSession,
  signOut,
  startXSignIn,
} from "../../lib/turnkey/client";
import { TurnkeySigningError } from "../../lib/turnkey/signer";
import { fetchSignedInMember, type PageMember } from "../pull-keys/dev-api";

/**
 * The pull, as the owner's browser makes it: this page keeps everything a
 * pull is built from loaded (the token, its pool, the pull keys' counter, a
 * recent blockhash), so that pressing the button asks nobody anything before
 * the passkey has approved and the wallet has signed. Only then does one
 * request go to Bench (`POST /api/pull/relay`).
 *
 * Only for the member signed in with X: a pull carries their wallet's
 * signature, made in this browser's Turnkey session, and no server signs for
 * anyone here. The real page (step 9) loads the same data for every visitor
 * of a token's page, so that an owner's visit looks like anyone's.
 *
 * The page also shows the token's trading fees and claims them
 * (`claim_fees`): what a claim would pay is read from the browser's RPC, the
 * same accounts Bench's backend reads before it pays for the claim. A claim
 * needs no passkey: Bench prepares it, the wallet signs, Bench relays it.
 */

/** `GET /api/pull/config`: public values only. */
type PullDevConfig = PullPageConfig & {
  cluster: "localnet" | "devnet";
  /** The browser's RPC. */
  rpcUrl: string;
};

/** How often the page reloads what a pull is built from: a blockhash lasts about a minute. */
const REFRESH_MS = 20_000;
/** A blockhash older than this isn't used for a pull: the relay needs the rest of its minute. */
const STALE_MS = 45_000;
const LAMPORTS_PER_SOL = 1_000_000_000n;

type LogEntry = {
  id: number;
  at: string;
  outcome?: string;
  signature?: string;
  error?: string;
  code?: string;
  logs?: readonly string[];
};

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value)
    throw new Error(`The config has no ${name}`);
  return value;
}

async function fetchPullConfig(): Promise<PullDevConfig> {
  const response = await fetch("/api/pull/config", { cache: "no-store" });
  if (!response.ok)
    throw new Error(`/api/pull/config answered ${response.status}`);
  const body = (await response.json()) as Record<string, unknown>;
  const cluster = body.cluster;
  if (cluster !== "localnet" && cluster !== "devnet")
    throw new Error("The config names no cluster");
  const tip = body.tip as { lamports?: unknown } | null | undefined;
  return {
    cluster,
    rpcUrl: text(body.rpcUrl, "RPC URL"),
    programId: address(text(body.programId, "program id")),
    benchPayer: address(text(body.benchPayer, "bench_payer")),
    rpId: text(body.rpId, "RP ID"),
    origin: text(body.origin, "origin"),
    tip: tip ? { lamports: text(tip.lamports, "tip") } : null,
  };
}

/** The config, the member signed in with X (if any), and whether sign-in is available here. */
async function loadSetup(): Promise<{
  config: PullDevConfig;
  signedIn: PageMember | null;
  signInAvailable: boolean;
}> {
  const [config, signedIn, signInAvailable] = await Promise.all([
    fetchPullConfig(),
    fetchSignedInMember().catch(() => null),
    fetch("/api/auth/config", { cache: "no-store" })
      .then((response) => response.ok)
      .catch(() => false),
  ]);
  return { config, signedIn, signInAvailable };
}

/** What a pull is built from, the wallet's balance, and when both were read. */
async function loadState(
  config: PullDevConfig,
  owner: Address
): Promise<{
  readiness: PullReadiness;
  walletLamports: bigint;
  loadedAt: number;
}> {
  const { rpcUrl } = config;
  // What `pullLiquidity` reads of the config: none of this page's extras.
  const pageConfig: PullPageConfig = {
    programId: config.programId,
    benchPayer: config.benchPayer,
    rpId: config.rpId,
    origin: config.origin,
    tip: config.tip,
  };
  const [readiness, balance] = await Promise.all([
    loadPullInput(createPullChainReader(rpcUrl), pageConfig, owner),
    createSolanaRpc(rpcUrl)
      .getBalance(owner, { commitment: "confirmed" })
      .send(),
  ]);
  return { readiness, walletLamports: balance.value, loadedAt: Date.now() };
}

function explorerUrl(config: PullDevConfig, signature: string) {
  const cluster =
    config.cluster === "devnet"
      ? "cluster=devnet"
      : `cluster=custom&customUrl=${encodeURIComponent(config.rpcUrl)}`;
  return `https://explorer.solana.com/tx/${signature}?${cluster}`;
}

function sol(lamports: bigint): string {
  const whole = lamports / LAMPORTS_PER_SOL;
  const fraction = (lamports % LAMPORTS_PER_SOL).toString().padStart(9, "0");
  return `${whole}.${fraction} SOL`;
}

const OUTCOMES: Record<string, string> = {
  landed: "Landed",
  failed: "Landed, but the program refused it: nothing was pulled",
  expired:
    "Not taken by any block before its blockhash ran out: nothing happened",
  unknown:
    "Bench couldn't read the chain in the end: reload to see whether it landed",
};

/**
 * The owner's live token and its pool, whenever the page knows them. Fees can
 * be claimed while a restart is owed, without a pull key and while the pool
 * is paused, so this is wider than "a pull is ready".
 */
function liveToken(
  readiness: PullReadiness | null,
  owner: Address
): {
  owner: Address;
  mint: Address;
  pool: Address;
  dlmm: DlmmPoolAccounts | null;
} | null {
  if (!readiness) return null;
  // Every status by name, so that a new one doesn't pass the type check
  // without a decision here.
  switch (readiness.status) {
    case "ready":
      return {
        owner,
        mint: readiness.input.mint,
        pool: readiness.input.pool,
        dlmm: readiness.input.dlmm ?? null,
      };
    case "restart-pending":
      return { owner, mint: readiness.mint, pool: readiness.pool, dlmm: null };
    case "no-pull-keys":
    case "pool-opened":
    case "pool-paused":
      return {
        owner,
        mint: readiness.mint,
        pool: readiness.pool,
        dlmm: readiness.dlmm ?? null,
      };
    case "no-token":
    case "not-live":
      return null;
    default: {
      const unhandled: never = readiness;
      return unhandled;
    }
  }
}

const WHY_NOT: Record<Exclude<PullReadiness["status"], "ready">, string> = {
  "no-token": "This wallet has no token on Bench.",
  "not-live": "The token hasn't launched yet: there is no liquidity to pull.",
  "restart-pending":
    "The last pull's restart is still owed (reseed): the program refuses another pull until it has run.",
  "pool-opened":
    "DLMM Pro opened this token's pool to everyone (its whole range was bought): the program refuses every pull of it.",
  "pool-paused":
    "This token's pool is paused (its swaps, its adding of liquidity, or both switched off): DLMM Pro refuses a pull until it is switched on again. Fees can still be claimed.",
  "no-pull-keys":
    "No passkey is registered for this wallet: register one on /dev/pull-keys.",
};

export function PullDev() {
  const setup = useSWR("pull-dev-setup", loadSetup, {
    revalidateOnFocus: false,
  });
  const config = setup.data?.config ?? null;
  const signedIn = setup.data?.signedIn ?? null;
  const signInAvailable = setup.data?.signInAvailable ?? false;
  const loadError = setup.error ? message(setup.error) : null;
  const signing = useSWR(
    signedIn ? ["turnkey-signing-session", signedIn.id] : null,
    () => signingSession(),
    { revalidateOnFocus: false }
  );
  // Kept fresh in the background, for as long as the page is open.
  const state = useSWR(
    config && signedIn ? ["pull-dev-state", config, signedIn.wallet] : null,
    ([, loaded, owner]: [string, PullDevConfig, Address]) =>
      loadState(loaded, owner),
    { refreshInterval: REFRESH_MS, revalidateOnFocus: true }
  );
  const [authError, setAuthError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);

  const readiness = state.data?.readiness ?? null;
  const stateError = state.error ? message(state.error) : null;
  const token = signedIn ? liveToken(readiness, signedIn.wallet) : null;
  // What a claim would pay, kept fresh like the rest.
  const fees = useSWR(
    config && token
      ? ([
          "pull-dev-fees",
          config.rpcUrl,
          config.programId,
          token.owner,
          token.mint,
          token.pool,
          token.dlmm ? "dlmm" : "damm",
        ] as const)
      : null,
    ([, rpcUrl, programId, owner, mint, pool]) =>
      loadClaimable(createFeeChainReader(rpcUrl), programId, {
        owner,
        mint,
        pool,
        dlmm: token?.dlmm ?? null,
      }),
    { refreshInterval: REFRESH_MS, revalidateOnFocus: true }
  );
  const claimable = fees.data ?? null;
  const feesError = fees.error ? message(fees.error) : null;
  const stale = state.data ? now - state.data.loadedAt > STALE_MS : false;
  const originMismatch =
    config &&
    typeof window !== "undefined" &&
    window.location.origin !== config.origin;

  const addLog = (entry: Omit<LogEntry, "id" | "at">) =>
    setLog((entries) => [
      {
        id: Date.now() + Math.random(),
        at: new Date().toLocaleTimeString(),
        ...entry,
      },
      ...entries,
    ]);

  /** The pull: the passkey, the wallet, then Bench. Nothing is asked of anyone before the passkey. */
  async function pull() {
    if (readiness?.status !== "ready" || stale) return;
    setBusy(true);
    try {
      const outcome = await pullLiquidity(readiness.input);
      addLog({
        outcome: OUTCOMES[outcome.status],
        signature: "signature" in outcome ? outcome.signature : undefined,
      });
    } catch (error) {
      if (error instanceof PullRequestError)
        addLog({ error: error.message, code: error.code, logs: error.logs });
      // Turnkey didn't sign, or its answer didn't check out.
      else if (error instanceof TurnkeySigningError)
        addLog({ error: error.message, code: `turnkey_${error.code}` });
      else addLog({ error: message(error) });
    } finally {
      setBusy(false);
      await state.mutate();
    }
  }

  /** The claim: Bench prepares it, the wallet signs it, Bench relays it. No passkey. */
  async function claim() {
    if (!token || !claimable?.payable) return;
    setBusy(true);
    try {
      // Only the claim of this token's fees, from its pool, is signed.
      const outcome = await claimFees(
        {
          wallet: token.owner,
          mint: token.mint,
          pool: token.pool,
          ...(token.dlmm ? { dlmm: token.dlmm } : {}),
        },
        { programAddress: config?.programId }
      );
      addLog({
        outcome: `Claimed: ${sol(outcome.payout.owner)} to your wallet, ${sol(outcome.payout.bench)} to Bench`,
        signature: outcome.signature,
      });
    } catch (error) {
      if (error instanceof ClaimFeesRequestError)
        addLog({ error: error.message, code: error.code, logs: error.logs });
      // Turnkey didn't sign, or its answer didn't check out.
      else if (error instanceof TurnkeySigningError)
        addLog({ error: error.message, code: `turnkey_${error.code}` });
      else addLog({ error: message(error) });
    } finally {
      setBusy(false);
      await Promise.all([state.mutate(), fees.mutate()]);
    }
  }

  return (
    <main className="mx-auto w-full max-w-3xl space-y-6 px-4 py-10 text-foreground">
      <header className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-muted">
          Dev only
        </p>
        <h1 className="text-2xl font-semibold">Pull liquidity</h1>
        <p className="text-sm text-muted">
          Pull your own token&apos;s liquidity: every SOL buyers put in goes to
          your wallet, the price drops to the pool&apos;s minimum and the
          position restarts. Your passkey approves it, your browser signs with
          your Turnkey wallet, then the relay adds <code>bench_payer</code>
          &apos;s signature and submits it. This page exists only in dev builds.
        </p>
      </header>

      <section className="space-y-3 rounded-xl border border-border bg-card p-5">
        <h2 className="text-lg font-semibold">Sign in with X</h2>
        {/* Until the setup arrives, say so: "not configured" is only true once it has. */}
        {!setup.data ? (
          <p className="text-sm text-muted">
            {setup.error
              ? "Sign-in is unavailable because the page's setup didn't load (the error is below)."
              : "Loading…"}
          </p>
        ) : signedIn ? (
          <div className="space-y-2 text-sm">
            <p>
              Signed in as <span className="font-mono">@{signedIn.handle}</span>
              .{" "}
              {signing.data
                ? `Your browser can sign until ${signing.data.expiresAt.toLocaleString()}.`
                : signing.data === null
                  ? "This browser has no signing session: sign in again to sign."
                  : "Checking the signing session…"}
            </p>
            <button
              className="rounded-lg border border-border px-3 py-1.5 disabled:opacity-50"
              disabled={busy}
              onClick={async () => {
                await signOut();
                window.location.reload();
              }}
            >
              Sign out
            </button>
          </div>
        ) : signInAvailable ? (
          <div className="space-y-2 text-sm">
            <p className="text-muted">
              Signed out. A pull carries your wallet&apos;s signature, so it
              needs you signed in.
            </p>
            <button
              className="rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
              disabled={busy}
              onClick={() => {
                setAuthError(null);
                startXSignIn("/dev/pull").catch((error: unknown) =>
                  setAuthError(message(error))
                );
              }}
            >
              Sign in with X
            </button>
          </div>
        ) : (
          <p className="text-sm text-muted">
            Sign-in with X isn&apos;t configured here: set{" "}
            <code>TURNKEY_FAKE=1</code> for the fake Turnkey organization, or
            the <code>TURNKEY_*</code> settings.
          </p>
        )}
        {authError && <p className="text-sm text-destructive">{authError}</p>}
      </section>

      {loadError && (
        <p className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          Couldn&apos;t load the dev setup: {loadError}. Is the dev server
          running with <code>BENCH_DEV_MOCKS=1</code>, with{" "}
          <code>bench_payer</code> configured?
        </p>
      )}
      {originMismatch && (
        <p className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          This page runs on {window.location.origin}, but the program accepts
          passkeys only from {config?.origin}. Open it there.
        </p>
      )}

      {signedIn && config && (
        <section className="space-y-4 rounded-xl border border-border bg-card p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">Your token</h2>
            <button
              className="text-sm text-muted underline-offset-4 hover:underline disabled:opacity-50"
              onClick={() => void state.mutate()}
              disabled={busy}
            >
              Reload
            </button>
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted">Wallet</dt>
            <dd className="break-all font-mono">{signedIn.wallet}</dd>
            <dt className="text-muted">Balance</dt>
            <dd className="font-mono">
              {state.data ? sol(state.data.walletLamports) : "…"}
            </dd>
            {readiness && "mint" in readiness && (
              <>
                <dt className="text-muted">Mint</dt>
                <dd className="break-all font-mono">{readiness.mint}</dd>
              </>
            )}
            {readiness?.status === "ready" && (
              <>
                <dt className="text-muted">Mint</dt>
                <dd className="break-all font-mono">{readiness.input.mint}</dd>
                <dt className="text-muted">Pool</dt>
                <dd className="break-all font-mono">{readiness.input.pool}</dd>
                <dt className="text-muted">Pulls so far</dt>
                <dd className="font-mono">{readiness.pulls}</dd>
                <dt className="text-muted">Pull keys</dt>
                <dd className="font-mono">
                  {readiness.input.pullKeys.keys.length} · counter{" "}
                  {readiness.input.pullKeys.counter.toString()}
                </dd>
              </>
            )}
            <dt className="text-muted">Cluster</dt>
            <dd className="break-all font-mono">
              {config.cluster} ({config.rpcUrl})
            </dd>
            <dt className="text-muted">Sent</dt>
            <dd className="font-mono">
              {config.tip
                ? `as a Jito bundle, tip ${config.tip.lamports} lamports`
                : "through Bench's RPC (no Jito on this cluster)"}
            </dd>
          </dl>

          {stateError && (
            <p className="text-sm text-destructive">
              Couldn&apos;t read the chain: {stateError}
            </p>
          )}
          {!state.data && !stateError && (
            <p className="text-sm text-muted">Loading…</p>
          )}
          {readiness && readiness.status !== "ready" && (
            <p className="text-sm text-muted">{WHY_NOT[readiness.status]}</p>
          )}

          {readiness?.status === "ready" && (
            <div className="space-y-2">
              <button
                className="rounded-lg bg-destructive px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
                onClick={() => void pull()}
                disabled={busy || stale}
              >
                {busy
                  ? "Waiting for the passkey, then the chain…"
                  : "Pull liquidity"}
              </button>
              <p className="text-xs text-muted">
                {stale
                  ? "What the pull is built from is more than 45 seconds old: reloading."
                  : "A pull can't be undone. It can take up to a minute and a half until Bench answers."}
              </p>
            </div>
          )}
        </section>
      )}

      {signedIn && config && token && (
        <section className="space-y-4 rounded-xl border border-border bg-card p-5">
          <h2 className="text-lg font-semibold">Your fees</h2>
          <p className="text-sm text-muted">
            Every trade pays a fee, and the position&apos;s share of it is split
            in half between you and Bench. A claim pays you your half, and
            whatever already waits for you in the token&apos;s SOL vault: your
            half of fees Bench collected, and what a restart or an earlier pull
            left there. Bench pays the transaction&apos;s fee.
          </p>
          {claimable ? (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted">Unclaimed in the position</dt>
              <dd className="font-mono">
                {sol(claimable.fees)} ({sol(claimable.bench)} of it Bench&apos;s
                half)
              </dd>
              <dt className="text-muted">Waiting for you</dt>
              <dd className="font-mono">{sol(claimable.waiting)}</dd>
              <dt className="text-muted">A claim pays you</dt>
              <dd className="font-mono">{sol(claimable.owner)}</dd>
            </dl>
          ) : (
            <p className="text-sm text-muted">
              {feesError
                ? `Couldn't read the fees: ${feesError}`
                : fees.isLoading
                  ? "Loading…"
                  : "The token's pool can't be read."}
            </p>
          )}
          {claimable && (
            <div className="space-y-2">
              <button
                className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
                onClick={() => void claim()}
                disabled={busy || !claimable.payable}
              >
                {busy ? "Working…" : "Claim fees"}
              </button>
              <p className="text-xs text-muted">
                {claimable.refusal === null
                  ? "No passkey is asked for: your wallet signs, Bench relays."
                  : claimable.refusal === "nothing_to_claim"
                    ? "There is nothing to claim yet."
                    : claimable.refusal === "below_minimum"
                      ? `Bench relays a claim from ${sol(CLAIM_MIN_PAYOUT_LAMPORTS)} on, the fee it pays for one: claim once that much has collected.`
                      : `Your wallet holds ${sol(claimable.walletLamports)}, and Solana refuses a payment that leaves a wallet below ${sol(claimable.rentMinimum)}: claim once that much has collected.`}
              </p>
            </div>
          )}
        </section>
      )}

      <section className="space-y-3 rounded-xl border border-border bg-card p-5">
        <h2 className="text-lg font-semibold">Sent</h2>
        {log.length === 0 && (
          <p className="text-sm text-muted">Nothing sent yet.</p>
        )}
        <ul className="space-y-3">
          {log.map((entry) => (
            <li
              key={entry.id}
              className="space-y-1 rounded-lg border border-border p-3 text-sm"
            >
              <p className="font-medium">
                {entry.outcome ?? "Not sent"}{" "}
                <span className="font-normal text-muted">· {entry.at}</span>
              </p>
              {entry.signature && config && (
                <a
                  className="block break-all font-mono text-xs underline-offset-4 hover:underline"
                  href={explorerUrl(config, entry.signature)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {entry.signature}
                </a>
              )}
              {entry.error && (
                <p className="text-destructive">
                  {entry.code ? `${entry.code}: ` : ""}
                  {entry.error}
                </p>
              )}
              {entry.logs && entry.logs.length > 0 && (
                <pre className="max-h-48 overflow-auto rounded bg-background p-2 font-mono text-xs">
                  {entry.logs.join("\n")}
                </pre>
              )}
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
