import "./test-env";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  generateKeyPairSigner,
  offCurveAddress,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { grindMint } from "./mint-grinding";
import { createFakePermanentStorage } from "./permanent-storage-fake.dev";
import { verifyToken } from "./token-chain";
import {
  prepareTokenFile,
  type StoredTokenFile,
  type TokenFileStore,
} from "./token-files";
import {
  buildTokenMetadataJson,
  FAKE_STORAGE_IMAGE,
  JSON_CONTENT_TYPE,
  MAX_TOKEN_NUMBER,
} from "./token-metadata";
import {
  checkMemberForOpening,
  openToken,
  openTokensForConnection,
  simulateTokenCreation,
  type OpeningDependencies,
  type OpeningMember,
} from "./token-opening";
import {
  createFakeChain,
  createFakeSenderRpc,
  decodeCreateToken,
  deployPrograms,
  encodeMetadataAccount,
  testPayer,
  tokenAccounts,
  writeToken,
  type FakeSenderRpcOptions,
} from "./test-token-chain";
import { WalletMismatchError } from "./turnkey-wallet";

const OTHER_URI = `https://arweave.net/${"E".repeat(43)}`;

async function world(rpcOptions: FakeSenderRpcOptions = {}) {
  const chain = createFakeChain();
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  const rpc = createFakeSenderRpc(chain, rpcOptions);
  const storage = createFakePermanentStorage();
  const members = new Map<string, OpeningMember | "no-wallet">();
  const connections = new Set<string>();
  const turnkey: {
    calls: { xUserId: string; wallet: string }[];
    problem?: Error;
    onCheck?: () => Promise<void>;
  } = {
    calls: [],
  };
  let time = 0;
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
  const deps: OpeningDependencies = {
    loadMember: async (id) => {
      const member = members.get(id);
      if (!member) return { kind: "not-found" };
      if (member === "no-wallet") return { kind: "no-wallet" };
      return { kind: "member", member: structuredClone(member) };
    },
    hasConnection: async (id) => connections.has(id),
    checkWithTurnkey: async ({ xUserId, wallet }) => {
      turnkey.calls.push({ xUserId, wallet: wallet.walletAddress });
      await turnkey.onCheck?.();
      if (turnkey.problem) throw turnkey.problem;
    },
    storage,
    image: FAKE_STORAGE_IMAGE,
    accounts: chain.reader,
    sender: { rpc, benchPayer: payer },
    uploadVerify: { sleep: clock.sleep, now: clock.now },
    send: { sleep: clock.sleep, now: clock.now },
  };
  async function addMember(id: string, tokenNumber: number, connected = true) {
    const wallet = (await generateKeyPairSigner()).address;
    const member: OpeningMember = {
      id,
      xUserId: `fake_${id}`,
      tokenNumber,
      wallet: {
        turnkeySubOrganizationId: `sub-${id}`,
        turnkeyWalletId: `wallet-${id}`,
        walletAddress: wallet,
      },
    };
    members.set(id, member);
    if (connected) connections.add(id);
    return { ...member, wallet: member.wallet.walletAddress as Address };
  }
  return {
    chain,
    payer,
    rpc,
    storage,
    members,
    connections,
    turnkey,
    deps,
    addMember,
  };
}

/** Everything an outcome must never name. */
function expectNothingNamed(outcome: object, secrets: string[]) {
  // `cause` is for tests and dev tooling only; everything else may be reported.
  const visible: Record<string, unknown> = { ...outcome };
  delete visible.cause;
  const text = JSON.stringify(visible);
  for (const secret of secrets) expect(text).not.toContain(secret);
}

describe("opening a member's token", () => {
  test("happy path: Turnkey, the JSON uploaded and read back, create_token, the read-back", async () => {
    const w = await world();
    const alice = await w.addMember("alice", 31);
    const outcome = await openToken("alice", w.deps);
    expect(outcome).toEqual({ status: "opened" });

    // Turnkey was asked about this member and this wallet.
    expect(w.turnkey.calls).toEqual([
      { xUserId: "fake_alice", wallet: alice.wallet },
    ]);
    // The exact JSON, once.
    expect(w.storage.uploads.length).toBe(1);
    expect(w.storage.uploads[0].contentType).toBe(JSON_CONTENT_TYPE);
    expect(w.storage.uploads[0].bytes).toEqual(
      buildTokenMetadataJson(31, FAKE_STORAGE_IMAGE.uri)
    );
    // One transaction: this wallet, this number, that URI, a mint before WSOL.
    expect(w.rpc.landed.length).toBe(1);
    const sent = w.rpc.landed[0];
    expect(sent.owner).toBe(alice.wallet);
    expect(sent.number).toBe(31);
    expect(sent.uri).toBe(w.storage.uploads[0].uri);
    expect(sent.feePayer).toBe(w.payer.address);
    expect(
      await verifyToken(w.chain.reader, {
        wallet: alice.wallet,
        number: 31,
        uri: sent.uri,
      })
    ).toEqual({ ok: true, mint: sent.mint });
    expectNothingNamed(outcome, [
      alice.wallet,
      sent.mint,
      sent.uri,
      sent.signature,
    ]);
  });

  test("already open: nothing uploaded, asked or sent again", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    expect(await openToken("alice", w.deps)).toEqual({ status: "opened" });
    expect(await openToken("alice", w.deps)).toEqual({
      status: "already-open",
    });
    expect(await checkMemberForOpening("alice", w.deps)).toEqual({
      status: "already-open",
    });
    expect(w.storage.uploads.length).toBe(1);
    expect(w.rpc.sends.length).toBe(1);
    expect(w.turnkey.calls.length).toBe(1);
  });

  test("the number taken by another wallet stops before Turnkey, storage or the chain are used", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    const stranger = (await generateKeyPairSigner()).address;
    await writeToken(w.chain, {
      owner: stranger,
      mint: (await generateKeyPairSigner()).address,
      number: 31,
      uri: OTHER_URI,
    });
    expect(await openToken("alice", w.deps)).toEqual({
      status: "failed",
      kind: "number-taken",
    });
    expect(w.turnkey.calls.length).toBe(0);
    expect(w.storage.uploads.length).toBe(0);
    expect(w.rpc.simulations.length + w.rpc.sends.length).toBe(0);
  });

  test("a Turnkey mismatch: nothing uploaded or sent", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    w.turnkey.problem = new WalletMismatchError(
      "Turnkey doesn't hold the wallet in the member's sub-organization"
    );
    const outcome = await openToken("alice", w.deps);
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "turnkey-mismatch",
    });
    expect(await checkMemberForOpening("alice", w.deps)).toMatchObject({
      kind: "turnkey-mismatch",
    });
    expect(w.storage.uploads.length).toBe(0);
    expect(w.rpc.simulations.length + w.rpc.sends.length).toBe(0);

    // Turnkey unreachable is its own kind; it stops the same way.
    w.turnkey.problem = new Error("429 Too Many Requests");
    expect(await openToken("alice", w.deps)).toMatchObject({
      kind: "turnkey-error",
    });
    expect(w.storage.uploads.length).toBe(0);
  });

  test("an upload that doesn't read back byte for byte: nothing sent", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    w.storage.faults.serveWrongBytes = true;
    expect(await openToken("alice", w.deps)).toMatchObject({
      status: "failed",
      kind: "upload-failed",
    });
    expect(w.rpc.simulations.length + w.rpc.sends.length).toBe(0);

    w.storage.faults.serveWrongBytes = false;
    w.storage.faults.failUploads = true;
    expect(await openToken("alice", w.deps)).toMatchObject({
      kind: "upload-failed",
    });
    expect(w.rpc.sends.length).toBe(0);
  });

  test("the member row: not found, no wallet, no connection, an unusable wallet or number", async () => {
    const w = await world();
    w.members.set("nowallet", "no-wallet");
    await w.addMember("loner", 5, false);
    const offCurve = await w.addMember("pda", 6);
    const [pda] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: ["sale_vault"],
    });
    (w.members.get("pda") as OpeningMember).wallet.walletAddress =
      offCurveAddress(pda);
    void offCurve;
    await w.addMember("zero", 0);
    await w.addMember("huge", MAX_TOKEN_NUMBER + 1);
    expect(await openToken("nobody", w.deps)).toEqual({
      status: "failed",
      kind: "not-found",
    });
    expect(await openToken("nowallet", w.deps)).toEqual({
      status: "failed",
      kind: "no-wallet",
    });
    expect(await openToken("loner", w.deps)).toEqual({
      status: "failed",
      kind: "no-connection",
    });
    for (const id of ["pda", "zero", "huge"]) {
      expect(await openToken(id, w.deps)).toMatchObject({
        status: "failed",
        kind: "bad-wallet",
      });
    }
    expect(w.turnkey.calls.length).toBe(0);
    expect(w.storage.uploads.length).toBe(0);
    expect(w.rpc.sends.length).toBe(0);

    // A loader that returns another member's row is refused.
    await w.addMember("bob", 7);
    const deps = { ...w.deps, loadMember: () => w.deps.loadMember("bob") };
    expect(await openToken("carol", deps)).toMatchObject({ kind: "not-found" });
  });

  test("an existing token that doesn't read back as this member's stops: read-back-failed", async () => {
    const w = await world();
    const alice = await w.addMember("alice", 31);
    const mint = (await grindMint()).address;
    await writeToken(w.chain, {
      owner: alice.wallet,
      mint,
      number: 31,
      uri: OTHER_URI,
    });
    const accounts = await tokenAccounts({
      owner: alice.wallet,
      mint,
      number: 31,
    });
    const metadata = w.chain.accounts.get(accounts.metadata)!;
    w.chain.set({
      ...metadata,
      data: encodeMetadataAccount({
        updateAuthority: accounts.state,
        mint,
        name: "TT 31",
        symbol: "TT31",
        uri: OTHER_URI,
        isMutable: true,
      }),
    });
    const outcome = await openToken("alice", w.deps);
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "read-back-failed",
    });
    expect(await checkMemberForOpening("alice", w.deps)).toMatchObject({
      kind: "read-back-failed",
    });
    expect(w.storage.uploads.length).toBe(0);
    expect(w.rpc.sends.length).toBe(0);
    expectNothingNamed(outcome, [alice.wallet, mint]);
  });

  test("a confirmed transaction whose token doesn't read back: read-back-failed", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    const send = w.rpc.send;
    w.rpc.send = async (wire) => {
      await send(wire);
      // The chain shows something else than the program would have made.
      const sent = await decodeCreateToken(wire);
      const accounts = await tokenAccounts(sent);
      const vault = w.chain.accounts.get(accounts.saleVault)!;
      w.chain.set({ ...vault, lamports: 0n });
    };
    expect(await openToken("alice", w.deps)).toMatchObject({
      status: "failed",
      kind: "read-back-failed",
    });
  });

  test("a concurrent attempt that opened the token first: already-open, our transaction fails harmlessly", async () => {
    const w = await world();
    const alice = await w.addMember("alice", 31);
    const theirs = (await grindMint()).address;
    w.turnkey.onCheck = async () => {
      // Between our checks and our send, another attempt creates the token.
      await writeToken(w.chain, {
        owner: alice.wallet,
        mint: theirs,
        number: 31,
        uri: OTHER_URI,
      });
    };
    expect(await openToken("alice", w.deps)).toEqual({
      status: "already-open",
    });
    expect(w.rpc.sends.length).toBe(0); // refused in simulation
  });

  test("a landing the sender didn't see confirm: the chain shows our mint and URI, so it's opened", async () => {
    const w = await world({ hideStatus: true, blockhashLifetime: 1 });
    const alice = await w.addMember("alice", 31);
    expect(await openToken("alice", w.deps)).toEqual({ status: "opened" });
    expect(w.rpc.landed.length).toBe(1);
    expect(
      await verifyToken(w.chain.reader, { wallet: alice.wallet, number: 31 })
    ).toMatchObject({ ok: true, mint: w.rpc.landed[0].mint });
  });

  test("a transaction that never lands: send-failed, and no token", async () => {
    const w = await world({
      simulationError: { InstructionError: [0, { Custom: 6000 }] },
    });
    await w.addMember("alice", 31);
    expect(await openToken("alice", w.deps)).toMatchObject({
      status: "failed",
      kind: "send-failed",
    });
    const v = await world({ landOnSend: 0 });
    await v.addMember("alice", 31);
    expect(await openToken("alice", v.deps)).toMatchObject({
      kind: "send-failed",
    });
    expect(v.rpc.sends.length).toBeGreaterThan(10); // resent until the timeout
  });

  test("an unreadable chain: chain-error, nothing uploaded or sent", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    w.chain.failReads = true;
    expect(await openToken("alice", w.deps)).toMatchObject({
      kind: "chain-error",
    });
    expect(w.storage.uploads.length).toBe(0);
  });

  test("checkMemberForOpening runs every check and sends and uploads nothing", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    expect(await checkMemberForOpening("alice", w.deps)).toEqual({
      status: "ready",
    });
    expect(w.turnkey.calls.length).toBe(1);
    expect(w.storage.uploads.length).toBe(0);
    expect(w.rpc.simulations.length + w.rpc.sends.length).toBe(0);
    expect(w.chain.accounts.size).toBe(4); // the programs and Global only
  });
});

describe("Bench's payer budget for openings (the verification round's N-07)", () => {
  test("asked once every check has passed, before anything is uploaded or sent; a refusal opens nothing", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    const asked: string[] = [];
    const refused = await openToken("alice", {
      ...w.deps,
      payFor: async (member) => {
        asked.push(member.id);
        // Every check came first: Turnkey was asked.
        expect(w.turnkey.calls).toHaveLength(1);
        return false;
      },
    });
    expect(refused).toEqual({ status: "failed", kind: "over-budget" });
    expect(asked).toEqual(["alice"]);
    expect(w.storage.uploads).toHaveLength(0);
    expect(w.rpc.simulations.length + w.rpc.sends.length).toBe(0);

    // One that can't be read pays nothing either.
    const unread = await openToken("alice", {
      ...w.deps,
      payFor: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    expect(unread.status === "failed" && unread.kind).toBe("over-budget");
    expect(w.rpc.sends).toHaveLength(0);

    // Within it, the token opens.
    expect(
      await openToken("alice", { ...w.deps, payFor: async () => true })
    ).toEqual({ status: "opened" });
  });

  test("not asked where nothing would be paid: a token already open, or a check that refuses", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    await w.addMember("bob", 32, false);
    expect(await openToken("alice", w.deps)).toEqual({ status: "opened" });
    const payFor = async () => {
      throw new Error("the budget was asked");
    };
    expect(await openToken("alice", { ...w.deps, payFor })).toEqual({
      status: "already-open",
    });
    expect(await openToken("bob", { ...w.deps, payFor })).toEqual({
      status: "failed",
      kind: "no-connection",
    });
  });
});

describe("the hook for a new connection", () => {
  test("opens whichever of the two has no token", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    await w.addMember("bob", 32);
    expect(await openToken("alice", w.deps)).toEqual({ status: "opened" });
    expect(await openTokensForConnection("alice", "bob", w.deps)).toEqual([
      { status: "already-open" },
      { status: "opened" },
    ]);
    expect(await openTokensForConnection("bob", "alice", w.deps)).toEqual([
      { status: "already-open" },
      { status: "already-open" },
    ]);
    expect(w.rpc.landed.map((sent) => sent.number)).toEqual([31, 32]);
  });
});

describe("log hygiene", () => {
  test("nothing is logged, whatever happens", async () => {
    const lines: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
    const originals = methods.map((method) => console[method]);
    for (const method of methods) {
      console[method] = (...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      };
    }
    try {
      const w = await world();
      await w.addMember("alice", 31);
      await w.addMember("bob", 32);
      await openTokensForConnection("alice", "bob", w.deps);
      await openToken("alice", w.deps);
      w.turnkey.problem = new WalletMismatchError("mismatch");
      await w.addMember("carol", 33);
      await openToken("carol", w.deps);
      w.turnkey.problem = undefined;
      w.storage.faults.serveWrongBytes = true;
      await openToken("carol", w.deps);
      w.storage.faults.serveWrongBytes = false;
      w.rpc.options.simulationError = "refused";
      await openToken("carol", w.deps);
      await simulateTokenCreation(w.deps);
      w.chain.failReads = true;
      await openToken("carol", w.deps);
    } finally {
      methods.forEach((method, i) => {
        console[method] = originals[i];
      });
    }
    expect(lines).toEqual([]);
  });
});

describe("the dry run's one simulated creation", () => {
  test("a throwaway wallet and the highest number: nothing sent or uploaded, no member named", async () => {
    const w = await world();
    const alice = await w.addMember("alice", 31);
    const result = await simulateTokenCreation(w.deps);
    expect(result).toEqual({ ok: true, unitsConsumed: 84_452n });
    expect(w.rpc.sends.length).toBe(0);
    expect(w.storage.uploads.length).toBe(0);
    const simulated = await decodeCreateToken(w.rpc.simulations[0]);
    expect(simulated.number).toBe(MAX_TOKEN_NUMBER);
    expect(simulated.owner).not.toBe(alice.wallet);
    expect(simulated.uri).toBe(`https://arweave.net/${"0".repeat(43)}`);
    expect(w.turnkey.calls.length).toBe(0);
  });

  test("the next lower number if the highest is taken; a refusal is not ok", async () => {
    const w = await world();
    await writeToken(w.chain, {
      owner: (await generateKeyPairSigner()).address,
      mint: (await generateKeyPairSigner()).address,
      number: MAX_TOKEN_NUMBER,
      uri: OTHER_URI,
    });
    expect((await simulateTokenCreation(w.deps)).ok).toBe(true);
    expect((await decodeCreateToken(w.rpc.simulations[0])).number).toBe(
      MAX_TOKEN_NUMBER - 1
    );
    w.rpc.options.simulationError = { InstructionError: [0, { Custom: 6030 }] };
    expect(await simulateTokenCreation(w.deps)).toEqual({
      ok: false,
      unitsConsumed: 1_000n,
    });
  });
});

describe("with files uploaded ahead (token-files.ts)", () => {
  /** token_files as a map. */
  function keptFiles(): TokenFileStore & {
    rows: Map<number, StoredTokenFile>;
  } {
    const rows = new Map<number, StoredTokenFile>();
    return {
      rows,
      find: async (number) => rows.get(number) ?? null,
      save: async (number, file) => {
        rows.set(number, { ...file });
      },
    };
  }

  test("a file kept ahead: nothing uploaded at opening, and the token links exactly that file", async () => {
    const w = await world();
    const alice = await w.addMember("alice", 31);
    const files = keptFiles();
    w.deps.files = files;
    await prepareTokenFile(31, {
      storage: w.storage,
      image: FAKE_STORAGE_IMAGE,
      files,
    });
    const kept = files.rows.get(31)!.uri;
    expect(w.storage.uploads).toHaveLength(1);

    expect(await openToken("alice", w.deps)).toEqual({ status: "opened" });
    // No second upload: the kept file was read back and used.
    expect(w.storage.uploads).toHaveLength(1);
    expect(w.rpc.landed).toHaveLength(1);
    expect(w.rpc.landed[0].uri).toBe(kept);
    expect(
      await verifyToken(w.chain.reader, {
        wallet: alice.wallet,
        number: 31,
        uri: kept,
      })
    ).toEqual({ ok: true, mint: w.rpc.landed[0].mint });
  });

  test("a kept link that serves another number's file is never linked: a new upload of the right one", async () => {
    const w = await world();
    const alice = await w.addMember("alice", 31);
    const files = keptFiles();
    w.deps.files = files;
    await prepareTokenFile(32, {
      storage: w.storage,
      image: FAKE_STORAGE_IMAGE,
      files,
    });
    // 31's row with 31's hash but 32's link: someone wrote the table, or a bug did.
    files.rows.set(31, {
      ...files.rows.get(32)!,
      contentSha256: createHash("sha256")
        .update(buildTokenMetadataJson(31, FAKE_STORAGE_IMAGE.uri))
        .digest("hex"),
    });
    expect(await openToken("alice", w.deps)).toEqual({ status: "opened" });
    const sent = w.rpc.landed[0];
    expect(sent.uri).not.toBe(files.rows.get(32)!.uri);
    expect(w.storage.uploads.at(-1)!.bytes).toEqual(
      buildTokenMetadataJson(31, FAKE_STORAGE_IMAGE.uri)
    );
    expect(
      await verifyToken(w.chain.reader, {
        wallet: alice.wallet,
        number: 31,
        uri: sent.uri,
      })
    ).toEqual({ ok: true, mint: sent.mint });
    // The right link is kept now.
    expect(files.rows.get(31)!.uri).toBe(sent.uri);
  });

  test("checks still come first: a number taken by another wallet uploads and reads nothing", async () => {
    const w = await world();
    await w.addMember("alice", 31);
    const files = keptFiles();
    let asked = 0;
    w.deps.files = {
      find: async (number) => {
        asked++;
        return files.find(number);
      },
      save: files.save,
    };
    await writeToken(w.chain, {
      owner: (await generateKeyPairSigner()).address,
      mint: (await generateKeyPairSigner()).address,
      number: 31,
      uri: OTHER_URI,
    });
    expect(await openToken("alice", w.deps)).toMatchObject({
      status: "failed",
      kind: "number-taken",
    });
    expect(asked).toBe(0);
    expect(w.storage.uploads).toHaveLength(0);
  });
});
