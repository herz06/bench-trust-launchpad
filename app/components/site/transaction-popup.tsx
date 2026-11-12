"use client";

/**
 * The pop-up that shows a money action on its way (docs/docs-index.md, step
 * 9): the prototype's, as it was, with the three stages every such action
 * of Bench's goes through. transaction-popup-provider.tsx feeds it. One
 * change: Retry is only there where the action may be tried again.
 */

/** Where an action stands: being built and checked, with the wallet for its signature, on its way to the chain. */
export type TransactionStage = "preparing" | "signing" | "confirming";
export type TransactionStageStatus = "pending" | "done" | "failed";

export type PopupStageStatus = TransactionStageStatus | "idle";
export type PopupTransactionState = Record<TransactionStage, PopupStageStatus>;

const stages: Array<{ key: TransactionStage; label: string }> = [
  { key: "preparing", label: "Preparing" },
  { key: "signing", label: "Signing" },
  { key: "confirming", label: "Confirming" },
];

function StageIcon({ status }: { status: PopupStageStatus }) {
  if (status === "pending") {
    return (
      <span
        aria-label="In progress"
        role="status"
        className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[#008B7F]/25 border-t-[#008B7F]"
      />
    );
  }
  if (status === "done") {
    return (
      <svg
        aria-label="Done"
        className="h-4 w-4 text-[#008B7F]"
        viewBox="0 0 20 20"
        fill="none"
      >
        <circle cx="10" cy="10" r="8" fill="currentColor" />
        <path
          d="m6.5 10 2.2 2.2 4.8-5"
          stroke="white"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (status === "failed") {
    return (
      <svg
        aria-label="Failed"
        className="h-4 w-4 text-[#D14343]"
        viewBox="0 0 20 20"
        fill="none"
      >
        <circle cx="10" cy="10" r="8" fill="currentColor" />
        <path
          d="m7.2 7.2 5.6 5.6m0-5.6-5.6 5.6"
          stroke="white"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return <span className="h-2.5 w-2.5 rounded-full bg-[#002B2F]/15" />;
}

function transactionStatus(state: PopupTransactionState): {
  icon: PopupStageStatus;
  label: string;
  className: string;
} {
  if (Object.values(state).includes("failed")) {
    return { icon: "failed", label: "Failed", className: "text-[#D14343]" };
  }
  if (Object.values(state).every((status) => status === "done")) {
    return { icon: "done", label: "Confirmed", className: "text-[#008B7F]" };
  }
  if (Object.values(state).includes("pending")) {
    return {
      icon: "pending",
      label: "Processing",
      className: "text-[#002B2F]/55",
    };
  }
  return { icon: "idle", label: "Waiting", className: "text-[#002B2F]/35" };
}

export function TransactionPopup({
  labels,
  states,
  error,
  isRunning,
  onRetry,
  onClose,
}: {
  labels: string[];
  states: PopupTransactionState[];
  error: string | null;
  isRunning: boolean;
  /** Left out where the failed action must not be tried again. */
  onRetry?: () => void;
  onClose: () => void;
}) {
  const hasFailed = states.some((state) =>
    Object.values(state).includes("failed")
  );
  return (
    <div className="fixed inset-x-3 top-3 z-[100] sm:inset-x-auto sm:right-6 sm:top-6 sm:w-[360px]">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="transaction-popup-title"
        className="overflow-hidden rounded-xl border border-[#002B2F]/10 bg-white shadow-[0_16px_48px_rgba(0,43,47,0.16)]"
      >
        <h2 id="transaction-popup-title" className="sr-only">
          Transaction progress
        </h2>
        <div className="divide-y divide-[#002B2F]/8">
          {labels.map((label, index) => {
            const state = states[index];
            if (!state) return null;
            const status = transactionStatus(state);
            return (
              <article key={`${label}-${index}`} className="px-4 py-3.5">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="grid h-4 w-4 shrink-0 place-items-center">
                    <StageIcon status={status.icon} />
                  </span>
                  <strong className="min-w-0 flex-1 truncate text-sm font-medium text-[#002B2F]">
                    {label}
                  </strong>
                  <span
                    className={`shrink-0 text-[11px] font-medium ${status.className}`}
                  >
                    {status.label}
                  </span>
                  {status.icon === "failed" && !isRunning && (
                    <button
                      type="button"
                      onClick={onClose}
                      aria-label="Close transaction popup"
                      className="-mr-1 grid h-6 w-6 shrink-0 place-items-center rounded-full text-[#002B2F]/35 hover:bg-[#002B2F]/5 hover:text-[#002B2F]"
                    >
                      <span
                        aria-hidden="true"
                        className="text-base leading-none"
                      >
                        ×
                      </span>
                    </button>
                  )}
                </div>
                <ul className="ml-[26px] mt-2 space-y-1.5">
                  {stages.map((stage) => (
                    <li
                      key={stage.key}
                      className={`flex items-center gap-2 text-[11px] ${state[stage.key] === "idle" ? "text-[#002B2F]/35" : state[stage.key] === "failed" ? "text-[#D14343]" : "text-[#002B2F]/60"}`}
                    >
                      <span className="grid h-3.5 w-3.5 shrink-0 place-items-center">
                        <StageIcon status={state[stage.key]} />
                      </span>
                      {stage.label}
                    </li>
                  ))}
                </ul>
              </article>
            );
          })}
        </div>
        {hasFailed && !isRunning && (
          <footer className="flex items-center gap-3 border-t border-[#002B2F]/8 px-4 py-3">
            {error && (
              <p
                role="alert"
                className="min-w-0 flex-1 text-[11px] leading-4 text-[#D14343]"
              >
                {error}
              </p>
            )}
            {onRetry && (
              <button
                type="button"
                onClick={onRetry}
                className="h-8 shrink-0 rounded-full bg-[#002B2F] px-4 text-xs font-medium text-white hover:bg-[#008B7F]"
              >
                Retry
              </button>
            )}
          </footer>
        )}
      </section>
    </div>
  );
}
