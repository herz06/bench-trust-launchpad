"use client";

import { address } from "@solana/kit";
import { useEffect, useState } from "react";
import { usePasskeyList } from "@/app/lib/hooks/use-passkey-list";
import { usePasskeys } from "@/app/lib/hooks/use-passkeys";
import { passkeysAvailable } from "@/app/lib/passkeys/browser";
import {
  addSignInPasskey,
  browserPasskeyNote,
  removeSignInPasskey,
  stopWaitingReplacement,
} from "@/app/lib/passkeys/settings-client";
import {
  addText,
  localFormats as f,
  passkeySettingsMessage,
  readListAgainAfter,
  removeBlocked,
  removeText,
  replacementWarning,
  rowDates,
  rowHold,
  rowMarks,
  signInPart,
  waitingDates,
  type SignInAction,
  type SignInPart,
  type SignInRow,
} from "@/app/lib/passkeys/settings-panel";
import type { PasskeyList } from "@/app/lib/passkeys/wire";
import { usablePullKeys } from "@/app/lib/pull/client";
import {
  addPasskey,
  browserPasskeyMemory,
  cancelReplacement,
  removePasskey,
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
  pullKeysPart,
  removalWarning,
  withSignInPasskeys,
  type PullKeyRow,
  type PullKeysPart,
  type SignInPasskey,
} from "@/app/lib/pull-keys/panel";
import type { MePayload } from "@/app/lib/session/types";
import { Modal, useToast } from "./bench-ui";
import { useTransactionPopup } from "./transaction-popup-provider";

/** A moment on the chain's clock as the panel writes it: "Nov 19, 2026, 3:04 PM". */
const when = (unixSeconds: number) =>
  f.moment(new Date(unixSeconds * 1000).toISOString());

/** A line under a row's name may wrap: on a phone nothing of it is cut off. */
const LINE = { whiteSpace: "normal" } as const;

/** A change that asks before it is made. */
type Asking =
  /** Adding a sign-in passkey, asked only while a new one waits (the add stops it). */
  | { kind: "add" }
  | { kind: "remove"; row: SignInRow }
  /** Replacing the pull keys: with which sign-in passkey, and whether at all. */
  | { kind: "replace" }
  | { kind: "remove_pull"; row: PullKeyRow }
  | null;

/**
 * The member's passkeys (docs/README__Bench.md, Settings;
 * docs/connections-and-approvals.md, Wallet authority).
 *
 * - **Passkeys**, for every member: the passkeys that sign in, with X.
 *   Adding one is approved by a current one, removing one too (never the
 *   last), and a new passkey that waits after every passkey was lost can be
 *   stopped here. Bench's server keeps them (app/lib/passkeys/).
 * - **Passkeys for pulls**, for a member of the network: which of those
 *   passkeys approve a pull. A sign-in passkey is registered on-chain as it
 *   is (a "pull key"): set up, added, removed from pulls, a replacement of
 *   the pull keys that takes 7 days, and stopping one. The keys are read by
 *   the member's own browser from the chain; each change is made in this
 *   browser and relayed by Bench, which pays for it
 *   (app/lib/pull-keys/client.ts).
 *
 * What the panels show is worked out in app/lib/passkeys/settings-panel.ts
 * and app/lib/pull-keys/panel.ts.
 */
export function PasskeysPanel({ me }: { me: MePayload }) {
  const passkeys = usePasskeyList();
  // Pull keys are read for members of the network alone: nobody else has a
  // token, or anything a pull would be asked for.
  const wallet = me.network ? me.wallet : null;
  const chain = usePasskeys(wallet);
  const popup = useTransactionPopup();
  const toast = useToast();
  const [asking, setAsking] = useState<Asking>(null);
  const [working, setWorking] = useState<SignInAction | null>(null);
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
  const pulls =
    now !== null && wallet && part && chain.state !== undefined
      ? pullKeysPart(
          chain.state,
          part.rows,
          browserPasskeyMemory.known(wallet),
          now
        )
      : null;
  // A browser that can't use passkeys at all (an app's own browser, often)
  // is told so, instead of being offered changes that can only fail.
  const promptable = now === null || passkeysAvailable();
  const busy = working !== null || popup.busy || !promptable;

  /** A change of the sign-in passkeys: its answer is the list as it stands. */
  async function signInChange(
    action: SignInAction,
    run: () => Promise<PasskeyList>,
    done: string
  ) {
    if (busy) return;
    setWorking(action);
    setProblem("");
    try {
      await passkeys.keep(await run());
      toast(done);
    } catch (cause) {
      setProblem(passkeySettingsMessage(cause, action));
      if (readListAgainAfter(cause)) await passkeys.readAgain().catch(() => {});
    } finally {
      setWorking(null);
    }
  }

  const add = () =>
    void signInChange(
      "add",
      () => addSignInPasskey(),
      "Your new passkey is added."
    );
  const stop = () =>
    void signInChange(
      "stop",
      () => stopWaitingReplacement(),
      "The new passkey is stopped. Your passkeys stay as they are."
    );

  /** A change of the pull keys, in the transaction pop-up. */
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
    // The sign-in passkeys beside this browser's note: an approval's prompt
    // then offers those that are pull keys by name.
    const memory = withSignInPasskeys(browserPasskeyMemory, part.rows);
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
                  userName: `${me.handle} (Bench)`,
                },
                { onStage, memory }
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

  const setUp = (passkey: SignInPasskey) =>
    pullChange(
      "set_up",
      "Use your passkey for pulls",
      `${passkey.label} approves pulls now.`,
      (input, deps) =>
        setUpPasskey({ ...input, existing: existingPasskey(passkey) }, deps)
    );
  const addToPulls = (passkey: SignInPasskey) =>
    pullChange(
      "add",
      `Add ${passkey.label} to pulls`,
      `${passkey.label} approves pulls now.`,
      (input, deps) =>
        addPasskey({ ...input, existing: existingPasskey(passkey) }, deps)
    );
  const replaceWith = (passkey: SignInPasskey) =>
    pullChange(
      "replace",
      "Replace the passkeys for pulls",
      "The replacement has started. It takes effect in 7 days.",
      (input, deps) =>
        startReplacement({ ...input, existing: existingPasskey(passkey) }, deps)
    );
  // A passkey added less than 7 days ago gets no approval from Bench for
  // pulls yet: it isn't offered to replace them with.
  const held = (passkey: SignInPasskey) =>
    part?.rows.some((row) => row.id === passkey.id && row.approvesFrom) ??
    false;
  const candidates = (pulls?.candidates ?? []).filter(
    (passkey) => !held(passkey)
  );
  /** A passkey's own "Use for pulls": the first pull key is set up, a later one added. */
  const useForPulls = (passkey: SignInPasskey) =>
    (pulls?.kind === "set_up" ? addToPulls : setUp)(passkey);
  const closeAsking = () => setAsking(null);

  return (
    <>
      <PasskeyListPanel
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
        pulls={
          pulls?.kind === "set_up"
            ? {
                ...pulls,
                canReplace: pulls.canReplace && candidates.length > 0,
              }
            : pulls
        }
        pullsFailed={chain.failed}
        pullsBusy={!chain.config}
        onAdd={() => (part?.replacement ? setAsking({ kind: "add" }) : add())}
        onRemove={(row) => setAsking({ kind: "remove", row })}
        onStop={stop}
        onUseForPulls={useForPulls}
        onRemoveFromPulls={(row) => setAsking({ kind: "remove_pull", row })}
        onReplace={() => setAsking({ kind: "replace" })}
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
        open={asking?.kind === "add"}
        onClose={closeAsking}
        title="Add a passkey?"
      >
        {part && addText(part, f).map((text) => <p key={text}>{text}</p>)}
        <div className="modal-acts">
          <button type="button" className="btn rd" onClick={closeAsking}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary rd"
            onClick={() => {
              closeAsking();
              add();
            }}
          >
            Add a passkey
          </button>
        </div>
      </Modal>
      <Modal
        open={asking?.kind === "remove"}
        onClose={closeAsking}
        title={
          asking?.kind === "remove" ? `Remove ${asking.row.label}?` : "Remove?"
        }
      >
        {asking?.kind === "remove" &&
          part &&
          removeText(part, asking.row, f).map((text) => (
            <p key={text}>{text}</p>
          ))}
        <div className="modal-acts">
          <button type="button" className="btn rd" onClick={closeAsking}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary rd"
            onClick={() => {
              if (asking?.kind !== "remove") return;
              const { row } = asking;
              closeAsking();
              void signInChange(
                "remove",
                () => removeSignInPasskey(row.id),
                "The passkey is removed."
              );
            }}
          >
            Remove
          </button>
        </div>
      </Modal>
      <Modal
        open={asking?.kind === "replace"}
        onClose={closeAsking}
        title={
          candidates.length === 1
            ? `Replace them with ${candidates[0].label}?`
            : "Replace the passkeys for pulls?"
        }
      >
        <p>
          This is for when you can&apos;t use any of the passkeys that approve
          pulls now. In 7 days{" "}
          {candidates.length === 1
            ? candidates[0].label
            : "the passkey you pick"}{" "}
          becomes the only one that does. Until then those passkeys keep
          working, and any of them can stop the replacement. Bench mails your
          confirmed address that it has started.
        </p>
        {candidates.length > 1 && (
          <CandidateRows
            candidates={candidates}
            act="Use"
            onPick={(passkey) => {
              closeAsking();
              replaceWith(passkey);
            }}
          />
        )}
        <div className="modal-acts">
          <button type="button" className="btn rd" onClick={closeAsking}>
            Cancel
          </button>
          {candidates.length === 1 && (
            <button
              type="button"
              className="btn primary rd"
              onClick={() => {
                closeAsking();
                replaceWith(candidates[0]);
              }}
            >
              Start the replacement
            </button>
          )}
        </div>
      </Modal>
      <Modal
        open={asking?.kind === "remove_pull"}
        onClose={closeAsking}
        title={
          asking?.kind === "remove_pull"
            ? `Remove ${asking.row.label} from pulls?`
            : "Remove from pulls?"
        }
      >
        <p>
          It can no longer approve a pull afterwards
          {asking?.kind === "remove_pull" && asking.row.signIn
            ? ", though you can still sign in with it"
            : ""}
          . One of the passkeys that approve pulls approves the removal, this
          one included.
        </p>
        {asking?.kind === "remove_pull" &&
          pulls?.kind === "set_up" &&
          removalWarning(pulls, asking.row) && (
            <p className="callout bad" role="note">
              {removalWarning(pulls, asking.row)}
            </p>
          )}
        <div className="modal-acts">
          <button type="button" className="btn rd" onClick={closeAsking}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary rd"
            onClick={() => {
              if (asking?.kind !== "remove_pull") return;
              const { row } = asking;
              closeAsking();
              pullChange(
                "remove",
                `Remove ${row.label} from pulls`,
                `${row.label} no longer approves pulls.`,
                (input, deps) => removePasskey(input, row.key, deps)
              );
            }}
          >
            Remove
          </button>
        </div>
      </Modal>
    </>
  );
}

/**
 * The member's passkeys, in one list: every passkey says whether it approves
 * pulls, and one that doesn't has its own "Use for pulls" (the user,
 * 2026-11-25: two panels read as two kinds of passkey, where a member has
 * one). For a member of the network, a pull key that is none of the sign-in
 * passkeys has a row of its own, and the replacement of the pull keys and
 * its warnings sit under the list.
 */
function PasskeyListPanel({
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
  onAdd,
  onRemove,
  onStop,
  onUseForPulls,
  onRemoveFromPulls,
  onReplace,
  onStopReplacement,
}: {
  part: SignInPart | null;
  /** What to say where the list couldn't be read; null otherwise. */
  readFailed: string | null;
  problem: string;
  working: SignInAction | null;
  busy: boolean;
  /** This browser can use passkeys at all. */
  promptable: boolean;
  /** A member of the network: they have a token, and pulls to approve. */
  network: boolean;
  hasWallet: boolean;
  /** null until both the chain and Bench's list have been read. */
  pulls: PullKeysPart | null;
  /** The last read of the chain didn't come through. */
  pullsFailed: boolean;
  /** A pull-key change can't start yet (the chain's settings aren't read). */
  pullsBusy: boolean;
  onAdd(): void;
  onRemove(row: SignInRow): void;
  onStop(): void;
  onUseForPulls(passkey: SignInPasskey): void;
  onRemoveFromPulls(row: PullKeyRow): void;
  onReplace(): void;
  onStopReplacement(): void;
}) {
  // Pulls are shown once the chain has been read, for a network member's wallet.
  const shown = network && hasWallet && pulls !== null;
  const pullRows = shown && pulls.kind === "set_up" ? pulls.rows : [];
  const pullRowOf = (row: SignInRow) =>
    pullRows.find((pullRow) => pullRow.signIn?.id === row.id) ?? null;
  const others = pullRows.filter((pullRow) => pullRow.signIn === null);
  const canRemoveFromPulls =
    shown && pulls.kind === "set_up" && pulls.canRemove;
  const canUseForPulls = shown && (pulls.kind === "none" || pulls.canAdd);
  const pullBusy = busy || pullsBusy;
  const onlyOne = "The only passkey for pulls can't be removed";

  return (
    <div className="panel" id="passkeys">
      <div className="sec-head">
        <h3>Passkeys</h3>
      </div>
      <p className="note" style={{ margin: 0 }}>
        Signing in to Bench takes your X account and one of your passkeys. Each
        passkey stays on its device, which asks for your PIN, your fingerprint
        or your face.
        {network &&
          " A pull of your token's liquidity is approved with a passkey that is set up for pulls: closing your trusted sale needs one, but doesn't ask for it."}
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
          {part.rows.length === 0 && !part.waiting && others.length === 0 ? (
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
              {part.rows.map((row) => {
                const marks = rowMarks(row);
                const hold = rowHold(row, f);
                const blocked = removeBlocked(part, row);
                const pullRow = pullRowOf(row);
                return (
                  <div key={row.id} className="st-row">
                    <div>
                      <b>{row.label}</b>
                      <small style={LINE}>{rowDates(row, f)}</small>
                      {marks && <small style={LINE}>{marks}</small>}
                      {hold && <small style={LINE}>{hold}</small>}
                      {pullRow && (
                        <small style={LINE}>
                          <button
                            type="button"
                            className="st-link"
                            disabled={pullBusy || !canRemoveFromPulls}
                            title={canRemoveFromPulls ? undefined : onlyOne}
                            onClick={() => onRemoveFromPulls(pullRow)}
                          >
                            Remove from pulls
                          </button>
                        </small>
                      )}
                    </div>
                    <span className="st-row-acts">
                      {shown && !pullRow && (
                        <button
                          type="button"
                          className="btn primary"
                          disabled={
                            pullBusy || !canUseForPulls || hold !== null
                          }
                          title={
                            hold
                              ? "A new passkey approves pulls only 7 days after it was added"
                              : canUseForPulls
                                ? undefined
                                : "A wallet has at most 4 passkeys for pulls"
                          }
                          onClick={() => onUseForPulls(row)}
                        >
                          Use for pulls
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn"
                        disabled={busy || blocked !== null}
                        title={blocked ?? undefined}
                        onClick={() => onRemove(row)}
                      >
                        Remove
                      </button>
                    </span>
                  </div>
                );
              })}
              {others.map((pullRow) => (
                <div key={bytesToHex(pullRow.key)} className="st-row">
                  <div>
                    <b>{pullRow.label}</b>
                    <small className="mono" style={LINE}>
                      {pullRow.mark}
                      {pullRow.here ? " · on this device" : ""}
                    </small>
                    <small style={LINE}>
                      Approves pulls only: you don&apos;t sign in with it
                    </small>
                  </div>
                  <span className="st-row-acts">
                    <button
                      type="button"
                      className="btn"
                      disabled={pullBusy || !canRemoveFromPulls}
                      title={canRemoveFromPulls ? undefined : onlyOne}
                      onClick={() => onRemoveFromPulls(pullRow)}
                    >
                      Remove from pulls
                    </button>
                  </span>
                </div>
              ))}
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
            <Note text="Your wallet is still being created. Pulls can be set up once it is there." />
          )}
          {network && hasWallet && !pulls && (
            <Note
              status
              text={
                pullsFailed
                  ? "Which passkeys approve pulls can't be read right now. Trying again."
                  : "Reading which passkeys approve pulls…"
              }
            />
          )}
          {shown && pulls.kind === "none" && part.rows.length > 0 && (
            <Note text="None of your passkeys approves pulls yet. Use one for pulls: your device asks you to confirm with it, and your wallet signs." />
          )}
          {shown && pulls.kind === "set_up" && (
            <>
              {pullsFailed && (
                <Note
                  status
                  text="Which passkeys approve pulls can't be read right now. What is shown is what was read last."
                />
              )}
              {pulls.replacedAt !== null && (
                <div className="callout" role="status">
                  A replacement took effect on {when(pulls.replacedAt)}.{" "}
                  {pulls.rows[0]?.label ?? "One passkey"} is the only passkey
                  that approves pulls now.
                </div>
              )}
              {pulls.replacement && (
                <div
                  className={`callout${pulls.replacement.signIn ? "" : " bad"}`}
                  role="status"
                >
                  {pulls.replacement.signIn
                    ? `${pulls.replacement.signIn.label} replaces the passkeys that approve pulls on ${when(pulls.replacement.takesEffectAt)}. Until then they keep working, and any of them can stop it. If you didn't start this, stop it now.`
                    : `A replacement of the passkeys that approve pulls was started. On ${when(pulls.replacement.takesEffectAt)} a passkey that isn't one of yours becomes the only one that approves pulls. Until then the passkeys that approve pulls keep working, and any of them can stop it. If you didn't start it, stop it now.`}
                  <div className="st-acts">
                    <button
                      type="button"
                      className={`btn${pulls.replacement.signIn ? "" : " primary"}`}
                      disabled={pullBusy}
                      onClick={onStopReplacement}
                    >
                      Stop the replacement
                    </button>
                  </div>
                </div>
              )}
              {pulls.noneOfYours && !pulls.replacement?.signIn && (
                <div className="callout bad" role="status">
                  {pulls.candidates.length === 0
                    ? "None of your passkeys approves pulls, so you can't pull. Your passkey is made when you sign in: sign out, then sign in with X again."
                    : "None of your passkeys approves pulls, so you can't pull. If you still have a passkey that approves pulls, use it to add one of yours. If you don't, replace them with one of yours: that takes 7 days."}
                  {pulls.canReplace && (
                    <div className="st-acts">
                      <button
                        type="button"
                        className="btn"
                        disabled={pullBusy}
                        onClick={onReplace}
                      >
                        Replace them
                      </button>
                    </div>
                  )}
                </div>
              )}
              {!pulls.noneOfYours && pulls.candidates.length > 0 && (
                <Note text="Using another passkey for pulls asks for one that approves pulls first, then for the one you add." />
              )}
              {!pulls.noneOfYours && pulls.canReplace && (
                <p className="note" style={{ margin: 0 }}>
                  Lost every passkey that approves pulls? Replace them with one
                  of yours: it takes 7 days.{" "}
                  <button
                    type="button"
                    className="st-link"
                    disabled={pullBusy}
                    onClick={onReplace}
                  >
                    Replace them
                  </button>
                </p>
              )}
            </>
          )}
          {problem && (
            <p className="err" role="alert">
              {problem}
            </p>
          )}
          {(part.rows.length > 0 || part.waiting) && (
            <div className="st-acts">
              <button
                type="button"
                className={
                  // Beside the rows' own "Use for pulls", adding is the quieter button.
                  shown && part.rows.some((row) => !pullRowOf(row))
                    ? "btn"
                    : "btn primary"
                }
                disabled={busy || !part.canAdd}
                title={
                  part.canAdd
                    ? undefined
                    : "You have 4 passkeys, the most there can be"
                }
                onClick={onAdd}
              >
                {working === "add" ? "Adding…" : "Add a passkey"}
              </button>
            </div>
          )}
          {part.rows.length === 1 && part.canAdd && (
            <p className="note" style={{ margin: 0 }}>
              A second passkey on another device, such as your phone, lets you
              sign in if this one is lost.
            </p>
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

/** The sign-in passkeys a pull-key change can use, each with its button. */
function CandidateRows({
  candidates,
  act,
  onPick,
}: {
  candidates: readonly SignInPasskey[];
  act: string;
  onPick(passkey: SignInPasskey): void;
}) {
  return (
    <div className="st-rows">
      {candidates.map((passkey) => (
        <div key={passkey.id} className="st-row">
          <div>
            <b>{passkey.label}</b>
            {passkey.here && <small style={LINE}>On this device</small>}
          </div>
          <button
            type="button"
            className="btn primary"
            onClick={() => onPick(passkey)}
          >
            {act}
          </button>
        </div>
      ))}
    </div>
  );
}
