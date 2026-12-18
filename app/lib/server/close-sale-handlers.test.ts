import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  generateKeyPair,
  getAddressDecoder,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  signBytes,
  type Address,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getGlobalDecoder,
  getGlobalEncoder,
  getPullKeysEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import type { MessageSigner } from "./bench-payer";
import {
  handleCloseSalePrepare,
  handleCloseSaleRelay,
  type CloseSaleHandlerDependencies,
} from "./close-sale-handlers";
import type { CloseSaleDependencies, LaunchOutcome } from "./close-sale-relay";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testPayer,
  writeToken,
  type FakeChain,
} from "./test-token-chain";

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const ORIGIN = "http://localhost:3002";
const SYSTEM = "11111111111111111111111111111111" as Address;
const NOW = 1_800_000_000n;
const MINT = addressOf(44);
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const SOL = 1_000_000_000n;
/** The recent blockhash the fake RPC gives out. */
const BLOCKHASH = addressOf(9) as string;

type SessionUser = { id: string; xUserId: string; onboardedAt: Date | null };
const SIGNED_UP = new Date("2026-11-01T00:00:00Z");

let chain: FakeChain;
let owner: MessageSigner;
let sends: string[];
/** Whether a sent close lands, or the RPC loses track of it. */
let lands: boolean;
let launch: () => Promise<LaunchOutcome>;
let member: SessionUser | null;
let inNetwork: boolean;
/** Whether the member accepted the terms as they stand now. */
let accepted: boolean;
/** Whose acceptance of the terms was asked for. */
let termsAsked: string[];
let errors: string[];
let errorSpy: ReturnType<typeof spyOn>;

async function wallet(): Promise<MessageSigner> {
  const keys = await generateKeyPair();
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    sign: (message) => signBytes(keys.privateKey, message),
  };
}

/** The relay's dependencies on a chain where the owner's sale can close. */
async function closeDeps(
  overrides: Partial<CloseSaleDependencies> = {}
): Promise<CloseSaleDependencies> {
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  const [global] = await findGlobalPda();
  const settings = chain.accounts.get(global)!;
  chain.set({
    ...settings,
    data: Uint8Array.from(
      getGlobalEncoder().encode({
        ...getGlobalDecoder().decode(settings.data),
        launchesOpen: true,
      })
    ),
  });
  chain.set({
    address: payer.address,
    owner: SYSTEM,
    lamports: SOL,
    executable: false,
    data: new Uint8Array(0),
  });
  return {
    accounts: chain.reader,
    memberWallet: async (id) => (id === OWNER_ID ? owner.address : null),
    allow: () => true,
    benchPayer: payer,
    rpc: {
      async latestBlockhash() {
        return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n };
      },
      async simulate() {
        return { err: null, logs: [] };
      },
      async chainHeight() {
        // Below the close's last valid block height (1,000): it can land.
        return { blockHeight: 900n, slot: 5_000_900n };
      },
      async signatureStatus() {
        return null;
      },
    },
    // Lands at once, or isn't seen to: the RPC stopped answering.
    sender: {
      async submit({ wire }) {
        sends.push(wire);
        if (!lands) return { status: "unknown" };
        await closeOwnersSale();
        return { status: "landed" };
      },
    },
    launch: () => launch(),
    now: () => NOW,
    timing: { launchWaitMs: 5_000 },
    ...overrides,
  };
}

/** The owner's sale as a landed close leaves it. */
async function closeOwnersSale() {
  const [address] = await findTokenStatePda({ owner: owner.address });
  const account = chain.accounts.get(address)!;
  chain.set({
    ...account,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        ...getTokenStateDecoder().decode(account.data),
        phase: SalePhase.Closed,
        closedAt: NOW,
      })
    ),
  });
}

function handlerDeps(
  dependencies: () => Promise<CloseSaleDependencies>,
  overrides: Partial<CloseSaleHandlerDependencies> = {}
): CloseSaleHandlerDependencies {
  return {
    sameOrigin: (request) => request.headers.get("origin") === ORIGIN,
    sessionUser: async () => member,
    isNetworkMember: async () => inNetwork,
    acceptedTerms: async (memberId) => {
      termsAsked.push(memberId);
      return accepted;
    },
    allow: () => true,
    closesPaused: () => false,
    dependencies,
    ...overrides,
  };
}

const post = (body: unknown, origin = ORIGIN) =>
  new Request(`${ORIGIN}/api/close-sale/x`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function errorOf(response: Response) {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

/** The owner's close, prepared through the route and signed. */
async function signedClose(deps: CloseSaleDependencies): Promise<string> {
  const prepared = await handleCloseSalePrepare(
    post({}),
    handlerDeps(async () => deps)
  );
  expect(prepared.status).toBe(200);
  const { transaction } = (await prepared.json()) as { transaction: string };
  const decoded = getTransactionDecoder().decode(
    getBase64Encoder().encode(transaction)
  );
  return getBase64EncodedWireTransaction({
    ...decoded,
    signatures: {
      ...decoded.signatures,
      [owner.address]: await owner.sign(new Uint8Array(decoded.messageBytes)),
    },
  });
}

beforeEach(async () => {
  chain = createFakeChain();
  owner = await wallet();
  sends = [];
  lands = true;
  launch = async () => "launched";
  member = { id: OWNER_ID, xUserId: "x_owner", onboardedAt: SIGNED_UP };
  inNetwork = true;
  accepted = true;
  termsAsked = [];

  // The owner's token: its sale open, holding deposits, with a pull key.
  await writeToken(chain, {
    owner: owner.address,
    mint: MINT,
    number: 31,
    uri: `https://arweave.net/${"A".repeat(43)}`,
  });
  const [tokenState] = await findTokenStatePda({ owner: owner.address });
  const state = chain.accounts.get(tokenState)!;
  chain.set({
    ...state,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        ...getTokenStateDecoder().decode(state.data),
        presaleTotal: 5n * SOL,
        depositors: 2,
      })
    ),
  });
  const [pullKeys, bump] = await findPullKeysPda({ owner: owner.address });
  chain.set({
    address: pullKeys,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(223),
    executable: false,
    data: Uint8Array.from(
      getPullKeysEncoder().encode({
        owner: owner.address,
        keys: [
          new Uint8Array(33).fill(2),
          new Uint8Array(33),
          new Uint8Array(33),
          new Uint8Array(33),
        ],
        keyCount: 1,
        counter: 0n,
        recoveryKey: new Uint8Array(33),
        recoveryStartedAt: 0n,
        bump,
      })
    ),
  });

  errors = [];
  errorSpy = spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.join(" "));
  });
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe("POST /api/close-sale/prepare", () => {
  test("answers the unsigned close of the member's own sale", async () => {
    const deps = await closeDeps();
    const response = await handleCloseSalePrepare(
      post({}),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(200);
    const { transaction } = (await response.json()) as { transaction: string };
    const decoded = getTransactionDecoder().decode(
      getBase64Encoder().encode(transaction)
    );
    expect(Object.entries(decoded.signatures).sort()).toEqual(
      [
        [deps.benchPayer.address, null],
        [owner.address, null],
      ].sort() as never
    );
    expect(errors).toEqual([]);
  });

  test("answers the close's last valid block height with it, which the browser hands back to the relay (the second review's H-17)", async () => {
    const deps = await closeDeps();
    const response = await handleCloseSalePrepare(
      post({}),
      handlerDeps(async () => deps)
    );
    expect(
      ((await response.json()) as { lastValidBlockHeight: unknown })
        .lastValidBlockHeight
    ).toBe("1000");
  });

  test("refuses another origin, no session, and a member outside the network", async () => {
    let created = 0;
    const deps = handlerDeps(() => {
      created += 1;
      return closeDeps();
    });
    let response = await handleCloseSalePrepare(
      post({}, "https://evil.example"),
      deps
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("forbidden");

    member = null;
    response = await handleCloseSalePrepare(post({}), deps);
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toBe("signed_out");

    member = { id: OWNER_ID, xUserId: "x_owner", onboardedAt: SIGNED_UP };
    inNetwork = false;
    response = await handleCloseSalePrepare(post({}), deps);
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_in_network");
    // None of them got as far as Bench's payer or the chain.
    expect(created).toBe(0);
    expect(chain.reads).toEqual([]);
  });

  test("while Bench has paused closing for everyone, neither route goes on: nothing is prepared, signed or sent, a close prepared before the pause among them", async () => {
    const deps = await closeDeps();
    // Prepared and signed while closing was open.
    const signed = await signedClose(deps);
    const reads = chain.reads.length;
    const terms = termsAsked.length;
    let created = 0;
    let launched = 0;
    launch = async () => {
      launched += 1;
      return "launched";
    };
    const paused = handlerDeps(
      async () => {
        created += 1;
        return deps;
      },
      { closesPaused: () => true }
    );
    for (const [what, response] of [
      ["prepare", await handleCloseSalePrepare(post({}), paused)],
      [
        "relay",
        await handleCloseSaleRelay(
          post({ transaction: signed, lastValidBlockHeight: "1000" }),
          paused
        ),
      ],
    ] as const) {
      expect([what, response.status]).toEqual([what, 503]);
      expect(((await response.json()) as { error: unknown }).error).toEqual({
        code: "all_closes_paused",
        message:
          "Closing is paused while Bench updates how tokens launch. Your sale stays open and nothing is lost. The new terms will be shown here before closing reopens.",
      });
    }
    // Neither got as far as Bench's payer, the chain, a send or a launch.
    expect(created).toBe(0);
    expect(chain.reads.length).toBe(reads);
    expect(sends).toEqual([]);
    expect(launched).toBe(0);
    // Nor as far as the member's rows: their terms weren't asked for again.
    expect(termsAsked.length).toBe(terms);
    expect(errors).toEqual([
      "[close-sale] prepare refused: all_closes_paused",
      "[close-sale] relay refused: all_closes_paused",
    ]);
  });

  test("a pause is said to a signed-in member within their limit only: another origin, no session and the limit come first", async () => {
    const paused = (overrides: Partial<CloseSaleHandlerDependencies> = {}) =>
      handlerDeps(() => closeDeps(), {
        closesPaused: () => true,
        ...overrides,
      });
    let response = await handleCloseSalePrepare(
      post({}, "https://evil.example"),
      paused()
    );
    expect(await errorOf(response)).toBe("forbidden");
    member = null;
    response = await handleCloseSalePrepare(post({}), paused());
    expect(await errorOf(response)).toBe("signed_out");
    member = { id: OWNER_ID, xUserId: "x_owner", onboardedAt: SIGNED_UP };
    response = await handleCloseSalePrepare(
      post({}),
      paused({ allow: () => false })
    );
    expect(await errorOf(response)).toBe("rate_limited");
    // And it comes before the network: a member outside it hears the pause.
    inNetwork = false;
    response = await handleCloseSalePrepare(post({}), paused());
    expect(await errorOf(response)).toBe("all_closes_paused");
  });

  test("asks for both steps of the sign-up, on the server too: before prepare and before the relay", async () => {
    let created = 0;
    const deps = handlerDeps(async () => {
      created += 1;
      return closeDeps();
    });
    // Signed in but never finished signing up: the terms aren't even asked.
    member = { id: OWNER_ID, xUserId: "x_owner", onboardedAt: null };
    let response = await handleCloseSalePrepare(post({}), deps);
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_set_up");
    expect(termsAsked).toEqual([]);

    // Signed up, but the terms changed since they were accepted.
    member = { id: OWNER_ID, xUserId: "x_owner", onboardedAt: SIGNED_UP };
    accepted = false;
    response = await handleCloseSalePrepare(post({}), deps);
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_set_up");
    expect(termsAsked).toEqual([OWNER_ID]);
    response = await handleCloseSaleRelay(post({ transaction: "AAAA" }), deps);
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_set_up");
    // Nothing got as far as Bench's payer, the chain or a send.
    expect(created).toBe(0);
    expect(chain.reads).toEqual([]);
    expect(sends).toEqual([]);

    // Accepted: the close is prepared.
    accepted = true;
    response = await handleCloseSalePrepare(post({}), deps);
    expect(response.status).toBe(200);
  });

  test("refuses a body that names anything: the sale is the member's own", async () => {
    const deps = handlerDeps(() => closeDeps());
    for (const body of [
      "not json",
      [],
      "null",
      { mint: MINT },
      { owner: addressOf(12) },
      { transaction: "AAAA" },
    ]) {
      const response = await handleCloseSalePrepare(post(body), deps);
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe("bad_request");
    }
  });

  test("a refusal answers its code and status; logs carry the code only", async () => {
    const [tokenState] = await findTokenStatePda({ owner: owner.address });
    const state = chain.accounts.get(tokenState)!;
    chain.set({
      ...state,
      data: Uint8Array.from(
        getTokenStateEncoder().encode({
          ...getTokenStateDecoder().decode(state.data),
          presaleTotal: 0n,
          depositors: 0,
        })
      ),
    });
    const deps = await closeDeps();
    const response = await handleCloseSalePrepare(
      post({}),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toBe("empty_sale");
    expect(errors).toEqual(["[close-sale] prepare refused: empty_sale"]);
    for (const line of errors) {
      expect(line).not.toContain(owner.address);
      expect(line).not.toContain(MINT);
      expect(line).not.toContain(OWNER_ID);
    }
  });

  test("the member is the session's: a member without a token is told so", async () => {
    member = {
      id: "22222222-2222-4222-8222-222222222222",
      xUserId: "x_other",
      onboardedAt: SIGNED_UP,
    };
    const other = await wallet();
    const response = await handleCloseSalePrepare(
      post({}),
      handlerDeps(() => closeDeps({ memberWallet: async () => other.address }))
    );
    expect(response.status).toBe(404);
    expect(await errorOf(response)).toBe("no_token");
  });

  test("a missing key answers 503; anything unexpected 502, without its message", async () => {
    let response = await handleCloseSalePrepare(
      post({}),
      handlerDeps(() =>
        Promise.reject(new Error("BENCH_PAYER_KEYPAIR_PATH is not set"))
      )
    );
    expect(response.status).toBe(503);
    expect(await errorOf(response)).toBe("unavailable");
    expect(errors).toEqual(["[close-sale] prepare unavailable"]);

    response = await handleCloseSalePrepare(
      post({}),
      handlerDeps(() =>
        closeDeps({
          memberWallet: () =>
            Promise.reject(
              new Error("https://rpc.example.com/?api-key=secret")
            ),
        })
      )
    );
    expect(response.status).toBe(502);
    const text = JSON.stringify(await response.json());
    expect(text).not.toContain("api-key");
    expect(errors.join("\n")).not.toContain("api-key");
    expect(errors.at(-1)).toBe("[close-sale] prepare failed");
  });
});

describe("the session before the body (the second review's H-14)", () => {
  /** A request whose body notes whether it was read. */
  function watched(body: unknown) {
    let read = false;
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const request = new Request(`${ORIGIN}/api/close-sale/x`, {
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

  test("the session, the limit, the network and the sign-up, in that order, all before the body", async () => {
    const asked: string[] = [];
    const deps = handlerDeps(() => closeDeps(), {
      sessionUser: async () => {
        asked.push("session");
        return member;
      },
      allow: (memberId) => {
        asked.push(`limit ${memberId}`);
        return true;
      },
      isNetworkMember: async () => {
        asked.push("network");
        return true;
      },
      acceptedTerms: async () => {
        asked.push("terms");
        return true;
      },
    });
    const response = await handleCloseSalePrepare(post({}), deps);
    expect(response.status).toBe(200);
    expect(asked).toEqual(["session", `limit ${OWNER_ID}`, "network", "terms"]);
  });

  test("signed out, over the limit, outside the network or not set up: the body is never read", async () => {
    for (const [change, status] of [
      [() => (member = null), 401],
      [() => (inNetwork = false), 403],
      [() => (accepted = false), 403],
    ] as const) {
      member = { id: OWNER_ID, xUserId: "x_owner", onboardedAt: SIGNED_UP };
      inNetwork = true;
      accepted = true;
      change();
      for (const handler of [handleCloseSalePrepare, handleCloseSaleRelay]) {
        const { request, read } = watched({});
        expect(
          (
            await handler(
              request,
              handlerDeps(() => closeDeps())
            )
          ).status
        ).toBe(status);
        expect(read()).toBe(false);
      }
    }
    member = { id: OWNER_ID, xUserId: "x_owner", onboardedAt: SIGNED_UP };
    inNetwork = true;
    accepted = true;
    let networkAsked = 0;
    for (const handler of [handleCloseSalePrepare, handleCloseSaleRelay]) {
      const { request, read } = watched({});
      const response = await handler(
        request,
        handlerDeps(() => closeDeps(), {
          allow: () => false,
          isNetworkMember: async () => {
            networkAsked += 1;
            return true;
          },
        })
      );
      expect([response.status, await errorOf(response)]).toEqual([
        429,
        "rate_limited",
      ]);
      expect(read()).toBe(false);
    }
    expect(networkAsked).toBe(0);
    expect(errors).toEqual([
      "[close-sale] prepare refused: rate_limited",
      "[close-sale] relay refused: rate_limited",
    ]);
    expect(chain.reads).toEqual([]);
  });

  test("the relay's \"close pending\" answers count against the member (H-14), and the relay's own limit isn't asked again", async () => {
    const deps = await closeDeps({
      allow: () => false,
      inFlight: { begin: () => false, end: () => {} },
    });
    const transaction = await signedClose({ ...deps, inFlight: undefined });
    const counted: string[] = [];
    const response = await handleCloseSaleRelay(
      post({ transaction, lastValidBlockHeight: "1000" }),
      handlerDeps(async () => deps, {
        allow: (memberId) => {
          counted.push(memberId);
          return true;
        },
      })
    );
    expect([response.status, await errorOf(response)]).toEqual([
      409,
      "close_pending",
    ]);
    expect(counted).toEqual([OWNER_ID]);
    expect(sends).toHaveLength(0);
  });

  test("a body over 16 KiB: 413 too_large, and nothing of the chain read", async () => {
    for (const handler of [handleCloseSalePrepare, handleCloseSaleRelay]) {
      const response = await handler(
        post({ transaction: "A".repeat(17_000), lastValidBlockHeight: "1" }),
        handlerDeps(() => closeDeps())
      );
      expect([response.status, await errorOf(response)]).toEqual([
        413,
        "too_large",
      ]);
    }
    expect(chain.reads).toEqual([]);
  });
});

describe("POST /api/close-sale/relay", () => {
  test("relays the member's signed close: closed, with its signature and the launch's outcome", async () => {
    const deps = await closeDeps();
    const response = await handleCloseSaleRelay(
      post({
        transaction: await signedClose(deps),
        lastValidBlockHeight: "1000",
      }),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: "closed",
      signature: expect.any(String),
      launch: "launched",
    });
    expect(sends).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("a close the RPC lost track of answers 202 pending, and the same request asks again", async () => {
    const deps = await closeDeps();
    const transaction = await signedClose(deps);
    lands = false;
    let response = await handleCloseSaleRelay(
      post({ transaction, lastValidBlockHeight: "1000" }),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(202);
    const pendingBody = (await response.json()) as Record<string, unknown>;
    expect(pendingBody).toEqual({
      status: "pending",
      signature: expect.any(String),
    });

    lands = true;
    response = await handleCloseSaleRelay(
      post({ transaction, lastValidBlockHeight: "1000" }),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "closed",
      signature: pendingBody.signature,
      launch: "launched",
    });
    // The very same transaction both times: Bench's payer signs it the same way.
    expect(sends).toHaveLength(2);
    expect(sends[1]).toBe(sends[0]);
  });

  test("a failed launch is still 200: the close stands, and the log says so without naming anyone", async () => {
    const deps = await closeDeps();
    launch = () => Promise.reject(new Error(`launch of ${MINT} failed`));
    const response = await handleCloseSaleRelay(
      post({
        transaction: await signedClose(deps),
        lastValidBlockHeight: "1000",
      }),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "closed",
      launch: "failed",
    });
    expect(errors).toEqual(["[close-sale] relay closed, launch failed"]);
  });

  test("refuses another origin, no session, a member outside the network, and a body without a transaction", async () => {
    const deps = await closeDeps();
    const transaction = await signedClose(deps);
    const handler = handlerDeps(async () => deps);
    let response = await handleCloseSaleRelay(
      post({ transaction }, "https://evil.example"),
      handler
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("forbidden");

    member = null;
    response = await handleCloseSaleRelay(
      post({ transaction, lastValidBlockHeight: "1000" }),
      handler
    );
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toBe("signed_out");

    member = { id: OWNER_ID, xUserId: "x_owner", onboardedAt: SIGNED_UP };
    inNetwork = false;
    response = await handleCloseSaleRelay(
      post({ transaction, lastValidBlockHeight: "1000" }),
      handler
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_in_network");

    inNetwork = true;
    for (const body of [
      "not json",
      {},
      { transaction: 7 },
      { transaction: "" },
      { transaction: "A".repeat(4097) },
      // The close's last valid block height, from prepare: required, a
      // whole number (the second review's H-17).
      { transaction },
      { transaction, lastValidBlockHeight: 1000 },
      { transaction, lastValidBlockHeight: "-1" },
      { transaction, lastValidBlockHeight: "1e3" },
    ]) {
      response = await handleCloseSaleRelay(post(body), handler);
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe("bad_request");
    }
    expect(sends).toHaveLength(0);
  });

  test("refuses an unsigned close, and another member's", async () => {
    const deps = await closeDeps();
    const prepared = await handleCloseSalePrepare(
      post({}),
      handlerDeps(async () => deps)
    );
    const { transaction } = (await prepared.json()) as { transaction: string };
    let response = await handleCloseSaleRelay(
      post({ transaction, lastValidBlockHeight: "1000" }),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe("bad_transaction");

    // The owner's signed close, sent from another member's session.
    const signed = await signedClose(deps);
    const other = await wallet();
    member = {
      id: "22222222-2222-4222-8222-222222222222",
      xUserId: "x_other",
      onboardedAt: SIGNED_UP,
    };
    response = await handleCloseSaleRelay(
      post({ transaction: signed, lastValidBlockHeight: "1000" }),
      handlerDeps(async () => ({
        ...deps,
        memberWallet: async () => other.address,
      }))
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_own_wallet");
    expect(sends).toHaveLength(0);
    expect(errors).toEqual([
      "[close-sale] relay refused: bad_transaction",
      "[close-sale] relay refused: not_own_wallet",
    ]);
  });

  test("a failed simulation answers 422 with its logs", async () => {
    const deps = await closeDeps();
    const transaction = await signedClose(deps);
    const response = await handleCloseSaleRelay(
      post({ transaction, lastValidBlockHeight: "1000" }),
      handlerDeps(async () => ({
        ...deps,
        rpc: {
          ...deps.rpc,
          simulate: async () => ({
            err: { InstructionError: [1, { Custom: 6054 }] },
            logs: ["Program log: refused"],
          }),
        },
      }))
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: {
        code: "simulation_failed",
        message: "The close failed in simulation",
        logs: ["Program log: refused"],
      },
    });
    expect(sends).toHaveLength(0);
  });

  test("anything unexpected answers 502 without its message", async () => {
    const deps = await closeDeps();
    const transaction = await signedClose(deps);
    const response = await handleCloseSaleRelay(
      post({ transaction, lastValidBlockHeight: "1000" }),
      handlerDeps(async () => ({
        ...deps,
        accounts: {
          ...deps.accounts,
          getAccount: () =>
            Promise.reject(
              new Error("https://rpc.example.com/?api-key=secret")
            ),
        },
      }))
    );
    expect(response.status).toBe(502);
    const text = JSON.stringify(await response.json());
    expect(text).not.toContain("secret");
    expect(errors).toEqual(["[close-sale] relay failed"]);
    expect(sends).toHaveLength(0);
  });
});
