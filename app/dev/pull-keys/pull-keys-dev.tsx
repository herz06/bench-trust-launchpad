"use client";

import { useEffect, useMemo, useState } from "react";
import useSWR from "swr";
import {
  createSolanaRpc,
  estimateResourceLimitsFactory,
  type Address,
} from "@solana/kit";
import {
  fetchMaybePullKeys,
  findPullKeysPda,
  type PullKeys,
} from "../../generated/bench";
import {
  approvalExpiry,
  base64url,
  bytesToHex,
  derToLowS,
  findSigningKey,
  fromBase64url,
  hexToBytes,
  KeyChangeAction,
  keyChangeChallenge,
  pullKeyChallenge,
  RECOVERY_DELAY,
  sameKey,
  signedMessage,
  toSignedApproval,
  type SignedPasskeyApproval,
} from "../../lib/pull-keys/encoding";
import { createPullChainReader, readChainTime } from "../../lib/pull/chain";
import {
  buildAddPullKeyTransaction,
  buildCancelPullKeyRecoveryTransaction,
  buildRegisterPullKeyTransaction,
  buildRemovePullKeyTransaction,
  buildStartPullKeyRecoveryTransaction,
  TransactionSimulationError,
  type PullKeyTransactionContext,
} from "../../lib/pull-keys/transactions";
import {
  approveWithPasskey,
  createPasskey,
} from "../../lib/pull-keys/webauthn";
import {
  signingSession,
  signOut,
  startXSignIn,
} from "../../lib/turnkey/client";
import { TurnkeySigningError } from "../../lib/turnkey/signer";
import {
  fetchConfig,
  fetchDevMembers,
  fetchSignedInMember,
  loadPasskeys,
  relay,
  RelayError,
  savePasskey,
  type PageMember,
  type PullKeysConfig,
} from "./dev-api";

type LogEntry = {
  id: number;
  action: string;
  at: string;
  signature?: string;
  error?: string;
  code?: string;
  logs?: string[];
};

/** The keys as the program will see them: a recovery whose 7 days have passed already replaced them. */
function effectiveState(account: PullKeys, nowSeconds: number) {
  const started = Number(account.recoveryStartedAt);
  const pending = started !== 0;
  const takesEffectAt = started + RECOVERY_DELAY;
  if (pending && nowSeconds >= takesEffectAt) {
    return {
      keys: [new Uint8Array(account.recoveryKey)],
      recovery: null,
      maturedRecovery: true,
    };
  }
  return {
    keys: account.keys
      .slice(0, account.keyCount)
      .map((key) => new Uint8Array(key)),
    recovery: pending
      ? { key: new Uint8Array(account.recoveryKey), takesEffectAt }
      : null,
    maturedRecovery: false,
  };
}

const short = (hex: string) => `${hex.slice(0, 10)}…${hex.slice(-6)}`;

function explorerUrl(config: PullKeysConfig, signature: string) {
  const cluster =
    config.cluster === "devnet"
      ? "cluster=devnet"
      : `cluster=custom&customUrl=${encodeURIComponent(config.rpcUrl)}`;
  return `https://explorer.solana.com/tx/${signature}?${cluster}`;
}

const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * The relay's config, the member signed in with X (if any), the dev members,
 * and whether sign-in with X is available here.
 */
async function loadSetup(): Promise<{
  config: PullKeysConfig;
  members: PageMember[];
  signedIn: PageMember | null;
  signInAvailable: boolean;
}> {
  const [config, devMembers, signedIn, signInAvailable] = await Promise.all([
    fetchConfig(),
    fetchDevMembers(),
    fetchSignedInMember().catch(() => null),
    fetch("/api/auth/config", { cache: "no-store" })
      .then((response) => response.ok)
      .catch(() => false),
  ]);
  const members: PageMember[] = [
    ...(signedIn ? [signedIn] : []),
    ...devMembers.map((member) => ({ ...member, kind: "dev" as const })),
  ];
  return { config, members, signedIn, signInAvailable };
}

/** A member's pull-keys account: its address, and the account or null if it doesn't exist yet. */
async function loadPullKeys(
  rpcUrl: string,
  owner: Address
): Promise<{ address: Address; account: PullKeys | null }> {
  const [address] = await findPullKeysPda({ owner });
  const maybe = await fetchMaybePullKeys(createSolanaRpc(rpcUrl), address);
  return { address, account: maybe.exists ? maybe.data : null };
}

export function PullKeysDev() {
  const setup = useSWR("pull-keys-dev-setup", loadSetup, {
    revalidateOnFocus: false,
  });
  const config = setup.data?.config ?? null;
  const members = setup.data?.members ?? [];
  const signedIn = setup.data?.signedIn ?? null;
  const signInAvailable = setup.data?.signInAvailable ?? false;
  const loadError = setup.error ? message(setup.error) : null;
  const signing = useSWR(
    signedIn ? ["turnkey-signing-session", signedIn.id] : null,
    () => signingSession(),
    { revalidateOnFocus: false }
  );
  const [authError, setAuthError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string>("");
  const [busy, setBusy] = useState<string | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [storedVersion, setStoredVersion] = useState(0);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  const memberId = selectedId || members[0]?.id || "";
  const member = members.find((candidate) => candidate.id === memberId) ?? null;
  const rpc = useMemo(
    () => (config ? createSolanaRpc(config.rpcUrl) : null),
    [config]
  );

  const pullKeys = useSWR(
    config && member ? ["pull-keys", config.rpcUrl, member.wallet] : null,
    ([, rpcUrl, owner]: [string, string, Address]) =>
      loadPullKeys(rpcUrl, owner),
    { revalidateOnFocus: false }
  );
  /** undefined: loading; null: no pull keys yet. */
  const account = pullKeys.data?.account;
  const pullKeysAddress = pullKeys.data?.address ?? null;
  const accountError = pullKeys.error ? message(pullKeys.error) : null;
  const refresh = () => pullKeys.mutate();

  useEffect(() => {
    const timer = setInterval(
      () => setNow(Math.floor(Date.now() / 1000)),
      15_000
    );
    return () => clearInterval(timer);
  }, []);

  const stored = useMemo(
    () => (member ? loadPasskeys(member.id) : []),
    // storedVersion changes whenever this page saves a passkey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [member, storedVersion]
  );
  const state = account ? effectiveState(account, now) : null;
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

  /** Runs one action: build, send through the relay, log the outcome, reload the account. */
  async function run(action: string, send: () => Promise<string>) {
    setBusy(action);
    try {
      const signature = await send();
      addLog({ action, signature });
    } catch (error) {
      if (error instanceof RelayError)
        addLog({
          action,
          error: error.message,
          code: error.code,
          logs: error.logs,
        });
      // Refused while measuring the budget, before the relay saw it.
      else if (error instanceof TransactionSimulationError)
        addLog({
          action,
          error: error.message,
          code: "simulation_failed",
          logs: [...error.logs],
        });
      // Turnkey didn't sign, or its answer didn't check out.
      else if (error instanceof TurnkeySigningError)
        addLog({ action, error: error.message, code: `turnkey_${error.code}` });
      else addLog({ action, error: message(error) });
    } finally {
      setBusy(null);
      await refresh();
    }
  }

  async function context(): Promise<PullKeyTransactionContext> {
    if (!config || !rpc || !member) throw new Error("Pick a member first");
    const { value } = await rpc
      .getLatestBlockhash({ commitment: "confirmed" })
      .send();
    return {
      programId: config.programId,
      benchPayer: config.benchPayer,
      owner: member.wallet,
      lifetime: value,
      estimateResourceLimits: estimateResourceLimitsFactory({ rpc }),
    };
  }

  /** Creates a passkey, remembers it, then signs its proof (the new key's challenge). */
  async function newKeyWithProof(): Promise<{
    key: Uint8Array;
    proof: SignedPasskeyApproval;
  }> {
    if (!config || !member) throw new Error("Pick a member first");
    const created = await createPasskey({
      rpId: config.rpId,
      userName: `${member.handle} (Bench pull key, dev)`,
    });
    savePasskey(member.id, created);
    setStoredVersion((version) => version + 1);
    const expiresAt = approvalExpiry(
      await readChainTime(createPullChainReader(config.rpcUrl))
    );
    const challenge = pullKeyChallenge(
      config.programId,
      member.wallet,
      created.publicKey,
      expiresAt
    );
    const assertion = await approveWithPasskey({
      rpId: config.rpId,
      challenge,
      allowCredentialIds: [created.credentialId],
    });
    return {
      key: created.publicKey,
      proof: toSignedApproval({
        publicKey: created.publicKey,
        assertion,
        challenge,
        origin: config.origin,
        expiresAt,
      }),
    };
  }

  /** A registered passkey's approval of one key change; works out which registered key signed. */
  async function approvalByRegisteredKey(
    action: KeyChangeAction,
    key: Uint8Array
  ): Promise<SignedPasskeyApproval> {
    if (!config || !member || !account || !state)
      throw new Error("This member has no pull keys yet");
    const registered = state.keys;
    const expiresAt = approvalExpiry(
      await readChainTime(createPullChainReader(config.rpcUrl))
    );
    const challenge = keyChangeChallenge(
      config.programId,
      member.wallet,
      action,
      key,
      account.counter,
      expiresAt
    );
    const known = stored.filter((entry) =>
      registered.some((candidate) =>
        sameKey(candidate, hexToBytes(entry.publicKey))
      )
    );
    const assertion = await approveWithPasskey({
      rpId: config.rpId,
      challenge,
      allowCredentialIds: known.length
        ? known.map((entry) => fromBase64url(entry.credentialId))
        : undefined,
    });
    const entry = stored.find(
      (candidate) =>
        candidate.credentialId === base64url(assertion.credentialId)
    );
    let publicKey: Uint8Array | null = entry
      ? hexToBytes(entry.publicKey)
      : null;
    if (
      !publicKey ||
      !registered.some((candidate) => sameKey(candidate, publicKey!))
    ) {
      // A passkey this browser didn't create (e.g. synced): find which registered key signed.
      publicKey = await findSigningKey(
        registered,
        derToLowS(assertion.signatureDer),
        signedMessage(assertion.authenticatorData, assertion.clientDataJSON)
      );
    }
    if (!publicKey)
      throw new Error(
        "That passkey isn't one of this member's registered pull keys"
      );
    return toSignedApproval({
      publicKey,
      assertion,
      challenge,
      origin: config.origin,
      expiresAt,
    });
  }

  const register = () =>
    run("Register first passkey", async () => {
      const { key, proof } = await newKeyWithProof();
      return relay(
        member!,
        await buildRegisterPullKeyTransaction(await context(), { key, proof }),
        { ownerSigns: true }
      );
    });

  const add = () =>
    run("Add passkey", async () => {
      // The approval names the new key, so the new passkey comes first; the
      // transaction still carries the approval before the new key's proof.
      if (!config || !member) throw new Error("Pick a member first");
      const created = await createPasskey({
        rpId: config.rpId,
        userName: `${member.handle} (Bench pull key, dev)`,
      });
      savePasskey(member.id, created);
      setStoredVersion((version) => version + 1);
      const approval = await approvalByRegisteredKey(
        KeyChangeAction.Add,
        created.publicKey
      );
      const expiresAt = approvalExpiry(
        await readChainTime(createPullChainReader(config.rpcUrl))
      );
      const challenge = pullKeyChallenge(
        config.programId,
        member.wallet,
        created.publicKey,
        expiresAt
      );
      const assertion = await approveWithPasskey({
        rpId: config.rpId,
        challenge,
        allowCredentialIds: [created.credentialId],
      });
      const proof = toSignedApproval({
        publicKey: created.publicKey,
        assertion,
        challenge,
        origin: config.origin,
        expiresAt,
      });
      return relay(
        member,
        await buildAddPullKeyTransaction(await context(), {
          newKey: created.publicKey,
          approval,
          proof,
        }),
        { ownerSigns: true }
      );
    });

  const remove = (key: Uint8Array) =>
    run(`Remove ${short(bytesToHex(key))}`, async () => {
      const approval = await approvalByRegisteredKey(
        KeyChangeAction.Remove,
        key
      );
      return relay(
        member!,
        await buildRemovePullKeyTransaction(await context(), { key, approval }),
        { ownerSigns: true }
      );
    });

  const startRecovery = () =>
    run("Start recovery", async () => {
      const { key, proof } = await newKeyWithProof();
      return relay(
        member!,
        await buildStartPullKeyRecoveryTransaction(await context(), {
          newKey: key,
          proof,
        }),
        { ownerSigns: true }
      );
    });

  const cancelRecovery = () =>
    run("Cancel recovery", async () => {
      if (!state?.recovery) throw new Error("No recovery is pending");
      const approval = await approvalByRegisteredKey(
        KeyChangeAction.CancelRecovery,
        state.recovery.key
      );
      // Cancelling needs only a passkey: the wallet doesn't sign.
      return relay(
        member!,
        await buildCancelPullKeyRecoveryTransaction(await context(), {
          approval,
        }),
        { ownerSigns: false }
      );
    });

  const isStoredHere = (key: Uint8Array) =>
    stored.some((entry) => sameKey(hexToBytes(entry.publicKey), key));
  const disabled = busy !== null || !member || !config;

  return (
    <main className="mx-auto w-full max-w-3xl space-y-6 px-4 py-10 text-foreground">
      <header className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-muted">
          Dev only
        </p>
        <h1 className="text-2xl font-semibold">Pull keys</h1>
        <p className="text-sm text-muted">
          Register and change pull keys, the passkeys Bench&apos;s program
          checks before a pull. Sign in with X to act as yourself: your browser
          signs with your Turnkey wallet, then the relay adds{" "}
          <code>bench_payer</code>&apos;s signature. Dev members are signed by
          the dev signer instead. This page exists only in dev builds.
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
              disabled={busy !== null}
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
              Signed out. Signing in makes a new signing key in this browser and
              binds it to your X login.
            </p>
            <button
              className="rounded-lg bg-primary px-4 py-2 font-medium text-primary-foreground disabled:opacity-50"
              disabled={busy !== null}
              onClick={() => {
                setAuthError(null);
                startXSignIn("/dev/pull-keys").catch((error: unknown) =>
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
          running with <code>BENCH_DEV_MOCKS=1</code> and the relay&apos;s
          routes in place?
        </p>
      )}
      {originMismatch && (
        <p className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
          This page runs on {window.location.origin}, but the program accepts
          passkeys only from {config?.origin}. Open it there.
        </p>
      )}

      <section className="space-y-3 rounded-xl border border-border bg-card p-5">
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">Member</span>
          <select
            className="rounded-lg border border-input bg-background px-3 py-2"
            value={memberId}
            onChange={(event) => setSelectedId(event.target.value)}
            disabled={busy !== null || members.length === 0}
          >
            {members.length === 0 && (
              <option value="">
                No members: sign in with X, or run scripts/dev-members.ts
              </option>
            )}
            {members.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                @{candidate.handle}
                {candidate.kind === "session"
                  ? " (you, signed by Turnkey)"
                  : " (dev member, dev signer)"}
              </option>
            ))}
          </select>
        </label>
        {member && config && (
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted">Wallet</dt>
            <dd className="break-all font-mono">{member.wallet}</dd>
            <dt className="text-muted">pull_keys</dt>
            <dd className="break-all font-mono">{pullKeysAddress ?? "…"}</dd>
            <dt className="text-muted">Cluster</dt>
            <dd className="break-all font-mono">
              {config.cluster} ({config.rpcUrl})
            </dd>
            <dt className="text-muted">Passkeys for</dt>
            <dd className="font-mono">
              {config.rpId} · {config.origin}
            </dd>
          </dl>
        )}
      </section>

      <section className="space-y-4 rounded-xl border border-border bg-card p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">On-chain keys</h2>
          <button
            className="text-sm text-muted underline-offset-4 hover:underline disabled:opacity-50"
            onClick={() => void refresh()}
            disabled={!member || busy !== null}
          >
            Reload
          </button>
        </div>

        {accountError && (
          <p className="text-sm text-destructive">
            Couldn&apos;t read the account: {accountError}
          </p>
        )}
        {member && account === undefined && !accountError && (
          <p className="text-sm text-muted">Loading…</p>
        )}
        {account === null && (
          <div className="space-y-3">
            <p className="text-sm text-muted">
              No pull keys yet. The first passkey needs the wallet&apos;s
              signature.
            </p>
            <button
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
              onClick={register}
              disabled={disabled}
            >
              {busy === "Register first passkey"
                ? "Waiting for the passkey…"
                : "Register first passkey"}
            </button>
          </div>
        )}

        {account && state && (
          <div className="space-y-4">
            <ul className="space-y-2">
              {state.keys.map((key) => {
                const hex = bytesToHex(key);
                return (
                  <li
                    key={hex}
                    className="flex items-center justify-between gap-3 rounded-lg border border-border p-3"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-sm" title={hex}>
                        {short(hex)}
                      </p>
                      <p className="text-xs text-muted">
                        {isStoredHere(key)
                          ? "Created in this browser"
                          : "Created elsewhere"}
                      </p>
                    </div>
                    <button
                      className="rounded-lg border border-border px-3 py-1.5 text-sm disabled:opacity-50"
                      onClick={() => remove(key)}
                      disabled={disabled || state.keys.length <= 1}
                      title={
                        state.keys.length <= 1
                          ? "The last key can't be removed"
                          : undefined
                      }
                    >
                      Remove
                    </button>
                  </li>
                );
              })}
            </ul>
            <p className="text-sm text-muted">
              {state.keys.length} of 4 keys · counter{" "}
              {account.counter.toString()}
              {state.maturedRecovery &&
                " · a recovery's 7 days have passed: it replaces the keys at the next change"}
            </p>

            {state.recovery && (
              <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
                <p>
                  Recovery pending:{" "}
                  <span className="font-mono">
                    {short(bytesToHex(state.recovery.key))}
                  </span>{" "}
                  replaces every key on{" "}
                  {new Date(
                    state.recovery.takesEffectAt * 1000
                  ).toLocaleString()}
                  , unless a registered key cancels it.
                </p>
                <button
                  className="rounded-lg border border-border bg-background px-3 py-1.5 disabled:opacity-50"
                  onClick={cancelRecovery}
                  disabled={disabled}
                >
                  {busy === "Cancel recovery"
                    ? "Waiting for the passkey…"
                    : "Cancel recovery"}
                </button>
              </div>
            )}

            <div className="flex flex-wrap gap-3">
              <button
                className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
                onClick={add}
                disabled={disabled || state.keys.length >= 4}
              >
                {busy === "Add passkey"
                  ? "Waiting for the passkeys…"
                  : "Add passkey"}
              </button>
              <button
                className="rounded-lg border border-border px-4 py-2 text-sm disabled:opacity-50"
                onClick={startRecovery}
                disabled={disabled}
                title="Every passkey lost: the wallet alone sets a replacement that takes effect after 7 days"
              >
                {busy === "Start recovery"
                  ? "Waiting for the passkey…"
                  : "Start recovery"}
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="space-y-3 rounded-xl border border-border bg-card p-5">
        <h2 className="text-lg font-semibold">Transactions</h2>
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
                {entry.action}{" "}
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
