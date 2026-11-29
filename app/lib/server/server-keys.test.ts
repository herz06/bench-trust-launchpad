import "./test-env";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  getGlobalDecoder,
  getGlobalEncoder,
  getGlobalSize,
} from "../../generated/bench";
import type { MessageSigner } from "./bench-payer";
import {
  checkServerKeysAtStart,
  CONFIRMED_FOR_MS,
  createChainGate,
  guardedSigner,
  keyPairProblems,
  PUBLIC_TEST_KEYS,
  readGlobalKeys,
  refuseTestKey,
  servedPathProblem,
  ServerKeyError,
  type GlobalKeys,
} from "./server-keys";

/**
 * Bench's server keys (the second review's H-26; decided 2026-11-27: server
 * secrets): no public test key, never one key in both roles, both in
 * production, and no signature before the chain names the keys held.
 */

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const PAYER = addressOf(1);
const APPROVAL = addressOf(2);
const OTHER = addressOf(3);
const VECTORS_KEY = vectors.depositApproval.approvalPublicKey as Address;

/** A signer that records what it signed, and signs nothing real. */
function fakeSigner(address: Address) {
  const signed: Uint8Array[] = [];
  const signer: MessageSigner = {
    address,
    sign: async (message) => {
      signed.push(message);
      return new Uint8Array(64) as never;
    },
  };
  return { signer, signed };
}

describe("keys whose secret is public", () => {
  test("the vectors' approval key is one, in either role", () => {
    expect(PUBLIC_TEST_KEYS.has(VECTORS_KEY)).toBe(true);
    expect(() =>
      refuseTestKey({ address: VECTORS_KEY }, "Bench's payer")
    ).toThrow(ServerKeyError);
    expect(refuseTestKey({ address: PAYER }, "Bench's payer")).toEqual({
      address: PAYER,
    });
    expect(keyPairProblems({ payer: VECTORS_KEY, approval: null })).toEqual([
      "Bench's payer is a key whose secret is public",
    ]);
    expect(keyPairProblems({ payer: null, approval: VECTORS_KEY })).toEqual([
      "The approval key is a key whose secret is public",
    ]);
  });

  test("one key in both roles is refused; two keys, or one alone, pass", () => {
    expect(keyPairProblems({ payer: PAYER, approval: PAYER })).toEqual([
      "Bench's payer and the approval key are the same key",
    ]);
    expect(keyPairProblems({ payer: PAYER, approval: APPROVAL })).toEqual([]);
    expect(keyPairProblems({ payer: PAYER, approval: null })).toEqual([]);
    expect(keyPairProblems({ payer: null, approval: null })).toEqual([]);
  });

  test("the uploader key is neither server key, nor a public one (the verification round's N-25)", () => {
    expect(
      keyPairProblems({ payer: PAYER, approval: APPROVAL, uploader: APPROVAL })
    ).toEqual(["The uploader key is the approval key"]);
    expect(
      keyPairProblems({ payer: PAYER, approval: APPROVAL, uploader: PAYER })
    ).toEqual(["The uploader key is Bench's payer"]);
    expect(
      keyPairProblems({ payer: PAYER, approval: null, uploader: VECTORS_KEY })
    ).toEqual(["The uploader key is a key whose secret is public"]);
    expect(
      keyPairProblems({ payer: PAYER, approval: APPROVAL, uploader: OTHER })
    ).toEqual([]);
  });
});

describe("a key file where Next serves files (N-25)", () => {
  const app = mkdtempSync(join(tmpdir(), "bench-served-"));
  afterAll(() => rmSync(app, { recursive: true, force: true }));
  for (const folder of ["public", "static", ".next", "secrets"])
    mkdirSync(join(app, folder));
  writeFileSync(join(app, "secrets", "key.json"), "[]");
  // A link from a served folder to a file outside it is served too.
  symlinkSync(join(app, "secrets"), join(app, "public", "linked"));

  test("public/, a root static/ and .next/ are refused, by name; elsewhere is fine", () => {
    expect(servedPathProblem(join(app, "public", "key.json"), app)).toBe(
      "is under public/, which Next serves"
    );
    expect(
      servedPathProblem(join(app, "static", "nested", "key.json"), app)
    ).toBe("is under static/, which Next serves");
    expect(servedPathProblem(join(app, ".next", "key.json"), app)).toBe(
      "is under .next/, which Next serves"
    );
    expect(servedPathProblem(join(app, "secrets", "key.json"), app)).toBeNull();
    expect(servedPathProblem("/dev/shm/bench-keys.x/key.json", app)).toBeNull();
    // Not fooled by a folder whose name only starts the same.
    expect(servedPathProblem(join(app, "publicity", "k.json"), app)).toBeNull();
  });

  test("a path through a served folder is refused, by the way it is written or the file it leads to", () => {
    expect(
      servedPathProblem(join(app, "secrets", "..", "public", "k.json"), app)
    ).toBe("is under public/, which Next serves");
    // public/linked leads to secrets/: named through it, the key is served.
    expect(
      servedPathProblem(join(app, "public", "linked", "key.json"), app)
    ).toBe("is under public/, which Next serves");
  });
});

describe("at start (instrumentation.ts)", () => {
  const loads = (payer: Address, approval: Address) => ({
    payer: async () => fakeSigner(payer).signer,
    approval: async () => fakeSigner(approval).signer,
  });

  test("production needs both keys; development takes what is set", async () => {
    await expect(
      checkServerKeysAtStart(
        {
          NODE_ENV: "production",
          BENCH_PAYER_KEYPAIR_PATH: "/run/secrets/bench-payer.json",
          APPROVAL_SIGNER_KEYPAIR_PATH: "",
        },
        loads(PAYER, APPROVAL)
      )
    ).rejects.toThrow(/APPROVAL_SIGNER_KEYPAIR_PATH is not set/);
    await expect(
      checkServerKeysAtStart(
        {
          NODE_ENV: "production",
          BENCH_PAYER_KEYPAIR_PATH: "",
          APPROVAL_SIGNER_KEYPAIR_PATH: "",
        },
        loads(PAYER, APPROVAL)
      )
    ).rejects.toThrow(/BENCH_PAYER_KEYPAIR_PATH, APPROVAL_SIGNER_KEYPAIR_PATH/);
    // A member's own dev setup without an approval key: not an error.
    expect(
      await checkServerKeysAtStart(
        {
          NODE_ENV: "development",
          BENCH_PAYER_KEYPAIR_PATH: "/home/dev/payer.json",
          APPROVAL_SIGNER_KEYPAIR_PATH: "",
        },
        loads(PAYER, APPROVAL)
      )
    ).toEqual({ payer: PAYER, approval: null, uploader: null });
    expect(
      await checkServerKeysAtStart(
        {
          NODE_ENV: "production",
          BENCH_PAYER_KEYPAIR_PATH: "/run/secrets/bench-payer.json",
          APPROVAL_SIGNER_KEYPAIR_PATH: "/run/secrets/approval.json",
        },
        loads(PAYER, APPROVAL)
      )
    ).toEqual({ payer: PAYER, approval: APPROVAL, uploader: null });
  });

  test("the uploader key, where its path is set, is loaded and held apart from both keys; a key under public/ stops the server", async () => {
    const settings = {
      NODE_ENV: "production",
      BENCH_PAYER_KEYPAIR_PATH: "/run/secrets/bench-payer.json",
      APPROVAL_SIGNER_KEYPAIR_PATH: "/run/secrets/approval.json",
      METADATA_UPLOADER_KEYPAIR_PATH: "/run/secrets/uploader.json",
    };
    expect(
      await checkServerKeysAtStart(settings, {
        ...loads(PAYER, APPROVAL),
        uploader: async () => OTHER,
      })
    ).toEqual({ payer: PAYER, approval: APPROVAL, uploader: OTHER });
    await expect(
      checkServerKeysAtStart(settings, {
        ...loads(PAYER, APPROVAL),
        uploader: async () => APPROVAL,
      })
    ).rejects.toThrow("The uploader key is the approval key");
    await expect(
      checkServerKeysAtStart(settings, {
        ...loads(PAYER, APPROVAL),
        uploader: async () => {
          throw new Error("The keypair file can't be read (ENOENT)");
        },
      })
    ).rejects.toThrow(
      "The uploader key can't be loaded: The keypair file can't be read (ENOENT)"
    );
    await expect(
      checkServerKeysAtStart(
        {
          ...settings,
          APPROVAL_SIGNER_KEYPAIR_PATH: "/srv/bench/public/a.json",
        },
        loads(PAYER, APPROVAL),
        "/srv/bench"
      )
    ).rejects.toThrow(
      "APPROVAL_SIGNER_KEYPAIR_PATH is under public/, which Next serves"
    );
  });

  test("one key in both roles, or the vectors' key, stops the server; so does a key that doesn't load, quoting only the loader's own words", async () => {
    const both = {
      NODE_ENV: "development",
      BENCH_PAYER_KEYPAIR_PATH: "/a.json",
      APPROVAL_SIGNER_KEYPAIR_PATH: "/b.json",
    };
    await expect(
      checkServerKeysAtStart(both, loads(PAYER, PAYER))
    ).rejects.toThrow(/the same key/);
    await expect(
      checkServerKeysAtStart(both, loads(PAYER, VECTORS_KEY))
    ).rejects.toThrow(/secret is public/);
    await expect(
      checkServerKeysAtStart(both, {
        payer: async () => {
          throw new Error("The keypair file can't be read (ENOENT)");
        },
        approval: async () => fakeSigner(APPROVAL).signer,
      })
    ).rejects.toThrow(
      "Bench's payer can't be loaded: The keypair file can't be read (ENOENT)"
    );
  });
});

describe("the chain's word before a signature", () => {
  /** A gate whose settings name `named`, with a clock the test moves. */
  function gate(named: GlobalKeys | null | "unreadable") {
    const state = {
      named,
      reads: 0,
      now: 1_000_000,
      logged: [] as string[],
    };
    const g = createChainGate({
      readGlobal: async () => {
        state.reads += 1;
        if (state.named === "unreadable") throw new Error("fetch failed");
        return state.named;
      },
      now: () => state.now,
      log: (line) => state.logged.push(line),
    });
    return { g, state };
  }

  test("no signature until the settings name the payer held; once they do, it signs", async () => {
    const { g, state } = gate({ benchPayer: PAYER, approvalSigner: APPROVAL });
    const { signer, signed } = fakeSigner(PAYER);
    const guarded = guardedSigner(signer, "payer", g);
    expect(guarded.address).toBe(PAYER);
    await guarded.sign(new Uint8Array([1]));
    await guarded.sign(new Uint8Array([2]));
    expect(signed).toHaveLength(2);
    // Read once, then trusted for a while.
    expect(state.reads).toBe(1);
    state.now += CONFIRMED_FOR_MS;
    await guarded.sign(new Uint8Array([3]));
    expect(state.reads).toBe(2);
  });

  test("settings that name another payer: refused, every time, and asked again each time; once fixed, it signs", async () => {
    const { g, state } = gate({ benchPayer: OTHER, approvalSigner: APPROVAL });
    const { signer, signed } = fakeSigner(PAYER);
    const guarded = guardedSigner(signer, "payer", g);
    for (let i = 0; i < 2; i++)
      await expect(guarded.sign(new Uint8Array([1]))).rejects.toThrow(
        "The program's settings name another bench_payer than this server holds, so it doesn't sign"
      );
    expect(signed).toHaveLength(0);
    expect(state.reads).toBe(2);
    // The log names the role, never a key.
    expect(state.logged[0]).toContain("bench_payer");
    expect(state.logged.join(" ")).not.toContain(PAYER);
    expect(state.logged.join(" ")).not.toContain(OTHER);
    state.named = { benchPayer: PAYER, approvalSigner: APPROVAL };
    await guarded.sign(new Uint8Array([1]));
    expect(signed).toHaveLength(1);
  });

  test("settings that can't be read, or aren't there: no signature until they can be", async () => {
    for (const named of ["unreadable", null] as const) {
      const { g, state } = gate(named);
      const { signer, signed } = fakeSigner(PAYER);
      const guarded = guardedSigner(signer, "payer", g);
      await expect(guarded.sign(new Uint8Array([1]))).rejects.toThrow(
        ServerKeyError
      );
      expect(signed).toHaveLength(0);
      state.named = { benchPayer: PAYER, approvalSigner: APPROVAL };
      await guarded.sign(new Uint8Array([1]));
      expect(signed).toHaveLength(1);
    }
  });

  test("only the signing role's own key decides: a rotation of the approval key stops approvals, never the payer (the verification round's N-10)", async () => {
    const { g, state } = gate({ benchPayer: PAYER, approvalSigner: APPROVAL });
    const payer = fakeSigner(PAYER);
    const approval = fakeSigner(APPROVAL);
    const guardedPayer = guardedSigner(payer.signer, "payer", g);
    const guardedApproval = guardedSigner(approval.signer, "approval", g);
    await guardedApproval.sign(new Uint8Array([1]));
    await guardedPayer.sign(new Uint8Array([1]));
    // The admin names another approval key (a rotation, a leak, the
    // emergency plan's key nobody holds).
    state.named = { benchPayer: PAYER, approvalSigner: OTHER };
    state.now += CONFIRMED_FOR_MS;
    // A take-back's payer signature still goes, and the mismatch is said.
    await guardedPayer.sign(new Uint8Array([2]));
    expect(state.logged).toEqual([
      "[server-keys] the program's settings name another approval signer than this server holds: it signs nothing, the bench_payer still signs",
    ]);
    // The approval key signs nothing, read again each time.
    const reads = state.reads;
    for (let i = 0; i < 2; i++)
      await expect(guardedApproval.sign(new Uint8Array([3]))).rejects.toThrow(
        "The program's settings name another approval signer than this server holds, so it doesn't sign"
      );
    expect(state.reads).toBe(reads + 2);
    // The payer, confirmed, isn't read for again meanwhile.
    await guardedPayer.sign(new Uint8Array([4]));
    expect(state.reads).toBe(reads + 2);
    expect([payer.signed.length, approval.signed.length]).toEqual([3, 1]);
    // No log line names a key.
    for (const key of [PAYER, APPROVAL, OTHER])
      expect(state.logged.join(" ")).not.toContain(key);
    // The server restarted with the new key: approvals again.
    const { g: next } = gate({ benchPayer: PAYER, approvalSigner: OTHER });
    const rotated = fakeSigner(OTHER);
    await guardedSigner(rotated.signer, "approval", next).sign(
      new Uint8Array([5])
    );
    expect(rotated.signed).toHaveLength(1);
  });

  test("a payer the settings don't name signs nothing, whatever the approval key's state", async () => {
    const { g } = gate({ benchPayer: OTHER, approvalSigner: APPROVAL });
    const payer = fakeSigner(PAYER);
    const approval = fakeSigner(APPROVAL);
    const guardedPayer = guardedSigner(payer.signer, "payer", g);
    const guardedApproval = guardedSigner(approval.signer, "approval", g);
    // The approval key, named, signs: deposits need the payer too, which
    // refuses on its own.
    await guardedApproval.sign(new Uint8Array([1]));
    await expect(guardedPayer.sign(new Uint8Array([1]))).rejects.toThrow(
      ServerKeyError
    );
    expect([payer.signed.length, approval.signed.length]).toEqual([0, 1]);
  });
});

describe("reading the program's settings", () => {
  test("the payer and the approval signer of the program's own Global; null for anything else", async () => {
    const [at] = await findGlobalPda();
    const base = getGlobalDecoder().decode(new Uint8Array(getGlobalSize()));
    const data = Uint8Array.from(
      getGlobalEncoder().encode({
        ...base,
        benchPayer: PAYER,
        approvalSigner: APPROVAL,
      })
    );
    const reader = (owner: Address, bytes: Uint8Array) => ({
      getAccount: async (address: Address) =>
        address === at
          ? {
              address,
              owner,
              lamports: 1n,
              executable: false,
              data: bytes,
            }
          : null,
    });
    expect(await readGlobalKeys(reader(BENCH_PROGRAM_ADDRESS, data))).toEqual({
      benchPayer: PAYER,
      approvalSigner: APPROVAL,
    });
    // Another program's account at that address, a short one, or none.
    expect(await readGlobalKeys(reader(OTHER, data))).toBeNull();
    expect(
      await readGlobalKeys(reader(BENCH_PROGRAM_ADDRESS, data.slice(1)))
    ).toBeNull();
    expect(await readGlobalKeys({ getAccount: async () => null })).toBeNull();
  });
});
