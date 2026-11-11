import type { MyPeoplePayload, PublicPeoplePayload } from "./types";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class PeopleRequestError extends Error {
  constructor(readonly status: number) {
    super(`Could not read who is behind the tokens (${status})`);
    this.name = "PeopleRequestError";
  }
}

/** The profiles everyone may see (`GET /api/market/people`). */
export async function fetchPublicPeople(
  deps: { fetch?: FetchLike } = {}
): Promise<PublicPeoplePayload> {
  const response = await (deps.fetch ?? fetch)("/api/market/people");
  if (!response.ok) throw new PeopleRequestError(response.status);
  return (await response.json()) as PublicPeoplePayload;
}

/**
 * The people the signed-in member may see besides (`GET /api/me/people`);
 * null when nobody is signed in. Never cached: it is one member's own.
 */
export async function fetchMyPeople(
  deps: { fetch?: FetchLike } = {}
): Promise<MyPeoplePayload | null> {
  const response = await (deps.fetch ?? fetch)("/api/me/people", {
    cache: "no-store",
  });
  if (response.status === 401) return null;
  if (!response.ok) throw new PeopleRequestError(response.status);
  return (await response.json()) as MyPeoplePayload;
}
