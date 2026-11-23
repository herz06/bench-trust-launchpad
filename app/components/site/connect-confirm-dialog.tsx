"use client";

import { useState } from "react";
import type { ConnectConfirm } from "@/app/lib/connections/screen";
import { Avatar, Modal } from "./bench-ui";

/** Whom a pop-up is about: the other person as X shows them. */
export type ConnectConfirmTarget = ConnectConfirm & {
  /** Without the "@". */
  handle: string;
  avatarUrl: string | null;
};

/**
 * Always shown before an invite is sent or accepted, because neither can be
 * undone (docs/README__Bench.md, Connections). What it says comes from
 * app/lib/connections/screen.ts.
 */
export function ConnectConfirmDialog({
  target,
  myHandle,
  myAvatar,
  busy,
  onCancel,
  onConfirm,
}: {
  target: ConnectConfirmTarget | null;
  /** Without the "@". */
  myHandle: string;
  myAvatar: string | null | undefined;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  // Keeps the text in place while the dialog closes.
  const [last, setLast] = useState(target);
  if (target && target !== last) setLast(target);
  const shown = target ?? last;
  if (!shown) return null;
  return (
    <Modal
      open={target !== null}
      onClose={() => {
        if (!busy) onCancel();
      }}
      title={shown.title}
    >
      <div
        className="modal-pair"
        style={{ justifyContent: "center" }}
        aria-hidden="true"
      >
        <Avatar handle={`@${myHandle}`} url={myAvatar} />
        <span
          style={{
            height: 2,
            width: 40,
            background:
              "repeating-linear-gradient(90deg,var(--dash) 0 6px,transparent 6px 10px)",
          }}
        />
        <Avatar handle={`@${shown.handle}`} url={shown.avatarUrl} />
      </div>
      <p>{shown.intro}</p>
      <ul>
        {shown.points.map((point) => (
          <li key={point}>
            <i />
            <span>{point}</span>
          </li>
        ))}
      </ul>
      <p style={{ color: "var(--fg)", fontWeight: 500 }}>
        This can&apos;t be undone.
      </p>
      <div className="modal-acts">
        <button
          type="button"
          className="btn"
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </button>
        <button
          type="button"
          className="btn primary"
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? shown.busyLabel : shown.confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
