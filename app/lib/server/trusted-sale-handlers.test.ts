import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  decompileTransactionMessage,
  generateKeyPair,
  getAddressDecoder,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getTransactionDecoder,
  signBytes,
  type Address,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getPresaleDepositInstructionDataDecoder,
  getTicketEncoder,
  TICKET_SEED,
} from "../../generated/bench";
import { NO_LIMIT, sealOf, toHex } from "../trusted-sale/seal";
import {
  readApprovalInstruction,
  readApprovalMessage,
} from "./approval-signer";
import type { MessageSigner } from "./bench-payer";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testBlockhash,
  testPayer,
  writeToken,
  type FakeChain,
} from "./test-token-chain";
import { createMemoryTrustLevels } from "./trust-levels";
import type { DepositRequester } from "./trusted-sale-access";
import {
  handlePrepareRequest,
  handleRelayRequest,
  type TrustedSaleHandlerDependencies,
} from "./trusted-sale-handlers";
import type { TrustedSaleDependencies } from "./trusted-sale-relay";

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const ORIGIN = "http://localhost:3002";
const NOW = 1_800_000_000n;
const OWNER = addressOf(11);
const MINT = addressOf(44);
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const BUYER_ID = "22222222-2222-4222-8222-222222222222";
/** The secret the member's browser sealed the level with, as the request carries it. */
const SECRET_HEX = "0123456789abcdef".repeat(4);

/** A deposit's body as the member's browser sends it. */
const depositBody = (fields: Record<string, unknown> = {}) => ({
  action: "deposit",
  mint: MINT,
  lamports: "2000000",
  level: "none",
  secret: SECRET_HEX,
  typed: null,
  ...fields,
});

let chain: FakeChain;
let levels: ReturnType<typeof createMemoryTrustLevels>;
let buyer: MessageSigner;
let sends: string[];
let member: DepositRequester | null;
let errors: string[];
let errorSpy: ReturnType<typeof spyOn>;

async function wallet(): Promise<MessageSigner> {
  const keys = await generateKeyPair();
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    sign: (message) => signBytes(keys.privateKey, message),
  };
}

async function tradeDeps(
  overrides: Partial<TrustedSaleDependencies> = {}
): Promise<TrustedSaleDependencies> {
  const payer = await testPayer();
  const approvalKeyOfTests = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  return {
    accounts: chain.reader,
    memberBarred: async () => false,
    memberIdForWallet: async (address) =>
      address === OWNER
        ? OWNER_ID
        : address === buyer.address
          ? BUYER_ID
          : null,
    areConnected: async () => true,
    // The members have accepted the terms.
    acceptedTerms: async () => true,
    memberWallet: async (id) =>
      id === BUYER_ID ? buyer.address : id === OWNER_ID ? OWNER : null,
    allow: () => true,
    benchPayer: payer,
    approvalKey: async () => approvalKeyOfTests,
    trustLevels: levels,
    rpc: {
      async latestBlockhash() {
        return { blockhash: testBlockhash(1), lastValidBlockHeight: 1_000n };
      },
      async simulate() {
        return { err: null, logs: [] };
      },
      async send(transaction) {
        sends.push(transaction);
      },
      async confirm() {
        return { err: null };
      },
    },
    now: () => NOW,
    ...overrides,
  };
}

function handlerDeps(
  dependencies: () => Promise<TrustedSaleDependencies>,
  overrides: Partial<TrustedSaleHandlerDependencies> = {}
): TrustedSaleHandlerDependencies {
  return {
    sameOrigin: (request) => request.headers.get("origin") === ORIGIN,
    sessionUser: async () => member,
    allow: () => true,
    dependencies,
    ...overrides,
  };
}

const post = (body: unknown, origin = ORIGIN) =>
  new Request(`${ORIGIN}/api/trusted-sale/x`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function errorOf(response: Response) {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

beforeEach(async () => {
  chain = createFakeChain();
  levels = createMemoryTrustLevels();
  buyer = await wallet();
  sends = [];
  member = {
    id: BUYER_ID,
    onboardedAt: new Date("2026-01-01T00:00:00Z"),
    walletCiphertext: "sealed",
  };
  await writeToken(chain, {
    owner: OWNER,
    mint: MINT,
    number: 31,
    uri: `https://arweave.net/${"A".repeat(43)}`,
  });
  errors = [];
  errorSpy = spyOn(console, "error").mockImplementation((...args) => {
    errors.push(args.join(" "));
  });
});

afterEach(() => {
  errorSpy.mockRestore();
});

describe("POST /api/trusted-sale/prepare", () => {
  test("a deposit answers the unsigned transaction; lamports travel as a decimal string", async () => {
    const response = await handlePrepareRequest(
      post(depositBody()),
      handlerDeps(() => tradeDeps())
    );
    expect(response.status).toBe(200);
    const { transaction } = (await response.json()) as { transaction: string };
    const decoded = getTransactionDecoder().decode(
      getBase64Encoder().encode(transaction)
    );
    expect(Object.values(decoded.signatures)).toEqual([null, null]);
  });

  test("refuses another origin, no session, and bodies that aren't a request", async () => {
    const deps = handlerDeps(() => tradeDeps());
    const deposit = depositBody();
    let response = await handlePrepareRequest(
      post(deposit, "https://evil.example"),
      deps
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("forbidden");

    member = null;
    response = await handlePrepareRequest(post(deposit), deps);
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toBe("signed_out");
    member = {
      id: BUYER_ID,
      onboardedAt: new Date("2026-01-01T00:00:00Z"),
      walletCiphertext: "sealed",
    };

    const without = (key: string) => {
      const body: Record<string, unknown> = depositBody();
      delete body[key];
      return body;
    };
    for (const body of [
      "not json",
      {},
      { action: "deposit", mint: MINT },
      { action: "deposit", mint: MINT, lamports: "2000000" },
      { action: "sell", mint: MINT },
      // The amount: a decimal string within u64, 0 included, nothing else.
      without("lamports"),
      depositBody({ lamports: 2000000 }),
      depositBody({ lamports: "-1" }),
      depositBody({ lamports: "01" }),
      depositBody({ lamports: "1.5" }),
      depositBody({ lamports: "99999999999999999999" }),
      depositBody({ lamports: "18446744073709551616" }),
      // The level: "none", or lamports the same way.
      without("level"),
      depositBody({ level: "" }),
      depositBody({ level: "None" }),
      depositBody({ level: "no limit" }),
      depositBody({ level: null }),
      depositBody({ level: 40000000000 }),
      depositBody({ level: "-1" }),
      depositBody({ level: "1.5" }),
      depositBody({ level: "040000000000" }),
      depositBody({ level: "18446744073709551616" }),
      // The secret: 64 lower-case hex digits.
      without("secret"),
      depositBody({ secret: SECRET_HEX.toUpperCase() }),
      depositBody({ secret: SECRET_HEX.slice(1) }),
      depositBody({ secret: `${SECRET_HEX}0` }),
      depositBody({ secret: `${SECRET_HEX.slice(1)}g` }),
      depositBody({ secret: `0x${SECRET_HEX.slice(2)}` }),
      depositBody({ secret: 5 }),
      // What was typed: { text, unit }, or null.
      depositBody({ typed: "6000" }),
      depositBody({ typed: { text: "6000" } }),
      depositBody({ typed: { unit: "usd" } }),
      depositBody({ typed: { text: 6000, unit: "usd" } }),
      depositBody({ typed: { text: "6000", unit: "eur" } }),
      depositBody({ typed: { text: "9".repeat(65), unit: "usd" } }),
      // Read, and not a level as the level field takes one.
      depositBody({ typed: { text: "1,500", unit: "usd" } }),
      depositBody({ typed: { text: "", unit: "sol" } }),
    ]) {
      response = await handlePrepareRequest(post(body), deps);
      expect([body, response.status]).toEqual([body, 400]);
      expect(await errorOf(response)).toBe("bad_request");
    }
    expect(levels.rows.size).toBe(0);
  });

  /** The seal a prepared deposit's approval names, and the member's own level under it. */
  async function preparedLevel(
    body: Record<string, unknown>,
    deps: TrustedSaleDependencies
  ) {
    const response = await handlePrepareRequest(
      post(body),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(200);
    const { transaction } = (await response.json()) as { transaction: string };
    const compiled = getCompiledTransactionMessageDecoder().decode(
      getTransactionDecoder().decode(getBase64Encoder().encode(transaction))
        .messageBytes
    );
    if (compiled.version !== 1) throw new Error("not version 1");
    // The member's token account's creation first (H-11), then the approval.
    const [, check, deposit] =
      decompileTransactionMessage(compiled).instructions;
    const { seal } = readApprovalMessage(
      readApprovalInstruction(check.data!)!.message
    )!;
    return {
      seal,
      amount: getPresaleDepositInstructionDataDecoder().decode(deposit.data!)
        .amount,
      own: await levels.own({ mint: MINT, seal, wallet: buyer.address }),
    };
  }

  test("a deposit's level: \"none\" is no limit, else lamports; what was typed is kept for the member's own view", async () => {
    const deps = await tradeDeps();
    const secret = Uint8Array.from(Buffer.from(SECRET_HEX, "hex"));
    const none = await preparedLevel(depositBody(), deps);
    expect(toHex(none.seal)).toBe(
      toHex(await sealOf(MINT, buyer.address, NO_LIMIT, secret))
    );
    expect(none.own).toEqual({ level: NO_LIMIT, typed: null });
    // The largest u64 written out is the same level.
    expect(
      toHex(
        (await preparedLevel(depositBody({ level: String(NO_LIMIT) }), deps))
          .seal
      )
    ).toBe(toHex(none.seal));
    const typed = await preparedLevel(
      depositBody({
        level: "40000000000",
        typed: { text: "6000.50 ", unit: "usd" },
      }),
      deps
    );
    expect(typed.own).toEqual({
      level: 40_000_000_000n,
      typed: { text: "6000.50", unit: "usd" },
    });
    // Without a typed field at all, nothing typed is kept.
    const body: Record<string, unknown> = depositBody({ level: "2000000000" });
    delete body.typed;
    expect((await preparedLevel(body, deps)).own).toEqual({
      level: 2_000_000_000n,
      typed: null,
    });
  });

  test("a level under 0.001 SOL answers level_below_minimum, 400, with nothing stored", async () => {
    for (const level of ["0", "1", "999999"]) {
      const response = await handlePrepareRequest(
        post(depositBody({ level })),
        handlerDeps(() => tradeDeps())
      );
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe("level_below_minimum");
    }
    expect(levels.rows.size).toBe(0);
    expect(errors).toEqual(
      Array(3).fill("[trusted-sale] prepare refused: level_below_minimum")
    );
  });

  test('lamports "0" changes the level of an order that holds SOL; without one it answers no_ticket, 404', async () => {
    const response = await handlePrepareRequest(
      post(depositBody({ lamports: "0" })),
      handlerDeps(() => tradeDeps())
    );
    expect(response.status).toBe(404);
    expect(await errorOf(response)).toBe("no_ticket");
    // The buyer's ticket, holding 0.005 SOL.
    const encoder = getAddressEncoder();
    const [address, bump] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [TICKET_SEED, encoder.encode(MINT), encoder.encode(buyer.address)],
    });
    chain.set({
      address,
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: rentFor(121),
      executable: false,
      data: Uint8Array.from(
        getTicketEncoder().encode({
          depositor: buyer.address,
          mint: MINT,
          amount: 5_000_000n,
          lastApprovalExpiresAt: NOW - 100n,
          bump,
          seal: new Uint8Array(32).fill(9),
        })
      ),
    });
    const changed = await preparedLevel(
      depositBody({ lamports: "0", level: "25000000000" }),
      await tradeDeps()
    );
    expect(changed.amount).toBe(0n);
    expect(changed.own).toEqual({ level: 25_000_000_000n, typed: null });
  });

  test("a refused approval answers its code and status; logs carry the code only", async () => {
    const response = await handlePrepareRequest(
      post(depositBody()),
      handlerDeps(() => tradeDeps({ areConnected: async () => false }))
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe("not_connected");
    expect(errors).toEqual(["[trusted-sale] prepare refused: not_connected"]);
    for (const line of errors) {
      expect(line).not.toContain(buyer.address);
      expect(line).not.toContain(MINT);
      expect(line).not.toContain(OWNER);
    }
  });

  test("a withdrawal without a deposit answers no_ticket", async () => {
    const response = await handlePrepareRequest(
      post({ action: "withdraw", mint: MINT }),
      handlerDeps(() => tradeDeps())
    );
    expect(response.status).toBe(404);
    expect(await errorOf(response)).toBe("no_ticket");
  });

  test("missing keys answer 503; anything unexpected 502, without its message", async () => {
    let response = await handlePrepareRequest(
      post(depositBody()),
      handlerDeps(() =>
        Promise.reject(new Error("APPROVAL_SIGNER_KEYPAIR_PATH is not set"))
      )
    );
    expect(response.status).toBe(503);
    expect(await errorOf(response)).toBe("unavailable");

    response = await handlePrepareRequest(
      post(depositBody()),
      handlerDeps(() =>
        tradeDeps({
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
  });
});

describe("the session before the body (the second review's H-14)", () => {
  /** A request whose body notes whether it was read. */
  function watched(body: unknown) {
    let read = false;
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const request = new Request(`${ORIGIN}/api/trusted-sale/x`, {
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

  test("signed out or over the limit: refused, the body never read, nothing of the chain", async () => {
    for (const handler of [handlePrepareRequest, handleRelayRequest]) {
      member = null;
      const signedOut = watched(depositBody());
      expect(
        (
          await handler(
            signedOut.request,
            handlerDeps(() => tradeDeps())
          )
        ).status
      ).toBe(401);
      expect(signedOut.read()).toBe(false);

      member = {
        id: BUYER_ID,
        onboardedAt: new Date("2026-01-01T00:00:00Z"),
        walletCiphertext: "sealed",
      };
      const limited = watched(depositBody());
      let built = 0;
      const response = await handler(
        limited.request,
        handlerDeps(
          () => {
            built += 1;
            return tradeDeps();
          },
          { allow: () => false }
        )
      );
      expect([response.status, await errorOf(response)]).toEqual([
        429,
        "rate_limited",
      ]);
      expect(limited.read()).toBe(false);
      expect(built).toBe(0);
    }
    expect(chain.reads).toEqual([]);
    expect(errors).toEqual([
      "[trusted-sale] prepare refused: rate_limited",
      "[trusted-sale] relay refused: rate_limited",
    ]);
  });

  test("every request counts, by the member, once: the relay's own limit isn't asked again", async () => {
    const counted: string[] = [];
    const response = await handlePrepareRequest(
      post(depositBody()),
      handlerDeps(() => tradeDeps({ allow: () => false }), {
        allow: (memberId) => {
          counted.push(memberId);
          return true;
        },
      })
    );
    expect(response.status).toBe(200);
    expect(counted).toEqual([BUYER_ID]);
  });

  test("a body over 16 KiB: 413 too_large, and nothing of the chain read", async () => {
    for (const handler of [handlePrepareRequest, handleRelayRequest]) {
      const response = await handler(
        post({ ...depositBody(), padding: "x".repeat(17_000) }),
        handlerDeps(() => tradeDeps())
      );
      expect([response.status, await errorOf(response)]).toEqual([
        413,
        "too_large",
      ]);
    }
    expect(chain.reads).toEqual([]);
  });
});

describe("POST /api/trusted-sale/relay", () => {
  test("relays the member's signed deposit and answers its signature", async () => {
    const deps = await tradeDeps();
    const prepared = await handlePrepareRequest(
      post(depositBody()),
      handlerDeps(async () => deps)
    );
    const { transaction } = (await prepared.json()) as { transaction: string };
    const decoded = getTransactionDecoder().decode(
      getBase64Encoder().encode(transaction)
    );
    const signed = getBase64EncodedWireTransaction({
      ...decoded,
      signatures: {
        ...decoded.signatures,
        [buyer.address]: await buyer.sign(new Uint8Array(decoded.messageBytes)),
      },
    });
    const response = await handleRelayRequest(
      post({ transaction: signed }),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      action: string;
      signature: string;
    };
    expect(body.action).toBe("deposit");
    expect(typeof body.signature).toBe("string");
    expect(sends).toHaveLength(1);
  });

  test("after the checks, the answer says how far the transaction got: each code with its status, and the log the code alone", async () => {
    const failing: Array<
      [Partial<TrustedSaleDependencies["rpc"]>, string, number]
    > = [
      [
        {
          simulate: () =>
            Promise.reject(new Error("https://rpc.example.com/?api-key=x")),
        },
        "simulation_unavailable",
        503,
      ],
      [
        { simulate: async () => ({ err: "refused", logs: [] }) },
        "simulation_failed",
        422,
      ],
      [
        {
          send: () =>
            Promise.reject(new Error("https://rpc.example.com/?api-key=x")),
        },
        "send_failed",
        502,
      ],
      [
        { confirm: () => Promise.reject(new Error("not in time")) },
        "not_confirmed",
        504,
      ],
      [
        { confirm: async () => ({ err: { InstructionError: [1, "x"] } }) },
        "failed_on_chain",
        422,
      ],
    ];
    for (const [rpc, code, status] of failing) {
      const base = await tradeDeps();
      const deps = { ...base, rpc: { ...base.rpc, ...rpc } };
      const prepared = await handlePrepareRequest(
        post(depositBody()),
        handlerDeps(async () => deps)
      );
      const { transaction } = (await prepared.json()) as {
        transaction: string;
      };
      const decoded = getTransactionDecoder().decode(
        getBase64Encoder().encode(transaction)
      );
      const signed = getBase64EncodedWireTransaction({
        ...decoded,
        signatures: {
          ...decoded.signatures,
          [buyer.address]: await buyer.sign(
            new Uint8Array(decoded.messageBytes)
          ),
        },
      });
      errors.length = 0;
      const response = await handleRelayRequest(
        post({ transaction: signed }),
        handlerDeps(async () => deps)
      );
      expect([code, response.status]).toEqual([code, status]);
      const text = await response.text();
      expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(
        code
      );
      expect(text).not.toContain("api-key");
      expect(errors).toEqual([`[trusted-sale] relay refused: ${code}`]);
    }
  });

  test("anything unexpected at the relay still answers send_failed, 502, without its message", async () => {
    const deps = await tradeDeps({
      memberWallet: () =>
        Promise.reject(new Error("https://rpc.example.com/?api-key=secret")),
    });
    const response = await handleRelayRequest(
      post({ transaction: "AQID" }),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(502);
    const text = await response.text();
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(
      "send_failed"
    );
    expect(text).not.toContain("api-key");
    expect(errors).toEqual(["[trusted-sale] relay failed"]);
  });

  test("refuses a body without a transaction, and an unsigned one", async () => {
    const deps = await tradeDeps();
    let response = await handleRelayRequest(
      post({}),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe("bad_request");

    const prepared = await handlePrepareRequest(
      post(depositBody()),
      handlerDeps(async () => deps)
    );
    const { transaction } = (await prepared.json()) as { transaction: string };
    response = await handleRelayRequest(
      post({ transaction }),
      handlerDeps(async () => deps)
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe("bad_transaction");
    expect(sends).toHaveLength(0);
  });
});
