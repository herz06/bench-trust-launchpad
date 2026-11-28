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
  cancelReplacement,
  fetchKeyApproval,
  fetchPasskeyConfig,
  KeyApprovalError,
  PasskeyChangeError,
  replacementOf,
  rpcChain,
  setUpPasskey,
  startReplacement,
  type ExistingPasskey,
  type PasskeyChangeInput,
  type PasskeyClientDeps,
  type PasskeyConfig,
  type PasskeyDevice,
  type PasskeyStage,
} from "./client";
import {
  approvalExpiry,
  base64url,
  bytesToHex,
  CLOCK_TOLERANCE,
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
  buildCancelPullKeyRecoveryTransaction,
  buildRegisterPullKeyTransaction,
  buildStartPullKeyRecoveryTransaction,
  type BenchKeyApproval,
  type EstimateResourceLimits,
  type PullKeyTransactionContext,
} from "./transactions";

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
    approved: [] as Approved[],
    choice: null as Held | null,
  };
  const impl: PasskeyDevice = {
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
/** What the page passes for a sign-in passkey: its credential id and key. */
const existingOf = (held: Held): ExistingPasskey => ({
  credentialId: held.credentialId,
  publicKey: held.passkey.publicKey,
});
/** A change's input: the keys as the chain has them, and the passkeys Bench lists (`known`). */
const input = (
  pullKeys: PullKeysState | null,
  known: Held[] = []
): PasskeyChangeInput => ({
  config: CONFIG,
  wallet: WALLET,
  state: pullKeys,
  knownPasskeys: known.map(existingOf),
});

/** What a change ran with, and what it did. */
function world(
  held: Held[] = [],
  answer?: Parameters<typeof relay>[0],
  approval?: Parameters<typeof relay>[1]
) {
  const d = device([...held]);
  const r = relay(answer, approval);
  const stages: PasskeyStage[] = [];
  const signed: Array<{ wire: string; wallet: Address }> = [];
  const deps: PasskeyClientDeps = {
    fetch: r.fetch,
    device: d.impl,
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
  return { deps, d, r, stages, signed };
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

describe("the first key", () => {
  test("is the member's sign-in passkey: a change without it is refused before the device or Bench is asked", async () => {
    const w = world();
    await expect(setUpPasskey(input(null), w.deps)).rejects.toMatchObject({
      code: "not_sign_in_passkey",
      message: "Bench approves only your sign-in passkey for pulls",
    });
    expect(w.d.state.approved).toEqual([]);
    expect(w.r.order).toEqual([]);
    expect(w.stages).toEqual([]);
  });

  test("is not asked for where one is set up already", async () => {
    const w = world([first]);
    await expect(
      setUpPasskey(input(state([first])), w.deps)
    ).rejects.toMatchObject({ code: "already_set_up" });
    expect(w.r.calls).toEqual([]);
    expect(w.stages).toEqual([]);
  });
});

/** The key as it stands with a replacement waiting: `keys`, and `waiting` started an hour ago. */
const pending = (
  keys: Held[],
  waiting: Held,
  more: Partial<PullKeysState> = {}
) =>
  state(keys, {
    recoveryKey: waiting.passkey.publicKey,
    recoveryStartedAt: BigInt(Math.floor(NOW / 1000) - 3_600),
    ...more,
  });

describe("the key's approval of a cancel, the one change a registered key approves (since 2026-11-28)", () => {
  test("the prompt offers the key by name where Bench lists it, and the key that signed is found from its signature", async () => {
    const waiting = await hold();
    const w = world([first]);
    await cancelReplacement(input(pending([first], waiting), [first]), w.deps);
    const [approval] = w.d.state.approved;
    expect(approval.by).toBe(first);
    expect(approval.allowed).toEqual([base64url(first.credentialId)]);
    expect(approval.challenge).toEqual(
      changeChallenge(KeyChangeAction.CancelRecovery, waiting.passkey.publicKey)
    );
    expect(w.r.calls).toHaveLength(1);
  });

  test("a key Bench doesn't list still approves: the prompt names none, and the key that signed is found from its signature", async () => {
    // An account from before one key per owner: a second key, synced here.
    const waiting = await hold();
    const w = world([first, second]);
    w.d.state.choice = second;
    await cancelReplacement(
      input(pending([first, second], waiting), [first]),
      w.deps
    );
    const [approval] = w.d.state.approved;
    expect(approval.allowed).toBeNull();
    expect(approval.by).toBe(second);
    const expected = await buildCancelPullKeyRecoveryTransaction(CONTEXT, {
      approval: approvalOf(approval, approval.challenge),
    });
    expect(w.r.calls[0].body).toEqual({ transaction: expected });
    // Where Bench lists every registered key, the prompt names them all.
    const all = world([first, second]);
    await cancelReplacement(
      input(pending([first, second], waiting), [first, second]),
      all.deps
    );
    expect(all.d.state.approved[0].allowed?.sort()).toEqual(
      [base64url(first.credentialId), base64url(second.credentialId)].sort()
    );
  });

  // The verification round's N-28: nothing but the signature says which key
  // signed, so a list that pairs a credential with another key can't make
  // the change name that key.
  test("a list pairing the credential with another registered key: the key that signed is still the one named", async () => {
    const waiting = await hold();
    const w = world([first, second]);
    const poisoned = {
      ...input(pending([first, second], waiting)),
      knownPasskeys: [
        {
          credentialId: first.credentialId,
          publicKey: second.passkey.publicKey,
        },
      ],
    };
    w.d.state.choice = first;
    await cancelReplacement(poisoned, w.deps);
    const [approval] = w.d.state.approved;
    expect(approval.by).toBe(first);
    const expected = await buildCancelPullKeyRecoveryTransaction(CONTEXT, {
      approval: approvalOf(approval, approval.challenge),
    });
    expect(w.r.calls[0].body).toEqual({ transaction: expected });
  });

  test("a passkey that isn't the wallet's key can't approve: nothing is sent", async () => {
    const stranger = await hold();
    const waiting = await hold();
    const w = world([stranger]);
    await expect(
      cancelReplacement(input(pending([first], waiting)), w.deps)
    ).rejects.toMatchObject({ code: "unknown_passkey" });
    expect(w.r.calls).toEqual([]);
    expect(w.signed).toEqual([]);
  });

  // N-20: the chain's clock is the browser's RPC's answer.
  test("its expiry counts from the earlier of the chain's clock and the device's", async () => {
    const waiting = await hold();
    const device = BigInt(NOW / 1000);
    // The chain behind the device (the fixtures' 10 minutes): the chain's.
    const behind = world([first]);
    await cancelReplacement(input(pending([first], waiting)), behind.deps);
    expect(behind.d.state.approved[0].challenge).toEqual(
      changeChallenge(KeyChangeAction.CancelRecovery, waiting.passkey.publicKey)
    );
    // Ahead of the device by a minute: the device's, so the approval lasts
    // four minutes from now, never more.
    const ahead = world([first]);
    ahead.deps.chain = {
      ...ahead.deps.chain!,
      chainTime: async () => device + 60n,
    };
    await cancelReplacement(input(pending([first], waiting)), ahead.deps);
    expect(ahead.d.state.approved[0].challenge).toEqual(
      keyChangeChallenge(
        BENCH_PROGRAM_ADDRESS,
        WALLET,
        KeyChangeAction.CancelRecovery,
        waiting.passkey.publicKey,
        7n,
        device + 240n
      )
    );
  });

  test("a chain clock far ahead of the device's: refused as clock_behind before the device, the wallet or Bench is asked", async () => {
    const waiting = await hold();
    const signIn = await hold();
    const device = BigInt(NOW / 1000);
    for (const change of [
      (w: ReturnType<typeof world>) =>
        cancelReplacement(input(pending([first], waiting)), w.deps),
      (w: ReturnType<typeof world>) =>
        startReplacement(
          { ...input(state([first])), existing: existingOf(signIn) },
          w.deps
        ),
      (w: ReturnType<typeof world>) =>
        setUpPasskey({ ...input(null), existing: existingOf(signIn) }, w.deps),
    ]) {
      const w = world([first, signIn]);
      w.deps.chain = {
        ...w.deps.chain!,
        chainTime: async () => device + BigInt(CLOCK_TOLERANCE) + 1n,
      };
      await expect(change(w)).rejects.toMatchObject({ code: "clock_behind" });
      expect(w.d.state.approved).toEqual([]);
      expect(w.signed).toEqual([]);
      expect(w.r.order).toEqual([]);
    }
  });
});

describe("a replacement, for a lost passkey or a new device", () => {
  test("is the member's sign-in passkey: a change without it is refused before the device or Bench is asked", async () => {
    const w = world([]);
    await expect(
      startReplacement(input(state([first, second])), w.deps)
    ).rejects.toMatchObject({ code: "not_sign_in_passkey" });
    expect(w.d.state.approved).toEqual([]);
    expect(w.r.order).toEqual([]);
  });

  test("not where no key was ever set up: that is the first key", async () => {
    const w = world();
    await expect(startReplacement(input(null), w.deps)).rejects.toMatchObject({
      code: "not_set_up",
    });
  });

  test("is stopped by the key still held, without the wallet's signature", async () => {
    const replacement = await hold();
    const w = world([first]);
    await cancelReplacement(input(pending([first], replacement)), w.deps);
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

  test("once its 7 days have passed the replacement is the wallet's only key: it is the key already, and an old key can replace it again", async () => {
    const replacement = await hold();
    const matured = state([first, second], {
      recoveryKey: replacement.passkey.publicKey,
      recoveryStartedAt: BigInt(Math.floor(NOW / 1000) - RECOVERY_DELAY),
    });
    const w = world([replacement, first]);
    await expect(
      startReplacement(
        { ...input(matured), existing: existingOf(replacement) },
        w.deps
      )
    ).rejects.toMatchObject({ code: "already_registered" });
    expect(w.d.state.approved).toEqual([]);
    await startReplacement(
      { ...input(matured), existing: existingOf(first) },
      w.deps
    );
    expect(w.d.state.approved[0].by).toBe(first);
    expect(w.r.approvals.map((call) => call.body)).toEqual([
      { step: "replacement", key: bytesToHex(first.passkey.publicKey) },
    ]);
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

describe("the member's sign-in passkey as the key", () => {
  test("is set up as it is: it proves itself in a prompt that offers it alone, Bench approves it, and the wallet signs", async () => {
    const signIn = await hold();
    const w = world([signIn]);
    expect(
      await setUpPasskey(
        { ...input(null), existing: existingOf(signIn) },
        w.deps
      )
    ).toEqual({ signature: "sig-1" });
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
  });

  test("replaces the key with the wallet and Bench's approval: its own proof, and the old key isn't asked", async () => {
    const signIn = await hold();
    // The device holds none of the registered keys any more.
    const w = world([signIn]);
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
  });

  test("one that is the wallet's key already is no replacement: the device isn't asked", async () => {
    const w = world([first, second]);
    await expect(
      startReplacement(
        { ...input(state([first, second])), existing: existingOf(second) },
        w.deps
      )
    ).rejects.toMatchObject({ code: "already_registered" });
    expect(w.d.state.approved).toEqual([]);
    expect(w.r.calls).toEqual([]);
    expect(w.stages).toEqual([]);
  });

  test("a device without that passkey: the prompt ends, and Bench is asked nothing; nothing is signed or sent", async () => {
    const signIn = await hold();
    const w = world([]);
    await expect(
      setUpPasskey({ ...input(null), existing: existingOf(signIn) }, w.deps)
    ).rejects.toThrow("The passkey prompt was cancelled or timed out");
    expect(w.signed).toEqual([]);
    expect(w.r.order).toEqual([]);
    expect(w.stages).toEqual(["preparing"]);
  });
});

describe("Bench's approval of a first key or a replacement", () => {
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
      const w = world([signIn]);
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
      const w = world([signIn], undefined, () => ({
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
      const w = world([signIn], undefined, () => reply);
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
      const w = world([signIn], undefined, () => ({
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
    const w = world([first], {
      status: 422,
      body: {
        error: {
          code: "simulation_failed",
          message: "The transaction failed in simulation",
          logs: ["Program log: refused"],
        },
      },
    });
    const error = await startReplacement(
      { ...input(state([second])), existing: existingOf(first) },
      w.deps
    ).catch((caught: unknown) => caught);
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
      const w = world([first], answer);
      await expect(
        startReplacement(
          { ...input(state([second])), existing: existingOf(first) },
          w.deps
        )
      ).rejects.toMatchObject({
        code: "request_failed",
        status: answer.status,
      });
    }
  });

  test("a wallet that doesn't sign ends the change before the relay", async () => {
    const w = world([first]);
    const error = await startReplacement(
      { ...input(state([second])), existing: existingOf(first) },
      {
        ...w.deps,
        signTransaction: async () => {
          throw new Error("no signing session");
        },
      }
    ).catch((caught: unknown) => caught);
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
      "a replacement",
      (w: ReturnType<typeof world>) =>
        startReplacement(
          { ...input(state([second])), existing: existingOf(first) },
          w.deps
        ),
    ],
    [
      "a cancel",
      (w: ReturnType<typeof world>) =>
        cancelReplacement(
          input(
            state([first], {
              recoveryKey: second.passkey.publicKey,
              recoveryStartedAt: BigInt(Math.floor(NOW / 1000) - 3_600),
            })
          ),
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
      startReplacement(
        { ...input(state([second])), existing: existingOf(first) },
        w.deps
      )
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
