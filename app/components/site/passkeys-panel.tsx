"use client";

import { address } from "@solana/kit";
import { useEffect, useState } from "react";
import { usePasskeys } from "@/app/lib/hooks/use-passkeys";
import {
  addPasskey,
  browserPasskeyMemory,
  cancelReplacement,
  removePasskey,
  setUpPasskey,
  startReplacement,
  type PasskeyChangeInput,
  type PasskeyClientDeps,
  type RememberedPasskey,
} from "@/app/lib/pull-keys/client";
import {
  passkeyErrorMessage,
  passkeyMayBeRetried,
  runPasskeyAction,
  type PasskeyAction,
} from "@/app/lib/pull-keys/errors";
import {
  passkeysPanel,
  removalWarning,
  type PasskeyRow,
} from "@/app/lib/pull-keys/panel";
import type { MePayload } from "@/app/lib/session/types";
import { Modal, useToast } from "./bench-ui";
import { useTransactionPopup } from "./transaction-popup-provider";

/** A moment as the panel writes it: "Nov 19, 2026, 3:04 PM". */
const when = (unixSeconds: number) =>
  new Date(unixSeconds * 1000).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });

/** A change that asks before it is made: removing a passkey, or replacing them all. */
type Asking = { kind: "remove"; row: PasskeyRow } | { kind: "replace" } | null;

/**
 * The member's passkeys (docs/README__Bench.md, Settings;
 * docs/connections-and-approvals.md, Wallet authority 2 to 4).
 *
 * A passkey is only ever asked for to pull liquidity. It is set up here:
 * the first one, up to three more, removing one (never the last), and for
 * someone who has lost every passkey a replacement, which takes effect
 * after 7 days and which any passkey still held can stop.
 *
 * The keys are read by the member's own browser from the chain; each
 * change is made in this browser and relayed by Bench, which pays for it
 * (app/lib/pull-keys/client.ts). What the panel shows is worked out in
 * app/lib/pull-keys/panel.ts.
 */
export function PasskeysPanel({ me }: { me: MePayload }) {
  const wallet = me.wallet;
  const { config, state, failed, readNow, refresh } = usePasskeys(wallet);
  const popup = useTransactionPopup();
  const toast = useToast();
  const [asking, setAsking] = useState<Asking>(null);
  // The clock a waiting replacement is held against: read once the page is
  // shown, so the server's page and the browser's first one are the same.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  function change(
    action: PasskeyAction,
    label: string,
    done: string,
    act: (
      input: PasskeyChangeInput,
      deps: PasskeyClientDeps
    ) => Promise<unknown>
  ) {
    if (!config || !wallet) return;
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
                  state: await readNow(),
                  userName: `${me.handle} (Bench)`,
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
      .finally(() => void refresh());
  }

  const head = (
    <>
      <div className="sec-head">
        <h3>Passkeys</h3>
      </div>
      <p className="note" style={{ margin: 0 }}>
        A passkey is what pulling liquidity asks for. Changing your passkeys
        here asks for one of them too. Closing your trusted sale needs one to be
        set up, though closing itself doesn&apos;t ask for it.
      </p>
    </>
  );

  if (!me.network)
    return (
      <div className="panel">
        {head}
        <p className="note" style={{ margin: 0 }}>
          Passkeys are for members of the network. Until someone has invited
          you, you have no token, and nothing a passkey would be asked for.
        </p>
      </div>
    );
  if (!wallet)
    return (
      <div className="panel">
        {head}
        <p className="note" style={{ margin: 0 }}>
          Your wallet is still being created. Try again in a moment.
        </p>
      </div>
    );
  if (state === undefined || now === null)
    return (
      <div className="panel">
        {head}
        <p className="note" style={{ margin: 0 }} role="status">
          {failed
            ? "Your passkeys can't be read right now. Trying again."
            : "Loading…"}
        </p>
      </div>
    );

  // This browser's note of the passkeys it made. Read here, where the page
  // is in the browser for certain: the keys and the clock are.
  const remembered: RememberedPasskey[] = browserPasskeyMemory.known(wallet);
  const panel = passkeysPanel(state, remembered, now);
  const busy = popup.busy || !config;

  return (
    <div className="panel">
      {head}
      {failed && (
        <p className="note" style={{ margin: 0 }} role="status">
          Your passkeys can&apos;t be read right now. What is shown is what was
          read last.
        </p>
      )}
      {panel.kind === "none" ? (
        <>
          <p className="note" style={{ margin: 0 }}>
            No passkey is set up yet. Your device asks you to confirm with a
            PIN, a fingerprint or your face, and keeps the passkey.
          </p>
          <div className="st-acts">
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={() =>
                change(
                  "set_up",
                  "Set up a passkey",
                  "Your passkey is set up.",
                  setUpPasskey
                )
              }
            >
              Set up a passkey
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="st-rows">
            {panel.rows.map((row) => (
              <div key={row.mark} className="st-row">
                <div>
                  <b>{row.label}</b>
                  <small className="mono">
                    {row.mark}
                    {row.here ? " · made in this browser" : ""}
                  </small>
                </div>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || !panel.canRemove}
                  title={
                    panel.canRemove
                      ? undefined
                      : "The only passkey can't be removed"
                  }
                  onClick={() => setAsking({ kind: "remove", row })}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
          {panel.replacedAt !== null && (
            <div className="callout" role="status">
              A replacement took effect on {when(panel.replacedAt)}. The passkey
              above is the replacement, and the only one now.
            </div>
          )}
          {panel.replacement && (
            <div className="callout bad" role="status">
              A replacement of your passkeys was started. On{" "}
              {when(panel.replacement.takesEffectAt)} the new passkey becomes
              the only one. Until then the passkeys above keep working, and any
              of them can stop the replacement. If you didn&apos;t start it,
              stop it now.
              <div className="st-acts">
                <button
                  type="button"
                  className="btn primary"
                  disabled={busy}
                  onClick={() =>
                    change(
                      "cancel",
                      "Stop the replacement",
                      "The replacement is stopped.",
                      cancelReplacement
                    )
                  }
                >
                  Stop the replacement
                </button>
              </div>
            </div>
          )}
          <div className="st-acts">
            <button
              type="button"
              className="btn primary"
              disabled={busy || !panel.canAdd}
              title={
                panel.canAdd ? undefined : "A wallet has at most 4 passkeys"
              }
              onClick={() =>
                change(
                  "add",
                  "Add a passkey",
                  "The passkey is added.",
                  addPasskey
                )
              }
            >
              Add a passkey
            </button>
          </div>
          <p className="note" style={{ margin: 0 }}>
            Lost every passkey? You can replace them with a new one, with your
            wallet alone. It takes effect after 7 days. Bench mails your
            confirmed address when a replacement is started from this page.{" "}
            <button
              type="button"
              className="st-link"
              disabled={busy}
              onClick={() => setAsking({ kind: "replace" })}
            >
              Replace my passkeys
            </button>
          </p>
        </>
      )}

      <Modal
        open={asking?.kind === "remove"}
        onClose={() => setAsking(null)}
        title={
          asking?.kind === "remove" ? `Remove ${asking.row.label}?` : "Remove?"
        }
      >
        <p>
          It can no longer approve a pull afterwards. One of your passkeys has
          to approve the removal, the one you remove included.
        </p>
        {asking?.kind === "remove" &&
          panel.kind === "set_up" &&
          removalWarning(panel, asking.row) && (
            <p className="callout bad" role="note">
              {removalWarning(panel, asking.row)}
            </p>
          )}
        <div className="modal-acts">
          <button
            type="button"
            className="btn rd"
            onClick={() => setAsking(null)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn primary rd"
            onClick={() => {
              if (asking?.kind !== "remove") return;
              const { row } = asking;
              setAsking(null);
              change(
                "remove",
                `Remove ${row.label}`,
                "The passkey is removed.",
                (input, deps) => removePasskey(input, row.key, deps)
              );
            }}
          >
            Remove
          </button>
        </div>
      </Modal>
      <Modal
        open={asking?.kind === "replace"}
        onClose={() => setAsking(null)}
        title="Replace your passkeys?"
      >
        <p>
          This is for when you have lost every passkey. A new passkey is made on
          this device. In 7 days it becomes your only passkey. Until then your
          old passkeys keep working, and any of them can stop the replacement.
          Bench mails your confirmed address that it has started.
        </p>
        <div className="modal-acts">
          <button
            type="button"
            className="btn rd"
            onClick={() => setAsking(null)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn primary rd"
            onClick={() => {
              setAsking(null);
              change(
                "replace",
                "Replace my passkeys",
                "The replacement has started. It takes effect in 7 days.",
                startReplacement
              );
            }}
          >
            Start the replacement
          </button>
        </div>
      </Modal>
    </div>
  );
}
