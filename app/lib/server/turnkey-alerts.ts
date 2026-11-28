import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { TurnkeyRefusal } from "../turnkey/refusals";

/**
 * Alerts about Turnkey, for the people who watch Bench's logs (the
 * verification round's N-01; the go-live watcher of R-H-07 and N01-X1).
 * Every one is a line that starts with TURNKEY_ALERT_PREFIX, so a log
 * search or a monitor's rule on that one string finds them all:
 *
 * - **Turnkey's refusals for its rate and its monthly signing quota**, of
 *   every call Bench's server makes (turnkey-throttle.ts) and of the
 *   members' own calls from their browsers, which they report
 *   (turnkey-refusal-report.ts). Turnkey's rate is one budget for the whole
 *   organization, so a flood from one member refuses everyone: these lines
 *   show when it happens and whom it hit. What Bench does then is the
 *   runbook's: contact Turnkey with the organization's id, the times and
 *   the members' sub-organizations, and ask them to limit the one that
 *   floods.
 * - **The watcher's findings** (turnkey-watch.ts): an export, a new API key,
 *   a login without Bench's profile, anything else Bench never does in a
 *   member's organization, and a member signing far more than Bench's pages
 *   do.
 *
 * Each line names the member, by Bench's internal id and their Turnkey
 * sub-organization's id, so whoever reads it knows whom to report: "unknown"
 * where the call came before Bench knew whose it was (the X step's first
 * calls). Never a wallet, an X account, a key or a token.
 */
export const TURNKEY_ALERT_PREFIX = "[turnkey-alert]";

/** Whose Turnkey calls these are: a member by internal id, and their sub-organization. */
export type TurnkeyMember = {
  memberId: string | null;
  subOrganizationId: string | null;
};

/**
 * The member a stretch of server work is for, kept across its awaits, so a
 * refusal deep in a Turnkey call can say whose call it was. On `globalThis`:
 * one store however the server loads its modules.
 */
const STORE_KEY = Symbol.for("bench.turnkeyMember");
function store(): AsyncLocalStorage<TurnkeyMember> {
  const scope = globalThis as {
    [STORE_KEY]?: AsyncLocalStorage<TurnkeyMember>;
  };
  return (scope[STORE_KEY] ??= new AsyncLocalStorage<TurnkeyMember>());
}

/** Runs `work` as `member`'s: Turnkey's refusals in it name them. What isn't said is kept from an outer one. */
export function withTurnkeyMember<T>(
  member: Partial<TurnkeyMember>,
  work: () => Promise<T>
): Promise<T> {
  const outer = store().getStore();
  return store().run(
    {
      memberId: member.memberId ?? outer?.memberId ?? null,
      subOrganizationId:
        member.subOrganizationId ?? outer?.subOrganizationId ?? null,
    },
    work
  );
}

/** Whose work this is, as far as it was said. */
export function currentTurnkeyMember(): TurnkeyMember {
  return store().getStore() ?? { memberId: null, subOrganizationId: null };
}

/** "member <id>, sub-organization <id>", "unknown" where it isn't known. */
export function whoOf(member: TurnkeyMember): string {
  return `member ${member.memberId ?? "unknown"}, sub-organization ${member.subOrganizationId ?? "unknown"}`;
}

/** One refusal of Turnkey's, where it came from and whose it was. */
export type RefusalAlert = {
  refusal: TurnkeyRefusal;
  /** The call's name, as the SDK names it (getUsers, signTransaction). */
  call: string;
  /** Bench's server process, a script's or job's own process, or a member's browser. */
  source: "server" | "script" | "browser";
  /** On the server: "sign-in" or "job", the throttle's lane. */
  lane?: string;
  /** What became of the call: "retry 1 of 2", "given up". */
  then?: string;
  member: TurnkeyMember;
};

const REFUSAL_WORDS: Record<TurnkeyRefusal, string> = {
  rate: "rate limited",
  quota: "over the signing quota",
};

/** The alert line for a refusal (see the top of this file). */
export function refusalAlertLine(alert: RefusalAlert): string {
  const where = [alert.source, alert.lane].filter(Boolean).join(", ");
  const then = alert.then ? `, ${alert.then}` : "";
  return `${TURNKEY_ALERT_PREFIX} ${REFUSAL_WORDS[alert.refusal]}: ${alert.call} (${where})${then}; ${whoOf(alert.member)}`;
}
