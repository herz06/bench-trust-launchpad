/**
 * Token creation end to end on a surfnet: the opener, the hook and the go-live
 * job (app/lib/server/token-opening.ts, open-tokens-job.ts) with the real
 * sender, chain reads and Turnkey check against the fake Turnkey organization,
 * and the fake permanent storage. No database: members are injected, each
 * run with new fake X accounts (so new wallets) and new token numbers.
 *
 * Runs against the surfnet in TOKEN_E2E_RPC and skips without it. It uses
 * Surfpool's cheatcodes, so a surfnet only, never devnet itself:
 * - a fresh surfnet: set TOKEN_E2E_PROGRAM_SO to the built program, which the
 *   test loads (and Metaplex's mainnet program from the fixture, or
 *   TOKEN_E2E_METAPLEX_SO);
 * - a surfnet that has them already (after pull-keys.e2e.test.ts in the same
 *   run, or a devnet fork).
 * The global settings are created if missing; if they exist, the test makes
 * its own key their admin (surfnet_setAccount) and sets its own bench_payer.
 *
 *   TOKEN_E2E_RPC=http://127.0.0.1:8997 \
 *   TOKEN_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
 */
import "@/app/lib/server/test-env";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  appendTransactionMessageInstruction,
  createSolanaRpc,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isNone,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
  createSignerFromKeyPair,
} from "@solana/kit";
import { fetchMaybeMint } from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchMaybeGlobal,
  fetchMaybeTokenNumber,
  fetchMaybeTokenState,
  findGlobalPda,
  findTokenNumberPda,
  findTokenStatePda,
  getInitializeGlobalInstructionAsync,
  getAcceptBenchPayerInstruction,
  getSetBenchPayerInstruction,
} from "@/app/generated/bench";
import type { MessageSigner } from "@/app/lib/server/bench-payer";
import { createSenderRpc } from "@/app/lib/server/bench-sender";
import {
  fakeTurnkeyServer,
  fakeTurnkeyWalletDetails,
  fakeXUserId,
  registerFakeTurnkeyAccounts,
} from "@/app/lib/server/fake-turnkey.dev";
import {
  jobOperations,
  runOpenTokensJob,
  type OpenTokensJobOptions,
} from "@/app/lib/server/open-tokens-job";
import { createFakePermanentStorage } from "@/app/lib/server/permanent-storage-fake.dev";
import {
  createAccountReader,
  TOKEN_METADATA_PROGRAM_ADDRESS,
  verifyToken,
} from "@/app/lib/server/token-chain";
import {
  buildTokenMetadataJson,
  FAKE_STORAGE_IMAGE,
} from "@/app/lib/server/token-metadata";
import {
  openToken,
  openTokensForConnection,
  type OpeningDependencies,
  type OpeningMember,
} from "@/app/lib/server/token-opening";
import { checkWalletWithTurnkey } from "@/app/lib/server/turnkey-wallet";
import {
  enlargeProgram,
  surfnetCall,
  writeProgram,
} from "../../scripts/lib/surfnet";

const RPC = process.env.TOKEN_E2E_RPC;
const PROGRAM_SO = process.env.TOKEN_E2E_PROGRAM_SO;
const METAPLEX_SO =
  process.env.TOKEN_E2E_METAPLEX_SO ??
  "anchor/programs/bench/tests/fixtures/mpl_token_metadata.so";
/** The origin the test's global settings name on a fresh surfnet (as pull-keys.e2e.test.ts). */
const FRESH_ORIGIN = "http://localhost:3002";
const TIMEOUT_MS = 240_000;
const TOTAL_SUPPLY = 21_000_000n * 1_000_000n;

const suite = RPC ? describe : describe.skip;

suite("token creation end to end (version 1, fake Turnkey and storage)", () => {
  const rpc = createSolanaRpc(RPC ?? "http://127.0.0.1:8997");
  let payer: MessageSigner;
  let setPayerSignature: Signature;
  const storage = createFakePermanentStorage();

  /** This run's members (memory only) and who has a connection. */
  const members = new Map<string, OpeningMember>();
  const connected = new Set<string>();
  const run = randomUUID().slice(0, 8);
  /** Numbers from a random range, so runs on one surfnet don't collide (and stay below 99,999,999). */
  let nextNumber = randomInt(10_000_000, 90_000_000);

  async function confirmed(signature: Signature) {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const {
        value: [status],
      } = await rpc.getSignatureStatuses([signature]).send();
      if (status?.err)
        throw new Error(`${signature}: ${JSON.stringify(status.err)}`);
      if (
        status?.confirmationStatus === "confirmed" ||
        status?.confirmationStatus === "finalized"
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${signature} wasn't confirmed`);
  }

  async function airdrop(to: Address) {
    await confirmed(
      await rpc.requestAirdrop(to, lamports(10_000_000_000n)).send()
    );
  }

  /** One instruction in a version 1 transaction, budget measured by simulation. */
  async function send(signer: KeyPairSigner, instruction: Instruction) {
    const { value: lifetime } = await rpc
      .getLatestBlockhash({ commitment: "confirmed" })
      .send();
    const message = await estimateAndSetResourceLimitsFactory(
      estimateResourceLimitsFactory({ rpc })
    )(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstruction(instruction, m),
        (m) => fillTransactionMessageProvisoryResourceLimits(m)
      )
    );
    const transaction = await signTransactionMessageWithSigners(message);
    const signature = getSignatureFromTransaction(transaction);
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(transaction), {
        encoding: "base64",
      })
      .send();
    await confirmed(signature);
    return signature;
  }

  /** The version a landed transaction was sent as. */
  async function transactionVersion(signature: Signature) {
    const transaction = await rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
      })
      .send();
    return transaction?.version;
  }

  /** The latest transaction that touched `address`. */
  async function latestSignature(address: Address) {
    const [latest] = await rpc
      .getSignaturesForAddress(address, { limit: 1, commitment: "confirmed" })
      .send();
    return latest?.signature;
  }

  const balance = async () =>
    (await rpc.getBalance(payer.address, { commitment: "confirmed" }).send())
      .value;

  /** A program on this surfnet, loaded from `path` if it isn't there. */
  async function ensureProgram(
    programId: Address,
    path: string | undefined,
    authority: KeyPairSigner
  ): Promise<boolean> {
    const { value } = await rpc
      .getAccountInfo(programId, { encoding: "base64" })
      .send();
    if (value?.executable) return false;
    if (!path)
      throw new Error(
        `${programId} isn't on this surfnet: on a fresh one, set TOKEN_E2E_PROGRAM_SO`
      );
    await writeProgram(RPC!, programId, readFileSync(path), authority.address);
    await enlargeProgram(RPC!, programId, authority.address);
    return true;
  }

  /** A new member: a fake X account (so a fresh wallet) and the next token number. */
  async function addMember(name: string, options: { connect?: boolean } = {}) {
    const id = randomUUID();
    const xUserId = fakeXUserId(`e2e_${run}_${name}`);
    registerFakeTurnkeyAccounts([xUserId]);
    members.set(id, {
      id,
      xUserId,
      tokenNumber: nextNumber++,
      wallet: await fakeTurnkeyWalletDetails(xUserId),
    });
    if (options.connect ?? true) connected.add(id);
    return id;
  }

  const member = (id: string) => members.get(id)!;
  const walletOf = (id: string) => member(id).wallet.walletAddress as Address;

  /** What the opener runs on here: injected members, the fake Turnkey and storage, the real sender and reads. */
  let openingDeps: OpeningDependencies | undefined;
  const deps = (): OpeningDependencies =>
    (openingDeps ??= {
      loadMember: async (id) => {
        const found = members.get(id);
        return found
          ? { kind: "member", member: found }
          : { kind: "not-found" };
      },
      hasConnection: async (id) => connected.has(id),
      checkWithTurnkey: (m) =>
        checkWalletWithTurnkey(fakeTurnkeyServer().api, m),
      storage,
      image: FAKE_STORAGE_IMAGE,
      accounts: createAccountReader(RPC!),
      sender: { rpc: createSenderRpc(RPC!), benchPayer: payer },
    });

  /** The token of a member, read with the generated client and the token program's decoders. */
  async function chainToken(id: string) {
    const [statePda] = await findTokenStatePda({ owner: walletOf(id) });
    const state = await fetchMaybeTokenState(rpc, statePda);
    if (!state.exists) return null;
    const [numberPda] = await findTokenNumberPda({
      number: member(id).tokenNumber,
    });
    const record = await fetchMaybeTokenNumber(rpc, numberPda);
    const mint = await fetchMaybeMint(rpc, state.data.mint);
    return { statePda, state: state.data, record, mint };
  }

  /** Checks a member's token on-chain independently, then with the verifier. */
  async function expectToken(id: string) {
    const token = await chainToken(id);
    expect(token).not.toBeNull();
    const { state, record, mint } = token!;
    expect(state.owner).toBe(walletOf(id));
    expect(state.number).toBe(member(id).tokenNumber);
    expect(record.exists && record.data.mint).toBe(state.mint);
    expect(mint.exists).toBe(true);
    if (!mint.exists) return;
    expect(mint.data.supply).toBe(TOTAL_SUPPLY);
    expect(mint.data.decimals).toBe(6);
    expect(isNone(mint.data.mintAuthority)).toBe(true);
    expect(isNone(mint.data.freezeAuthority)).toBe(true);
    expect(
      await verifyToken(deps().accounts, {
        wallet: walletOf(id),
        number: member(id).tokenNumber,
      })
    ).toEqual({ ok: true, mint: state.mint });
  }

  /** The token names in the metadata uploaded so far, in upload order. */
  const uploadedNames = () =>
    storage.uploads.map(
      (upload) =>
        (JSON.parse(new TextDecoder().decode(upload.bytes)) as { name: string })
          .name
    );

  function job(lines: string[]) {
    return {
      ...jobOperations(deps()),
      // As the database lists them: connected members, by token number.
      connectedMemberIds: async () =>
        [...connected].sort(
          (a, b) => member(a).tokenNumber - member(b).tokenNumber
        ),
      countMembersWithoutWallet: async () => 0,
      print: (line: string) => lines.push(line),
    };
  }

  beforeAll(async () => {
    // Bench's program and Metaplex: loaded on a fresh surfnet, otherwise there.
    const authority = await generateKeyPairSigner();
    await airdrop(authority.address);
    const loadedBench = await ensureProgram(
      BENCH_PROGRAM_ADDRESS,
      PROGRAM_SO,
      authority
    );
    await ensureProgram(TOKEN_METADATA_PROGRAM_ADDRESS, METAPLEX_SO, authority);

    // The global settings: created with the test's authority, or made the
    // test's to administer (admin at bytes 8..40, after the discriminator).
    const [global] = await findGlobalPda();
    let admin = authority;
    const existing = await rpc
      .getAccountInfo(global, { encoding: "base64" })
      .send();
    if (!existing.value) {
      if (!loadedBench)
        throw new Error(
          "No global settings on this surfnet, and the test didn't load the program"
        );
      await send(
        authority,
        await getInitializeGlobalInstructionAsync({
          authority,
          passkeyOrigin: new TextEncoder().encode(FRESH_ORIGIN),
        })
      );
    } else {
      admin = await generateKeyPairSigner();
      await airdrop(admin.address);
      const data = Buffer.from(existing.value.data[0], "base64");
      data.set(getAddressEncoder().encode(admin.address), 8);
      await surfnetCall(RPC!, "surfnet_setAccount", [
        global,
        {
          lamports: Number(existing.value.lamports),
          data: data.toString("hex"),
          owner: existing.value.owner,
          executable: false,
        },
      ]);
    }

    // bench_payer: a new key with an airdrop, set in Global by the admin.
    const payerKeys = await generateKeyPair();
    payer = {
      address: await getAddressFromPublicKey(payerKeys.publicKey),
      sign: (message) => signBytes(payerKeys.privateKey, message),
    };
    await airdrop(payer.address);
    await send(
      admin,
      getSetBenchPayerInstruction({
        admin,
        global,
        benchPayer: payer.address,
      })
    );
    // The payer the admin named confirms with its own key (step 10): the
    // setup's last transaction on the settings.
    const payerSigner = await createSignerFromKeyPair(payerKeys);
    setPayerSignature = await send(
      payerSigner,
      getAcceptBenchPayerInstruction({ benchPayer: payerSigner, global })
    );
    const settings = await fetchMaybeGlobal(rpc, global);
    if (!settings.exists || settings.data.benchPayer !== payer.address)
      throw new Error("bench_payer wasn't set in the global settings");
  }, TIMEOUT_MS);

  test(
    "the setup's transactions are version 1, and the surfnet finds them by address",
    async () => {
      const [global] = await findGlobalPda();
      expect(await latestSignature(global)).toBe(setPayerSignature);
      expect(await transactionVersion(setPayerSignature)).toBe(1);
    },
    TIMEOUT_MS
  );

  test(
    "a first connection opens both tokens (version 1); a second attempt does nothing; a third member gets only theirs",
    async () => {
      const lena = await addMember("lena");
      const mira = await addMember("mira");
      const before = await balance();

      expect(await openTokensForConnection(lena, mira, deps())).toEqual([
        { status: "opened" },
        { status: "opened" },
      ]);
      for (const id of [lena, mira]) {
        await expectToken(id);
        const { statePda } = (await chainToken(id))!;
        expect(
          await transactionVersion((await latestSignature(statePda))!)
        ).toBe(1);
      }
      // Each token's JSON, uploaded once, before its creation.
      expect(storage.uploads.map((u) => u.bytes)).toEqual([
        buildTokenMetadataJson(
          member(lena).tokenNumber,
          FAKE_STORAGE_IMAGE.uri
        ),
        buildTokenMetadataJson(
          member(mira).tokenNumber,
          FAKE_STORAGE_IMAGE.uri
        ),
      ]);
      const spent = before - (await balance());
      const estimate = await jobOperations(deps()).costPerTokenLamports();
      console.log(
        `[e2e] two tokens cost ${spent} lamports; estimated ${estimate} each`
      );
      expect(spent).toBeGreaterThan(0n);
      expect(spent).toBeLessThanOrEqual(2n * estimate);

      // A second attempt: both tokens exist, nothing is uploaded or paid.
      const uploads = storage.uploads.length;
      const afterFirst = await balance();
      expect(await openTokensForConnection(mira, lena, deps())).toEqual([
        { status: "already-open" },
        { status: "already-open" },
      ]);
      expect(storage.uploads.length).toBe(uploads);
      expect(await balance()).toBe(afterFirst);

      // A new member connecting to lena: only the newcomer's token is opened.
      const jonas = await addMember("jonas");
      expect(await openTokensForConnection(jonas, lena, deps())).toEqual([
        { status: "opened" },
        { status: "already-open" },
      ]);
      await expectToken(jonas);
    },
    TIMEOUT_MS
  );

  test(
    "a wrong wallet in Bench's record is caught by Turnkey before anything is uploaded or sent",
    async () => {
      const kiko = await addMember("kiko");
      // Bench's record pairs kiko with another X account's wallet.
      member(kiko).wallet = await fakeTurnkeyWalletDetails(
        fakeXUserId(`e2e_${run}_someone_else`)
      );
      const uploads = storage.uploads.length;
      const before = await balance();
      expect(await openToken(kiko, deps())).toMatchObject({
        status: "failed",
        kind: "turnkey-mismatch",
      });
      expect(storage.uploads.length).toBe(uploads);
      expect(await balance()).toBe(before);
      expect(await chainToken(kiko)).toBeNull();
      connected.delete(kiko); // not part of the job below
    },
    TIMEOUT_MS
  );

  test(
    "the job over five more members: a dry run sends nothing, then the run opens them in token-number order",
    async () => {
      // Added out of order: the job goes by token number, not by insertion.
      const ids = [];
      for (const name of ["aria", "nova", "orla", "pia", "remy"])
        ids.push(await addMember(name, { connect: false }));
      for (const id of [ids[3], ids[0], ids[4], ids[1], ids[2]])
        connected.add(id);
      const opened = 3; // lena, mira and jonas, from the test before

      const dryLines: string[] = [];
      const uploads = storage.uploads.length;
      const before = await balance();
      const dry = await runOpenTokensJob({ mode: "dry-run" }, job(dryLines));
      expect(dry).toMatchObject({
        ok: true,
        connected: 5 + opened,
        ready: 5,
        alreadyOpen: opened,
        opened: 0,
        failures: [],
        simulation: { ok: true },
      });
      expect(storage.uploads.length).toBe(uploads);
      expect(await balance()).toBe(before);
      for (const id of ids) expect(await chainToken(id)).toBeNull();

      const lines: string[] = [];
      const options: OpenTokensJobOptions = {
        mode: "run",
        maxLamports: 1_000_000_000n,
      };
      const report = await runOpenTokensJob(options, job(lines));
      expect(report).toMatchObject({
        ok: true,
        opened: 5,
        alreadyOpen: opened,
        failures: [],
      });
      for (const id of ids) await expectToken(id);
      // Uploaded (and so created) in token-number order.
      expect(uploadedNames().slice(uploads)).toEqual(
        ids.map((id) => `TT ${member(id).tokenNumber}`)
      );
      // Counts only: no wallet, mint or signature in the job's output.
      for (const line of [...dryLines, ...lines])
        expect(line).not.toMatch(/[1-9A-HJ-NP-Za-km-z]{32,}/);
    },
    TIMEOUT_MS
  );
});
