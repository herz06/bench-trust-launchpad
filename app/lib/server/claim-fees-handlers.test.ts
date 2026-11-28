import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getSignatureFromTransaction } from "@solana/kit";
import {
  BENCH_ERROR__NOTHING_TO_CLAIM,
  BENCH_ERROR__NOT_LIVE,
} from "../../generated/bench";
import {
  claimFees,
  ClaimFeesRequestError,
  type FetchLike,
} from "../claim-fees/client";
import { memberSigner } from "../trusted-sale/client";
import {
  handleClaimFeesPrepare,
  handleClaimFeesRelay,
  type ClaimFeesHandlerDependencies,
} from "./claim-fees-handlers";
import {
  CLAIM_FEES_FEE_LAMPORTS,
  type ClaimFeesDependencies,
} from "./claim-fees-relay";
import { FEES, hold, RENT, WSOL_RENT } from "./test-claim-fees";
import { setupDlmmClaim } from "./test-dlmm-claim-fees";
import { decode, MEMBER, newKeys, signAs } from "./test-pull";

const ORIGIN = "http://localhost:3002";
const OTHER = "22222222-2222-4222-8222-222222222222";

type SessionUser = { id: string; xUserId: string };
type World = Awaited<ReturnType<typeof setupDlmmClaim>>;

let s: World;
let member: SessionUser | null;
let inNetwork: boolean;
/** The route's limit (claim-fees-runtime.ts), and whom it was asked for. */
let allowed: boolean;
let counted: string[];
/** What the handlers wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

function handlerDeps(
  dependencies: () => Promise<ClaimFeesDependencies> = async () => s.deps,
  overrides: Partial<ClaimFeesHandlerDependencies> = {}
): ClaimFeesHandlerDependencies {
  return {
    sameOrigin: (request) => request.headers.get("origin") === ORIGIN,
    sessionUser: async () => member,
    isNetworkMember: async () => inNetwork,
    allow: (memberId) => {
      counted.push(memberId);
      return allowed;
    },
    dependencies,
    ...overrides,
  };
}

const post = (body: unknown, origin = ORIGIN) =>
  new Request(`${ORIGIN}/api/claim-fees/x`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function errorOf(response: Response) {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

/** The member's claim, prepared through the route and signed. */
async function signedClaim(): Promise<string> {
  const prepared = await handleClaimFeesPrepare(post({}), handlerDeps());
  expect(prepared.status).toBe(200);
  const { transaction } = (await prepared.json()) as { transaction: string };
  return signAs(s.member, transaction);
}

beforeEach(async () => {
  s = await setupDlmmClaim({ pending: FEES });
  member = { id: MEMBER, xUserId: "x_owner" };
  inNetwork = true;
  allowed = true;
  counted = [];
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The handlers wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: every line is a code, a fixed word or nothing more,
  // and names no member, wallet, token or pool.
  for (const line of errors) {
    expect(line).toMatch(
      /^\[claim-fees\] (prepare|relay) (refused: [a-z_]+|unavailable|failed)$/
    );
    for (const named of [
      MEMBER,
      OTHER,
      s.member.address,
      s.payer.address,
      s.mint,
      s.accounts.pool,
    ])
      expect(line).not.toContain(named);
  }
});

describe("POST /api/claim-fees/prepare", () => {
  test("answers the unsigned claim of the member's own token, and what it would pay", async () => {
    const response = await handleClaimFeesPrepare(post({}), handlerDeps());
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      transaction: string;
      payout: { owner: string; bench: string };
    };
    // Lamports as decimal strings: the owner's payout, and Bench's half.
    expect(body).toEqual({
      transaction: expect.any(String),
      payout: { owner: "6000001", bench: "6000000" },
    });
    expect(Object.entries(decode(body.transaction).signatures).sort()).toEqual(
      [
        [s.payer.address, null],
        [s.member.address, null],
      ].sort() as never
    );
    expect(s.payer.signed).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test("refuses another origin, no session, and a member outside the network", async () => {
    let created = 0;
    const deps = handlerDeps(async () => {
      created += 1;
      return s.deps;
    });
    let response = await handleClaimFeesPrepare(
      post({}, "https://evil.example"),
      deps
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("forbidden");

    member = null;
    response = await handleClaimFeesPrepare(post({}), deps);
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toBe("signed_out");

    member = { id: MEMBER, xUserId: "x_owner" };
    inNetwork = false;
    response = await handleClaimFeesPrepare(post({}), deps);
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_in_network");
    // None of them got as far as Bench's payer or the chain.
    expect(created).toBe(0);
    expect(s.chain.reads).toEqual([]);
  });

  test("refuses a body that names anything: the fees are the member's own token's", async () => {
    for (const body of [
      "not json",
      [],
      "null",
      { mint: s.mint },
      { owner: s.member.address },
      { transaction: "AAAA" },
    ]) {
      const response = await handleClaimFeesPrepare(post(body), handlerDeps());
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe("bad_request");
    }
    expect(s.chain.reads).toEqual([]);
    expect(s.simulated).toHaveLength(0);
  });

  test("every refusal answers its code and status; the log carries the code only", async () => {
    const funded = () => hold(s.chain, s.member.address, RENT);
    const cases: Array<[() => void, number, string]> = [
      [() => (allowed = false), 429, "rate_limited"],
      [() => s.chain.accounts.delete(s.bench.tokenState), 404, "no_token"],
      [() => s.chain.accounts.delete(s.bench.launchRecord), 409, "not_live"],
      [() => s.owe(0n), 409, "nothing_to_claim"],
      [() => s.owe(20_000n), 409, "owner_below_rent"],
      [() => (funded(), s.owe(19_998n)), 409, "below_minimum"],
      [
        () =>
          hold(
            s.chain,
            s.payer.address,
            WSOL_RENT + CLAIM_FEES_FEE_LAMPORTS - 1n
          ),
        503,
        "payer_low",
      ],
      [() => (s.chain.failReads = true), 502, "send_failed"],
      [
        () =>
          (s.state.simulation = {
            err: { InstructionError: [0, { Custom: BENCH_ERROR__NOT_LIVE }] },
            logs: ["Program log: refused"],
          }),
        422,
        "simulation_failed",
      ],
    ];
    for (const [change, status, code] of cases) {
      s = await setupDlmmClaim({ pending: FEES });
      allowed = true;
      errors.length = 0;
      change();
      const response = await handleClaimFeesPrepare(post({}), handlerDeps());
      expect(response.status).toBe(status);
      const body = (await response.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe(code);
      // The answer names no wallet or token either.
      for (const named of [s.member.address, s.mint, s.accounts.pool, MEMBER])
        expect(body.error.message).not.toContain(named);
      expect(errors).toEqual([`[claim-fees] prepare refused: ${code}`]);
    }
  });

  test("the member is the session's: a member without a token is told so", async () => {
    member = { id: OTHER, xUserId: "x_other" };
    const other = await newKeys();
    const response = await handleClaimFeesPrepare(
      post({}),
      handlerDeps(async () => ({
        ...s.deps,
        memberWallet: async () => other.address,
      }))
    );
    expect(response.status).toBe(404);
    expect(await errorOf(response)).toBe("no_token");
  });

  test("a missing key answers 503; anything unexpected 502, without its message", async () => {
    let response = await handleClaimFeesPrepare(
      post({}),
      handlerDeps(() =>
        Promise.reject(new Error("BENCH_PAYER_KEYPAIR_PATH is not set"))
      )
    );
    expect(response.status).toBe(503);
    expect(await errorOf(response)).toBe("unavailable");
    expect(errors).toEqual(["[claim-fees] prepare unavailable"]);

    response = await handleClaimFeesPrepare(
      post({}),
      handlerDeps(async () => ({
        ...s.deps,
        memberWallet: () =>
          Promise.reject(new Error("https://rpc.example.com/?api-key=secret")),
      }))
    );
    expect(response.status).toBe(502);
    expect(await response.clone().json()).toEqual({
      error: { code: "send_failed", message: "The prepare failed" },
    });
    expect(JSON.stringify(await response.json())).not.toContain("api-key");
    expect(errors.join("\n")).not.toContain("api-key");
    expect(errors.at(-1)).toBe("[claim-fees] prepare failed");
  });
});

describe("the session before the body (the second review's H-14)", () => {
  /** A request whose body notes whether it was read. */
  function watched(body: unknown) {
    let read = false;
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const request = new Request(`${ORIGIN}/api/claim-fees/x`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            read = true;
            controller.enqueue(bytes);
            controller.close();
          },
        },
        { highWaterMark: 0 }
      ),
      duplex: "half",
    } as RequestInit);
    return { request, read: () => read };
  }

  test("signed out, over the limit or outside the network: the body is never read, nor anything of the chain", async () => {
    let networkAsked = 0;
    const deps = handlerDeps(undefined, {
      isNetworkMember: async () => {
        networkAsked += 1;
        return inNetwork;
      },
    });
    for (const [change, status] of [
      [() => (member = null), 401],
      [() => (allowed = false), 429],
      [() => (inNetwork = false), 403],
    ] as const) {
      member = { id: MEMBER, xUserId: "x_owner" };
      allowed = true;
      inNetwork = true;
      change();
      for (const handler of [handleClaimFeesPrepare, handleClaimFeesRelay]) {
        const { request, read } = watched({});
        expect((await handler(request, deps)).status).toBe(status);
        expect(read()).toBe(false);
      }
    }
    // The limit comes first: over it, the network isn't asked.
    expect(networkAsked).toBe(2);
    expect(s.chain.reads).toEqual([]);
  });

  test("counted once, by the member: the relay's own limit isn't asked again", async () => {
    s.state.allowed = false;
    const response = await handleClaimFeesPrepare(post({}), handlerDeps());
    expect(response.status).toBe(200);
    expect(counted).toEqual([MEMBER]);
  });

  test("a body over 16 KiB: 413 too_large, and nothing of the chain read", async () => {
    for (const handler of [handleClaimFeesPrepare, handleClaimFeesRelay]) {
      const response = await handler(
        post({ transaction: "A".repeat(17_000) }),
        handlerDeps()
      );
      expect(response.status).toBe(413);
      expect(await errorOf(response)).toBe("too_large");
    }
    expect(s.chain.reads).toEqual([]);
  });
});

describe("POST /api/claim-fees/relay", () => {
  test("relays the member's signed claim: claimed, with its signature", async () => {
    const response = await handleClaimFeesRelay(
      post({ transaction: await signedClaim() }),
      handlerDeps()
    );
    expect(response.status).toBe(200);
    expect(s.sent).toHaveLength(1);
    expect(await response.json()).toEqual({
      status: "claimed",
      signature: getSignatureFromTransaction(decode(s.sent[0])),
    });
    expect(errors).toEqual([]);
  });

  test("refuses another origin, no session, a member outside the network, and a body without a transaction", async () => {
    const transaction = await signedClaim();
    let response = await handleClaimFeesRelay(
      post({ transaction }, "https://evil.example"),
      handlerDeps()
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("forbidden");

    member = null;
    response = await handleClaimFeesRelay(post({ transaction }), handlerDeps());
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toBe("signed_out");

    member = { id: MEMBER, xUserId: "x_owner" };
    inNetwork = false;
    response = await handleClaimFeesRelay(post({ transaction }), handlerDeps());
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_in_network");

    inNetwork = true;
    for (const body of [
      "not json",
      {},
      { transaction: 7 },
      { transaction: "" },
      { transaction: "A".repeat(4097) },
    ]) {
      response = await handleClaimFeesRelay(post(body), handlerDeps());
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe("bad_request");
    }
    expect(s.payer.signed).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
  });

  test("refuses an unsigned claim, and another member's", async () => {
    const prepared = await handleClaimFeesPrepare(post({}), handlerDeps());
    const { transaction } = (await prepared.json()) as { transaction: string };
    let response = await handleClaimFeesRelay(
      post({ transaction }),
      handlerDeps()
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe("bad_transaction");

    // The owner's signed claim, sent from another member's session.
    const signed = await signAs(s.member, transaction);
    await s.anotherMember(OTHER);
    member = { id: OTHER, xUserId: "x_other" };
    response = await handleClaimFeesRelay(
      post({ transaction: signed }),
      handlerDeps()
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_own_wallet");
    expect(s.payer.signed).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
    expect(errors).toEqual([
      "[claim-fees] relay refused: bad_transaction",
      "[claim-fees] relay refused: not_own_wallet",
    ]);
  });

  test("a failed simulation answers 422 with its logs; the program's own refusal, its code without them", async () => {
    const transaction = await signedClaim();
    s.state.simulation = {
      err: { InstructionError: [0, { Custom: BENCH_ERROR__NOT_LIVE }] },
      logs: ["Program log: refused"],
    };
    let response = await handleClaimFeesRelay(
      post({ transaction }),
      handlerDeps()
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: {
        code: "simulation_failed",
        message: "The claim failed in simulation",
        logs: ["Program log: refused"],
      },
    });

    s.state.simulation = {
      err: { InstructionError: [0, { Custom: BENCH_ERROR__NOTHING_TO_CLAIM }] },
      logs: [
        `Program log: AnchorError thrown in programs/bench/src/instructions/fees.rs:1. Error Code: NothingToClaim. Error Number: ${BENCH_ERROR__NOTHING_TO_CLAIM}. Error Message: refused.`,
      ],
    };
    response = await handleClaimFeesRelay(post({ transaction }), handlerDeps());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: {
        code: "nothing_to_claim",
        message: expect.stringContaining("nothing to claim"),
      },
    });
    expect(s.payer.signed).toHaveLength(0);
    expect(s.sent).toHaveLength(0);
    expect(errors).toEqual([
      "[claim-fees] relay refused: simulation_failed",
      "[claim-fees] relay refused: nothing_to_claim",
    ]);
  });

  test("a claim that landed with an error answers 409, and one that wasn't seen to land 504, also when the send's own answer failed", async () => {
    const transaction = await signedClaim();
    s.state.landing = {
      err: { InstructionError: [0, { Custom: BENCH_ERROR__NOTHING_TO_CLAIM }] },
    };
    let response = await handleClaimFeesRelay(
      post({ transaction }),
      handlerDeps()
    );
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toBe("claim_failed");

    s.state.landing = "unseen";
    response = await handleClaimFeesRelay(post({ transaction }), handlerDeps());
    expect(response.status).toBe(504);
    expect(await errorOf(response)).toBe("not_confirmed");

    // It may have gone out all the same, so nobody is told it failed.
    s.state.sendThrows = true;
    response = await handleClaimFeesRelay(post({ transaction }), handlerDeps());
    expect(response.status).toBe(504);
    expect(await errorOf(response)).toBe("not_confirmed");
    expect(errors).toEqual([
      "[claim-fees] relay refused: claim_failed",
      "[claim-fees] relay refused: not_confirmed",
      "[claim-fees] relay refused: not_confirmed",
    ]);
  });

  test("anything unexpected answers 502 without its message", async () => {
    const transaction = await signedClaim();
    const response = await handleClaimFeesRelay(
      post({ transaction }),
      handlerDeps(async () => ({
        ...s.deps,
        benchPayer: {
          ...s.payer,
          sign: () =>
            Promise.reject(new Error("/home/bench/keys/payer-keypair.json")),
        },
      }))
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: { code: "send_failed", message: "The relay failed" },
    });
    expect(errors).toEqual(["[claim-fees] relay failed"]);
    expect(s.sent).toHaveLength(0);
  });
});

describe("the browser's helper against these handlers", () => {
  /** What the member's page has read: their wallet, their token, its pool and the pool's accounts its DLMM Pro record names. */
  const asked = () => ({
    wallet: s.member.address,
    mint: s.mint,
    pool: s.accounts.pool,
    dlmm: s.accounts,
    // Bench's payer as the chain's settings name it (the second review's H-37).
    benchPayer: s.payer.address,
  });

  /** `fetch` as the member's browser on Bench's page: straight into the handlers. */
  const browserFetch: FetchLike = (path, init) => {
    const request = new Request(`${ORIGIN}${path}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), origin: ORIGIN },
    });
    if (path === "/api/claim-fees/prepare")
      return handleClaimFeesPrepare(request, handlerDeps());
    if (path === "/api/claim-fees/relay")
      return handleClaimFeesRelay(request, handlerDeps());
    throw new Error(`Not a claim route: ${path}`);
  };

  test("prepare, the member's signature, relay: claimed, with the payout prepare answered", async () => {
    const signed: string[] = [];
    const outcome = await claimFees(asked(), {
      fetch: browserFetch,
      signTransaction: async (wire) => {
        signed.push(wire);
        // What the Turnkey session is asked to sign with: the member's wallet,
        // the transaction's one signer besides Bench's payer.
        expect(memberSigner(wire)).toBe(s.member.address);
        return signAs(s.member, wire);
      },
    });
    expect(signed).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
    expect(outcome).toEqual({
      status: "claimed",
      signature: getSignatureFromTransaction(decode(s.sent[0])),
      payout: { owner: 6_000_001n, bench: 6_000_000n },
    });
    expect(errors).toEqual([]);
  });

  test("a refusal reaches the page as the helper's error, with the server's code and status", async () => {
    s.owe(0n);
    const refusal = await claimFees(asked(), {
      fetch: browserFetch,
      signTransaction: () => Promise.reject(new Error("Nothing to sign")),
    }).catch((caught: unknown) => caught);
    expect(refusal).toBeInstanceOf(ClaimFeesRequestError);
    expect(refusal).toMatchObject({ code: "nothing_to_claim", status: 409 });

    // And one of the relay's: the claim landed and the program refused it.
    s.owe(12_000_001n);
    s.state.landing = { err: "refused on-chain" };
    const failed = await claimFees(asked(), {
      fetch: browserFetch,
      signTransaction: (wire) => signAs(s.member, wire),
    }).catch((caught: unknown) => caught);
    expect(failed).toBeInstanceOf(ClaimFeesRequestError);
    expect(failed).toMatchObject({ code: "claim_failed", status: 409 });
    expect(errors).toEqual([
      "[claim-fees] prepare refused: nothing_to_claim",
      "[claim-fees] relay refused: claim_failed",
    ]);
  });
});
