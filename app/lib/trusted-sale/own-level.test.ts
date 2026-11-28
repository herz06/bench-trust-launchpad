import { describe, expect, test } from "bun:test";
import type { FetchLike } from "./client";
import {
  fetchOwnLevel,
  OwnLevelError,
  ownLevelState,
  type OwnLevel,
} from "./own-level";
import { NO_LIMIT, toHex } from "./seal";

const MINT = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv";
const SEAL = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);

type Asked = { url: string; init: RequestInit };

/** Bench answering `status` and `body` to every request, recording them. */
function bench(status: number, body: unknown) {
  const asked: Asked[] = [];
  const fetch: FetchLike = async (url, init) => {
    asked.push({ url, init });
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { status, headers: { "content-type": "application/json" } }
    );
  };
  return { fetch, asked };
}

const read = (status: number, body: unknown) =>
  fetchOwnLevel(MINT, SEAL, { fetch: bench(status, body).fetch });

describe("a member's own level, as Bench answers it", () => {
  test("asks for this token and this seal only, in a POST's body and never in the URL (the second review's H-20), never kept, with a time limit", async () => {
    const { fetch, asked } = bench(200, { level: "none", typed: null });
    await fetchOwnLevel(MINT, SEAL, { fetch });
    expect(asked).toHaveLength(1);
    const url = new URL(asked[0].url, "https://bench.example");
    expect(url.pathname).toBe("/api/me/trusted-sale/level");
    expect(url.search).toBe("");
    expect(asked[0].url).not.toContain(toHex(SEAL));
    expect(asked[0].init.method).toBe("POST");
    expect(JSON.parse(String(asked[0].init.body))).toEqual({
      mint: MINT,
      seal: toHex(SEAL),
    });
    expect(new Headers(asked[0].init.headers).get("content-type")).toBe(
      "application/json"
    );
    expect(asked[0].init.cache).toBe("no-store");
    expect(asked[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  test("no limit, or a level in lamports with what was typed for it", async () => {
    expect(await read(200, { level: "none", typed: null })).toEqual({
      level: NO_LIMIT,
      typed: null,
    });
    expect(
      await read(200, {
        level: "32100000000",
        typed: { text: "5000", unit: "usd" },
      })
    ).toEqual({ level: 32_100_000_000n, typed: { text: "5000", unit: "usd" } });
    expect(
      await read(200, {
        level: "32100000000",
        typed: { text: "32.1", unit: "sol" },
      })
    ).toEqual({ level: 32_100_000_000n, typed: { text: "32.1", unit: "sol" } });
    expect(await read(200, { level: "1000000", typed: null })).toEqual({
      level: 1_000_000n,
      typed: null,
    });
  });

  test("what was typed is left out where it can't be what was typed for this level: then the SOL alone shows", async () => {
    const level = "32100000000";
    for (const typed of [
      // Not an amount, too long, another unit.
      { text: "five thousand", unit: "usd" },
      { text: "1,000", unit: "usd" },
      { text: "1".repeat(33), unit: "usd" },
      { text: "5000", unit: "eur" },
      { text: 5000, unit: "usd" },
      "5000",
      // In SOL the text is the level: one that isn't says nothing true.
      { text: "32", unit: "sol" },
    ])
      expect(await read(200, { level, typed })).toEqual({
        level: 32_100_000_000n,
        typed: null,
      });
    // No limit is typed as nothing.
    expect(
      await read(200, { level: "none", typed: { text: "5", unit: "usd" } })
    ).toEqual({ level: NO_LIMIT, typed: null });
  });

  test("none kept for the seal is no level; every other answer is a failure, never a level", async () => {
    expect(
      await read(404, { error: { code: "no_level", message: "None" } })
    ).toBeNull();
    const failures: Array<[number, unknown, string]> = [
      [404, { error: { code: "not_found" } }, "not_found"],
      [401, { error: { code: "signed_out" } }, "signed_out"],
      [429, { error: { code: "rate_limited" } }, "rate_limited"],
      [500, "not json", "request_failed"],
      // A 200 that isn't a level Bench seals.
      [200, { level: "999999" }, "bad_answer"],
      [200, { level: "0" }, "bad_answer"],
      [200, { level: "18446744073709551616" }, "bad_answer"],
      [200, { level: 1_000_000 }, "bad_answer"],
      [200, { level: "1e9" }, "bad_answer"],
      [200, {}, "bad_answer"],
      [200, "null", "bad_answer"],
    ];
    for (const [status, body, code] of failures) {
      const error = await read(status, body).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OwnLevelError);
      expect(error).toMatchObject({ code });
    }
  });
});

describe("where a member's own level stands", () => {
  const level: OwnLevel = {
    level: 32_100_000_000n,
    typed: { text: "5000", unit: "usd" },
  };

  test("no order, nothing to know; a ticket from before levels existed has no limit, and nothing is asked", () => {
    expect(ownLevelState(null, { answer: undefined, failed: false })).toEqual({
      kind: "none",
    });
    expect(
      ownLevelState(new Uint8Array(32), { answer: undefined, failed: true })
    ).toEqual({
      kind: "known",
      level: { level: NO_LIMIT, typed: null },
      sealed: false,
    });
  });

  test("a sealed order: being read, failed, missing, or known", () => {
    expect(ownLevelState(SEAL, { answer: undefined, failed: false })).toEqual({
      kind: "reading",
    });
    expect(ownLevelState(SEAL, { answer: undefined, failed: true })).toEqual({
      kind: "failed",
    });
    expect(ownLevelState(SEAL, { answer: null, failed: false })).toEqual({
      kind: "missing",
    });
    // An answer stands while a later ask fails.
    expect(ownLevelState(SEAL, { answer: level, failed: true })).toEqual({
      kind: "known",
      level,
      sealed: true,
    });
  });
});
