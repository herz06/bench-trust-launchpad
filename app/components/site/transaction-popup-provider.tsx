"use client";

import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  TransactionPopup,
  type PopupTransactionState,
  type TransactionStage,
} from "./transaction-popup";

/**
 * One money action as the pop-up runs it: a trade, a deposit, a claim, a
 * pull. The action does its own building, signing and sending with this
 * repo's helpers; the pop-up only shows where it stands.
 */
export type PopupAction = {
  /** What the member is doing, as the pop-up says it: "Buy TT 12". */
  label: string;
  /**
   * Does it. It calls `reached` with each stage as that stage begins, and
   * resolves once the action is confirmed on the chain.
   */
  run(reached: (stage: TransactionStage) => void): Promise<void>;
  /** What to tell the member if it fails, in plain words. Never an error's own text. */
  explain(error: unknown): string;
  /**
   * Whether the pop-up offers to try again after this failure. Without it,
   * always. An action that may still land after a failure must say no:
   * tried again, it could happen twice.
   */
  mayRetry?(error: unknown): boolean;
};

type Popup = {
  /**
   * Runs `action` in the pop-up. Resolves once it is confirmed. If it
   * fails, the pop-up stays with the reason and a Retry button, and this
   * rejects only when the member closes it.
   */
  run(action: PopupAction): Promise<void>;
  /** An action is in the pop-up: no second one starts meanwhile. */
  busy: boolean;
};

const STAGES: TransactionStage[] = ["preparing", "signing", "confirming"];
const idle = (): PopupTransactionState => ({
  preparing: "idle",
  signing: "idle",
  confirming: "idle",
});
/** How long a confirmed action stays on the screen. */
const CONFIRMED_SHOWN_MS = 1_200;

const TransactionPopupContext = createContext<Popup | null>(null);

type Active = {
  action: PopupAction;
  resolve(): void;
  reject(error: unknown): void;
};

export function TransactionPopupProvider({
  children,
}: {
  children: ReactNode;
}) {
  const activeRef = useRef<Active | null>(null);
  const failureRef = useRef<unknown>(null);
  const [active, setActive] = useState<Active | null>(null);
  const [state, setState] = useState<PopupTransactionState>(idle);
  const [error, setError] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [retryOffered, setRetryOffered] = useState(true);

  const execute = useCallback(async (current: Active) => {
    setIsRunning(true);
    setError(null);
    setState(idle());
    failureRef.current = null;
    try {
      await current.action.run((stage) =>
        // The stages before this one are done; this one is under way.
        setState(() => {
          const next = idle();
          for (const each of STAGES) {
            if (each === stage) {
              next[each] = "pending";
              break;
            }
            next[each] = "done";
          }
          return next;
        })
      );
      setState({ preparing: "done", signing: "done", confirming: "done" });
      current.resolve();
      window.setTimeout(() => {
        if (activeRef.current !== current) return;
        activeRef.current = null;
        setActive(null);
      }, CONFIRMED_SHOWN_MS);
    } catch (caught) {
      failureRef.current = caught;
      // The stage that was under way is the one that failed; if none was,
      // the first.
      setState((previous) => {
        const next = { ...previous };
        const failed =
          STAGES.find((stage) => previous[stage] === "pending") ?? STAGES[0];
        next[failed] = "failed";
        return next;
      });
      setError(current.action.explain(caught));
      setRetryOffered(current.action.mayRetry?.(caught) ?? true);
    } finally {
      setIsRunning(false);
    }
  }, []);

  const run = useCallback(
    (action: PopupAction) => {
      if (activeRef.current)
        return Promise.reject(new Error("Another action is in the pop-up"));
      return new Promise<void>((resolve, reject) => {
        const current = { action, resolve, reject };
        activeRef.current = current;
        setActive(current);
        queueMicrotask(() => void execute(current));
      });
    },
    [execute]
  );

  const retry = useCallback(() => {
    const current = activeRef.current;
    if (!current || isRunning) return;
    void execute(current);
  }, [execute, isRunning]);

  const close = useCallback(() => {
    const current = activeRef.current;
    if (!current || isRunning) return;
    current.reject(failureRef.current ?? new Error("The pop-up was closed"));
    activeRef.current = null;
    failureRef.current = null;
    setActive(null);
    setError(null);
  }, [isRunning]);

  return (
    <TransactionPopupContext.Provider value={{ run, busy: active !== null }}>
      {children}
      {active && (
        <TransactionPopup
          labels={[active.action.label]}
          states={[state]}
          error={error}
          isRunning={isRunning}
          onRetry={retryOffered ? retry : undefined}
          onClose={close}
        />
      )}
    </TransactionPopupContext.Provider>
  );
}

/** The pop-up for a money action (see `PopupAction`). */
export function useTransactionPopup(): Popup {
  const context = useContext(TransactionPopupContext);
  if (!context)
    throw new Error(
      "useTransactionPopup must run inside TransactionPopupProvider"
    );
  return context;
}
