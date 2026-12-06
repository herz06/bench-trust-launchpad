import { describe, expect, test } from "bun:test";
import { fetchMe, MeRequestError, sameMember } from "./client";
import type { MePayload } from "./types";

const lena: MePayload = {
  handle: "lena",
  wallet: "So1Address",
  xHandle: "lena_x",
  benchHandle: "lena",
  name: "Lena",
  avatarUrl: null,
  tokenNumber: 7,
  network: true,
  founder: false,
  onboarded: true,
  terms: true,
  emailToConfirm: false,
  published: false,
};

/** A stand-in for `fetch` that answers every request the same way. */
function answering(status: number, body: unknown) {
  const calls: Array<{ input: string; init?: RequestInit }> = [];
  const fetch = async (input: string, init?: RequestInit) => {
    calls.push({ input, init });
    return Response.json(body, { status });
  };
  return { fetch, calls };
}

describe("who is signed in in this browser", () => {
  test("the member, asked of /api/me without a cache", async () => {
    const bench = answering(200, lena);
    expect(await fetchMe({ fetch: bench.fetch })).toEqual(lena);
    expect(bench.calls).toHaveLength(1);
    expect(bench.calls[0]?.input).toBe("/api/me");
    expect(bench.calls[0]?.init?.cache).toBe("no-store");
  });

  test("signed out is an answer: null", async () => {
    const bench = answering(401, { error: { code: "signed_out" } });
    expect(await fetchMe({ fetch: bench.fetch })).toBeNull();
  });

  test("a failed request is not a sign-out: it throws", async () => {
    const bench = answering(503, { error: { code: "unavailable" } });
    expect(fetchMe({ fetch: bench.fetch })).rejects.toBeInstanceOf(
      MeRequestError
    );
  });

  test("two answers are about the same member by their token number", () => {
    expect(sameMember(lena, { ...lena, name: "Lena K." })).toBe(true);
    expect(sameMember(lena, { ...lena, tokenNumber: 8 })).toBe(false);
    expect(sameMember(lena, null)).toBe(false);
    expect(sameMember(null, null)).toBe(true);
  });
});
