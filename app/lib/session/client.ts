import type { MePayload } from "./types";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class MeRequestError extends Error {
  constructor(readonly status: number) {
    super(`Could not read the session (${status})`);
    this.name = "MeRequestError";
  }
}

/**
 * Who is signed in in this browser: the member, or null when nobody is.
 * Anything else than an answer or "signed out" throws, so a failed request is
 * never taken for a sign-out.
 */
export async function fetchMe(
  deps: { fetch?: FetchLike } = {}
): Promise<MePayload | null> {
  const request = deps.fetch ?? fetch;
  const response = await request("/api/me", { cache: "no-store" });
  if (response.status === 401) return null;
  if (!response.ok) throw new MeRequestError(response.status);
  return (await response.json()) as MePayload;
}

/** Whether two answers are about the same member (or both about nobody). */
export function sameMember(a: MePayload | null, b: MePayload | null): boolean {
  return (a?.tokenNumber ?? null) === (b?.tokenNumber ?? null);
}
