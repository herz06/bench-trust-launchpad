import { TEST_APP_ORIGIN } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import { NO_LIMIT, sealOf, toHex } from "../trusted-sale/seal";
import {
  handleOwnTrustLevel,
  type OwnTrustLevelDependencies,
} from "./trust-level-handlers";
import { createMemoryTrustLevels, type TrustLevelOrder } from "./trust-levels";

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const MINT = addressOf(44);
const OTHER_MINT = addressOf(45);
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";
const WALLETS: Record<string, Address> = {
  [MEMBER_ID]: addressOf(22),
  [OTHER_ID]: addressOf(23),
};
const SECRET = Uint8Array.from({ length: 32 }, (_, i) => 3 * i + 1);

let levels: ReturnType<typeof createMemoryTrustLevels>;
let member: { id: string } | null;
let asked: string[];
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  levels = createMemoryTrustLevels();
  member = { id: MEMBER_ID };
  asked = [];
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The handler wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: a fixed line, which names nobody.
  for (const line of errors) expect(line).toBe("[trust-level] own failed");
});

function deps(
  overrides: Partial<OwnTrustLevelDependencies> = {}
): OwnTrustLevelDependencies {
  return {
    // As same-origin.ts: Bench's Origin, which a browser sends with every POST.
    sameOrigin: (request) => request.headers.get("origin") === TEST_APP_ORIGIN,
    sessionUser: async () => member,
    allow: () => true,
    memberWallet: async (id) => {
      asked.push(`wallet ${id}`);
      return WALLETS[id] ?? null;
    },
    ownLevel: (query) => {
      asked.push("level");
      return levels.own(query);
    },
    ...overrides,
  };
}

/**
 * A POST from Bench's own page, the mint and the seal in its body (the
 * second review's H-20: never in the URL). A body that is a string is sent
 * as it is.
 */
const post = (
  body: unknown,
  headers: Record<string, string> = { origin: TEST_APP_ORIGIN }
) =>
  new Request(`${TEST_APP_ORIGIN}/api/me/trusted-sale/level`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** Stores `wallet`'s order in `mint`'s sale; returns its seal as hex. */
async function stored(
  overrides: Partial<{
    mint: Address;
    wallet: Address;
    level: bigint;
    typed: TrustLevelOrder["typed"];
  }> = {}
) {
  const mint = overrides.mint ?? MINT;
  const level = overrides.level ?? 40_000_000_000n;
  const seal = await sealOf(
    mint,
    overrides.wallet ?? WALLETS[MEMBER_ID],
    level,
    SECRET
  );
  await levels.store({
    mint,
    seal,
    level,
    secret: SECRET,
    typed:
      overrides.typed === undefined
        ? { text: "6000", unit: "usd" }
        : overrides.typed,
  });
  return toHex(seal);
}

async function answer(response: Response) {
  return {
    status: response.status,
    cache: response.headers.get("cache-control"),
    body: (await response.json()) as unknown,
  };
}

describe("bodies (the second review's H-14)", () => {
  test("a body over 16 KiB: 413, after the session and the limit, and nothing of the member's read", async () => {
    asked = [];
    let counted = 0;
    const response = await handleOwnTrustLevel(
      post({ mint: MINT, seal: "ab".repeat(32), padding: "x".repeat(17_000) }),
      deps({
        allow: () => {
          counted += 1;
          return true;
        },
      })
    );
    expect(await answer(response)).toEqual({
      status: 413,
      cache: "private, no-store",
      body: {
        error: {
          code: "too_large",
          message: "That request is too large for Bench to take",
        },
      },
    });
    expect(counted).toBe(1);
    expect(asked).toEqual([]);
  });
});

describe("POST /api/me/trusted-sale/level", () => {
  test("the member's own level: the lamports it is fixed at, and what they typed; private, never cached", async () => {
    const seal = await stored();
    expect(
      await answer(
        await handleOwnTrustLevel(post({ mint: MINT, seal }), deps())
      )
    ).toEqual({
      status: 200,
      cache: "private, no-store",
      body: { level: "40000000000", typed: { text: "6000", unit: "usd" } },
    });
  });

  test('No limit answers "none"; nothing typed answers null; a seal in capitals is the same seal', async () => {
    const seal = await stored({ level: NO_LIMIT, typed: null });
    for (const asked of [seal, seal.toUpperCase()])
      expect(
        await answer(
          await handleOwnTrustLevel(post({ mint: MINT, seal: asked }), deps())
        )
      ).toEqual({
        status: 200,
        cache: "private, no-store",
        body: { level: "none", typed: null },
      });
  });

  test("another member's order, a seal never stored, another token: the same 404, saying nothing about anyone's order", async () => {
    const theirs = await stored({ wallet: WALLETS[OTHER_ID] });
    const elsewhere = await stored({ mint: OTHER_MINT });
    const never = toHex(await sealOf(MINT, WALLETS[MEMBER_ID], 7n, SECRET));
    const answers = await Promise.all(
      [theirs, elsewhere, never, "0".repeat(64)].map(async (seal) =>
        answer(await handleOwnTrustLevel(post({ mint: MINT, seal }), deps()))
      )
    );
    for (const one of answers)
      expect(one).toEqual({
        status: 404,
        cache: "private, no-store",
        body: {
          error: {
            code: "no_level",
            message: "Bench holds no level of yours behind this seal",
          },
        },
      });
    // The other member asks for their own: theirs.
    member = { id: OTHER_ID };
    expect(
      (
        await answer(
          await handleOwnTrustLevel(post({ mint: MINT, seal: theirs }), deps())
        )
      ).status
    ).toBe(200);
  });

  test("a member without a wallet has no level", async () => {
    const seal = await stored();
    member = { id: "44444444-4444-4444-8444-444444444444" };
    expect(
      (
        await answer(
          await handleOwnTrustLevel(post({ mint: MINT, seal }), deps())
        )
      ).status
    ).toBe(404);
    expect(asked).toEqual([`wallet ${member.id}`]);
  });

  test("without a session 401, over the member's limit 429: before anything is read", async () => {
    const seal = await stored();
    member = null;
    expect(
      await answer(
        await handleOwnTrustLevel(post({ mint: MINT, seal }), deps())
      )
    ).toEqual({
      status: 401,
      cache: "private, no-store",
      body: { error: { code: "signed_out", message: "Sign in first" } },
    });
    member = { id: MEMBER_ID };
    const limited: string[] = [];
    const response = await handleOwnTrustLevel(
      post({ mint: MINT, seal }),
      deps({ allow: (id) => (limited.push(id), false) })
    );
    expect([response.status, response.headers.get("cache-control")]).toEqual([
      429,
      "private, no-store",
    ]);
    expect(limited).toEqual([MEMBER_ID]);
    expect(asked).toEqual([]);
  });

  test("a mint or a seal that can't be read: 400, before anything is read", async () => {
    const seal = await stored();
    for (const body of [
      "",
      "not json",
      "null",
      [],
      {},
      { mint: MINT },
      { seal },
      { mint: "not-a-mint", seal },
      { mint: MINT, seal: seal.slice(1) },
      { mint: MINT, seal: `${seal}00` },
      { mint: MINT, seal: `${seal.slice(1)}g` },
      { mint: MINT, seal: `0x${seal.slice(2)}` },
      { mint: MINT, seal: "" },
      { mint: MINT, seal: 7 },
      // Nothing else rides along.
      { mint: MINT, seal, wallet: WALLETS[OTHER_ID] },
    ]) {
      const response = await handleOwnTrustLevel(post(body), deps());
      expect([body, response.status]).toEqual([body, 400]);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(
        ((await response.json()) as { error: { code: string } }).error.code
      ).toBe("bad_request");
    }
    expect(asked).toEqual([]);
  });

  test("only from Bench's own pages: another site's request, or one without Bench's Origin, is refused before the session is read", async () => {
    const seal = await stored();
    let sessions = 0;
    const counting = deps({
      sessionUser: async () => (sessions++, member),
    });
    const refused: Array<Record<string, string>> = [
      { origin: "https://evil.example" },
      { origin: "https://evil.example", "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "cross-site" },
      {},
    ];
    for (const headers of refused) {
      const response = await handleOwnTrustLevel(
        post({ mint: MINT, seal: seal }, headers),
        counting
      );
      expect([headers, response.status]).toEqual([headers, 403]);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(sessions).toBe(0);
    // Bench's own page: its Origin, as a browser sends it with a POST.
    const taken: Array<Record<string, string>> = [
      { origin: TEST_APP_ORIGIN },
      { origin: TEST_APP_ORIGIN, "sec-fetch-site": "same-origin" },
    ];
    for (const headers of taken)
      expect(
        (
          await handleOwnTrustLevel(
            post({ mint: MINT, seal: seal }, headers),
            counting
          )
        ).status
      ).toBe(200);
  });

  test("a store or a wallet that can't be read answers 503, and logs a fixed line that names nobody", async () => {
    const seal = await stored();
    for (const broken of [
      { memberWallet: () => Promise.reject(new Error(`wallet ${MEMBER_ID}`)) },
      {
        ownLevel: () => Promise.reject(new Error(`database: ${MINT} ${seal}`)),
      },
      { sessionUser: () => Promise.reject(new Error("sessions down")) },
    ]) {
      const response = await handleOwnTrustLevel(
        post({ mint: MINT, seal }),
        deps(broken)
      );
      const text = await response.text();
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(JSON.parse(text)).toEqual({
        error: {
          code: "unavailable",
          message: "Your level isn't available right now",
        },
      });
      for (const secret of [MINT, seal, MEMBER_ID]) {
        expect(text).not.toContain(secret);
        expect(errors.join("\n")).not.toContain(secret);
      }
    }
    expect(errors).toEqual(Array(3).fill("[trust-level] own failed"));
  });

  test("an answer carries the level and what was typed, and nothing else of the store", async () => {
    const seal = await stored({ typed: { text: "2", unit: "sol" } });
    const response = await handleOwnTrustLevel(
      post({ mint: MINT, seal }),
      deps({
        ownLevel: async () =>
          ({
            level: 2_000_000_000n,
            typed: { text: "2", unit: "sol", more: "x" } as never,
            secret: SECRET,
          }) as never,
      })
    );
    expect(await response.json()).toEqual({
      level: "2000000000",
      typed: { text: "2", unit: "sol" },
    });
  });
});
