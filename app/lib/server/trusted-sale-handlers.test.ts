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
import type { MessageSigner } from "./bench-payer";
import {
  createFakeChain,
  deployPrograms,
  testBlockhash,
  testPayer,
  writeToken,
  type FakeChain,
} from "./test-token-chain";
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

let chain: FakeChain;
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
  await deployPrograms(chain, { benchPayer: payer.address });
  return {
    accounts: chain.reader,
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
    approvalKey: await testPayer(),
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
      post({ action: "deposit", mint: MINT, lamports: "2000000" }),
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
    const deposit = { action: "deposit", mint: MINT, lamports: "2000000" };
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

    for (const body of [
      "not json",
      {},
      { action: "deposit", mint: MINT },
      { action: "deposit", mint: MINT, lamports: 2000000 },
      { action: "deposit", mint: MINT, lamports: "-1" },
      { action: "deposit", mint: MINT, lamports: "0" },
      { action: "deposit", mint: MINT, lamports: "1.5" },
      { action: "deposit", mint: MINT, lamports: "99999999999999999999" },
      { action: "sell", mint: MINT },
    ]) {
      response = await handlePrepareRequest(post(body), deps);
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe("bad_request");
    }
  });

  test("a refused approval answers its code and status; logs carry the code only", async () => {
    const response = await handlePrepareRequest(
      post({ action: "deposit", mint: MINT, lamports: "2000000" }),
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
      post({ action: "deposit", mint: MINT, lamports: "2000000" }),
      handlerDeps(() =>
        Promise.reject(new Error("APPROVAL_SIGNER_KEYPAIR_PATH is not set"))
      )
    );
    expect(response.status).toBe(503);
    expect(await errorOf(response)).toBe("unavailable");

    response = await handlePrepareRequest(
      post({ action: "deposit", mint: MINT, lamports: "2000000" }),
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

describe("POST /api/trusted-sale/relay", () => {
  test("relays the member's signed deposit and answers its signature", async () => {
    const deps = await tradeDeps();
    const prepared = await handlePrepareRequest(
      post({ action: "deposit", mint: MINT, lamports: "2000000" }),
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
        post({ action: "deposit", mint: MINT, lamports: "2000000" }),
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
      post({ action: "deposit", mint: MINT, lamports: "2000000" }),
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
