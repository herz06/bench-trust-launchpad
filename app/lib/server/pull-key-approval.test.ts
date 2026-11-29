/**
 * Bench's approval of a pull key (POST /api/pull-keys/approval): only for
 * one of the signed-in network member's usable sign-in passkeys, read
 * plainly, and from the chain's clock. The member comes from the session;
 * a first key only after both steps of the sign-up; same-origin only, its
 * own rate limit, and every answer `private, no-store`.
 */
import "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64Encoder,
  signBytes,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findPullKeysPda,
  findTokenStatePda,
  getPullKeysEncoder,
} from "../../generated/bench";
import {
  bytesToHex,
  KEY_APPROVAL_LIFETIME,
  KeyApprovalStep,
  readKeyApprovalMessage,
} from "../pull-keys/encoding";
import {
  isApprovalSignatureValid,
  readApprovalInstruction,
} from "./approval-signer";
import type { MessageSigner } from "./bench-payer";
import { sealPasskeyKey } from "./passkey-crypto";
import type { PasskeyState } from "./passkey-rules";
import type { StoredPasskey } from "./passkey-store";
import {
  chainClock,
  handleKeyApprovalRequest,
  KEY_APPROVAL_STATUS,
  pullKeyReader,
  registeredPullKeys,
  storedPasskeyOf,
  tokenStateReader,
  type KeyApprovalHandlerDependencies,
  type PullKeysOnChain,
} from "./pull-key-approval";
import { createRateLimiter } from "./rate-limit";

const ORIGIN = "http://localhost:3002";
const MEMBER = "6f1c7a9e-0b1d-4c55-9a51-6f7f3f0b8a10";
const OTHER_MEMBER = "7a2d8b0f-1c2e-4d66-8b62-708040c19b21";
/** The server's clock. */
const NOW = new Date("2026-12-01T12:00:00Z");
const DAY = 24 * 60 * 60_000;
/** The chain's clock: ten minutes behind the server's here. */
const CHAIN_NOW = BigInt(NOW.getTime() / 1000) - 600n;

const walletKeys = await generateKeyPair();
const WALLET = await getAddressFromPublicKey(walletKeys.publicKey);
const approvalKeys = await generateKeyPair();
const APPROVAL_KEY = await getAddressFromPublicKey(approvalKeys.publicKey);

/** A compressed P-256 key, from a seed byte. */
const keyOf = (seed: number) => {
  const key = new Uint8Array(33).fill(seed);
  key[0] = seed % 2 ? 0x03 : 0x02;
  return key;
};

let nextRow = 1;
/** One of a member's passkey rows, its key sealed to it as Bench stores it. */
function row(
  key: Uint8Array,
  state: PasskeyState,
  more: Partial<StoredPasskey> = {},
  userId = MEMBER
): StoredPasskey {
  const n = nextRow++;
  const credentialId = `credential-${n}`;
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    userId,
    credentialId,
    keyCiphertext: sealPasskeyKey(userId, credentialId, key),
    transports: ["internal"],
    state,
    activatesAt: null,
    announcedAt: null,
    createdAt: new Date(NOW.getTime() - 30 * DAY),
    lastUsedAt: null,
    ...more,
  };
}

// Keys with letters in their hex: an upper-case key is another text.
const SIGN_IN = keyOf(0xab);
const SECOND = keyOf(0xcd);
/** The pull key the wallet registers on the chain by default: the member's old passkey, none of their sign-in ones. */
const REGISTERED = keyOf(0x11);
/** A wallet's pull keys' account as the chain holds it: `keys` registered, no replacement waiting. */
const onChainOf = (
  keys: Uint8Array[],
  more: Partial<PullKeysOnChain> = {}
): PullKeysOnChain => ({
  keys,
  recoveryKey: new Uint8Array(33),
  recoveryStartedAt: 0n,
  ...more,
});

/** A member who finished signing up. */
const SIGNED_UP = {
  id: MEMBER,
  xUserId: "x-member-1",
  onboardedAt: new Date("2026-11-01T12:00:00Z"),
};

/**
 * The route's surroundings, noting what was read and signed. By default a
 * network member, signed up, with two active sign-in passkeys.
 */
function world(overrides: Partial<KeyApprovalHandlerDependencies> = {}) {
  const noted = {
    signed: [] as Uint8Array[],
    rowsRead: [] as string[],
    termsRead: [] as string[],
    walletsRead: [] as string[],
    /** The wallets whose token was looked for (a first key only). */
    tokensRead: [] as string[],
    /** The wallets whose pull key was looked for (a replacement only). */
    pullKeysRead: [] as string[],
    allowed: [] as string[],
    /** Mails of a replacement's approval, and what was signed before each. */
    mailed: [] as { memberId: string; signedBefore: number }[],
  };
  const rows: StoredPasskey[] = [row(SIGN_IN, "active"), row(SECOND, "active")];
  const approvalKey: MessageSigner = {
    address: APPROVAL_KEY,
    sign: (message) => {
      noted.signed.push(Uint8Array.from(message));
      return signBytes(approvalKeys.privateKey, message);
    },
  };
  const deps: KeyApprovalHandlerDependencies = {
    sameOrigin: (request) => request.headers.get("origin") === ORIGIN,
    sessionUser: async () => SIGNED_UP,
    isNetworkMember: async () => true,
    acceptedTerms: async (memberId) => {
      noted.termsRead.push(memberId);
      return true;
    },
    allow: (memberId) => {
      noted.allowed.push(memberId);
      return true;
    },
    memberWallet: async (memberId) => {
      noted.walletsRead.push(memberId);
      return memberId === MEMBER ? WALLET : null;
    },
    ownsToken: async (wallet) => {
      noted.tokensRead.push(wallet);
      return true;
    },
    pullKeysOf: async (wallet) => {
      noted.pullKeysRead.push(wallet);
      return onChainOf([REGISTERED]);
    },
    passkeyRows: async (memberId) => {
      noted.rowsRead.push(memberId);
      return rows.filter((entry) => entry.userId === memberId);
    },
    approvalKey: async () => approvalKey,
    chainTime: async () => CHAIN_NOW,
    mailReplacement: async (memberId) => {
      noted.mailed.push({ memberId, signedBefore: noted.signed.length });
      return "sent";
    },
    now: () => NOW,
    ...overrides,
  };
  return { deps, noted, rows };
}

function post(body: unknown, origin = ORIGIN) {
  return new Request(`${ORIGIN}/api/pull-keys/approval`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
const body = (step: "first_key" | "replacement", key: Uint8Array) => ({
  step,
  key: bytesToHex(key),
});

async function errorOf(response: Response) {
  return (
    (await response.json()) as { error?: { code?: string; message?: string } }
  ).error;
}

/** What Bench answered for an approval, read back as the program reads it. */
async function approvalOf(response: Response) {
  const answer = (await response.json()) as {
    instructionData: string;
    expiresAt: number;
    signer: string;
  };
  const data = Uint8Array.from(
    getBase64Encoder().encode(answer.instructionData)
  );
  const instruction = readApprovalInstruction(data);
  if (!instruction)
    throw new Error("Not an Ed25519 instruction of one signature");
  return {
    answer,
    data,
    instruction,
    terms: readKeyApprovalMessage(instruction.message),
  };
}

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
  // Fixed lines only: a code, and never a member, a wallet or a key.
  for (const line of errors) {
    expect(line).toMatch(
      /^\[pull-keys\] (approval refused: [a-z_]+|approval failed)$/
    );
    expect(line).not.toContain(MEMBER);
    expect(line).not.toContain(WALLET);
    expect(line).not.toContain(bytesToHex(SIGN_IN));
  }
});

describe("POST /api/pull-keys/approval", () => {
  test("one of the member's own sign-in passkeys: Bench's approval of it for the step asked, for their wallet, from the chain's clock", async () => {
    for (const [step, named] of [
      ["first_key", KeyApprovalStep.FirstKey],
      ["replacement", KeyApprovalStep.Replacement],
    ] as const) {
      const { deps, noted } = world();
      const response = await handleKeyApprovalRequest(
        post(body(step, SECOND)),
        deps
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const { answer, data, instruction, terms } = await approvalOf(response);
      // The Ed25519 instruction of the program's layout: one signature by
      // Bench's approval key, its 126-byte message inside it.
      expect(data.length).toBe(16 + 32 + 64 + 126);
      expect(instruction.signer).toBe(APPROVAL_KEY);
      expect(await isApprovalSignatureValid(instruction)).toBe(true);
      const expiresAt = CHAIN_NOW + BigInt(KEY_APPROVAL_LIFETIME);
      expect(terms).toEqual({
        programId: BENCH_PROGRAM_ADDRESS,
        owner: WALLET,
        key: SECOND,
        step: named,
        expiresAt,
      });
      expect(answer).toEqual({
        instructionData: answer.instructionData,
        expiresAt: Number(expiresAt),
        signer: APPROVAL_KEY,
      });
      // Signed once, over exactly that message.
      expect(noted.signed).toEqual([instruction.message]);
      expect(noted.rowsRead).toEqual([MEMBER]);
      // A replacement is mailed to the member first; a first key isn't.
      expect(noted.mailed).toEqual(
        step === "replacement" ? [{ memberId: MEMBER, signedBefore: 0 }] : []
      );
      expect(errors).toEqual([]);
    }
  });

  test("the expiry counts from the chain's clock where it is behind the server's: 240 seconds ahead of it, within the program's 300", async () => {
    const { deps } = world({ chainTime: async () => CHAIN_NOW });
    const { terms } = await approvalOf(
      await handleKeyApprovalRequest(post(body("first_key", SIGN_IN)), deps)
    );
    expect(terms?.expiresAt).toBe(CHAIN_NOW + 240n);
  });

  test("an RPC whose clock runs ahead gets no approval that lives longer: it counts from the server's clock then (H-35)", async () => {
    const serverNow = BigInt(NOW.getTime() / 1000);
    for (const chainTime of [1_900_000_000n, serverNow + 1n, serverNow]) {
      const { deps } = world({ chainTime: async () => chainTime });
      const { terms } = await approvalOf(
        await handleKeyApprovalRequest(post(body("replacement", SIGN_IN)), deps)
      );
      expect(terms?.expiresAt).toBe(serverNow + 240n);
    }
  });

  test("no hold: the member's passkey is approved however new, the one made at sign-up and a replacement that took effect alike (one passkey per member, 2026-11-28)", async () => {
    for (const step of ["first_key", "replacement"] as const)
      for (const made of [
        row(SIGN_IN, "active", { createdAt: NOW }),
        row(SIGN_IN, "active", {
          createdAt: new Date(NOW.getTime() - 7 * DAY),
          activatesAt: NOW,
          announcedAt: new Date(NOW.getTime() - 7 * DAY),
        }),
      ]) {
        const { deps, noted, rows } = world();
        rows.splice(0, rows.length, made);
        expect(
          (await handleKeyApprovalRequest(post(body(step, SIGN_IN)), deps))
            .status
        ).toBe(200);
        expect(noted.signed).toHaveLength(1);
      }
  });

  test("a replacement written down as active before its date is no sign-in passkey yet: 409, nothing mailed or signed (the verification round's N-04)", async () => {
    for (const step of ["first_key", "replacement"] as const) {
      const { deps, noted, rows } = world();
      const early = keyOf(0x51);
      // What a writer of the database can do: the passkey in use marked
      // replaced, the announced replacement marked active, days early.
      rows.splice(
        0,
        rows.length,
        row(SIGN_IN, "replaced"),
        row(early, "active", {
          createdAt: new Date(NOW.getTime() - 2 * DAY),
          activatesAt: new Date(NOW.getTime() + 5 * DAY),
          announcedAt: new Date(NOW.getTime() - 2 * DAY),
        })
      );
      const response = await handleKeyApprovalRequest(
        post(body(step, early)),
        deps
      );
      expect([response.status, (await errorOf(response))?.code]).toEqual([
        409,
        "not_sign_in_passkey",
      ]);
      expect([noted.signed, noted.mailed]).toEqual([[], []]);
    }
  });

  test("a replacement whose mail to the member doesn't go out: 503 unavailable, and nothing signed (H-06)", async () => {
    for (const mailReplacement of [
      async () => "failed" as const,
      async (): Promise<"sent"> => {
        throw new Error("the mailer's own words");
      },
    ]) {
      const { deps, noted } = world({ mailReplacement });
      const response = await handleKeyApprovalRequest(
        post(body("replacement", SIGN_IN)),
        deps
      );
      expect([response.status, (await errorOf(response))?.code]).toEqual([
        503,
        "unavailable",
      ]);
      expect(noted.signed).toEqual([]);
      expect(JSON.stringify(errors)).not.toContain("own words");
    }
    // A member without a confirmed address can't be told of it: nothing is
    // approved (the verification round's N-22, kept by the re-check round's
    // 01-5), in words that say what to do.
    const { deps, noted } = world({
      mailReplacement: async () => "no_address",
    });
    const response = await handleKeyApprovalRequest(
      post(body("replacement", SIGN_IN)),
      deps
    );
    expect([response.status, await errorOf(response)]).toEqual([
      409,
      {
        code: "no_address",
        message:
          "Bench mails every replacement to your confirmed email address, and you have none yet: confirm one in Settings first",
      },
    ]);
    expect(noted.signed).toEqual([]);
  });

  // The re-check round's 01-1: a replacement by the key the wallet's account
  // registers already is no replacement. Refused before its mail, so an
  // owner asking for their own key again and again spends nobody's mails.
  test("a replacement by a key the wallet's account registers already: 409 already_registered, before any mail, and nothing signed (01-1)", async () => {
    // The member's sign-in passkey is the wallet's pull key already, alone
    // or beside another; the program would refuse it
    // (PullKeyAlreadyRegistered).
    for (const keys of [[SIGN_IN], [REGISTERED, SIGN_IN]]) {
      const { deps, noted } = world({
        pullKeysOf: async () => onChainOf(keys),
      });
      const response = await handleKeyApprovalRequest(
        post(body("replacement", SIGN_IN)),
        deps
      );
      expect([response.status, await errorOf(response)]).toEqual([
        409,
        {
          code: "already_registered",
          message:
            "That passkey approves pulls for your wallet already: there is nothing to replace",
        },
      ]);
      expect([noted.mailed, noted.signed]).toEqual([[], []]);
    }
    expect(errors).toEqual([
      "[pull-keys] approval refused: already_registered",
      "[pull-keys] approval refused: already_registered",
    ]);
    // A first key isn't held to the account: it asks for none.
    const first = world({ pullKeysOf: async () => onChainOf([SIGN_IN]) });
    expect(
      (
        await handleKeyApprovalRequest(
          post(body("first_key", SIGN_IN)),
          first.deps
        )
      ).status
    ).toBe(200);
    expect(first.noted.pullKeysRead).toEqual([]);
  });

  test("the account as the program sees it at the chain's clock: a replacement whose 7 days are over stands alone; one that waits may be started again (01-1)", async () => {
    const asked = async (onChain: PullKeysOnChain, key = SIGN_IN) => {
      const { deps, noted } = world({ pullKeysOf: async () => onChain });
      const response = await handleKeyApprovalRequest(
        post(body("replacement", key)),
        deps
      );
      return {
        status: response.status,
        code: (response.status === 200 ? undefined : await errorOf(response))
          ?.code,
        mailed: noted.mailed.length,
      };
    };
    const startedAt = CHAIN_NOW - 7n * 86_400n;
    // The member's passkey waits as the replacement: its 7 days are over by
    // the chain's clock, so the program holds it as the only key.
    const matured = onChainOf([REGISTERED], {
      recoveryKey: SIGN_IN,
      recoveryStartedAt: startedAt,
    });
    expect(await asked(matured)).toEqual({
      status: 409,
      code: "already_registered",
      mailed: 0,
    });
    // ... and the old key no longer is: another passkey of the member's is
    // a replacement again.
    expect(await asked(matured, SECOND)).toMatchObject({
      status: 200,
      mailed: 1,
    });
    // A second before its 7 days are over it still waits: starting it again
    // restarts its 7 days, as the page offers.
    expect(
      await asked(
        onChainOf([REGISTERED], {
          recoveryKey: SIGN_IN,
          recoveryStartedAt: startedAt + 1n,
        })
      )
    ).toMatchObject({ status: 200, mailed: 1 });
    // The rule itself: the account's keys, or the matured replacement alone.
    expect(registeredPullKeys(matured, CHAIN_NOW)).toEqual([SIGN_IN]);
    expect(registeredPullKeys(matured, CHAIN_NOW - 1n)).toEqual([REGISTERED]);
    expect(registeredPullKeys(onChainOf([REGISTERED]), CHAIN_NOW)).toEqual([
      REGISTERED,
    ]);
  });

  // The verification round's N-07: Bench pays a first key's account, which
  // only an owner needs.
  test("a first key for a member whose wallet owns no token: 409 no_token, nothing signed; a replacement doesn't ask", async () => {
    const none = world({ ownsToken: async () => false });
    const refused = await handleKeyApprovalRequest(
      post(body("first_key", SIGN_IN)),
      none.deps
    );
    expect([refused.status, (await errorOf(refused))?.code]).toEqual([
      409,
      "no_token",
    ]);
    expect(none.noted.signed).toEqual([]);
    // Asked of the member's own wallet, and never for a replacement.
    const asked = world();
    expect(
      (
        await handleKeyApprovalRequest(
          post(body("first_key", SIGN_IN)),
          asked.deps
        )
      ).status
    ).toBe(200);
    expect(asked.noted.tokensRead).toEqual([WALLET]);
    const replacing = world({ ownsToken: async () => false });
    expect(
      (
        await handleKeyApprovalRequest(
          post(body("replacement", SIGN_IN)),
          replacing.deps
        )
      ).status
    ).toBe(200);
    expect(replacing.noted.tokensRead).toEqual([]);
    // A read that fails is no refusal: 503, nothing signed.
    const failing = world({
      ownsToken: async () => {
        throw new Error("no RPC");
      },
    });
    const unavailable = await handleKeyApprovalRequest(
      post(body("first_key", SIGN_IN)),
      failing.deps
    );
    expect(unavailable.status).toBe(503);
    expect(failing.noted.signed).toEqual([]);
  });

  // 01-7: a replacement needs a pull key to replace. One asked for a wallet
  // without one is refused before its mail, so nobody uses up the day's
  // replacement mails with nothing to replace.
  test("a replacement for a wallet with no pull key on the chain: 409 no_pull_key, before any mail, and nothing signed; a first key doesn't ask (01-7)", async () => {
    const none = world({ pullKeysOf: async () => null });
    const refused = await handleKeyApprovalRequest(
      post(body("replacement", SIGN_IN)),
      none.deps
    );
    expect([refused.status, (await errorOf(refused))?.code]).toEqual([
      409,
      "no_pull_key",
    ]);
    expect(none.noted.mailed).toEqual([]);
    expect(none.noted.signed).toEqual([]);
    // Asked of the member's own wallet, and never for a first key.
    const asked = world();
    expect(
      (
        await handleKeyApprovalRequest(
          post(body("replacement", SIGN_IN)),
          asked.deps
        )
      ).status
    ).toBe(200);
    expect(asked.noted.pullKeysRead).toEqual([WALLET]);
    const first = world();
    expect(
      (
        await handleKeyApprovalRequest(
          post(body("first_key", SIGN_IN)),
          first.deps
        )
      ).status
    ).toBe(200);
    expect(first.noted.pullKeysRead).toEqual([]);
    // A read that fails is no refusal: 503, nothing mailed or signed.
    const failing = world({
      pullKeysOf: async () => {
        throw new Error("no RPC");
      },
    });
    const unavailable = await handleKeyApprovalRequest(
      post(body("replacement", SIGN_IN)),
      failing.deps
    );
    expect(unavailable.status).toBe(503);
    expect(failing.noted.mailed).toEqual([]);
    expect(failing.noted.signed).toEqual([]);
  });

  test("a replacement is mailed only once everything else held up: no mail for a refused key, an unreadable clock or no approval key", async () => {
    for (const [overrides, sent] of [
      [{}, body("replacement", keyOf(7))],
      [
        {
          chainTime: async () => {
            throw new Error("rpc down");
          },
        },
        body("replacement", SIGN_IN),
      ],
      [
        {
          approvalKey: async () => {
            throw new Error("no key");
          },
        },
        body("replacement", SIGN_IN),
      ],
    ] as const) {
      const { deps, noted } = world(overrides);
      const response = await handleKeyApprovalRequest(post(sent), deps);
      expect(response.status).not.toBe(200);
      expect(noted.mailed).toEqual([]);
    }
  });

  test("signed out: 401, before anything of a member is read or signed", async () => {
    const { deps, noted } = world({ sessionUser: async () => null });
    const response = await handleKeyApprovalRequest(
      post(body("first_key", SIGN_IN)),
      deps
    );
    expect([response.status, await errorOf(response)]).toEqual([
      401,
      { code: "signed_out", message: "Sign in first" },
    ]);
    expect(noted).toEqual({
      signed: [],
      rowsRead: [],
      termsRead: [],
      walletsRead: [],
      tokensRead: [],
      pullKeysRead: [],
      allowed: [],
      mailed: [],
    });
  });

  test("not a network member: 403 not_in_network, and nothing read or signed; the limit counted it first (the second review's H-14)", async () => {
    const { deps, noted } = world({ isNetworkMember: async () => false });
    const response = await handleKeyApprovalRequest(
      post(body("replacement", SIGN_IN)),
      deps
    );
    expect([response.status, (await errorOf(response))?.code]).toEqual([
      403,
      "not_in_network",
    ]);
    expect([noted.signed, noted.rowsRead, noted.allowed]).toEqual([
      [],
      [],
      [SIGNED_UP.id],
    ]);
  });

  test("the session, the limit and the network come before the body: signed out or over the limit, not a byte of it is read (H-14)", async () => {
    let networkAsked = 0;
    for (const overrides of [
      { sessionUser: async () => null },
      { allow: () => false },
    ] satisfies Partial<KeyApprovalHandlerDependencies>[]) {
      let reads = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            reads += 1;
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify(body("first_key", SIGN_IN))
              )
            );
            controller.close();
          },
        },
        { highWaterMark: 0 }
      );
      const { deps, noted } = world({
        ...overrides,
        isNetworkMember: async () => {
          networkAsked += 1;
          return true;
        },
      });
      const response = await handleKeyApprovalRequest(
        new Request(`${ORIGIN}/api/pull-keys/approval`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: stream,
          duplex: "half",
        } as RequestInit),
        deps
      );
      expect([401, 429]).toContain(response.status);
      expect(reads).toBe(0);
      expect(noted.signed).toEqual([]);
    }
    // Over the limit, the network isn't asked either.
    expect(networkAsked).toBe(0);
  });

  test("a body over 16 KiB: 413 too_large, nothing read of the member's or signed", async () => {
    const { deps, noted } = world();
    const response = await handleKeyApprovalRequest(
      post({ ...body("first_key", SIGN_IN), padding: "x".repeat(17_000) }),
      deps
    );
    expect([response.status, (await errorOf(response))?.code]).toEqual([
      413,
      "too_large",
    ]);
    expect([noted.signed, noted.rowsRead, noted.walletsRead]).toEqual([
      [],
      [],
      [],
    ]);
  });

  test("from another site: refused before the session is read; a body that isn't the route's: 400, nothing of the member's read or signed", async () => {
    let sessionsRead = 0;
    const counting = () =>
      world({
        sessionUser: async () => {
          sessionsRead += 1;
          return SIGNED_UP;
        },
      });
    const elsewhere = counting();
    const fromElsewhere = await handleKeyApprovalRequest(
      post(body("first_key", SIGN_IN), "https://evil.example"),
      elsewhere.deps
    );
    expect([
      fromElsewhere.status,
      (await errorOf(fromElsewhere))?.code,
    ]).toEqual([403, "forbidden"]);
    expect(sessionsRead).toBe(0);
    const hex = bytesToHex(SIGN_IN);
    for (const sent of [
      {},
      { step: "first_key" },
      { key: hex },
      { step: "first", key: hex },
      { step: "FIRST_KEY", key: hex },
      { step: "first_key", key: hex.toUpperCase() },
      { step: "first_key", key: hex.slice(2) },
      { step: "first_key", key: `${hex}00` },
      { step: "first_key", key: `04${hex.slice(2)}` },
      { step: "first_key", key: `0x${hex}` },
      { step: "first_key", key: Array.from(SIGN_IN) },
      [body("first_key", SIGN_IN)],
      "not json",
      null,
    ]) {
      const { deps, noted } = counting();
      const response = await handleKeyApprovalRequest(post(sent), deps);
      expect({ sent, status: response.status }).toEqual({ sent, status: 400 });
      expect((await errorOf(response))?.code).toBe("bad_request");
      expect([noted.signed, noted.rowsRead, noted.walletsRead]).toEqual([
        [],
        [],
        [],
      ]);
    }
    expect(elsewhere.noted.signed).toEqual([]);
  });

  test("a key that isn't one of the member's sign-in passkeys: 409, and nothing signed, another member's own passkey included", async () => {
    const { deps, noted, rows } = world();
    const theirs = keyOf(9);
    rows.push(row(theirs, "active", {}, OTHER_MEMBER));
    for (const key of [keyOf(7), theirs]) {
      for (const step of ["first_key", "replacement"] as const) {
        const response = await handleKeyApprovalRequest(
          post(body(step, key)),
          deps
        );
        expect([response.status, await errorOf(response)]).toEqual([
          409,
          {
            code: "not_sign_in_passkey",
            message: "Bench approves only your sign-in passkey for pulls",
          },
        ]);
      }
    }
    // Only the member's own rows were read, and nothing was signed.
    expect(new Set(noted.rowsRead)).toEqual(new Set([MEMBER]));
    expect(noted.signed).toEqual([]);
    expect(errors).toEqual(
      Array(4).fill("[pull-keys] approval refused: not_sign_in_passkey")
    );
  });

  test("a replacement of the sign-in passkeys that still waits counts for nothing: refused, while the active ones are approved", async () => {
    const waiting = keyOf(5);
    const unannounced = keyOf(6);
    const { deps, noted, rows } = world();
    rows.push(
      row(waiting, "pending", {
        activatesAt: new Date(NOW.getTime() + 3 * DAY),
        announcedAt: new Date(NOW.getTime() - 4 * DAY),
      })
    );
    const asked = (key: Uint8Array) =>
      handleKeyApprovalRequest(post(body("replacement", key)), deps);
    expect((await asked(waiting)).status).toBe(409);
    // One whose mail never went out counts for nothing either, even once
    // its date has passed.
    rows.splice(rows.length - 1, 1);
    rows.push(
      row(unannounced, "pending", {
        activatesAt: new Date(NOW.getTime() - DAY),
        announcedAt: null,
      })
    );
    expect((await asked(unannounced)).status).toBe(409);
    expect(noted.signed).toEqual([]);
    // The active passkeys still count meanwhile.
    expect((await asked(SIGN_IN)).status).toBe(200);
    expect(noted.signed).toHaveLength(1);
  });

  test("a replacement whose date has passed and whose mail went out is the only one that counts: it is approved, the old ones aren't", async () => {
    const matured = keyOf(5);
    const { deps, noted, rows } = world();
    rows.push(
      row(matured, "pending", {
        activatesAt: new Date(NOW.getTime() - 60_000),
        announcedAt: new Date(NOW.getTime() - 7 * DAY),
      })
    );
    const response = await handleKeyApprovalRequest(
      post(body("replacement", matured)),
      deps
    );
    expect(response.status).toBe(200);
    expect((await approvalOf(response)).terms?.key).toEqual(matured);
    // Its rows are as they were: the plain read writes nothing down.
    expect(rows.map((entry) => entry.state)).toEqual([
      "active",
      "active",
      "pending",
    ]);
    for (const old of [SIGN_IN, SECOND]) {
      const refusedOld = await handleKeyApprovalRequest(
        post(body("replacement", old)),
        deps
      );
      expect((await errorOf(refusedOld))?.code).toBe("not_sign_in_passkey");
    }
    expect(noted.signed).toHaveLength(1);
  });

  test("removed, replaced and cancelled passkeys are refused", async () => {
    const { deps, noted, rows } = world();
    const ended = [
      ["removed", keyOf(11)],
      ["replaced", keyOf(12)],
      ["cancelled", keyOf(13)],
    ] as const;
    for (const [state, key] of ended)
      rows.push(
        row(
          key,
          state,
          // A cancelled one was a replacement, announced, its date passed.
          state === "cancelled"
            ? {
                activatesAt: new Date(NOW.getTime() - DAY),
                announcedAt: new Date(NOW.getTime() - 8 * DAY),
              }
            : {}
        )
      );
    for (const [, key] of ended)
      for (const step of ["first_key", "replacement"] as const) {
        const response = await handleKeyApprovalRequest(
          post(body(step, key)),
          deps
        );
        expect((await errorOf(response))?.code).toBe("not_sign_in_passkey");
      }
    expect(noted.signed).toEqual([]);
  });

  test("its own rate limit per member: 429 once it is used up, before anything of the member's is read", async () => {
    const allow = createRateLimiter(2, 10 * 60_000, () => NOW.getTime());
    const { deps, noted } = world({ allow });
    const ask = () =>
      handleKeyApprovalRequest(post(body("first_key", SIGN_IN)), deps);
    expect([(await ask()).status, (await ask()).status]).toEqual([200, 200]);
    const limited = await ask();
    expect([limited.status, (await errorOf(limited))?.code]).toEqual([
      429,
      "rate_limited",
    ]);
    expect(noted.signed).toHaveLength(2);
    expect(noted.rowsRead).toHaveLength(2);
    expect(noted.walletsRead).toHaveLength(2);
  });

  test("no approval key: 503 unavailable, and nothing signed", async () => {
    const { deps, noted } = world({
      approvalKey: async () => {
        throw new Error("APPROVAL_SIGNER_KEYPAIR_PATH is not set");
      },
    });
    const response = await handleKeyApprovalRequest(
      post(body("first_key", SIGN_IN)),
      deps
    );
    expect([response.status, await errorOf(response)]).toEqual([
      503,
      {
        code: "unavailable",
        message: "Bench's approval of passkeys isn't available right now",
      },
    ]);
    expect(noted.signed).toEqual([]);
    expect(errors).toEqual(["[pull-keys] approval refused: unavailable"]);
  });

  test("a chain whose clock can't be read: 503 unavailable, nothing signed, and the RPC's words go nowhere", async () => {
    const { deps, noted } = world({
      chainTime: async () => {
        throw new Error("no answer from https://rpc.example.com/?api-key=x");
      },
    });
    const response = await handleKeyApprovalRequest(
      post(body("replacement", SIGN_IN)),
      deps
    );
    const error = await errorOf(response);
    expect([response.status, error?.code]).toEqual([503, "unavailable"]);
    expect(error?.message).not.toContain("api-key");
    expect(noted.signed).toEqual([]);
  });

  test("a database that can't be read: 503, nothing signed, and a fixed line in the log", async () => {
    const { deps, noted } = world({
      passkeyRows: async () => {
        throw new Error(`no rows for ${MEMBER}`);
      },
    });
    const response = await handleKeyApprovalRequest(
      post(body("first_key", SIGN_IN)),
      deps
    );
    expect([response.status, (await errorOf(response))?.code]).toEqual([
      503,
      "unavailable",
    ]);
    expect(noted.signed).toEqual([]);
    expect(errors).toEqual(["[pull-keys] approval failed"]);
  });

  test("a member without a wallet: 404 unknown_member, and nothing signed", async () => {
    const { deps, noted } = world({ memberWallet: async () => null });
    const response = await handleKeyApprovalRequest(
      post(body("first_key", SIGN_IN)),
      deps
    );
    expect([response.status, (await errorOf(response))?.code]).toEqual([
      404,
      "unknown_member",
    ]);
    expect([noted.signed, noted.rowsRead]).toEqual([[], []]);
  });
});

describe("a first key only after both steps of the sign-up, as the relay asks", () => {
  test("a member who hasn't finished signing up: 403 not_set_up, and their terms aren't read", async () => {
    const { deps, noted } = world({
      sessionUser: async () => ({ ...SIGNED_UP, onboardedAt: null }),
    });
    const response = await handleKeyApprovalRequest(
      post(body("first_key", SIGN_IN)),
      deps
    );
    expect([response.status, await errorOf(response)]).toEqual([
      403,
      { code: "not_set_up", message: "Finish signing up first" },
    ]);
    expect([noted.termsRead, noted.signed, noted.rowsRead]).toEqual([
      [],
      [],
      [],
    ]);
  });

  test("a member who hasn't accepted the terms as they stand now: 403 not_set_up", async () => {
    const { deps, noted } = world({ acceptedTerms: async () => false });
    const response = await handleKeyApprovalRequest(
      post(body("first_key", SIGN_IN)),
      deps
    );
    expect((await errorOf(response))?.code).toBe("not_set_up");
    expect(noted.signed).toEqual([]);
  });

  test("a replacement asks for neither: it protects a pull", async () => {
    const { deps, noted } = world({
      sessionUser: async () => ({ ...SIGNED_UP, onboardedAt: null }),
      acceptedTerms: async () => false,
    });
    const response = await handleKeyApprovalRequest(
      post(body("replacement", SIGN_IN)),
      deps
    );
    expect(response.status).toBe(200);
    expect(noted.termsRead).toEqual([]);
  });
});

describe("every answer", () => {
  test("is one member's own: private, and kept by nobody", async () => {
    const cases: Array<
      [string, Partial<KeyApprovalHandlerDependencies>, unknown, string?]
    > = [
      ["approved", {}, body("first_key", SIGN_IN)],
      ["forbidden", {}, body("first_key", SIGN_IN), "https://evil.example"],
      ["bad_request", {}, {}],
      [
        "signed_out",
        { sessionUser: async () => null },
        body("first_key", SIGN_IN),
      ],
      [
        "not_in_network",
        { isNetworkMember: async () => false },
        body("first_key", SIGN_IN),
      ],
      ["rate_limited", { allow: () => false }, body("first_key", SIGN_IN)],
      [
        "not_set_up",
        { acceptedTerms: async () => false },
        body("first_key", SIGN_IN),
      ],
      [
        "unknown_member",
        { memberWallet: async () => null },
        body("first_key", SIGN_IN),
      ],
      [
        "no_token",
        { ownsToken: async () => false },
        body("first_key", SIGN_IN),
      ],
      [
        "no_address",
        { mailReplacement: async () => "no_address" },
        body("replacement", SIGN_IN),
      ],
      [
        "no_pull_key",
        { pullKeysOf: async () => null },
        body("replacement", SIGN_IN),
      ],
      [
        "already_registered",
        { pullKeysOf: async () => onChainOf([SIGN_IN]) },
        body("replacement", SIGN_IN),
      ],
      ["not_sign_in_passkey", {}, body("first_key", keyOf(7))],
      [
        "unavailable",
        {
          approvalKey: async () => {
            throw new Error("no key");
          },
        },
        body("first_key", SIGN_IN),
      ],
    ];
    expect(
      cases
        .map(([what]) => what)
        .slice(1)
        .sort()
    ).toEqual(Object.keys(KEY_APPROVAL_STATUS).sort());
    for (const [what, overrides, sent, origin] of cases) {
      const response = await handleKeyApprovalRequest(
        post(sent, origin),
        world(overrides).deps
      );
      expect({
        what,
        cacheControl: response.headers.get("cache-control"),
      }).toEqual({ what, cacheControl: "private, no-store" });
      if (what !== "approved") {
        expect((await errorOf(response))?.code).toBe(what);
        expect(response.status).toBe(
          KEY_APPROVAL_STATUS[what as keyof typeof KEY_APPROVAL_STATUS]
        );
      }
    }
  });
});

describe("the rows the route reads", () => {
  test("a stored row as passkey-store.ts holds it, its key still sealed", () => {
    const sealed = sealPasskeyKey(MEMBER, "credential-x", SIGN_IN);
    const stored = storedPasskeyOf({
      id: "00000000-0000-4000-8000-000000000099",
      userId: MEMBER,
      credentialId: "credential-x",
      keyCiphertext: sealed,
      transports: ["hybrid"],
      state: "pending",
      activatesAt: new Date(NOW.getTime() + DAY),
      announcedAt: NOW,
      createdAt: NOW,
      lastUsedAt: null,
      endedAt: null,
    });
    expect(stored).toEqual({
      id: "00000000-0000-4000-8000-000000000099",
      userId: MEMBER,
      credentialId: "credential-x",
      keyCiphertext: sealed,
      transports: ["hybrid"],
      state: "pending",
      activatesAt: new Date(NOW.getTime() + DAY),
      announcedAt: NOW,
      createdAt: NOW,
      lastUsedAt: null,
    });
  });

  test("the route reads them plainly, never through lockedPasskeys, and signs with Bench's approval key from the chain's clock", () => {
    const source = readFileSync(
      path.resolve(import.meta.dir, "../../api/pull-keys/approval/route.ts"),
      "utf8"
    ).replace(/\s+/g, " ");
    for (const wiring of [
      "sessionUser: getSessionUser,",
      "acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),",
      "allow: allowPullKeyApproval,",
      "ownsToken: tokenStateReader(serverEnv.SOLANA_RPC_URL),",
      "pullKeysOf: pullKeyReader(serverEnv.SOLANA_RPC_URL),",
      "passkeyRows: (memberId) => passkeyRowsOf(db, memberId),",
      "approvalKey: approvalSigner,",
      "chainTime: chainClock(serverEnv.SOLANA_RPC_URL),",
      "mailReplacement: (memberId) => passkeyReplacementNotice((task) => after(task)).approving(memberId),",
    ])
      expect(source).toContain(wiring);
    expect(source).not.toContain("lockedPasskeys(");
  });
});

// The verification round's N-07: a first key only for an owner.
describe("whether a wallet owns a token, on the server's RPC", () => {
  test("its token state is on the chain and the program's own: anything else is no token", async () => {
    const asked: unknown[] = [];
    let value: unknown = null;
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      asked.push(request.params[0]);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { context: { slot: 1 }, value },
        }),
        { headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;
    const account = (owner: string) => ({
      owner,
      lamports: 2_000_000,
      data: ["", "base64"],
      executable: false,
      rentEpoch: 0,
      space: 0,
    });
    try {
      const owns = tokenStateReader("http://127.0.0.1:8899");
      value = account(BENCH_PROGRAM_ADDRESS);
      expect(await owns(WALLET)).toBe(true);
      value = account("11111111111111111111111111111111");
      expect(await owns(WALLET)).toBe(false);
      value = null;
      expect(await owns(WALLET)).toBe(false);
    } finally {
      globalThis.fetch = real;
    }
    const [state] = await findTokenStatePda({ owner: WALLET });
    expect(asked).toEqual([state, state, state]);
  });
});

// The follow-up round's 01-7: a replacement only where there is a pull key;
// and the re-check round's 01-1: by none of the keys registered there.
describe("a wallet's pull keys, on the server's RPC", () => {
  test("its pull keys' account is on the chain, the program's own, of its kind, the wallet's, and holds a key: its registered keys and a waiting replacement; anything else is none", async () => {
    const asked: unknown[] = [];
    let value: unknown = null;
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      asked.push(request.params[0]);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: { context: { slot: 1 }, value },
        }),
        { headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;
    const WAITING = keyOf(0x77);
    const STARTED = 1_790_000_000n;
    /** The account as the program writes it, with what a case changes. */
    const keys = (
      more: {
        owner?: string;
        keyCount?: number;
        recoveryKey?: Uint8Array;
        recoveryStartedAt?: bigint;
      } = {}
    ) =>
      getPullKeysEncoder().encode({
        owner: (more.owner ?? WALLET) as typeof WALLET,
        keys: [SIGN_IN, SECOND, new Uint8Array(33), new Uint8Array(33)],
        keyCount: more.keyCount ?? 1,
        counter: 3n,
        recoveryKey: more.recoveryKey ?? new Uint8Array(33),
        recoveryStartedAt: more.recoveryStartedAt ?? 0n,
        bump: 254,
      });
    const account = (owner: string, data: ArrayLike<number>) => ({
      owner,
      lamports: 2_000_000,
      data: [Buffer.from(Uint8Array.from(data)).toString("base64"), "base64"],
      executable: false,
      rentEpoch: 0,
      space: data.length,
    });
    const none = new Uint8Array(33);
    const cases: Array<[unknown, PullKeysOnChain | null]> = [
      [
        account(BENCH_PROGRAM_ADDRESS, keys()),
        { keys: [SIGN_IN], recoveryKey: none, recoveryStartedAt: 0n },
      ],
      // The first `key_count` keys, and a replacement that waits.
      [
        account(
          BENCH_PROGRAM_ADDRESS,
          keys({
            keyCount: 2,
            recoveryKey: WAITING,
            recoveryStartedAt: STARTED,
          })
        ),
        {
          keys: [SIGN_IN, SECOND],
          recoveryKey: WAITING,
          recoveryStartedAt: STARTED,
        },
      ],
      // Lamports someone sent to the address: no account of the program's.
      [account("11111111111111111111111111111111", keys()), null],
      [null, null],
      // Of another kind or size, another wallet's, or holding no key.
      [account(BENCH_PROGRAM_ADDRESS, keys().slice(0, -1)), null],
      [
        account(
          BENCH_PROGRAM_ADDRESS,
          Uint8Array.from(keys(), (byte, i) => (i === 0 ? byte ^ 1 : byte))
        ),
        null,
      ],
      [account(BENCH_PROGRAM_ADDRESS, keys({ owner: APPROVAL_KEY })), null],
      [account(BENCH_PROGRAM_ADDRESS, keys({ keyCount: 0 })), null],
    ];
    try {
      const read = pullKeyReader("http://127.0.0.1:8899");
      for (const [answer, expected] of cases) {
        value = answer;
        expect(await read(WALLET)).toEqual(expected);
      }
    } finally {
      globalThis.fetch = real;
    }
    const [address] = await findPullKeysPda({ owner: WALLET });
    expect(asked).toEqual(cases.map(() => address));
  });
});

describe("the chain's clock, on the server's RPC", () => {
  /** An RPC that answers getAccountInfo for the Clock sysvar with `clock`'s owner and data. */
  async function asking(answer: { owner: string; data: Uint8Array }) {
    const asked: { method: string; params: unknown[] }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      asked.push(request);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            context: { slot: 1 },
            value: {
              owner: answer.owner,
              lamports: 1_169_280,
              data: [Buffer.from(answer.data).toString("base64"), "base64"],
              executable: false,
              rentEpoch: 0,
              space: answer.data.length,
            },
          },
        }),
        { headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;
    try {
      return {
        time: await chainClock("http://127.0.0.1:8899")().catch(
          (error: unknown) => error as Error
        ),
        asked,
      };
    } finally {
      globalThis.fetch = real;
    }
  }
  const clock = () => {
    // The Clock's 40 bytes, unix_timestamp in the last 8.
    const data = new Uint8Array(40);
    new DataView(data.buffer).setBigInt64(32, CHAIN_NOW, true);
    return data;
  };

  test("is the Clock sysvar's unix_timestamp, read at confirmed", async () => {
    const { time, asked } = await asking({
      owner: "Sysvar1111111111111111111111111111111111111",
      data: clock(),
    });
    expect(time).toBe(CHAIN_NOW);
    expect(asked.map(({ method, params }) => [method, params])).toEqual([
      [
        "getAccountInfo",
        [
          "SysvarC1ock11111111111111111111111111111111",
          { encoding: "base64", commitment: "confirmed" },
        ],
      ],
    ]);
  });

  test("an account that isn't the Clock gives no time: no approval is made without one", async () => {
    const { time } = await asking({
      owner: "11111111111111111111111111111111",
      data: clock(),
    });
    expect(time).toBeInstanceOf(Error);
    expect((time as Error).message).toBe("The chain's clock can't be read");
  });
});
