/**
 * The Connections page's requests, from the member's browser
 * (app/lib/server/connections-handlers.ts):
 *
 *   fetchConnections(limits)  → the member's invites and connections
 *   searchXAccounts(typed)    → X accounts for what they typed
 *   findXAccount(typed)       → the X account that holds it as a handle
 *   sendInvite(handle)        → invites the X account that holds the handle
 *   acceptInvite(requestId)   → accepts an invite: a connection, for good
 *
 * Whatever Bench refuses or fails at throws `ConnectionsRequestError` with
 * the server's code and its sentence, or "request_failed" where Bench gave
 * no answer that can be read. A browser sends a handle and nothing else:
 * which X account an invite goes to is the server's lookup, never the
 * page's word.
 *
 * Fetch is a parameter, so tests pass their own. No server-only code.
 */
import type { FetchLike } from "../trusted-sale/client";
import { inviteHandleOf } from "./screen";
import type {
  ConnectionsErrorCode,
  ConnectionsLimits,
  ConnectionsOverviewPayload,
  ConnectionsSearchPayload,
  InviteAcceptedPayload,
  InviteSentPayload,
  XSuggestion,
} from "./types";

export type ConnectionsClientDeps = { fetch?: FetchLike };

/** Bench refused or failed a request: the server's code and message. */
export class ConnectionsRequestError extends Error {
  constructor(
    readonly code: ConnectionsErrorCode | "request_failed",
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "ConnectionsRequestError";
  }
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

/** One request: Bench's answer as JSON, or the refusal it gave. */
async function ask(
  deps: ConnectionsClientDeps,
  path: string,
  body?: unknown
): Promise<unknown> {
  let response;
  try {
    response = await (deps.fetch ?? defaultFetch)(
      path,
      body === undefined
        ? { method: "GET", cache: "no-store" }
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
    );
  } catch {
    throw new ConnectionsRequestError(
      "request_failed",
      "Bench didn't answer. Check your connection and try again.",
      0
    );
  }
  const json = (await response.json().catch(() => null)) as {
    error?: { code?: ConnectionsErrorCode; message?: string };
  } | null;
  if (!response.ok)
    throw new ConnectionsRequestError(
      json?.error?.code ?? "request_failed",
      json?.error?.message ?? `Bench answered ${response.status}`,
      response.status
    );
  if (typeof json !== "object" || json === null)
    throw new ConnectionsRequestError(
      "request_failed",
      "Bench's answer can't be read",
      0
    );
  return json;
}

/** The member's invites and connections: `limits` rows of each list, newest first. */
export async function fetchConnections(
  limits: ConnectionsLimits,
  deps: ConnectionsClientDeps = {}
): Promise<ConnectionsOverviewPayload> {
  const query = new URLSearchParams({
    received: String(limits.received),
    sent: String(limits.sent),
    connected: String(limits.connected),
  });
  return (await ask(
    deps,
    `/api/connections?${query}`
  )) as ConnectionsOverviewPayload;
}

/**
 * The X account that holds what was typed as a handle, for the top of the
 * suggestions; null if nobody holds it, or if it isn't a handle of two
 * characters or more (nobody is asked then).
 */
export async function findXAccount(
  typed: string,
  deps: ConnectionsClientDeps = {}
): Promise<XSuggestion | null> {
  const handle = inviteHandleOf(typed);
  if (handle === null || handle.length < 2) return null;
  const query = new URLSearchParams({ q: handle, exact: "1" });
  const found = (await ask(
    deps,
    `/api/connections/search?${query}`
  )) as ConnectionsSearchPayload;
  return Array.isArray(found.accounts) ? (found.accounts[0] ?? null) : null;
}

/** X accounts that match what was typed, for suggestions. Fewer than two characters ask nobody. */
export async function searchXAccounts(
  typed: string,
  deps: ConnectionsClientDeps = {}
): Promise<XSuggestion[]> {
  const text = typed.trim().replace(/^@/, "");
  if (text.length < 2) return [];
  const query = new URLSearchParams({ q: text });
  const found = (await ask(
    deps,
    `/api/connections/search?${query}`
  )) as ConnectionsSearchPayload;
  return Array.isArray(found.accounts) ? found.accounts : [];
}

/** Invites the X account that holds `handle` now. Permanent once sent. */
export async function sendInvite(
  handle: string,
  deps: ConnectionsClientDeps = {}
): Promise<InviteSentPayload> {
  return (await ask(deps, "/api/connections/invites", {
    handle,
  })) as InviteSentPayload;
}

/** Accepts an invite: the two are connected, for good. */
export async function acceptInvite(
  requestId: string,
  deps: ConnectionsClientDeps = {}
): Promise<InviteAcceptedPayload> {
  return (await ask(deps, "/api/connections/accept", {
    requestId,
  })) as InviteAcceptedPayload;
}
