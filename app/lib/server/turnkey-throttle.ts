import "server-only";
import { turnkeyRefusal } from "../turnkey/refusals";
import { serverEnv } from "./env";
import { currentTurnkeyMember, refusalAlertLine } from "./turnkey-alerts";

/**
 * One throttle for every Turnkey call this process makes with the parent
 * organization's key (the second review's H-02): sign-ins and jobs alike go
 * through it, sign-ins first. Turnkey's limit is per plan and shared by the
 * parent organization and every sub-organization (docs.turnkey.com/reference/
 * rate-limits; on the test organization one session's burst got another
 * session and the parent key refused too, 2026-11-27, K3): 1 request per
 * second on the free and pay-as-you-go plans, 3 on Pro, Bench's plan (an
 * assumption still to check, K3).
 *
 * - **Each process takes its share** of the plan's rate (the passkey
 *   review's finding 5): the server TURNKEY_SERVER_REQUESTS_PER_SECOND
 *   (default 2), a job run on its own, such as `npm run open-tokens`, the
 *   drift sweep or `npm run bar-member`, TURNKEY_JOB_REQUESTS_PER_SECOND
 *   (default 1). Each process has a throttle of its own and knows nothing of
 *   the others', so the shares of everything that runs at once must add up
 *   to the plan's rate: the defaults to 3 for the server and one job. Two
 *   jobs at once, or a second server process, take their share again, and
 *   Turnkey refuses what is over (below).
 * - **All this process's calls together** start at least
 *   1/requestsPerSecond apart (its share).
 * - **Sign-ins first, within this process.** A sign-in's call goes at the
 *   next free moment, before any job's call that waits. A job's calls go at
 *   most jobRequestsPerSecond (1 a second), only while no sign-in waits, so
 *   the server's own jobs (the token opener, the go-live checks) never hold
 *   a sign-in up. A job in another process can: only its share keeps it
 *   from it.
 * - **A sign-in doesn't wait for long.** One that would wait more than
 *   maxSignInWaitMs for its turn is refused at once (`TurnkeyBusyError`):
 *   X's token lasts 5 minutes, and a member is better told to try again
 *   than kept waiting.
 * - **Turnkey's refusals for the rate** (HTTP 429; ../turnkey/refusals.ts)
 *   are alerts (turnkey-alerts.ts; the verification round's N-01): a line
 *   with the call's name and lane, and whose call it was, the member and
 *   their sub-organization, as far as the work around the call said
 *   (`withTurnkeyMember`), or the sub-organization the call names. Never the
 *   call's other arguments: no key, wallet, X account or token. Then every
 *   call waits a moment (signInBackoffMs), jobs a minute (jobBackoffMs, as
 *   Turnkey's message asks), and the call is tried again: a sign-in's up to
 *   signInRetries times, a job's up to jobRetries. The monthly signing quota
 *   is an alert too, and never retried: waiting won't help, and on Turnkey a
 *   used-up quota stops signing for the whole organization (the test
 *   organization, 2026-11-27).
 * - **Its own times run on a monotonic clock** (`performance.now()`; the
 *   passkey review's finding 6): a wall clock set back, by NTP after a
 *   suspend or a moved VM, can't make every sign-in wait out the step and be
 *   refused as busy.
 *
 * Per process, like every limit here.
 */

/** Whose call it is: a member signing in, or a job (the token opener, the go-live checks, scripts). */
export type TurnkeyLane = "sign-in" | "job";

export type TurnkeyThrottleOptions = {
  /** Every call of this process together: its share of the plan's rate. Default 3, the Pro plan's whole rate. */
  requestsPerSecond?: number;
  /** Jobs' calls, at most. Default 1. */
  jobRequestsPerSecond?: number;
  /** The longest a sign-in's call waits for its turn. Default 20 s. */
  maxSignInWaitMs?: number;
  /** The pause for every call after a rate-limit refusal. Default 1 s. */
  signInBackoffMs?: number;
  /** The pause for jobs after a rate-limit refusal. Default 60 s, as Turnkey's message asks. */
  jobBackoffMs?: number;
  /** Retries of a sign-in's call refused for the rate. Default 2. */
  signInRetries?: number;
  /** Retries of a job's call refused for the rate. Default 3. */
  jobRetries?: number;
  /** Where a sign-in refused as busy is logged. Default console.warn. */
  log?: (line: string) => void;
  /** Where Turnkey's refusals go, as alert lines (turnkey-alerts.ts). Default console.error. */
  alert?: (line: string) => void;
  /** Which process this is, for the alerts: Bench's server, or a script's or job's own. Default "server". */
  source?: "server" | "script";
  /** The parent organization's id: a call that names it names no member's sub-organization. */
  parentOrganizationId?: string;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds on a clock that never runs back. Default performance.now(). */
  now?: () => number;
};

/** Whether Turnkey refused a call for the monthly signing quota (../turnkey/refusals.ts). */
export function isTurnkeyOverQuota(error: unknown): boolean {
  return turnkeyRefusal(error) === "quota";
}

/**
 * Whether Turnkey refused a call for the rate limit (../turnkey/refusals.ts).
 * The SDK doesn't keep the HTTP status of an answer with a JSON body
 * (TurnkeyRequestError has the body's code, message and details), so this
 * reads those, plus the "429 Too Many Requests" the SDK throws for a body
 * that isn't JSON. A user's own limits (authenticators, API keys) aren't
 * the rate.
 */
export function isTurnkeyRateLimited(error: unknown): boolean {
  return turnkeyRefusal(error) === "rate";
}

/** A sign-in's Turnkey call that would have waited too long for its turn: nothing was sent. */
export class TurnkeyBusyError extends Error {
  constructor() {
    super("Turnkey's requests are taken for now");
    this.name = "TurnkeyBusyError";
  }
}

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The organization a call names (its input's `organizationId`), for an alert; nothing else of the input. */
function organizationOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const { organizationId } = input as { organizationId?: unknown };
  return typeof organizationId === "string" && organizationId
    ? organizationId
    : undefined;
}

/** The throttle: `wrap` gives a client whose calls go through it, in a lane. */
export type TurnkeyThrottle = {
  wrap<T extends object>(client: T, lane: TurnkeyLane): T;
};

export function createTurnkeyThrottle({
  requestsPerSecond = 3,
  jobRequestsPerSecond = 1,
  maxSignInWaitMs = 20_000,
  signInBackoffMs = 1_000,
  jobBackoffMs = 60_000,
  signInRetries = 2,
  jobRetries = 3,
  log = (line) => console.warn(line),
  alert = (line) => console.error(line),
  source = "server",
  parentOrganizationId,
  sleep = realSleep,
  now = () => performance.now(),
}: TurnkeyThrottleOptions = {}): TurnkeyThrottle {
  for (const rate of [requestsPerSecond, jobRequestsPerSecond])
    if (!Number.isFinite(rate) || rate <= 0)
      throw new Error("requestsPerSecond must be a positive number");
  for (const retries of [signInRetries, jobRetries])
    if (!Number.isInteger(retries) || retries < 0)
      throw new Error("retries must be a whole number");
  // Whole milliseconds, rounded up: never a hair over the rate.
  const interval = Math.ceil(1000 / requestsPerSecond);
  const jobInterval = Math.ceil(1000 / jobRequestsPerSecond);
  /** When the next call, of any lane, may start. */
  let nextAt = 0;
  /** When the next job's call may start. */
  let jobNextAt = 0;
  /** After a rate-limit refusal: every call waits until then, jobs until jobPausedUntil. */
  let pausedUntil = 0;
  let jobPausedUntil = 0;
  /** The calls waiting for their turn, in the order they came. */
  const waiting: { lane: TurnkeyLane }[] = [];

  /** How many of `me`'s lane wait ahead of it. */
  const ahead = (me: { lane: TurnkeyLane }) =>
    waiting
      .slice(0, waiting.indexOf(me))
      .filter((other) => other.lane === me.lane).length;

  /** When `me` could start, as things stand: null while a sign-in goes first. */
  function startOf(me: { lane: TurnkeyLane }): number | null {
    if (me.lane === "sign-in")
      return Math.max(nextAt, pausedUntil) + ahead(me) * interval;
    if (waiting.some((other) => other.lane === "sign-in")) return null;
    return (
      Math.max(nextAt, jobNextAt, pausedUntil, jobPausedUntil) +
      ahead(me) * jobInterval
    );
  }

  /** Waits for this call's turn and takes it. */
  async function turn(lane: TurnkeyLane, name: string): Promise<void> {
    const me = { lane };
    waiting.push(me);
    try {
      if (lane === "sign-in") {
        const wait = (startOf(me) ?? 0) - now();
        if (wait > maxSignInWaitMs) {
          log(
            `[turnkey] busy: ${name} (sign-in) would wait ${Math.ceil(wait / 1000)} s, refused`
          );
          throw new TurnkeyBusyError();
        }
      }
      for (;;) {
        const at = now();
        const start = startOf(me);
        if (start !== null && ahead(me) === 0 && start <= at) {
          nextAt = Math.max(nextAt, at) + interval;
          if (lane === "job") jobNextAt = Math.max(jobNextAt, at) + jobInterval;
          return;
        }
        await sleep(Math.max(1, start === null ? interval : start - at));
      }
    } finally {
      waiting.splice(waiting.indexOf(me), 1);
    }
  }

  /** An alert for a refusal of `name`'s, naming whose call it was. */
  function alertRefusal(
    refusal: "rate" | "quota",
    lane: TurnkeyLane,
    name: string,
    organizationId: string | undefined,
    then?: string
  ) {
    const member = currentTurnkeyMember();
    const named =
      organizationId && organizationId !== parentOrganizationId
        ? organizationId
        : null;
    alert(
      refusalAlertLine({
        refusal,
        call: name,
        source,
        lane,
        then,
        member: {
          memberId: member.memberId,
          subOrganizationId: member.subOrganizationId ?? named,
        },
      })
    );
  }

  async function call<R>(
    lane: TurnkeyLane,
    name: string,
    run: () => Promise<R>,
    organizationId?: string
  ): Promise<R> {
    const retries = lane === "sign-in" ? signInRetries : jobRetries;
    for (let attempt = 0; ; attempt++) {
      await turn(lane, name);
      try {
        return await run();
      } catch (error) {
        if (isTurnkeyOverQuota(error)) {
          alertRefusal("quota", lane, name, organizationId);
          throw error;
        }
        if (!isTurnkeyRateLimited(error)) throw error;
        const last = attempt >= retries;
        alertRefusal(
          "rate",
          lane,
          name,
          organizationId,
          last ? "given up" : `retry ${attempt + 1} of ${retries}`
        );
        pausedUntil = Math.max(pausedUntil, now() + signInBackoffMs);
        jobPausedUntil = Math.max(jobPausedUntil, now() + jobBackoffMs);
        if (last) throw error;
      }
    }
  }

  return {
    wrap<T extends object>(client: T, lane: TurnkeyLane): T {
      return new Proxy(client, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (typeof value !== "function") return value;
          const name = typeof property === "string" ? property : "call";
          return (...args: unknown[]) =>
            call(
              lane,
              name,
              () => Promise.resolve(value.apply(target, args)),
              organizationOf(args[0])
            );
        },
      });
    },
  };
}

/**
 * This process's share of the plan's rate: the server's where Next runs it
 * (NEXT_RUNTIME, which Next sets), a job's anywhere else.
 */
export function processShare(
  settings: {
    TURNKEY_SERVER_REQUESTS_PER_SECOND: number;
    TURNKEY_JOB_REQUESTS_PER_SECOND: number;
  },
  inServer: boolean
): { requestsPerSecond: number; jobRequestsPerSecond: number } {
  const requestsPerSecond = inServer
    ? settings.TURNKEY_SERVER_REQUESTS_PER_SECOND
    : settings.TURNKEY_JOB_REQUESTS_PER_SECOND;
  // A job's calls never take more than the process has, nor more than 1 a second.
  return {
    requestsPerSecond,
    jobRequestsPerSecond: Math.min(1, requestsPerSecond),
  };
}

/**
 * The process's one throttle, made at its first call with the process's
 * share, and kept on `globalThis`: one per process however the server
 * loads its routes (each route's modules can load apart, as db.ts says of
 * its pool).
 */
const THROTTLE_KEY = Symbol.for("bench.turnkeyThrottle");
function processThrottle(): TurnkeyThrottle {
  const scope = globalThis as { [THROTTLE_KEY]?: TurnkeyThrottle };
  const inServer = process.env.NEXT_RUNTIME === "nodejs";
  return (scope[THROTTLE_KEY] ??= createTurnkeyThrottle({
    ...processShare(serverEnv, inServer),
    source: inServer ? "server" : "script",
    parentOrganizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
  }));
}

/** This process's one throttle: every Turnkey call of the process shares it (turnkey-server.ts). */
export const serverTurnkeyThrottle: TurnkeyThrottle = {
  wrap: (client, lane) => processThrottle().wrap(client, lane),
};
