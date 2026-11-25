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
  removeText,
  replacementWarning,
  rowDates,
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

/** A change that asks before it is made, or a passkey to pick for one. */
type Asking =
  /** Adding a sign-in passkey, asked only while a new one waits (the add stops it). */
  | { kind: "add" }
  | { kind: "remove"; row: SignInRow }
  /** Which sign-in passkey becomes the first pull key, or is added to pulls. */
  | { kind: "pick"; action: "set_up" | "add" }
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
  const candidates = pulls?.candidates ?? [];
  /** A passkey to set up or add: asked which, where there are several. */
  function choose(action: "set_up" | "add") {
    if (candidates.length === 1)
      (action === "set_up" ? setUp : addToPulls)(candidates[0]);
    else setAsking({ kind: "pick", action });
  }
  const closeAsking = () => setAsking(null);

  return (
    <>
      <SignInPanel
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
        onAdd={() => (part?.replacement ? setAsking({ kind: "add" }) : add())}
        onRemove={(row) => setAsking({ kind: "remove", row })}
        onStop={stop}
      />
      {me.network && (
        <PullsPanel
          hasWallet={wallet !== null}
          pulls={pulls}
          failed={chain.failed}
          listFailed={Boolean(passkeys.error) && !part}
          busy={busy || !chain.config}
          onSetUp={() => choose("set_up")}
          onAdd={() => choose("add")}
          onReplace={() => setAsking({ kind: "replace" })}
          onRemove={(row) => setAsking({ kind: "remove_pull", row })}
          onStop={() =>
            pullChange(
              "cancel",
              "Stop the replacement",
              "The replacement is stopped.",
              cancelReplacement
            )
          }
        />
      )}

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
        open={asking?.kind === "pick"}
        onClose={closeAsking}
        title="Which passkey?"
      >
        <p>
          {asking?.kind === "pick" && asking.action === "add"
            ? "Pick the passkey to add to pulls. One of the passkeys that approve pulls approves it first, then the one you pick confirms."
            : "Pick the passkey your pulls will use. Your device asks you to confirm with it, and your wallet signs."}
        </p>
        <CandidateRows
          candidates={candidates}
          act={
            asking?.kind === "pick" && asking.action === "add" ? "Add" : "Use"
          }
          onPick={(passkey) => {
            if (asking?.kind !== "pick") return;
            const { action } = asking;
            closeAsking();
            (action === "set_up" ? setUp : addToPulls)(passkey);
          }}
        />
        <div className="modal-acts">
          <button type="button" className="btn rd" onClick={closeAsking}>
            Cancel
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

/** The sign-in passkeys: every member's. */
function SignInPanel({
  part,
  readFailed,
  problem,
  working,
  busy,
  promptable,
  onAdd,
  onRemove,
  onStop,
}: {
  part: SignInPart | null;
  /** What to say where the list couldn't be read; null otherwise. */
  readFailed: string | null;
  problem: string;
  working: SignInAction | null;
  busy: boolean;
  /** This browser can use passkeys at all. */
  promptable: boolean;
  onAdd(): void;
  onRemove(row: SignInRow): void;
  onStop(): void;
}) {
  return (
    <div className="panel" id="passkeys">
      <div className="sec-head">
        <h3>Passkeys</h3>
      </div>
      <p className="note" style={{ margin: 0 }}>
        Signing in to Bench takes your X account and one of your passkeys. Each
        passkey stays on its device, which asks for your PIN, your fingerprint
        or your face.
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
          {part.rows.length === 0 && !part.waiting ? (
            <p className="note" style={{ margin: 0 }}>
              You have no passkey yet. It is made when you sign in: sign out,
              then sign in with X again, and Bench asks for it right after X.
            </p>
          ) : (
            <div className="st-rows">
              {part.rows.map((row) => {
                const marks = rowMarks(row);
                return (
                  <div key={row.id} className="st-row">
                    <div>
                      <b>{row.label}</b>
                      <small style={LINE}>{rowDates(row, f)}</small>
                      {marks && <small style={LINE}>{marks}</small>}
                    </div>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy || !part.canRemove}
                      title={
                        part.canRemove
                          ? undefined
                          : "Your only passkey can't be removed"
                      }
                      onClick={() => onRemove(row)}
                    >
                      Remove
                    </button>
                  </div>
                );
              })}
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
          {problem && (
            <p className="err" role="alert">
              {problem}
            </p>
          )}
          {(part.rows.length > 0 || part.waiting) && (
            <div className="st-acts">
              <button
                type="button"
                className="btn primary"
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

/** A quiet line of the pull-key panel. */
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

/** Which of the member's sign-in passkeys approve pulls: a network member's. */
function PullsPanel({
  hasWallet,
  pulls,
  failed,
  listFailed,
  busy,
  onSetUp,
  onAdd,
  onReplace,
  onRemove,
  onStop,
}: {
  hasWallet: boolean;
  /** null until both the chain and Bench's list have been read. */
  pulls: PullKeysPart | null;
  /** The last read of the chain didn't come through. */
  failed: boolean;
  /** Bench's list of the passkeys couldn't be read. */
  listFailed: boolean;
  busy: boolean;
  onSetUp(): void;
  onAdd(): void;
  onReplace(): void;
  onRemove(row: PullKeyRow): void;
  onStop(): void;
}) {
  return (
    // My Token's close and pull link here (/settings#pulls): the anchor stops
    // clear of the sticky header, as the docs' headings do.
    <div className="panel" id="pulls" style={{ scrollMarginTop: 104 }}>
      <div className="sec-head">
        <h3>Passkeys for pulls</h3>
      </div>
      <Note text="A pull of your token's liquidity is approved with one of your passkeys. Closing your trusted sale needs one set up for pulls, but doesn't ask for it." />
      {!hasWallet ? (
        <Note text="Your wallet is still being created. Try again in a moment." />
      ) : !pulls ? (
        <Note
          status
          text={
            failed
              ? "Your passkeys for pulls can't be read right now. Trying again."
              : listFailed
                ? "Your passkeys can't be read right now. Trying again."
                : "Loading…"
          }
        />
      ) : pulls.kind === "none" ? (
        <>
          <Note
            text={
              pulls.candidates.length === 0
                ? "Your passkey is made when you sign in: sign out, then sign in with X again. Pulls use it."
                : "None of your passkeys approves pulls yet. Set one up for pulls: your device asks you to confirm with it, and your wallet signs."
            }
          />
          <div className="st-acts">
            <button
              type="button"
              className="btn primary"
              disabled={busy || pulls.candidates.length === 0}
              onClick={onSetUp}
            >
              Use your passkey for pulls
            </button>
          </div>
        </>
      ) : (
        <>
          {failed && (
            <Note
              status
              text="Your passkeys for pulls can't be read right now. What is shown is what was read last."
            />
          )}
          <div className="st-rows">
            {pulls.rows.map((row) => (
              <div key={bytesToHex(row.key)} className="st-row">
                <div>
                  <b>{row.label}</b>
                  <small className="mono" style={LINE}>
                    {row.mark}
                    {row.here ? " · on this device" : ""}
                  </small>
                  {!row.signIn && (
                    <small style={LINE}>
                      Not one of your passkeys above: it approves pulls only
                    </small>
                  )}
                </div>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || !pulls.canRemove}
                  title={
                    pulls.canRemove
                      ? undefined
                      : "The only passkey for pulls can't be removed"
                  }
                  onClick={() => onRemove(row)}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
          {pulls.replacedAt !== null && (
            <div className="callout" role="status">
              A replacement took effect on {when(pulls.replacedAt)}.{" "}
              {pulls.rows[0]?.label ?? "The passkey above"} is the only passkey
              that approves pulls now.
            </div>
          )}
          {pulls.replacement && (
            <div
              className={`callout${pulls.replacement.signIn ? "" : " bad"}`}
              role="status"
            >
              {pulls.replacement.signIn
                ? `${pulls.replacement.signIn.label} replaces the passkeys above on ${when(pulls.replacement.takesEffectAt)}. Until then they keep working, and any of them can stop it.`
                : `A replacement of the passkeys above was started. On ${when(pulls.replacement.takesEffectAt)} a passkey that isn't one of yours becomes the only one that approves pulls. Until then the passkeys above keep working, and any of them can stop it. If you didn't start it, stop it now.`}
              <div className="st-acts">
                <button
                  type="button"
                  className={`btn${pulls.replacement.signIn ? "" : " primary"}`}
                  disabled={busy}
                  onClick={onStop}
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
                : "None of your passkeys approves pulls, so you can't pull. If you still have one of the passkeys above, add one of yours with it. If you don't, replace them with one of yours: that takes 7 days."}
              {pulls.canReplace && (
                <div className="st-acts">
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={onReplace}
                  >
                    Replace them
                  </button>
                </div>
              )}
            </div>
          )}
          {pulls.candidates.length > 0 && (
            <>
              <div className="st-acts">
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy || !pulls.canAdd}
                  title={
                    pulls.canAdd
                      ? undefined
                      : "A wallet has at most 4 passkeys for pulls"
                  }
                  onClick={onAdd}
                >
                  {pulls.candidates.length === 1
                    ? `Add ${pulls.candidates[0].label} to pulls`
                    : "Add a passkey to pulls"}
                </button>
              </div>
              <Note text="Adding asks for one of the passkeys above first, then for the one you add." />
            </>
          )}
          {!pulls.noneOfYours && pulls.canReplace && (
            <p className="note" style={{ margin: 0 }}>
              Lost the passkeys above? Replace them with one of yours: it takes
              7 days.{" "}
              <button
                type="button"
                className="st-link"
                disabled={busy}
                onClick={onReplace}
              >
                Replace them
              </button>
            </p>
          )}
        </>
      )}
    </div>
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
