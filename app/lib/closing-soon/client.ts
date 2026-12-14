/**
 * My Token's two "closing soon" requests, from the owner's browser
 * (app/lib/server/closing-soon-handlers.ts):
 *
 *   fetchClosingSoon()     → until when the owner's signal shows, or null,
 *                            and whether closing is paused for everyone
 *   announceClosingSoon()  → the press: until when it shows, and how many
 *                            mails go out
 *
 * Whatever Bench refuses or fails at throws `ClosingSoonRequestError` with
 * the server's code and its sentence, and for `already_active` when the
 * signal that shows ends; "request_failed" where Bench gave no answer that
 * can be read. A press sends `{}`: whose it is, is the session's to say.
 *
 * Fetch is a parameter, so tests pass their own. No server-only code.
 */
import type { FetchLike } from "../trusted-sale/client";
import type {
  AnnouncedPayload,
  ClosingSoonErrorCode,
  ClosingSoonPayload,
} from "./types";

export type ClosingSoonClientDeps = { fetch?: FetchLike };

/** Bench refused or failed a request: the server's code and message. */
export class ClosingSoonRequestError extends Error {
  constructor(
    readonly code: ClosingSoonErrorCode | "request_failed",
    message: string,
    readonly status: number,
    /** `already_active` only: Unix seconds, when the signal that shows ends. */
    readonly until: number | null = null
  ) {
    super(message);
    this.name = "ClosingSoonRequestError";
  }
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

/** A moment as Bench writes one: whole Unix seconds. */
const isSeconds = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const unreadable = () =>
  new ClosingSoonRequestError(
    "request_failed",
    "Bench's answer can't be read",
    0
  );

/** One request: Bench's answer as an object, or the refusal it gave. */
async function ask(
  deps: ClosingSoonClientDeps,
  path: string,
  init: RequestInit
): Promise<Record<string, unknown>> {
  let response;
  try {
    response = await (deps.fetch ?? defaultFetch)(path, init);
  } catch {
    throw new ClosingSoonRequestError(
      "request_failed",
      "Bench didn't answer. Check your connection and try again.",
      0
    );
  }
  const json = (await response.json().catch(() => null)) as {
    error?: { code?: unknown; message?: unknown; until?: unknown };
  } | null;
  if (!response.ok) {
    const error = json?.error;
    throw new ClosingSoonRequestError(
      typeof error?.code === "string"
        ? (error.code as ClosingSoonErrorCode)
        : "request_failed",
      typeof error?.message === "string"
        ? error.message
        : `Bench answered ${response.status}`,
      response.status,
      isSeconds(error?.until) ? error.until : null
    );
  }
  if (typeof json !== "object" || json === null || Array.isArray(json))
    throw unreadable();
  return json as Record<string, unknown>;
}

/** Until when the signed-in owner's signal shows, or null where none is active. */
export async function fetchClosingSoon(
  deps: ClosingSoonClientDeps = {}
): Promise<ClosingSoonPayload> {
  const body = await ask(deps, "/api/my-token/closing-soon", {
    method: "GET",
    cache: "no-store",
  });
  // Paused only where Bench says so in as many words: an answer without it
  // (a server a deploy behind) pauses nothing, and Bench's routes refuse
  // a paused close whatever the page shows.
  const allClosesPaused = body.allClosesPaused === true;
  if (body.until === null) return { until: null, allClosesPaused };
  if (isSeconds(body.until)) return { until: body.until, allClosesPaused };
  throw unreadable();
}

/** The press: the signed-in owner tells their connections that they mean to close soon. */
export async function announceClosingSoon(
  deps: ClosingSoonClientDeps = {}
): Promise<AnnouncedPayload> {
  const body = await ask(deps, "/api/my-token/closing-soon/announce", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
    cache: "no-store",
  });
  const { until, mailed } = body;
  if (
    isSeconds(until) &&
    typeof mailed === "number" &&
    Number.isSafeInteger(mailed) &&
    mailed >= 0
  )
    return { until, mailed };
  throw unreadable();
}
