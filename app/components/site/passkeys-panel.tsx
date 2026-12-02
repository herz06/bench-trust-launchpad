"use client";

import { address } from "@solana/kit";
import { useEffect, useState } from "react";
import { useAccountSettings } from "@/app/lib/hooks/use-account-settings";
import { usePasskeyList } from "@/app/lib/hooks/use-passkey-list";
import { usePasskeys } from "@/app/lib/hooks/use-passkeys";
import { passkeysAvailable } from "@/app/lib/passkeys/browser";
import {
  pullKeyFollowUp,
  pullKeyFollowUpText,
} from "@/app/lib/passkeys/pull-key-follow-up";
import { noteReplaceIntent } from "@/app/lib/passkeys/replace-intent";
import {
  browserPasskeyNote,
  stopWaitingReplacement,
} from "@/app/lib/passkeys/settings-client";
import {
  localFormats as f,
  passkeySettingsMessage,
  readListAgainAfter,
  replaceBlocked,
  replacementWarning,
  replaceText,
  rowDates,
  rowMarks,
  signInPart,
  waitingDates,
  type SignInAction,
  type SignInPart,
  type SignInRow,
} from "@/app/lib/passkeys/settings-panel";
import { usablePullKeys } from "@/app/lib/pull/client";
import {
  cancelReplacement,
  setUpPasskey,
  startReplacement,
  type PasskeyChangeInput,
  type PasskeyClientDeps,
} from "@/app/lib/pull-keys/client";
import { bytesToHex } from "@/app/lib/pull-keys/encoding";
import {
  passkeyErrorMessage,
  passkeyMayBeRetried,
  runPasskeyAction,
  type PasskeyAction,
} from "@/app/lib/pull-keys/errors";
import {
  existingPasskey,
  knownPasskeysOf,
  pullKeysPart,
  type PullKeysPart,
  type SignInPasskey,
} from "@/app/lib/pull-keys/panel";
import { forgetMemberNotes } from "@/app/lib/session/member-notes";
import type { MePayload } from "@/app/lib/session/types";
import { Modal, useToast } from "./bench-ui";
import { useTransactionPopup } from "./transaction-popup-provider";

/** A moment on the chain's clock as the panel writes it: "Nov 19, 2026, 3:04 PM". */
const when = (unixSeconds: number) =>
  f.moment(new Date(unixSeconds * 1000).toISOString());

/** A line under a row's name may wrap: on a phone nothing of it is cut off. */
const LINE = { whiteSpace: "normal" } as const;

/**
 * "Replace my passkey": the member is signed out here, and signs in with X
 * again, where the passkey's step opens on the replacement
 * (replace-intent.ts; sign-in-steps.ts): the same path as a lost passkey's.
 */
async function startPasskeyReplacement(): Promise<void> {
  noteReplaceIntent();
  // Loaded here, not with the page: Turnkey's client is large.
  const turnkey = await import("@/app/lib/turnkey/client");
  await turnkey.signOut();
  forgetMemberNotes();
  await turnkey.startXSignIn("/settings");
}

/**
 * The member's passkey (docs/README__Bench.md, Settings;
 * docs/connections-and-approvals.md, Wallet authority). One per member
 * (decided 2026-11-28).
 *
 * - **The passkey** that signs in, with X, and whether it approves pulls.
 *   A new passkey that waits to replace it can be stopped here.
 * - **"Replace my passkey"**, for a new phone or computer, or a lost
 *   passkey: the same path as a lost passkey's, from a sign-in with X (the
 *   member is signed out here first), a code to their address, and 7 days,
 *   mailed with a stop link (app/lib/passkeys/settings-panel.ts:
 *   replaceText). Nothing a session alone can do: X and the mailbox are
 *   asked for, as for a lost passkey.
 * - **Pulls**, for a member of the network: the passkey is registered
 *   on-chain as it is (a "pull key"): set up once, and after a new passkey
 *   took over, replaced to follow it (7 days; pull-key-follow-up.ts). A
 *   replacement the member didn't start can be stopped here. The keys are
 *   read by the member's own browser from the chain; each change is made in
 *   this browser and relayed by Bench, which pays for it
 *   (app/lib/pull-keys/client.ts).
 */
export function PasskeysPanel({ me }: { me: MePayload }) {
  const passkeys = usePasskeyList();
  const account = useAccountSettings();
  // Pull keys are read for members of the network alone: nobody else has a
  // token, or anything a pull would be asked for.
  const wallet = me.network ? me.wallet : null;
  const chain = usePasskeys(wallet);
  const popup = useTransactionPopup();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [working, setWorking] = useState<SignInAction | "replace" | null>(null);
  const [problem, setProblem] = useState("");
  // The clock a waiting replacement is held against: read once the page is
  // shown, so the server's page and the browser's first one are the same.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // This browser's notes, read here, where the page is in the browser for
  // certain: the clock is.
  const known = now === null ? [] : browserPasskeyNote.known();
  const pullKeys =
    now === null || chain.state === undefined
      ? null
      : chain.state === null
        ? []
        : usablePullKeys(chain.state, BigInt(Math.floor(now / 1000))).map(
            (key) => bytesToHex(key)
          );
  const part = passkeys.list
    ? signInPart(passkeys.list, known, me.network ? pullKeys : null)
    : null;
  const passkey = part?.rows[0] ?? null;
  const pulls =
    now !== null && wallet && part && chain.state !== undefined
      ? pullKeysPart(chain.state, part.rows, now)
      : null;
  const followUp =
    now !== null && wallet
      ? pullKeyFollowUp(chain.state, passkey, now)
      : ({ kind: "none" } as const);
  // A browser that can't use passkeys at all (an app's own browser, often)
  // is told so, instead of being offered changes that can only fail.
  const promptable = now === null || passkeysAvailable();
  const busy = working !== null || popup.busy || !promptable;
  const blocked = replaceBlocked(account.settings, f);

  async function stop() {
    if (busy) return;
    setWorking("stop");
    setProblem("");
    try {
      await passkeys.keep(await stopWaitingReplacement());
      toast("The new passkey is stopped. Your passkey stays as it is.");
    } catch (cause) {
      setProblem(passkeySettingsMessage(cause, "stop"));
      if (readListAgainAfter(cause)) await passkeys.readAgain().catch(() => {});
    } finally {
      setWorking(null);
    }
  }

  async function replace() {
    if (busy || blocked) return;
    setAsking(false);
    setWorking("replace");
    setProblem("");
    try {
      // Leaves for X; only a failure to get there comes back here.
      await startPasskeyReplacement();
    } catch {
      setProblem(
        "The sign-in with X couldn't start. Sign in with X again, then choose “Lost your passkey?”."
      );
      setWorking(null);
    }
  }

  /** A change of the pull key, in the transaction pop-up. */
  function pullChange(
    action: PasskeyAction,
    label: string,
    done: string,
    act: (
      input: PasskeyChangeInput,
      deps: PasskeyClientDeps
    ) => Promise<unknown>
  ) {
    const config = chain.config;
    if (!config || !wallet || !part) return;
    // The sign-in passkey as Bench lists it: an approval's prompt then
    // offers the one that is the pull key by name.
    const knownPasskeys = knownPasskeysOf(part.rows);
    popup
      .run({
        label,
        run: (reached) =>
          runPasskeyAction(
            action,
            async (onStage) =>
              act(
                {
                  config,
                  wallet: address(wallet),
                  // The keys as the chain has them this moment: an approval
                  // names their counter, and fits no other.
                  state: await chain.readNow(),
                  knownPasskeys,
                },
                { onStage }
              ),
            reached
          ),
        explain: passkeyErrorMessage,
        mayRetry: passkeyMayBeRetried,
      })
      .then(
        () => toast(done),
        // The pop-up has said what went wrong.
        () => {}
      )
      // Whatever became of it, the chain is read again.
      .finally(() => void chain.refresh());
  }

  /** Your passkey's own "Activate passkey": the first pull key. */
  const useForPulls = (row: SignInPasskey) =>
    pullChange(
      "set_up",
      // The user's words, 2026-12-02: the button that leads here says it too.
      "Activate passkey",
      "Your passkey is fully set up.",
      (input, deps) =>
        setUpPasskey({ ...input, existing: existingPasskey(row) }, deps)
    );
  /** The pull key follows the passkey: its replacement, 7 days. */
  const followWith = (row: SignInPasskey) =>
    pullChange(
      "replace",
      "Make your passkey approve pulls",
      "The replacement has started. Your passkey approves pulls in 7 days.",
      (input, deps) =>
        startReplacement({ ...input, existing: existingPasskey(row) }, deps)
    );

  return (
    <>
      <PasskeyPanel
        part={part}
        readFailed={
          passkeys.error && !part
            ? passkeySettingsMessage(passkeys.error, "read")
            : null
        }
        problem={problem}
        working={working}
        busy={busy}
        promptable={promptable}
        network={me.network}
        hasWallet={wallet !== null}
        pulls={pulls}
        pullsFailed={chain.failed}
        pullsBusy={!chain.config}
        followUpText={pullKeyFollowUpText(followUp, when)}
        canFollow={followUp.kind === "start"}
        replaceBlocked={blocked}
        onStop={() => void stop()}
        onUseForPulls={useForPulls}
        onFollow={() => {
          if (followUp.kind === "start") followWith(followUp.passkey);
        }}
        onReplace={() => setAsking(true)}
        onStopReplacement={() =>
          pullChange(
            "cancel",
            "Stop the replacement",
            "The replacement is stopped.",
            cancelReplacement
          )
        }
      />

      <Modal
        open={asking}
        onClose={() => setAsking(false)}
        title="Replace your passkey?"
      >
        {part &&
          replaceText(part, me.network, f).map((text) => (
            <p key={text}>{text}</p>
          ))}
        <div className="modal-acts">
          <button
            type="button"
            className="btn rd"
            onClick={() => setAsking(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn primary rd"
            onClick={() => void replace()}
          >
            Continue with X
          </button>
        </div>
      </Modal>
    </>
  );
}

/**
 * The member's passkey: when it was made and last used, whether it is on
 * this device and approves pulls, a new passkey that waits to replace it,
 * and for a member of the network what approves their pulls.
 */
function PasskeyPanel({
  part,
  readFailed,
  problem,
  working,
  busy,
  promptable,
  network,
  hasWallet,
  pulls,
  pullsFailed,
  pullsBusy,
  followUpText,
  canFollow,
  replaceBlocked,
  onStop,
  onUseForPulls,
  onFollow,
  onReplace,
  onStopReplacement,
}: {
  part: SignInPart | null;
  /** What to say where the passkey couldn't be read; null otherwise. */
  readFailed: string | null;
  problem: string;
  working: SignInAction | "replace" | null;
  busy: boolean;
  /** This browser can use passkeys at all. */
  promptable: boolean;
  /** A member of the network: they have a token, and pulls to approve. */
  network: boolean;
  hasWallet: boolean;
  /** null until both the chain and Bench's answer have been read. */
  pulls: PullKeysPart | null;
  /** The last read of the chain didn't come through. */
  pullsFailed: boolean;
  /** A pull-key change can't start yet (the chain's settings aren't read). */
  pullsBusy: boolean;
  /** What the pull key's following the passkey says (pull-key-follow-up.ts); null for nothing. */
  followUpText: string | null;
  /** The pull key's replacement with the passkey can start. */
  canFollow: boolean;
  /** Why "Replace my passkey" can't start; null when it can. */
  replaceBlocked: string | null;
  onStop(): void;
  onUseForPulls(row: SignInRow): void;
  onFollow(): void;
  onReplace(): void;
  onStopReplacement(): void;
}) {
  // Pulls are shown once the chain has been read, for a network member's wallet.
  const shown = network && hasWallet && pulls !== null;
  const row = part?.rows[0] ?? null;
  // Only a first pull key is set up here; a later one comes only through a
  // replacement.
  const canUseForPulls = shown && pulls.kind === "none" && row !== null;
  const pullBusy = busy || pullsBusy;

  return (
    <div className="panel" id="passkeys">
      <div className="sec-head">
        <h3>Passkey</h3>
      </div>
      <p className="note" style={{ margin: 0 }}>
        Signing in to Bench takes your X account and your passkey. It stays on
        its device, which asks for your PIN, your fingerprint or your face.
        {network &&
          // The user's words, 2026-12-02: "fully set up" is a passkey that approves pulls; closing needs it first.
          " Once it is fully set up, it also approves a pull of your token's liquidity. Launching your token requires that first."}
      </p>
      {!promptable && (
        <p className="callout" role="status">
          This browser can&apos;t use passkeys, so they can&apos;t be changed
          here. Open Bench in Safari or Chrome.
        </p>
      )}
      {!part ? (
        <p className="note" style={{ margin: 0 }} role="status">
          {readFailed ?? "Loading…"}
        </p>
      ) : (
        <>
          {!row && !part.waiting ? (
            <p className="note" style={{ margin: 0 }}>
              You have no passkey yet. It is made when you sign in: sign out,
              then sign in with X again, and Bench asks for it right after X.
            </p>
          ) : (
            // My Token's close and pull link here (/settings#pulls): the
            // anchor stops clear of the sticky header, as the docs' headings do.
            <div
              className="st-rows"
              id="pulls"
              style={{ scrollMarginTop: 104 }}
            >
              {row && (
                <div className="st-row">
                  <div>
                    <b>{row.label}</b>
                    <small style={LINE}>{rowDates(row, f)}</small>
                    {rowMarks(row) && (
                      <small style={LINE}>{rowMarks(row)}</small>
                    )}
                  </div>
                  {canUseForPulls && (
                    <span className="st-row-acts">
                      <button
                        type="button"
                        className="btn primary"
                        disabled={pullBusy}
                        onClick={() => onUseForPulls(row)}
                      >
                        Activate passkey
                      </button>
                    </span>
                  )}
                </div>
              )}
              {part.waiting && (
                <div className="st-row">
                  <div>
                    <b>New passkey</b>
                    <small style={LINE}>{waitingDates(part.waiting, f)}</small>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={onStop}
                  >
                    {working === "stop" ? "Stopping…" : "Stop"}
                  </button>
                </div>
              )}
            </div>
          )}
          {part.replacement && (
            <div className="callout bad" role="status">
              {replacementWarning(part.replacement, f)}
            </div>
          )}
          {network && !hasWallet && (
            <Note text="Your wallet is still being created. Your passkey can be fully set up once it is there." />
          )}
          {network && hasWallet && !pulls && (
            <Note
              status
              text={
                pullsFailed
                  ? "Whether your passkey is fully set up can't be read right now. Trying again."
                  : "Reading whether your passkey is fully set up…"
              }
            />
          )}
          {shown && pulls.kind === "none" && row && (
            <Note text="Your passkey isn't fully set up yet. Activate it: your device asks you to confirm with it, and your wallet signs." />
          )}
          {shown && pulls.kind === "set_up" && (
            <>
              {pullsFailed && (
                <Note
                  status
                  text="Whether your passkey is fully set up can't be read right now. What is shown is what was read last."
                />
              )}
              {pulls.replacedAt !== null && !pulls.noneOfYours && (
                <div className="callout" role="status">
                  A replacement took effect on {when(pulls.replacedAt)}: your
                  passkey approves pulls now.
                </div>
              )}
              {followUpText && (
                <div
                  className={`callout${canFollow ? " bad" : ""}`}
                  role="status"
                >
                  {followUpText}
                  {canFollow && (
                    <div className="st-acts">
                      <button
                        type="button"
                        className="btn primary"
                        disabled={pullBusy}
                        onClick={onFollow}
                      >
                        Make it approve pulls
                      </button>
                    </div>
                  )}
                </div>
              )}
              {pulls.replacement && !pulls.replacement.signIn && (
                <div className="callout bad" role="status">
                  {`A replacement of the passkey that approves your pulls was started. On ${when(pulls.replacement.takesEffectAt)} a passkey that isn't yours becomes the one that approves pulls. Until then the passkey that approves pulls now keeps working, and can stop it. If you didn't start it, stop it now.`}
                  <div className="st-acts">
                    <button
                      type="button"
                      className="btn"
                      disabled={pullBusy}
                      onClick={onStopReplacement}
                    >
                      Stop the replacement
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
          {problem && (
            <p className="err" role="alert">
              {problem}
            </p>
          )}
          {row && (
            <>
              <div className="st-acts">
                <button
                  type="button"
                  className="btn"
                  disabled={busy || replaceBlocked !== null}
                  title={replaceBlocked ?? undefined}
                  onClick={onReplace}
                >
                  {working === "replace" ? "Going to X…" : "Replace my passkey"}
                </button>
              </div>
              <p className="note" style={{ margin: 0 }}>
                {replaceBlocked ??
                  "For a new phone or computer, or a lost passkey. It takes your X account, a code to your email and 7 days."}
              </p>
            </>
          )}
        </>
      )}
    </div>
  );
}

function Note({ text, status = false }: { text: string; status?: boolean }) {
  return (
    <p
      className="note"
      style={{ margin: 0 }}
      role={status ? "status" : undefined}
    >
      {text}
    </p>
  );
}
