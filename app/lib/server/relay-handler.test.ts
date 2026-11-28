/**
 * The relay route's logic: the member comes from the session, must be in the
 * network and must sign in their own browser; a first passkey only after
 * both steps of the sign-up; dev members only in dev builds. A replacement
 * is told to its member once it has landed, and followed after the answer
 * where it may still land. Every answer is `private, no-store`. The
 * transactions are real version 1 pull-key transactions.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64Decoder,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
  type Address,
  type Blockhash,
} from "@solana/kit";
import "./test-env";
import { encodeV1, parseV1 } from "../testing/v1-wire";
import {
  pullKeyTransaction,
  TEST_APPROVAL_EXPIRES_AT,
  TEST_APPROVAL_KEY,
} from "../turnkey/test-transactions";
import type { RelayRpc, SentPullKeyChange } from "./pull-key-relay";
import {
  handleRelayRequest,
  type RelayHandlerDependencies,
} from "./relay-handler";

const ORIGIN = "http://localhost:3002";
const member = await generateKeyPair();
const memberAddress = await getAddressFromPublicKey(member.publicKey);
const payer = await generateKeyPair();
const payerAddress = await getAddressFromPublicKey(payer.publicKey);
/** The blockhash test-transactions.ts builds every change with. */
const BLOCKHASH = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash;
const DEV_MEMBER = "00000000-0000-4000-8000-000000000001";

const base64 = (bytes: Uint8Array) => getBase64Decoder().decode(bytes);
const unsigned = await pullKeyTransaction(
  "register",
  memberAddress,
  payerAddress
);
async function signedByMember(bytes: Uint8Array) {
  const transaction = getTransactionDecoder().decode(bytes);
  return new Uint8Array(
    getTransactionEncoder().encode({
      ...transaction,
      signatures: {
        ...transaction.signatures,
        [memberAddress]: await signBytes(
          member.privateKey,
          transaction.messageBytes
        ),
      },
    })
  );
}

function post(body: unknown, origin = ORIGIN) {
  return new Request(`${ORIGIN}/api/pull-keys/relay`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const replacing = await pullKeyTransaction(
  "replace",
  memberAddress,
  payerAddress
);
const cancelling = await pullKeyTransaction(
  "cancel",
  memberAddress,
  payerAddress
);
const register = async () => ({
  transaction: base64(await signedByMember(unsigned)),
});
const replace = async () => ({
  transaction: base64(await signedByMember(replacing)),
});
// Stopping a replacement needs no wallet signature.
const cancel = () => ({ transaction: base64(cancelling) });

/** A member who finished signing up. */
const SIGNED_UP = {
  id: "member-1",
  xUserId: "x-member-1",
  onboardedAt: new Date("2026-11-01T12:00:00Z"),
};

/** An RPC on which every change lands. */
const LANDING: RelayRpc = {
  simulate: async () => ({ err: null, logs: [] }),
  send: async () => {},
  confirm: async () => ({ err: null }),
};

/**
 * The route's surroundings, noting what happened: the transactions handed
 * to the RPC (`sent`, also where sending failed), the dev signer's members,
 * the members told of a replacement, the replacements left to follow, and
 * whose terms were read. `rpc` replaces parts of an RPC on which everything
 * lands.
 */
function deps(
  overrides: Partial<RelayHandlerDependencies> = {},
  rpc: Partial<RelayRpc> = {}
) {
  const sent: string[] = [];
  const devSigned: string[] = [];
  const told: string[] = [];
  const watched: Array<{ memberId: string; change: SentPullKeyChange }> = [];
  const termsRead: string[] = [];
  const value: RelayHandlerDependencies = {
    replacementStarted: (memberId) => void told.push(memberId),
    replacementUnconfirmed: (memberId, change) =>
      void watched.push({ memberId, change }),
    sameOrigin: (request) => request.headers.get("origin") === ORIGIN,
    sessionUser: async () => SIGNED_UP,
    isNetworkMember: async () => true,
    allow: () => true,
    acceptedTerms: async (memberId) => {
      termsRead.push(memberId);
      return true;
    },
    devMembers: async () => ({
      isDevMember: async (id) => id === DEV_MEMBER,
      signAsDevMember: async (_id, _wallet, message) => {
        devSigned.push(_id);
        return signBytes(member.privateKey, message);
      },
    }),
    relay: async () => ({
      memberWallet: async () => memberAddress as Address,
      benchPayer: {
        address: payerAddress,
        sign: (message) => signBytes(payer.privateKey, message),
      },
      // Bench's approval in a first key and a replacement
      // (test-transactions.ts), current by this clock.
      approvalSigner: async () => TEST_APPROVAL_KEY,
      chainTime: async () => TEST_APPROVAL_EXPIRES_AT - 240n,
      serverTime: () => TEST_APPROVAL_EXPIRES_AT - 240n,
      rpc: {
        simulate: rpc.simulate ?? LANDING.simulate,
        send: async (wire) => {
          sent.push(wire);
          await (rpc.send ?? LANDING.send)(wire);
        },
        confirm: rpc.confirm ?? LANDING.confirm,
      },
    }),
    ...overrides,
  };
  return { value, sent, devSigned, told, watched, termsRead };
}

/** The RPC's ways for a change not to go through, by the code the relay answers. */
const FAILING: Record<string, Partial<RelayRpc>> = {
  simulation_unavailable: {
    simulate: async () => {
      throw new Error("no answer");
    },
  },
  simulation_failed: {
    simulate: async () => ({ err: "refused", logs: ["Program log: no"] }),
  },
  send_failed: {
    send: async () => {
      throw new Error("no connection");
    },
  },
  not_confirmed: {
    confirm: async () => {
      throw new Error("not in time");
    },
  },
  failed_on_chain: { confirm: async () => ({ err: "failed" }) },
};

async function errorOf(response: Response) {
  return (
    (await response.json()) as {
      error?: { code?: string; message?: string; logs?: string[] };
    }
  ).error;
}
async function errorCode(response: Response) {
  return (await errorOf(response))?.code;
}
/** The signature of a transaction as it was handed to the RPC. */
const signatureOf = (wire: string) =>
  getSignatureFromTransaction(
    getTransactionDecoder().decode(getBase64Encoder().encode(wire))
  );

let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => {
  spy.mockRestore();
  // Fixed lines only: a code, and never a member or a wallet.
  for (const line of errors) {
    expect(line).toMatch(
      /^\[pull-keys\] (relay refused: [a-z_]+|relay failed|replacement notice: not scheduled)$/
    );
    expect(line).not.toContain(SIGNED_UP.id);
    expect(line).not.toContain(memberAddress);
  }
});

describe("POST /api/pull-keys/relay", () => {
  test("a network member's own signed transaction is relayed", async () => {
    const { value, sent } = deps();
    const response = await handleRelayRequest(post(await register()), value);
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { signature: string }).signature
    ).toBeTruthy();
    expect(sent).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("a replacement that landed is told to the member, once; no other change is", async () => {
    const replaced = deps();
    const response = await handleRelayRequest(
      post(await replace()),
      replaced.value
    );
    expect(response.status).toBe(200);
    expect(replaced.sent).toHaveLength(1);
    expect(replaced.told).toEqual(["member-1"]);
    // It landed: nothing is left to follow.
    expect(replaced.watched).toEqual([]);

    // Setting up a first passkey, or stopping a replacement, is no replacement.
    for (const body of [await register(), cancel()]) {
      const other = deps();
      expect((await handleRelayRequest(post(body), other.value)).status).toBe(
        200
      );
      expect(other.sent).toHaveLength(1);
      expect(other.told).toEqual([]);
      expect(other.watched).toEqual([]);
    }
  });

  test("a replacement handed to the RPC that the relay didn't see land: followed after the answer, and not told yet", async () => {
    for (const [code, status] of [
      ["send_failed", 502],
      ["not_confirmed", 504],
    ] as const) {
      const late = deps({}, FAILING[code]);
      const response = await handleRelayRequest(
        post(await replace()),
        late.value
      );
      expect([response.status, await errorCode(response)]).toEqual([
        status,
        code,
      ]);
      expect(late.told).toEqual([]);
      // The member, and the change as it was handed on: its signature and
      // blockhash, nothing of the wallet.
      expect(late.sent).toHaveLength(1);
      expect(late.watched).toEqual([
        {
          memberId: "member-1",
          change: {
            action: "startPullKeyRecovery",
            signature: signatureOf(late.sent[0]),
            blockhash: BLOCKHASH,
          },
        },
      ]);
    }
  });

  test("a replacement that can't land any more, or landed refused, is told to nobody and followed by nobody", async () => {
    for (const code of [
      "simulation_unavailable",
      "simulation_failed",
      "failed_on_chain",
    ]) {
      const failing = deps({}, FAILING[code]);
      const response = await handleRelayRequest(
        post(await replace()),
        failing.value
      );
      expect(await errorCode(response)).toBe(code);
      expect(failing.told).toEqual([]);
      expect(failing.watched).toEqual([]);
    }
    // And one from another site, or without a session, never gets that far.
    const elsewhere = deps();
    await handleRelayRequest(
      post(await replace(), "https://evil.example"),
      elsewhere.value
    );
    const signedOut = deps({ sessionUser: async () => null });
    await handleRelayRequest(post(await replace()), signedOut.value);
    for (const { told, watched } of [elsewhere, signedOut]) {
      expect(told).toEqual([]);
      expect(watched).toEqual([]);
    }
  });

  test("another change that may still land isn't followed: only a replacement is mailed", async () => {
    for (const body of [await register(), cancel()])
      for (const code of ["send_failed", "not_confirmed"]) {
        const late = deps({}, FAILING[code]);
        const response = await handleRelayRequest(post(body), late.value);
        expect(await errorCode(response)).toBe(code);
        expect(late.watched).toEqual([]);
        expect(late.told).toEqual([]);
      }
  });

  test("a dev member's replacement is told to nobody and followed by nobody: they have no address", async () => {
    for (const rpc of [{}, FAILING.not_confirmed, FAILING.send_failed]) {
      const dev = deps({ sessionUser: async () => null }, rpc);
      await handleRelayRequest(
        post({ memberId: DEV_MEMBER, transaction: base64(replacing) }),
        dev.value
      );
      expect(dev.sent).toHaveLength(1);
      expect(dev.told).toEqual([]);
      expect(dev.watched).toEqual([]);
    }
  });

  test("the relay's codes reach the page as they are, with their statuses; a failure it didn't expect is send_failed", async () => {
    const expected: Record<string, [number, string]> = {
      simulation_unavailable: [
        503,
        "The RPC didn't answer the simulation; nothing was sent",
      ],
      simulation_failed: [422, "The transaction failed in simulation"],
      send_failed: [
        502,
        "Sending the transaction failed; it may have reached the network",
      ],
      not_confirmed: [
        504,
        "The transaction was sent, and wasn't confirmed in time; it may still land",
      ],
      failed_on_chain: [
        422,
        "The pull-key change landed, and the program refused it; nothing changed",
      ],
    };
    for (const [code, [status, message]] of Object.entries(expected)) {
      errors.length = 0;
      const response = await handleRelayRequest(
        post(await register()),
        deps({}, FAILING[code]).value
      );
      const error = await errorOf(response);
      expect({
        code,
        status: response.status,
        message: error?.message,
      }).toEqual({ code, status, message });
      expect(error?.code).toBe(code);
      expect(errors).toEqual([`[pull-keys] relay refused: ${code}`]);
    }
    // The simulation's logs go with its refusal.
    const refused = await handleRelayRequest(
      post(await register()),
      deps({}, FAILING.simulation_failed).value
    );
    expect((await errorOf(refused))?.logs).toEqual(["Program log: no"]);

    errors.length = 0;
    const broken = deps({
      relay: async () => {
        throw new Error("no payer key at /secret/path");
      },
    });
    const response = await handleRelayRequest(
      post(await register()),
      broken.value
    );
    expect([response.status, await errorOf(response)]).toEqual([
      502,
      { code: "send_failed", message: "The relay failed" },
    ]);
    expect(errors).toEqual(["[pull-keys] relay failed"]);
  });

  test("a transaction kit reads but can't write back (the wallet among the signers twice): 400 bad_transaction, not the 502 of a failure the relay didn't expect", async () => {
    const parsed = parseV1(await signedByMember(unsigned));
    if (!parsed.ok) throw new Error(parsed.why);
    const tx = parsed.tx;
    const at = tx.header.signers;
    const move = (index: number) => (index >= at ? index + 1 : index);
    const twice = encodeV1({
      ...tx,
      header: {
        ...tx.header,
        signers: at + 1,
        readonlySigners: tx.header.readonlySigners + 1,
      },
      accounts: [
        ...tx.accounts.slice(0, at),
        tx.accounts[1],
        ...tx.accounts.slice(at),
      ],
      instructions: tx.instructions.map((ix) => ({
        ...ix,
        program: move(ix.program),
        accounts: ix.accounts.map(move),
      })),
      signatures: [...tx.signatures, new Uint8Array(64)],
    });
    const { value, sent } = deps();
    const response = await handleRelayRequest(
      post({ transaction: base64(twice) }),
      value
    );
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("bad_transaction");
    expect(sent).toEqual([]);
    expect(errors).toEqual(["[pull-keys] relay refused: bad_transaction"]);
  });

  test("a signed-in member's unsigned transaction is refused: no server-side signer for them", async () => {
    const { value, sent, devSigned } = deps();
    const response = await handleRelayRequest(
      post({ transaction: base64(unsigned) }),
      value
    );
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("bad_transaction");
    expect(sent).toHaveLength(0);
    expect(devSigned).toHaveLength(0);
  });

  test("refused before anything is checked: another site, signed out, outside the network", async () => {
    const { transaction } = await register();
    const crossSite = deps();
    const fromElsewhere = await handleRelayRequest(
      post({ transaction }, "https://evil.example"),
      crossSite.value
    );
    expect(fromElsewhere.status).toBe(403);
    expect(await errorCode(fromElsewhere)).toBe("forbidden");

    const signedOut = deps({ sessionUser: async () => null });
    const noSession = await handleRelayRequest(
      post({ transaction }),
      signedOut.value
    );
    expect(noSession.status).toBe(401);
    expect(await errorCode(noSession)).toBe("signed_out");

    const outsider = deps({ isNetworkMember: async () => false });
    const notInNetwork = await handleRelayRequest(
      post({ transaction }),
      outsider.value
    );
    expect(notInNetwork.status).toBe(403);
    expect(await errorCode(notInNetwork)).toBe("not_in_network");

    for (const { sent, termsRead } of [crossSite, signedOut, outsider]) {
      expect(sent).toHaveLength(0);
      expect(termsRead).toEqual([]);
    }
  });

  test("a dev member's id works only in dev builds, only for dev members, with the dev signer", async () => {
    const transaction = base64(unsigned);

    const production = deps({ devMembers: async () => null });
    expect(
      (
        await handleRelayRequest(
          post({ memberId: DEV_MEMBER, transaction }),
          production.value
        )
      ).status
    ).toBe(400);

    const notDev = deps();
    const unknown = await handleRelayRequest(
      post({ memberId: "00000000-0000-4000-8000-000000000002", transaction }),
      notDev.value
    );
    expect(await errorCode(unknown)).toBe("unknown_member");

    const dev = deps({ sessionUser: async () => null });
    const relayed = await handleRelayRequest(
      post({ memberId: DEV_MEMBER, transaction }),
      dev.value
    );
    expect(relayed.status).toBe(200);
    expect(dev.devSigned).toEqual([DEV_MEMBER]);
    expect(dev.sent).toHaveLength(1);
  });
});

describe("the size of a first key and a replacement", () => {
  test("Bench's approval first (274 bytes more) still fits the route's 4,096 base64 characters, with room for client data well past what browsers send", async () => {
    // Measured 2026-11-27 with the standard client data: a first key is 954
    // bytes, 1,272 base64 characters (680 before the approval); a
    // replacement 920, 1,228 (646 before). The route takes 4,096
    // characters, 3,072 bytes.
    for (const [body, bytes] of [
      [await register(), 954],
      [await replace(), 920],
    ] as const) {
      expect(getBase64Encoder().encode(body.transaction).length).toBe(bytes);
      expect(body.transaction.length).toBe(4 * Math.ceil(bytes / 3));
      // Room for 2,000 bytes more of client data.
      expect(4 * Math.ceil((bytes + 2_000) / 3)).toBeLessThanOrEqual(4096);
    }
  });
});

describe("a first passkey only after both steps of the sign-up", () => {
  test("a member who hasn't finished signing up: 403 not_set_up, nothing is sent, and their terms aren't read", async () => {
    const newcomer = deps({
      sessionUser: async () => ({ ...SIGNED_UP, onboardedAt: null }),
    });
    const response = await handleRelayRequest(
      post(await register()),
      newcomer.value
    );
    expect([response.status, await errorOf(response)]).toEqual([
      403,
      { code: "not_set_up", message: "Finish signing up first" },
    ]);
    expect(newcomer.sent).toHaveLength(0);
    expect(newcomer.termsRead).toEqual([]);
  });

  test("a member who finished, but hasn't accepted the terms as they stand now: 403 not_set_up, and nothing is sent", async () => {
    const termsRead: string[] = [];
    const behind = deps({
      acceptedTerms: async (memberId) => {
        termsRead.push(memberId);
        return false;
      },
    });
    const response = await handleRelayRequest(
      post(await register()),
      behind.value
    );
    expect([response.status, await errorCode(response)]).toEqual([
      403,
      "not_set_up",
    ]);
    expect(termsRead).toEqual(["member-1"]);
    expect(behind.sent).toHaveLength(0);
  });

  test("both steps: the first passkey is relayed, the member's own terms read once", async () => {
    const ready = deps();
    const response = await handleRelayRequest(
      post(await register()),
      ready.value
    );
    expect(response.status).toBe(200);
    expect(ready.termsRead).toEqual(["member-1"]);
    expect(ready.sent).toHaveLength(1);
  });

  test("starting or stopping a replacement asks for neither: they protect a pull", async () => {
    for (const body of [await replace(), cancel()]) {
      const termsRead: string[] = [];
      const anyone = deps({
        sessionUser: async () => ({ ...SIGNED_UP, onboardedAt: null }),
        acceptedTerms: async (memberId) => {
          termsRead.push(memberId);
          return false;
        },
      });
      const response = await handleRelayRequest(post(body), anyone.value);
      expect(response.status).toBe(200);
      expect(anyone.sent).toHaveLength(1);
      expect(termsRead).toEqual([]);
    }
  });

  test("a dev member is asked nothing, as before", async () => {
    const dev = deps({
      sessionUser: async () => ({ ...SIGNED_UP, onboardedAt: null }),
      acceptedTerms: async () => false,
    });
    const response = await handleRelayRequest(
      post({ memberId: DEV_MEMBER, transaction: base64(unsigned) }),
      dev.value
    );
    expect(response.status).toBe(200);
    expect(dev.sent).toHaveLength(1);
  });

  test("terms that can't be read are no refusal: the relay failed, and nothing is sent", async () => {
    const unreadable = deps({
      acceptedTerms: async () => {
        throw new Error("the database is down");
      },
    });
    const response = await handleRelayRequest(
      post(await register()),
      unreadable.value
    );
    expect([response.status, await errorCode(response)]).toEqual([
      502,
      "send_failed",
    ]);
    expect(unreadable.sent).toHaveLength(0);
    expect(errors).toEqual(["[pull-keys] relay failed"]);
  });
});

describe("a notice that throws anyway", () => {
  test("doesn't turn a replacement that landed into an error: its signature is the answer", async () => {
    const loud = deps({
      replacementStarted: () => {
        throw new Error("after() outside a request");
      },
    });
    const response = await handleRelayRequest(
      post(await replace()),
      loud.value
    );
    expect(response.status).toBe(200);
    expect((await response.json()) as { signature: string }).toEqual({
      signature: signatureOf(loud.sent[0]),
    });
    expect(errors).toEqual(["[pull-keys] replacement notice: not scheduled"]);
  });

  test("doesn't change the answer for a replacement that may still land", async () => {
    const loud = deps(
      {
        replacementUnconfirmed: () => {
          throw new Error("after() outside a request");
        },
      },
      FAILING.not_confirmed
    );
    const response = await handleRelayRequest(
      post(await replace()),
      loud.value
    );
    expect([response.status, await errorCode(response)]).toEqual([
      504,
      "not_confirmed",
    ]);
    expect(errors).toEqual([
      "[pull-keys] replacement notice: not scheduled",
      "[pull-keys] relay refused: not_confirmed",
    ]);
  });
});

describe("every answer", () => {
  test("is one member's own: private, and kept by nobody", async () => {
    const asked = async (
      body: unknown,
      overrides: Partial<RelayHandlerDependencies> = {},
      rpc: Partial<RelayRpc> = {},
      origin = ORIGIN
    ) => handleRelayRequest(post(body, origin), deps(overrides, rpc).value);
    const answers: Array<[string, () => Promise<Response>]> = [
      ["relayed", async () => asked(await register())],
      [
        "forbidden",
        async () => asked(await register(), {}, {}, "https://evil.example"),
      ],
      ["bad_request", () => asked({})],
      [
        "signed_out",
        async () => asked(await register(), { sessionUser: async () => null }),
      ],
      [
        "not_in_network",
        async () =>
          asked(await register(), { isNetworkMember: async () => false }),
      ],
      [
        "unknown_member",
        () =>
          asked({
            memberId: "00000000-0000-4000-8000-000000000002",
            transaction: base64(unsigned),
          }),
      ],
      ["bad_transaction", () => asked({ transaction: base64(unsigned) })],
      [
        "not_set_up",
        async () =>
          asked(await register(), { acceptedTerms: async () => false }),
      ],
      // A failure the relay didn't expect.
      [
        "send_failed",
        async () =>
          asked(await register(), {
            relay: async () => {
              throw new Error("down");
            },
          }),
      ],
      ...Object.entries(FAILING).map(
        ([code, rpc]): [string, () => Promise<Response>] => [
          code,
          async () => asked(await register(), {}, rpc),
        ]
      ),
    ];
    expect(answers).toHaveLength(14);
    for (const [what, answer] of answers) {
      const response = await answer();
      expect({
        what,
        cacheControl: response.headers.get("cache-control"),
      }).toEqual({ what, cacheControl: "private, no-store" });
      if (what !== "relayed") expect(await errorCode(response)).toBe(what);
    }
  });
});

/** A request whose body counts the times it was read from, and how much of it there is. */
function counted(text: string, headers: Record<string, string> = {}) {
  let reads = 0;
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads += 1;
        if (reads === 1) controller.enqueue(bytes);
        else controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  const request = new Request(`${ORIGIN}/api/pull-keys/relay`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body: stream,
    duplex: "half",
  } as RequestInit);
  return { request, reads: () => reads };
}

describe("the session before the body (the second review's H-14)", () => {
  /** A production build's surroundings: no dev members. */
  const production = (overrides: Partial<RelayHandlerDependencies> = {}) =>
    deps({ devMembers: async () => null, ...overrides });

  test("signed out, over the limit, or outside the network: refused without a byte of the body read", async () => {
    const body = JSON.stringify(await register());
    const asked: string[] = [];
    const refusals: Array<[string, Partial<RelayHandlerDependencies>]> = [
      ["signed_out", { sessionUser: async () => null }],
      ["rate_limited", { allow: () => false }],
      [
        "not_in_network",
        {
          isNetworkMember: async () => {
            asked.push("network");
            return false;
          },
        },
      ],
    ];
    for (const [code, overrides] of refusals) {
      const { request, reads } = counted(body);
      const { value, sent } = production(overrides);
      const response = await handleRelayRequest(request, value);
      expect([code, await errorCode(response)]).toEqual([code, code]);
      expect(reads()).toBe(0);
      expect(sent).toEqual([]);
    }
    expect(errors).toEqual(["[pull-keys] relay refused: rate_limited"]);
    expect(asked).toEqual(["network"]);
  });

  test("the limit counts before the network is asked: a member over it costs no database read", async () => {
    const counts: string[] = [];
    const { value } = production({
      allow: (memberId) => {
        counts.push(memberId);
        return false;
      },
      isNetworkMember: async () => {
        counts.push("network");
        return true;
      },
    });
    const response = await handleRelayRequest(post(await register()), value);
    expect(response.status).toBe(429);
    expect(counts).toEqual(["member-1"]);
  });

  test("counted once per request, by the member, and the change is relayed", async () => {
    const counts: string[] = [];
    const { value, sent } = production({
      allow: (memberId) => {
        counts.push(memberId);
        return true;
      },
    });
    const response = await handleRelayRequest(post(await register()), value);
    expect(response.status).toBe(200);
    expect(counts).toEqual(["member-1"]);
    expect(sent).toHaveLength(1);
  });

  test("a body over 16 KiB: 413, whether its length says so or it only arrives so, and nothing is relayed", async () => {
    const big = JSON.stringify({
      transaction: (await register()).transaction,
      padding: "x".repeat(17_000),
    });
    const headerSets: Record<string, string>[] = [
      {},
      { "content-length": String(big.length) },
    ];
    for (const headers of headerSets) {
      const { request } = counted(big, headers);
      const { value, sent } = production();
      const response = await handleRelayRequest(request, value);
      expect(response.status).toBe(413);
      expect(await errorCode(response)).toBe("too_large");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(sent).toEqual([]);
    }
    // A dev build's too.
    const { request } = counted(big);
    const dev = deps();
    expect((await handleRelayRequest(request, dev.value)).status).toBe(413);
  });

  test("a dev member's change counts against the dev member", async () => {
    const counts: string[] = [];
    const dev = deps({
      sessionUser: async () => null,
      allow: (memberId) => {
        counts.push(memberId);
        return counts.length < 2;
      },
    });
    const ask = () =>
      handleRelayRequest(
        post({ memberId: DEV_MEMBER, transaction: base64(unsigned) }),
        dev.value
      );
    expect((await ask()).status).toBe(200);
    expect(await errorCode(await ask())).toBe("rate_limited");
    expect(counts).toEqual([DEV_MEMBER, DEV_MEMBER]);
  });
});

describe("the route", () => {
  test("reads the terms as they stand now, hands both kinds of replacement to the notice, with Next's after, and checks Bench's approval against its key and the chain's clock", () => {
    const source = readFileSync(
      path.resolve(import.meta.dir, "../../api/pull-keys/relay/route.ts"),
      "utf8"
    ).replace(/\s+/g, " ");
    for (const wiring of [
      "sessionUser: getSessionUser,",
      "acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),",
      "const notice = passkeyReplacementNotice(after);",
      "replacementStarted: notice.landed,",
      "replacementUnconfirmed: notice.unconfirmed,",
      "approvalSigner: async () => (await approvalSigner()).address,",
      "chainTime: chainClock(serverEnv.SOLANA_RPC_URL),",
      // The member's limit, asked by the handler before the body.
      "isNetworkMember: (member) => isNetworkMember(member), allow: allowPullKeyRelay,",
    ])
      expect(source).toContain(wiring);
    expect(source).toContain('import { after } from "next/server";');
  });
});
