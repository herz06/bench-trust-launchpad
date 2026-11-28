import { beforeEach, describe, expect, test } from "bun:test";
import {
  address,
  getBase64Decoder,
  type Address,
  type Blockhash,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import type { FetchLike, PullKeysState } from "../pull/client";
import {
  addPasskey,
  browserPasskeyMemory,
  cancelReplacement,
  fetchKeyApproval,
  fetchPasskeyConfig,
  isRemembered,
  KeyApprovalError,
  MAX_PASSKEYS,
  PasskeyChangeError,
  removePasskey,
  replacementOf,
  rpcChain,
  setUpPasskey,
  startReplacement,
  type PasskeyChangeInput,
  type PasskeyClientDeps,
  type PasskeyConfig,
  type PasskeyDevice,
  type PasskeyMemory,
  type PasskeyStage,
  type RememberedPasskey,
} from "./client";
import {
  approvalExpiry,
  base64url,
  bytesToHex,
  hexToBytes,
  KEY_APPROVAL_LIFETIME,
  keyApprovalMessage,
  KeyApprovalStep,
  KeyChangeAction,
  keyChangeChallenge,
  pullKeyChallenge,
  RECOVERY_DELAY,
  toSignedApproval,
  type AssertionParts,
  type KeyApprovalTerms,
} from "./encoding";
import {
  createSoftwarePasskey,
  type SoftwarePasskey,
} from "./software-passkey.dev";
import {
  buildAddPullKeyTransaction,
  buildCancelPullKeyRecoveryTransaction,
  buildRegisterPullKeyTransaction,
  buildRemovePullKeyTransaction,
  buildStartPullKeyRecoveryTransaction,
  type BenchKeyApproval,
  type EstimateResourceLimits,
  type PullKeyTransactionContext,
} from "./transactions";
import type { NewPasskey } from "./webauthn";

const ORIGIN = "http://localhost:3002";
const WALLET = address("7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a");
const PAYER = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
/** The device's clock, in milliseconds. */
const NOW = 1_762_900_000_000;
/**
 * The chain's clock, as the change reads it: 10 minutes behind the
 * device's here. An approval's expiry follows the chain's.
 */
const CHAIN_TIME = BigInt(NOW / 1000) - 600n;
const LIFETIME = {
  blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
  lastValidBlockHeight: 1000n,
};
const estimateResourceLimits = (async () => ({
  computeUnitLimit: 40_000,
  loadedAccountsDataSizeLimit: 300_000,
})) as unknown as EstimateResourceLimits;

const CONFIG: PasskeyConfig = {
  rpcUrl: "http://127.0.0.1:8899",
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer: PAYER,
  rpId: "localhost",
  origin: ORIGIN,
};
const CONTEXT: PullKeyTransactionContext = {
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer: PAYER,
  owner: WALLET,
  lifetime: LIFETIME,
  estimateResourceLimits,
};

/** A passkey a device holds: its credential id, and the software key behind it. */
type Held = { credentialId: Uint8Array<ArrayBuffer>; passkey: SoftwarePasskey };
type Approved = {
  challenge: Uint8Array;
  allowed: string[] | null;
  by: Held;
  assertion: AssertionParts;
};

let nextCredential = 1;
async function hold(): Promise<Held> {
  return {
    credentialId: new Uint8Array(16).fill(nextCredential++),
    passkey: await createSoftwarePasskey(ORIGIN),
  };
}

/**
 * A device with software passkeys. A prompt that names credentials signs
 * with the first of them it holds; one that names none signs with
 * `choice`, as a member picks from the device's own list.
 */
function device(held: Held[] = []) {
  const state = {
    held,
    created: [] as Held[],
    approved: [] as Approved[],
    choice: null as Held | null,
  };
  const impl: PasskeyDevice = {
    async create() {
      const made = await hold();
      state.held.push(made);
      state.created.push(made);
      return {
        credentialId: made.credentialId,
        publicKey: made.passkey.publicKey,
      };
    },
    async approve({ challenge, allowCredentialIds }) {
      const allowed = allowCredentialIds?.map((id) => base64url(id)) ?? null;
      const by = allowed
        ? state.held.find((entry) =>
            allowed.includes(base64url(entry.credentialId))
          )
        : (state.choice ?? state.held[0]);
      if (!by) throw new Error("The passkey prompt was cancelled or timed out");
      const assertion = await by.passkey.assert(challenge);
      state.approved.push({ challenge, allowed, by, assertion });
      return { ...assertion, credentialId: by.credentialId };
    },
  };
  return { impl, state };
}

/** A browser's note, in memory. */
function memory(known: Held[] = []) {
  const entries: RememberedPasskey[] = known.map((entry) => ({
    credentialId: base64url(entry.credentialId),
    publicKey: bytesToHex(entry.passkey.publicKey),
  }));
  const impl: PasskeyMemory = {
    known: (wallet) => (wallet === WALLET ? [...entries] : []),
    remember: (wallet, passkey: NewPasskey) => {
      if (wallet !== WALLET) throw new Error("Remembered for another wallet");
      entries.push({
        credentialId: base64url(passkey.credentialId),
        publicKey: bytesToHex(passkey.publicKey),
      });
    },
  };
  return { impl, entries };
}

/**
 * Bench's approval check as its server lays it out
 * (app/lib/server/approval-signer.ts: approvalInstruction): one Ed25519
 * signature, its key, signature and message inside the instruction. The key
 * and the signature are the program's to check, so any bytes do here.
 */
function approvalData(message: Uint8Array): Uint8Array {
  const data = new Uint8Array(112 + message.length);
  const view = new DataView(data.buffer);
  data[0] = 1;
  view.setUint16(2, 48, true);
  view.setUint16(4, 0xffff, true);
  view.setUint16(6, 16, true);
  view.setUint16(8, 0xffff, true);
  view.setUint16(10, 112, true);
  view.setUint16(12, message.length, true);
  view.setUint16(14, 0xffff, true);
  data.fill(7, 16, 112);
  data.set(message, 112);
  return data;
}

/** When Bench's approvals expire: 240 seconds after the chain's clock. */
const APPROVED_UNTIL = CHAIN_TIME + BigInt(KEY_APPROVAL_LIFETIME);

/** Bench's approval of `key` for `step`, as POST /api/pull-keys/approval answers it for this wallet. */
function benchApprovalFor(
  key: Uint8Array,
  step: KeyApprovalStep,
  terms: Partial<KeyApprovalTerms> = {}
): BenchKeyApproval {
  return {
    instructionData: approvalData(
      keyApprovalMessage({
        programId: BENCH_PROGRAM_ADDRESS,
        owner: WALLET,
        key,
        step,
        expiresAt: APPROVED_UNTIL,
        ...terms,
      })
    ),
  };
}

type Call = { path: string; body: unknown };
type Answer = { status: number; body: unknown };
type ApprovalAsked = { step: "first_key" | "replacement"; key: string };
const STEP_OF = {
  first_key: KeyApprovalStep.FirstKey,
  replacement: KeyApprovalStep.Replacement,
} as const;
/** Bench approves the key asked for, as its route does for a sign-in passkey. */
const approvingAsAsked = (asked: ApprovalAsked): Answer => ({
  status: 200,
  body: {
    instructionData: getBase64Decoder().decode(
      benchApprovalFor(hexToBytes(asked.key), STEP_OF[asked.step])
        .instructionData
    ),
    expiresAt: Number(APPROVED_UNTIL),
    signer: "4dDBCqVaMzpkbdqsrF4Jb4hq3FGBAP5ezGm96VBK3RC2",
  },
});

/**
 * Bench: its relay answers `answer`, its approval route `approval` (by
 * default Bench's approval of the key asked). Every call is noted: the
 * relay's in `calls`, the approval route's in `approvals`, both in `order`.
 */
function relay(
  answer: Answer = {
    status: 200,
    body: { signature: "sig-1" },
  },
  approval: (asked: ApprovalAsked) => Answer = approvingAsAsked
) {
  const calls: Call[] = [];
  const approvals: Call[] = [];
  const order: string[] = [];
  const fetch: FetchLike = async (path, init) => {
    const body = JSON.parse(String(init.body));
    order.push(path);
    if (path === "/api/pull-keys/approval") {
      approvals.push({ path, body });
      const reply = approval(body as ApprovalAsked);
      return new Response(JSON.stringify(reply.body), {
        status: reply.status,
      });
    }
    calls.push({ path, body });
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  };
  return { fetch, calls, approvals, order };
}

const state = (
  keys: Held[],
  more: Partial<PullKeysState> = {}
): PullKeysState => ({
  keys: keys.map((entry) => entry.passkey.publicKey),
  counter: 7n,
  recoveryKey: new Uint8Array(33),
  recoveryStartedAt: 0n,
  ...more,
});
const input = (pullKeys: PullKeysState | null): PasskeyChangeInput => ({
  config: CONFIG,
  wallet: WALLET,
  state: pullKeys,
  userName: "lena (Bench)",
});

/** What a change ran with, and what it did. */
function world(
  held: Held[] = [],
  remembered: Held[] = held,
  answer?: Parameters<typeof relay>[0],
  approval?: Parameters<typeof relay>[1]
) {
  const d = device([...held]);
  const m = memory(remembered);
  const r = relay(answer, approval);
  const stages: PasskeyStage[] = [];
  const signed: Array<{ wire: string; wallet: Address }> = [];
  const deps: PasskeyClientDeps = {
    fetch: r.fetch,
    device: d.impl,
    memory: m.impl,
    chain: {
      latestBlockhash: async () => LIFETIME,
      estimateResourceLimits,
      chainTime: async () => CHAIN_TIME,
      // The program's settings name the config's payer.
      benchPayer: async () => PAYER,
    },
    now: () => NOW,
    onStage: (stage) => stages.push(stage),
    signTransaction: async (wire, wallet) => {
      signed.push({ wire, wallet });
      return `signed:${wire}`;
    },
  };
  return { deps, d, m, r, stages, signed };
}

const EXPIRES = approvalExpiry(CHAIN_TIME);
const approvalOf = (approved: Approved, challenge: Uint8Array) =>
  toSignedApproval({
    publicKey: approved.by.passkey.publicKey,
    assertion: approved.assertion,
    challenge,
    origin: ORIGIN,
    expiresAt: EXPIRES,
  });
const proofChallenge = (key: Uint8Array) =>
  pullKeyChallenge(BENCH_PROGRAM_ADDRESS, WALLET, key, EXPIRES);
const changeChallenge = (action: KeyChangeAction, key: Uint8Array) =>
  keyChangeChallenge(BENCH_PROGRAM_ADDRESS, WALLET, action, key, 7n, EXPIRES);

let first: Held;
let second: Held;
beforeEach(async () => {
  first = await hold();
  second = await hold();
});

describe("the first passkey", () => {
  test("is one of the member's sign-in passkeys: a passkey made here for pulls alone is refused before the device or Bench is asked", async () => {
    const w = world();
    await expect(setUpPasskey(input(null), w.deps)).rejects.toMatchObject({
      code: "not_sign_in_passkey",
      message: "Bench approves only one of your sign-in passkeys for pulls",
    });
    expect(w.d.state.created).toEqual([]);
    expect(w.d.state.approved).toEqual([]);
    expect(w.r.order).toEqual([]);
    expect(w.stages).toEqual([]);
  });

  test("is not asked for where one is set up already: nothing is created", async () => {
    const w = world([first]);
    await expect(
      setUpPasskey(input(state([first])), w.deps)
    ).rejects.toMatchObject({ code: "already_set_up" });
    expect(w.d.state.created).toEqual([]);
    expect(w.r.calls).toEqual([]);
    expect(w.stages).toEqual([]);
  });
});

describe("another passkey", () => {
  test("a registered passkey approves the new key, the new one proves itself, and the wallet signs", async () => {
    const w = world([first]);
    await addPasskey(input(state([first])), w.deps);
    const [created] = w.d.state.created;
    const [approval, proof] = w.d.state.approved;
    expect(w.d.state.approved).toHaveLength(2);
    // The approval names the new key and the counter, and is offered to the
    // registered passkey this browser remembers.
    expect(approval.by).toBe(first);
    expect(approval.challenge).toEqual(
      changeChallenge(KeyChangeAction.Add, created.passkey.publicKey)
    );
    expect(approval.allowed).toEqual([base64url(first.credentialId)]);
    expect(proof.by).toBe(created);
    expect(proof.challenge).toEqual(proofChallenge(created.passkey.publicKey));
    const expected = await buildAddPullKeyTransaction(CONTEXT, {
      newKey: created.passkey.publicKey,
      approval: approvalOf(approval, approval.challenge),
      proof: approvalOf(proof, proof.challenge),
    });
    expect(w.r.calls).toEqual([
      {
        path: "/api/pull-keys/relay",
        body: { transaction: `signed:${expected}` },
      },
    ]);
    expect(w.stages).toEqual(["preparing", "signing", "confirming"]);
    // The new passkey is remembered beside the first.
    expect(w.m.entries).toHaveLength(2);
  });

  test("each approval's expiry counts from the chain's clock, read just before its prompt: never from the device's", async () => {
    const w = world([first]);
    // The chain moves on between the two prompts; the device's clock, 10
    // minutes ahead of it, plays no part.
    const read: bigint[] = [];
    let chainNow = CHAIN_TIME;
    w.deps.chain = {
      ...w.deps.chain!,
      chainTime: async () => {
        read.push(chainNow);
        const now = chainNow;
        chainNow += 30n;
        return now;
      },
    };
    await addPasskey(input(state([first])), w.deps);
    expect(read).toEqual([CHAIN_TIME, CHAIN_TIME + 30n]);
    const [created] = w.d.state.created;
    const [approval, proof] = w.d.state.approved;
    expect(approval.challenge).toEqual(
      keyChangeChallenge(
        BENCH_PROGRAM_ADDRESS,
        WALLET,
        KeyChangeAction.Add,
        created.passkey.publicKey,
        7n,
        CHAIN_TIME + 240n
      )
    );
    expect(proof.challenge).toEqual(
      pullKeyChallenge(
        BENCH_PROGRAM_ADDRESS,
        WALLET,
        created.passkey.publicKey,
        CHAIN_TIME + 30n + 240n
      )
    );
  });

  test("a passkey this browser doesn't remember still approves: the prompt names none, and the key that signed is found from its signature", async () => {
    // Registered elsewhere and synced to this device.
    const w = world([first, second], []);
    w.d.state.choice = second;
    await addPasskey(input(state([first, second])), w.deps);
    const [approval] = w.d.state.approved;
    expect(approval.allowed).toBeNull();
    expect(approval.by).toBe(second);
    const [created] = w.d.state.created;
    const expected = await buildAddPullKeyTransaction(CONTEXT, {
      newKey: created.passkey.publicKey,
      approval: approvalOf(approval, approval.challenge),
      proof: approvalOf(w.d.state.approved[1], w.d.state.approved[1].challenge),
    });
    expect(w.r.calls[0].body).toEqual({ transaction: `signed:${expected}` });
  });

  test("a passkey that isn't one of the wallet's can't approve: nothing is sent, and the new passkey isn't remembered", async () => {
    const stranger = await hold();
    const w = world([stranger], []);
    await expect(
      addPasskey(input(state([first])), w.deps)
    ).rejects.toMatchObject({ code: "unknown_passkey" });
    expect(w.r.calls).toEqual([]);
    expect(w.signed).toEqual([]);
    expect(w.m.entries).toEqual([]);
  });

  test("picking the passkey the device made a moment ago, which isn't registered yet: refused as the device's answer, and nothing kept", async () => {
    // No note in this browser, so the prompt offers the device's own list,
    // the new passkey among them.
    const w = world([first], []);
    const picked = new Promise<void>((resolve) => {
      const create = w.d.impl.create;
      w.d.impl.create = async (options) => {
        const made = await create(options);
        w.d.state.choice = w.d.state.created[0];
        resolve();
        return made;
      };
    });
    await expect(
      addPasskey(input(state([first])), w.deps)
    ).rejects.toMatchObject({ code: "unknown_passkey" });
    await picked;
    expect(w.r.calls).toEqual([]);
    expect(w.m.entries).toEqual([]);
  });

  test("the prompt names passkeys only where this browser remembers every registered one: a remembered one that is lost leaves the synced one to pick", async () => {
    // `first` was made in this browser, on a phone that is gone; `second`
    // is registered too and synced to this device.
    const w = world([second], [first]);
    w.d.state.choice = second;
    await addPasskey(input(state([first, second])), w.deps);
    const [approval] = w.d.state.approved;
    expect(approval.allowed).toBeNull();
    expect(approval.by).toBe(second);
    expect(w.r.calls).toHaveLength(1);
    // Where every registered passkey is remembered, the prompt names them.
    const all = world([first, second], [first, second]);
    await addPasskey(input(state([first, second])), all.deps);
    expect(all.d.state.approved[0].allowed?.sort()).toEqual(
      [base64url(first.credentialId), base64url(second.credentialId)].sort()
    );
  });

  test("a new passkey is remembered only once Bench says its change landed", async () => {
    for (const answer of [
      { status: 422, body: { error: { code: "simulation_failed" } } },
      { status: 504, body: { error: { code: "not_confirmed" } } },
    ]) {
      const w = world([first], [first], answer);
      await expect(
        addPasskey(input(state([first])), w.deps)
      ).rejects.toBeInstanceOf(PasskeyChangeError);
      expect(w.m.entries).toHaveLength(1);
    }
    // Landed: remembered beside the first.
    const w = world([first], [first]);
    await addPasskey(input(state([first])), w.deps);
    expect(w.m.entries).toHaveLength(2);
  });

  test("not a fifth, and none where none is set up: the device is never asked", async () => {
    const four = [first, second, await hold(), await hold()];
    expect(four).toHaveLength(MAX_PASSKEYS);
    const full = world(four);
    await expect(
      addPasskey(input(state(four)), full.deps)
    ).rejects.toMatchObject({ code: "too_many" });
    const none = world();
    await expect(addPasskey(input(null), none.deps)).rejects.toMatchObject({
      code: "not_set_up",
    });
    for (const w of [full, none]) {
      expect(w.d.state.created).toEqual([]);
      expect(w.d.state.approved).toEqual([]);
      expect(w.r.calls).toEqual([]);
    }
  });
});

describe("removing a passkey", () => {
  test("any registered passkey approves, the removed one included, and the wallet signs", async () => {
    const w = world([first, second]);
    await removePasskey(
      input(state([first, second])),
      second.passkey.publicKey,
      w.deps
    );
    const [approval] = w.d.state.approved;
    expect(approval.challenge).toEqual(
      changeChallenge(KeyChangeAction.Remove, second.passkey.publicKey)
    );
    // Both registered passkeys are offered.
    expect(approval.allowed).toEqual([
      base64url(first.credentialId),
      base64url(second.credentialId),
    ]);
    const expected = await buildRemovePullKeyTransaction(CONTEXT, {
      key: second.passkey.publicKey,
      approval: approvalOf(approval, approval.challenge),
    });
    expect(w.r.calls[0].body).toEqual({ transaction: `signed:${expected}` });
    expect(w.stages).toEqual(["preparing", "signing", "confirming"]);
  });

  test("never the last, and never a key that isn't the wallet's", async () => {
    const only = world([first]);
    await expect(
      removePasskey(input(state([first])), first.passkey.publicKey, only.deps)
    ).rejects.toMatchObject({ code: "last_passkey" });
    const other = world([first, second]);
    const stranger = await hold();
    await expect(
      removePasskey(
        input(state([first, second])),
        stranger.passkey.publicKey,
        other.deps
      )
    ).rejects.toMatchObject({ code: "not_registered" });
    for (const w of [only, other]) {
      expect(w.d.state.approved).toEqual([]);
      expect(w.r.calls).toEqual([]);
    }
  });
});

describe("a replacement, for someone who lost every passkey", () => {
  test("is one of the member's sign-in passkeys: a passkey made here for pulls alone is refused before the device or Bench is asked", async () => {
    const w = world([], []);
    await expect(
      startReplacement(input(state([first, second])), w.deps)
    ).rejects.toMatchObject({ code: "not_sign_in_passkey" });
    expect(w.d.state.created).toEqual([]);
    expect(w.d.state.approved).toEqual([]);
    expect(w.r.order).toEqual([]);
  });

  test("not where no passkey was ever set up: that is the first passkey", async () => {
    const w = world();
    await expect(startReplacement(input(null), w.deps)).rejects.toMatchObject({
      code: "not_set_up",
    });
    expect(w.d.state.created).toEqual([]);
  });

  test("is stopped by any passkey still held, without the wallet's signature", async () => {
    const replacement = await hold();
    const started = BigInt(Math.floor(NOW / 1000) - 3_600);
    const w = world([first]);
    await cancelReplacement(
      input(
        state([first], {
          recoveryKey: replacement.passkey.publicKey,
          recoveryStartedAt: started,
        })
      ),
      w.deps
    );
    const [approval] = w.d.state.approved;
    expect(approval.by).toBe(first);
    expect(approval.challenge).toEqual(
      changeChallenge(
        KeyChangeAction.CancelRecovery,
        replacement.passkey.publicKey
      )
    );
    const expected = await buildCancelPullKeyRecoveryTransaction(CONTEXT, {
      approval: approvalOf(approval, approval.challenge),
    });
    // The wallet is never asked: a member without their X account can cancel.
    expect(w.signed).toEqual([]);
    expect(w.r.calls).toEqual([
      { path: "/api/pull-keys/relay", body: { transaction: expected } },
    ]);
    expect(w.stages).toEqual(["preparing", "confirming"]);
  });

  test("nothing to stop where none was started, or once its 7 days have passed", async () => {
    const replacement = await hold();
    const w = world([first]);
    await expect(
      cancelReplacement(input(state([first])), w.deps)
    ).rejects.toMatchObject({ code: "no_replacement" });
    const matured = state([first], {
      recoveryKey: replacement.passkey.publicKey,
      recoveryStartedAt: BigInt(Math.floor(NOW / 1000) - RECOVERY_DELAY),
    });
    await expect(
      cancelReplacement(input(matured), w.deps)
    ).rejects.toMatchObject({ code: "no_replacement" });
    expect(w.d.state.approved).toEqual([]);
    expect(w.r.calls).toEqual([]);
  });

  test("once its 7 days have passed the replacement is the wallet's only passkey: the old ones approve nothing", async () => {
    const replacement = await hold();
    const matured = state([first, second], {
      recoveryKey: replacement.passkey.publicKey,
      recoveryStartedAt: BigInt(Math.floor(NOW / 1000) - RECOVERY_DELAY),
    });
    // An old passkey can't approve a new one any more.
    const old = world([first], [first]);
    old.d.state.choice = first;
    await expect(addPasskey(input(matured), old.deps)).rejects.toMatchObject({
      code: "unknown_passkey",
    });
    expect(old.r.calls).toEqual([]);
    // The replacement can.
    const now = world([replacement], [replacement]);
    await addPasskey(input(matured), now.deps);
    expect(now.d.state.approved[0].by).toBe(replacement);
    expect(now.r.calls).toHaveLength(1);
  });

  test("when a replacement is waiting, and when it takes effect", () => {
    const key = new Uint8Array(33).fill(3);
    const started = 1_762_000_000n;
    const waiting = {
      ...state([]),
      recoveryKey: key,
      recoveryStartedAt: started,
    };
    const effect = Number(started) + RECOVERY_DELAY;
    expect(RECOVERY_DELAY).toBe(7 * 24 * 60 * 60);
    expect(replacementOf(waiting, (effect - 1) * 1000)).toEqual({
      key,
      takesEffectAt: effect,
    });
    expect(replacementOf(waiting, effect * 1000)).toBeNull();
    expect(replacementOf(state([]), NOW)).toBeNull();
  });
});

describe("a passkey the member already has (one of their sign-in passkeys)", () => {
  /** What the page passes: the sign-in passkey's credential id and key. */
  const existingOf = (held: Held) => ({
    credentialId: held.credentialId,
    publicKey: held.passkey.publicKey,
  });
  /** A device asked to create a passkey fails the test: nothing may be made. */
  function refusingToCreate(w: ReturnType<typeof world>) {
    w.d.impl.create = async () => {
      throw new Error("The device was asked to create a passkey");
    };
    return w;
  }

  test("is set up as it is: nothing created, it proves itself in a prompt that offers it alone, Bench approves it, and the wallet signs", async () => {
    const signIn = await hold();
    const w = refusingToCreate(world([signIn], []));
    expect(
      await setUpPasskey(
        { ...input(null), existing: existingOf(signIn) },
        w.deps
      )
    ).toEqual({ signature: "sig-1" });
    expect(w.d.state.created).toEqual([]);
    const [proof] = w.d.state.approved;
    expect(w.d.state.approved).toHaveLength(1);
    expect(proof.by).toBe(signIn);
    expect(proof.allowed).toEqual([base64url(signIn.credentialId)]);
    expect(proof.challenge).toEqual(proofChallenge(signIn.passkey.publicKey));
    // Bench was asked to approve exactly that key as the first one.
    expect(w.r.approvals).toEqual([
      {
        path: "/api/pull-keys/approval",
        body: { step: "first_key", key: bytesToHex(signIn.passkey.publicKey) },
      },
    ]);
    // The transaction is the builder's for that key, its proof and Bench's
    // approval: signed by the wallet, then handed to the relay.
    const expected = await buildRegisterPullKeyTransaction(CONTEXT, {
      key: signIn.passkey.publicKey,
      proof: approvalOf(proof, proof.challenge),
      benchApproval: benchApprovalFor(
        signIn.passkey.publicKey,
        KeyApprovalStep.FirstKey
      ),
    });
    expect(w.signed).toEqual([{ wire: expected, wallet: WALLET }]);
    expect(w.r.calls).toEqual([
      {
        path: "/api/pull-keys/relay",
        body: { transaction: `signed:${expected}` },
      },
    ]);
    expect(w.stages).toEqual(["preparing", "signing", "confirming"]);
    // Nothing was made in this browser, so its note stays as it was.
    expect(w.m.entries).toEqual([]);
  });

  test("is added with a registered passkey's approval, which names it, and its own proof", async () => {
    const signIn = await hold();
    const w = refusingToCreate(world([first, signIn], [first]));
    await addPasskey(
      { ...input(state([first])), existing: existingOf(signIn) },
      w.deps
    );
    const [approval, proof] = w.d.state.approved;
    expect(w.d.state.approved).toHaveLength(2);
    expect(approval.by).toBe(first);
    expect(approval.allowed).toEqual([base64url(first.credentialId)]);
    expect(approval.challenge).toEqual(
      changeChallenge(KeyChangeAction.Add, signIn.passkey.publicKey)
    );
    expect(proof.by).toBe(signIn);
    expect(proof.allowed).toEqual([base64url(signIn.credentialId)]);
    expect(proof.challenge).toEqual(proofChallenge(signIn.passkey.publicKey));
    const expected = await buildAddPullKeyTransaction(CONTEXT, {
      newKey: signIn.passkey.publicKey,
      approval: approvalOf(approval, approval.challenge),
      proof: approvalOf(proof, proof.challenge),
    });
    expect(w.r.calls).toEqual([
      {
        path: "/api/pull-keys/relay",
        body: { transaction: `signed:${expected}` },
      },
    ]);
    expect(w.m.entries).toHaveLength(1);
  });

  test("replaces the keys with the wallet and Bench's approval: its own proof, and no old passkey is asked", async () => {
    const signIn = await hold();
    // The device holds none of the registered passkeys any more.
    const w = refusingToCreate(world([signIn], []));
    await startReplacement(
      { ...input(state([first, second])), existing: existingOf(signIn) },
      w.deps
    );
    const [proof] = w.d.state.approved;
    expect(w.d.state.approved).toHaveLength(1);
    expect(proof.by).toBe(signIn);
    expect(proof.allowed).toEqual([base64url(signIn.credentialId)]);
    expect(w.r.approvals.map((call) => call.body)).toEqual([
      { step: "replacement", key: bytesToHex(signIn.passkey.publicKey) },
    ]);
    const expected = await buildStartPullKeyRecoveryTransaction(CONTEXT, {
      newKey: signIn.passkey.publicKey,
      proof: approvalOf(proof, proofChallenge(signIn.passkey.publicKey)),
      benchApproval: benchApprovalFor(
        signIn.passkey.publicKey,
        KeyApprovalStep.Replacement
      ),
    });
    expect(w.signed).toEqual([{ wire: expected, wallet: WALLET }]);
    expect(w.r.calls[0].body).toEqual({ transaction: `signed:${expected}` });
    expect(w.stages).toEqual(["preparing", "signing", "confirming"]);
    expect(w.m.entries).toEqual([]);
  });

  test("one that is a wallet's key already is neither added nor a replacement: the device isn't asked", async () => {
    const w = refusingToCreate(world([first, second]));
    for (const change of [addPasskey, startReplacement])
      await expect(
        change(
          { ...input(state([first, second])), existing: existingOf(second) },
          w.deps
        )
      ).rejects.toMatchObject({ code: "already_registered" });
    // Not a fifth either, whichever passkey it would be.
    const four = [first, second, await hold(), await hold()];
    const signIn = await hold();
    await expect(
      addPasskey(
        { ...input(state(four)), existing: existingOf(signIn) },
        w.deps
      )
    ).rejects.toMatchObject({ code: "too_many" });
    expect(w.d.state.approved).toEqual([]);
    expect(w.r.calls).toEqual([]);
    expect(w.stages).toEqual([]);
  });

  test("once a replacement's 7 days have passed, an old key is no longer the wallet's: it can be added again", async () => {
    const replacement = await hold();
    const matured = state([first, second], {
      recoveryKey: replacement.passkey.publicKey,
      recoveryStartedAt: BigInt(Math.floor(NOW / 1000) - RECOVERY_DELAY),
    });
    const w = refusingToCreate(world([replacement, first], [replacement]));
    await addPasskey(
      { ...input(matured), existing: existingOf(first) },
      w.deps
    );
    const [approval, proof] = w.d.state.approved;
    expect(approval.by).toBe(replacement);
    expect(proof.by).toBe(first);
    expect(w.r.calls).toHaveLength(1);
  });

  test("a device without that passkey: the prompt ends, and Bench is asked nothing; nothing is signed or sent", async () => {
    const signIn = await hold();
    const w = refusingToCreate(world([], []));
    await expect(
      setUpPasskey({ ...input(null), existing: existingOf(signIn) }, w.deps)
    ).rejects.toThrow("The passkey prompt was cancelled or timed out");
    expect(w.signed).toEqual([]);
    expect(w.r.order).toEqual([]);
    expect(w.stages).toEqual(["preparing"]);
  });
});

describe("Bench's approval of a first key or a replacement", () => {
  const existingOf = (held: Held) => ({
    credentialId: held.credentialId,
    publicKey: held.passkey.publicKey,
  });
  const changes = [
    [
      "the first key",
      (w: ReturnType<typeof world>, signIn: Held) =>
        setUpPasskey({ ...input(null), existing: existingOf(signIn) }, w.deps),
    ],
    [
      "a replacement",
      (w: ReturnType<typeof world>, signIn: Held) =>
        startReplacement(
          { ...input(state([first])), existing: existingOf(signIn) },
          w.deps
        ),
    ],
  ] as const;

  test("is asked once the passkey's prompt is over, and its time held to the chain's clock as it is then", async () => {
    for (const [, change] of changes) {
      const signIn = await hold();
      const w = world([signIn], []);
      const steps: string[] = [];
      const approve = w.d.impl.approve;
      w.d.impl.approve = async (options) => {
        steps.push("prompt");
        return approve(options);
      };
      // The chain's clock moves on while the prompt is open: the approval's
      // window is held to the clock read after Bench answered.
      const reads: bigint[] = [CHAIN_TIME, CHAIN_TIME + 200n];
      w.deps.chain = {
        ...w.deps.chain!,
        chainTime: async () => {
          steps.push("clock");
          return reads.shift() ?? CHAIN_TIME + 200n;
        },
      };
      // Bench's approval expires 240 s after the later reading: within the
      // 300 the program allows from it, though not from the first.
      const late = CHAIN_TIME + 200n + 240n;
      const relayed = w.deps.fetch!;
      w.deps.fetch = async (path, init) => {
        steps.push(path);
        if (path !== "/api/pull-keys/approval") return relayed(path, init);
        const asked = JSON.parse(String(init.body)) as ApprovalAsked;
        return new Response(
          JSON.stringify({
            instructionData: getBase64Decoder().decode(
              benchApprovalFor(hexToBytes(asked.key), STEP_OF[asked.step], {
                expiresAt: late,
              }).instructionData
            ),
            expiresAt: Number(late),
            signer: "4dDBCqVaMzpkbdqsrF4Jb4hq3FGBAP5ezGm96VBK3RC2",
          })
        );
      };
      await change(w, signIn);
      expect(steps).toEqual([
        "clock",
        "prompt",
        "/api/pull-keys/approval",
        "clock",
        "/api/pull-keys/relay",
      ]);
    }
  });

  test("Bench's refusal: the change ends while preparing, and the wallet signs nothing", async () => {
    for (const [, change] of changes) {
      const signIn = await hold();
      const w = world([signIn], [], undefined, () => ({
        status: 409,
        body: {
          error: {
            code: "not_sign_in_passkey",
            message:
              "Bench approves only one of your sign-in passkeys for pulls",
          },
        },
      }));
      const error = await change(w, signIn).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(KeyApprovalError);
      expect(error).toMatchObject({ code: "not_sign_in_passkey", status: 409 });
      expect(w.signed).toEqual([]);
      expect(w.r.calls).toEqual([]);
      expect(w.stages).toEqual(["preparing"]);
    }
  });

  test("an answer that can't be read is a failed request", async () => {
    for (const reply of [
      { status: 502, body: "<html>Bad gateway</html>" },
      { status: 200, body: { instructionData: 7 } },
      { status: 200, body: null },
    ]) {
      const signIn = await hold();
      const w = world([signIn], [], undefined, () => reply);
      await expect(
        setUpPasskey({ ...input(null), existing: existingOf(signIn) }, w.deps)
      ).rejects.toMatchObject({
        code: "request_failed",
        status: reply.status,
      });
      expect(w.signed).toEqual([]);
    }
  });

  test("an approval that isn't one for this program, wallet, passkey and step, or not current by the chain's clock: refused before the wallet signs, each said", async () => {
    const signIn = await hold();
    const key = signIn.passkey.publicKey;
    const step = KeyApprovalStep.FirstKey;
    const message = (terms: Partial<KeyApprovalTerms> = {}) =>
      keyApprovalMessage({
        programId: BENCH_PROGRAM_ADDRESS,
        owner: WALLET,
        key,
        step,
        expiresAt: APPROVED_UNTIL,
        ...terms,
      });
    const twoSignatures = approvalData(message());
    twoSignatures[0] = 2;
    const fromAnotherInstruction = approvalData(message());
    new DataView(fromAnotherInstruction.buffer).setUint16(14, 0, true);
    const pastItsData = approvalData(message());
    new DataView(pastItsData.buffer).setUint16(12, 127, true);
    const deposit = approvalData(new Uint8Array(153).fill(1));
    const otherKey = Uint8Array.from(key);
    otherKey[32] ^= 1;
    const cases: Array<[string, Uint8Array | string]> = [
      ["it can't be read", "not base64!"],
      ["it isn't a check of one signature of its own", twoSignatures],
      ["it isn't a check of one signature of its own", fromAnotherInstruction],
      ["it isn't a check of one signature of its own", pastItsData],
      ["it isn't one of this program's key approvals", deposit],
      [
        "it isn't one of this program's key approvals",
        approvalData(message({ programId: PAYER })),
      ],
      ["it is for another wallet", approvalData(message({ owner: PAYER }))],
      ["it is for another passkey", approvalData(message({ key: otherKey }))],
      [
        "it is for another step",
        approvalData(message({ step: KeyApprovalStep.Replacement })),
      ],
      [
        "it has expired by the network's clock",
        approvalData(message({ expiresAt: CHAIN_TIME - 1n })),
      ],
      [
        "it would last longer than the program allows",
        approvalData(message({ expiresAt: CHAIN_TIME + 301n })),
      ],
    ];
    for (const [why, data] of cases) {
      const w = world([signIn], [], undefined, () => ({
        status: 200,
        body: {
          instructionData:
            typeof data === "string" ? data : getBase64Decoder().decode(data),
          expiresAt: Number(APPROVED_UNTIL),
          signer: "4dDBCqVaMzpkbdqsrF4Jb4hq3FGBAP5ezGm96VBK3RC2",
        },
      }));
      const error = await setUpPasskey(
        { ...input(null), existing: existingOf(signIn) },
        w.deps
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(KeyApprovalError);
      expect({ why, message: (error as Error).message }).toEqual({
        why,
        message: `Bench's approval isn't one for this passkey: ${why}`,
      });
      expect((error as KeyApprovalError).code).toBe("wrong_approval");
      expect(w.signed).toEqual([]);
      expect(w.r.calls).toEqual([]);
    }
    // At the window's edges it is taken: now, and 300 seconds from now.
    for (const expiresAt of [CHAIN_TIME, CHAIN_TIME + 300n])
      expect(
        await fetchKeyApproval(
          { programId: BENCH_PROGRAM_ADDRESS, wallet: WALLET, key, step },
          {
            chainTime: async () => CHAIN_TIME,
            fetch: async () =>
              new Response(
                JSON.stringify({
                  instructionData: getBase64Decoder().decode(
                    approvalData(message({ expiresAt }))
                  ),
                })
              ),
          }
        )
      ).toEqual({ instructionData: approvalData(message({ expiresAt })) });
  });
});

describe("what Bench answers", () => {
  test("its refusal arrives with its code, its status and its logs", async () => {
    const w = world([first], [first], {
      status: 422,
      body: {
        error: {
          code: "simulation_failed",
          message: "The transaction failed in simulation",
          logs: ["Program log: refused"],
        },
      },
    });
    const error = await addPasskey(input(state([first])), w.deps).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(PasskeyChangeError);
    expect(error).toMatchObject({
      code: "simulation_failed",
      status: 422,
      logs: ["Program log: refused"],
    });
    // It got as far as the relay.
    expect(w.stages).toEqual(["preparing", "signing", "confirming"]);
  });

  test("an answer that can't be read is a failed request, with its status", async () => {
    for (const answer of [
      { status: 502, body: "<html>Bad gateway</html>" },
      { status: 200, body: { signature: 7 } },
      { status: 200, body: null },
    ]) {
      const w = world([first], [first], answer);
      await expect(
        addPasskey(input(state([first])), w.deps)
      ).rejects.toMatchObject({
        code: "request_failed",
        status: answer.status,
      });
    }
  });

  test("a wallet that doesn't sign ends the change before the relay", async () => {
    const w = world([first]);
    const error = await addPasskey(input(state([first])), {
      ...w.deps,
      signTransaction: async () => {
        throw new Error("no signing session");
      },
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("no signing session");
    expect(w.r.calls).toEqual([]);
    expect(w.stages).toEqual(["preparing", "signing"]);
  });
});

describe("the page's config", () => {
  const body = {
    cluster: "devnet",
    rpcUrl: "https://rpc.example",
    programId: BENCH_PROGRAM_ADDRESS,
    benchPayer: PAYER,
    rpId: "bench.example",
    origin: "https://bench.example",
  };
  const answering =
    (status: number, json: unknown): FetchLike =>
    async () =>
      new Response(JSON.stringify(json), { status });

  test("is what the route answers, field by field", async () => {
    const asked: Array<[string, RequestInit]> = [];
    const config = await fetchPasskeyConfig({
      fetch: async (path, init) => {
        asked.push([path, init]);
        return new Response(JSON.stringify(body));
      },
    });
    expect(config).toEqual({
      rpcUrl: "https://rpc.example",
      programId: BENCH_PROGRAM_ADDRESS,
      benchPayer: PAYER,
      rpId: "bench.example",
      origin: "https://bench.example",
    });
    expect(asked.map(([path, init]) => [path, init.method])).toEqual([
      ["/api/pull-keys/config", "GET"],
    ]);
  });

  test("another program than this page's is refused: the page builds for no other", async () => {
    await expect(
      fetchPasskeyConfig({
        fetch: answering(200, {
          ...body,
          programId: "11111111111111111111111111111111",
        }),
      })
    ).rejects.toMatchObject({ code: "wrong_program" });
  });

  test("an answer with a field missing, a refusal, and no answer are failed requests", async () => {
    for (const field of ["rpcUrl", "programId", "benchPayer", "rpId", "origin"])
      await expect(
        fetchPasskeyConfig({
          fetch: answering(200, { ...body, [field]: undefined }),
        })
      ).rejects.toMatchObject({ code: "request_failed" });
    await expect(
      fetchPasskeyConfig({ fetch: answering(503, body) })
    ).rejects.toMatchObject({ code: "request_failed", status: 503 });
    await expect(
      fetchPasskeyConfig({
        fetch: async () => {
          throw new TypeError("Failed to fetch");
        },
      })
    ).rejects.toMatchObject({ code: "request_failed" });
  });
});

describe("the payer of a change is Bench's payer as the program's settings name it (the second review's H-37)", () => {
  const changes = [
    [
      "the first passkey",
      (w: ReturnType<typeof world>) =>
        setUpPasskey(
          {
            ...input(null),
            existing: {
              credentialId: first.credentialId,
              publicKey: first.passkey.publicKey,
            },
          },
          w.deps
        ),
    ],
    [
      "another passkey",
      (w: ReturnType<typeof world>) =>
        addPasskey(input(state([first])), w.deps),
    ],
    [
      "a removal",
      (w: ReturnType<typeof world>) =>
        removePasskey(
          input(state([first, second])),
          second.passkey.publicKey,
          w.deps
        ),
    ],
  ] as const;

  test("a config naming another payer, or settings that can't be read: refused before any prompt, signature or request", async () => {
    for (const [, change] of changes)
      for (const [chainPayer, code] of [
        [WALLET, "wrong_payer"],
        [null, "settings_unread"],
      ] as const) {
        const w = world([first, second]);
        w.deps.chain = {
          ...w.deps.chain!,
          benchPayer: async () => chainPayer,
        };
        await expect(change(w)).rejects.toMatchObject({ code });
        expect(w.d.state.created).toEqual([]);
        expect(w.d.state.approved).toEqual([]);
        expect(w.signed).toEqual([]);
        expect(w.r.calls).toEqual([]);
      }
  });

  test("a read of the settings that fails is settings that can't be read", async () => {
    const w = world([first]);
    w.deps.chain = {
      ...w.deps.chain!,
      benchPayer: async () => {
        throw new Error("no RPC");
      },
    };
    await expect(
      addPasskey(input(state([first])), w.deps)
    ).rejects.toMatchObject({ code: "settings_unread" });
    expect(w.d.state.approved).toEqual([]);
  });

  test("the config's payer, cast without a check before, is read as an address", async () => {
    await expect(
      fetchPasskeyConfig({
        fetch: async () =>
          new Response(
            JSON.stringify({
              rpcUrl: "https://rpc.example",
              programId: BENCH_PROGRAM_ADDRESS,
              benchPayer: "not an address",
              rpId: "bench.example",
              origin: "https://bench.example",
            })
          ),
      })
    ).rejects.toMatchObject({ code: "request_failed" });
  });
});

describe("what the browser remembers", () => {
  test("whether it created a key: by the key, whatever else the note holds", async () => {
    const note: RememberedPasskey[] = [
      { credentialId: "a", publicKey: "not hex" },
      {
        credentialId: base64url(first.credentialId),
        publicKey: bytesToHex(first.passkey.publicKey),
      },
    ];
    expect(isRemembered(note, first.passkey.publicKey)).toBe(true);
    expect(isRemembered(note, second.passkey.publicKey)).toBe(false);
    expect(isRemembered([], first.passkey.publicKey)).toBe(false);
  });

  test("a browser without storage remembers nothing, and nothing fails", () => {
    // No `window` here, as in a browser whose storage is blocked.
    expect(browserPasskeyMemory.known(WALLET)).toEqual([]);
    expect(() =>
      browserPasskeyMemory.remember(WALLET, {
        credentialId: first.credentialId,
        publicKey: first.passkey.publicKey,
      })
    ).not.toThrow();
  });
});

describe("the chain a change asks, by default", () => {
  test("the chain's clock is the Clock sysvar, read through the config's RPC at confirmed", async () => {
    // The Clock's 40 bytes, unix_timestamp in the last 8.
    const clock = new Uint8Array(40);
    new DataView(clock.buffer).setBigInt64(32, CHAIN_TIME, true);
    const asked: { method: string; params: unknown[] }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      asked.push(body);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            context: { slot: 1 },
            value: {
              owner: "Sysvar1111111111111111111111111111111111111",
              lamports: 1_169_280,
              data: [btoa(String.fromCharCode(...clock)), "base64"],
              executable: false,
              rentEpoch: 0,
              space: 40,
            },
          },
        }),
        { headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;
    try {
      expect(await rpcChain(CONFIG.rpcUrl).chainTime()).toBe(CHAIN_TIME);
    } finally {
      globalThis.fetch = real;
    }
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
});
