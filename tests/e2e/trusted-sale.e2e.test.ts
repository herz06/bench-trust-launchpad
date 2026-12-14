/**
 * The trusted sale end to end on a surfnet (build step 4): connections
 * deposit into an owner's open trusted sale and take it back, through
 * Bench's prepare and relay code (app/lib/server/trusted-sale-relay.ts) and
 * straight to the program, with the members signing as their fake-Turnkey
 * wallets. No database: members and connections are injected; their tokens
 * are opened with step 3's opener.
 *
 * Runs against the surfnet in TRUSTED_SALE_E2E_RPC and skips without it. It
 * uses Surfpool's cheatcodes, so a surfnet only, never devnet itself:
 * - a fresh surfnet: set TRUSTED_SALE_E2E_PROGRAM_SO to the built program,
 *   which the test loads (and Metaplex's mainnet program from the fixture,
 *   or TRUSTED_SALE_E2E_METAPLEX_SO);
 * - a surfnet that has them already (after the pull-key and token-creation
 *   e2e tests in the same run, as CI runs them).
 * The global settings are created if missing; if they exist, the test makes
 * its own key their admin (surfnet_setAccount), then sets its own bench_payer
 * and approval key. It never moves the surfnet's clock: the e2e files share
 * one surfnet, and Linux runs them in no fixed order (a clock moved forward
 * here made the pull-key test's approvals expire in CI).
 *
 *   TRUSTED_SALE_E2E_RPC=http://127.0.0.1:8997 \
 *   TRUSTED_SALE_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
 */
import "@/app/lib/server/test-env";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  appendTransactionMessageInstruction,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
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
  type Transaction,
  createSignerFromKeyPair,
} from "@solana/kit";
import { fetchMaybeToken, findAssociatedTokenPda } from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchMaybeGlobal,
  fetchMaybeTicket,
  fetchMaybeTokenState,
  findGlobalPda,
  findSaleVaultPda,
  findTokenStatePda,
  getInitializeGlobalInstructionAsync,
  getPresaleDepositInstructionAsync,
  getPresaleWithdrawInstructionAsync,
  getSetApprovalSignerInstruction,
  getAcceptBenchPayerInstruction,
  getSetBenchPayerInstruction,
  TICKET_SEED,
} from "@/app/generated/bench";
import { BENCH_LOADED_DATA_LIMIT } from "@/app/lib/chain/loaded-data";
import {
  approvalInstruction,
  signApproval,
} from "@/app/lib/server/approval-signer";
import type { MessageSigner } from "@/app/lib/server/bench-payer";
import {
  createSenderRpc,
  sendBenchTransaction,
  type SendOutcome,
} from "@/app/lib/server/bench-sender";
import {
  fakeTurnkeyServer,
  fakeTurnkeyWalletDetails,
  fakeTurnkeyWalletSigner,
  fakeXUserId,
  registerFakeTurnkeyAccounts,
} from "@/app/lib/server/fake-turnkey.dev";
import { createFakePermanentStorage } from "@/app/lib/server/permanent-storage-fake.dev";
import { createRelayRpc } from "@/app/lib/server/relay-rpc";
import {
  createAccountReader,
  TOKEN_METADATA_PROGRAM_ADDRESS,
} from "@/app/lib/server/token-chain";
import { FAKE_STORAGE_IMAGE } from "@/app/lib/server/token-metadata";
import {
  openToken,
  type OpeningDependencies,
  type OpeningMember,
} from "@/app/lib/server/token-opening";
import type { DepositRequester } from "@/app/lib/server/trusted-sale-access";
import {
  prepareTrustedSaleTransaction,
  relayTrustedSaleTransaction,
  TrustedSaleError,
  type TrustedSaleDependencies,
} from "@/app/lib/server/trusted-sale-relay";
import {
  createTrustedSaleChain,
  depositIntoTrustedSale,
  withdrawFromTrustedSale,
  type FetchLike,
} from "@/app/lib/trusted-sale/client";
import { createPullChainReader } from "@/app/lib/pull/chain";
import { closeExpiredTicket } from "@/app/lib/server/trusted-sale-tickets";
import { createMemoryTrustLevels } from "@/app/lib/server/trust-levels";
import { fromHex, NO_LIMIT, sealOf } from "@/app/lib/trusted-sale/seal";
import { checkWalletWithTurnkey } from "@/app/lib/server/turnkey-wallet";
import {
  enlargeProgram,
  surfnetCall,
  writeProgram,
} from "../../scripts/lib/surfnet";

const RPC = process.env.TRUSTED_SALE_E2E_RPC;
const PROGRAM_SO = process.env.TRUSTED_SALE_E2E_PROGRAM_SO;
const METAPLEX_SO =
  process.env.TRUSTED_SALE_E2E_METAPLEX_SO ??
  "anchor/programs/bench/tests/fixtures/mpl_token_metadata.so";
/** The origin the test's global settings name on a fresh surfnet (as the other e2e tests). */
const FRESH_ORIGIN = "http://localhost:3002";
const TIMEOUT_MS = 240_000;
const SOL = 1_000_000_000n;
/** The technical minimum per deposit (0.001 SOL). */
const MIN_DEPOSIT = 1_000_000n;
/** An approval about 10 minutes ahead, as Bench's backend issues it. */
const TEN_MINUTES = 600n;
/** The close test's approval: long enough to deposit and withdraw first, short enough to wait out. */
const SHORT_APPROVAL_SECONDS = 30n;
/** The Clock sysvar: unix_timestamp is the i64 at bytes 32..40. */
const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111" as Address;
/** Budget for the direct deposits and withdrawals (measured ~21k and ~14k CU). */
const DIRECT_COMPUTE_UNIT_LIMIT = 100_000;
const DIRECT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = BENCH_LOADED_DATA_LIMIT;

const suite = RPC ? describe : describe.skip;

suite("the trusted sale end to end (version 1, fake Turnkey)", () => {
  const rpc = createSolanaRpc(RPC ?? "http://127.0.0.1:8997");
  let payer: MessageSigner;
  let approvalKey: MessageSigner;
  let setApprovalSignerSignature: Signature;
  const storage = createFakePermanentStorage();
  const run = randomUUID().slice(0, 8);
  /** Numbers from a random range, so runs on one surfnet don't collide. */
  let nextNumber = randomInt(10_000_000, 90_000_000);

  /** This run's members (memory only), their signers, and who is connected to whom. */
  const members = new Map<string, OpeningMember>();
  const signers = new Map<string, KeyPairSigner>();
  const pairs = new Set<string>();
  const pairKey = (a: string, b: string) => [a, b].sort().join(":");
  /** The members this test plays: two owners, a depositor connected to both, an outsider. */
  const ids = { owner: "", owner2: "", depositor: "", outsider: "" };
  /** Each owner's mint, read back after their token opened. */
  const mints = new Map<string, Address>();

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
    await confirmed(await rpc.requestAirdrop(to, lamports(10n * SOL)).send());
  }

  /** One instruction in a version 1 transaction paid by `signer`, budget measured by simulation. */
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

  const balance = async (address: Address): Promise<bigint> =>
    BigInt(
      (await rpc.getBalance(address, { commitment: "confirmed" }).send()).value
    );

  /** The surfnet's clock (unix seconds): approvals and expiries follow it, not the wall clock. */
  async function chainNow(): Promise<bigint> {
    const { value } = await rpc
      .getAccountInfo(CLOCK_SYSVAR, { encoding: "base64" })
      .send();
    const data = Buffer.from(value!.data[0], "base64");
    return data.readBigInt64LE(32);
  }
  /** What deps.now() answers: refreshed from the chain before each step. */
  let clock = 0n;
  const syncClock = async () => {
    clock = await chainNow();
  };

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
        `${programId} isn't on this surfnet: on a fresh one, set TRUSTED_SALE_E2E_PROGRAM_SO`
      );
    await writeProgram(RPC!, programId, readFileSync(path), authority.address);
    await enlargeProgram(RPC!, programId, authority.address);
    return true;
  }

  /** A new member: a fake X account (so a fresh wallet) and the next token number. */
  async function addMember(name: string) {
    const id = randomUUID();
    const xUserId = fakeXUserId(`ts_${run}_${name}`);
    registerFakeTurnkeyAccounts([xUserId]);
    const member: OpeningMember = {
      id,
      xUserId,
      tokenNumber: nextNumber++,
      wallet: await fakeTurnkeyWalletDetails(xUserId),
    };
    members.set(id, member);
    signers.set(id, await fakeTurnkeyWalletSigner(xUserId));
    return id;
  }
  const member = (id: string) => members.get(id)!;
  const walletOf = (id: string) => member(id).wallet.walletAddress as Address;
  const signerOf = (id: string) => signers.get(id)!;
  /** As Bench's session hands the member to the prepare and relay code. */
  const requester = (id: string): DepositRequester => ({
    id,
    onboardedAt: new Date(),
    walletCiphertext: "sealed",
  });

  let openingDeps: OpeningDependencies | undefined;
  const opening = (): OpeningDependencies =>
    (openingDeps ??= {
      loadMember: async (id) => {
        const found = members.get(id);
        return found
          ? { kind: "member", member: found }
          : { kind: "not-found" };
      },
      hasConnection: async (id) =>
        [...pairs].some((pair) => pair.split(":").includes(id)),
      checkWithTurnkey: (m) =>
        checkWalletWithTurnkey(fakeTurnkeyServer().api, m),
      storage,
      image: FAKE_STORAGE_IMAGE,
      accounts: createAccountReader(RPC!),
      sender: { rpc: createSenderRpc(RPC!), benchPayer: payer },
    });

  /** What the trusted-sale code runs on here: injected members and connections, the real RPC, the orders' levels in memory. */
  let saleDeps: TrustedSaleDependencies | undefined;
  const sale = (): TrustedSaleDependencies =>
    (saleDeps ??= {
      trustLevels: createMemoryTrustLevels(),
      accounts: createAccountReader(RPC!),
      memberBarred: async () => false,
      memberIdForWallet: async (wallet) =>
        [...members.values()].find((m) => m.wallet.walletAddress === wallet)
          ?.id ?? null,
      areConnected: async (a, b) => pairs.has(pairKey(a, b)),
      // Generated members have accepted the terms.
      acceptedTerms: async () => true,
      memberWallet: async (id) =>
        (members.get(id)?.wallet.walletAddress as Address | undefined) ?? null,
      allow: () => true,
      benchPayer: payer,
      approvalKey: async () => approvalKey,
      rpc: {
        ...createRelayRpc(RPC!),
        latestBlockhash: () => createSenderRpc(RPC!).latestBlockhash(),
      },
      now: () => clock,
    });

  const ticketAddress = async (mint: Address, depositor: Address) =>
    (
      await getProgramDerivedAddress({
        programAddress: BENCH_PROGRAM_ADDRESS,
        seeds: [
          TICKET_SEED,
          getAddressEncoder().encode(mint),
          getAddressEncoder().encode(depositor),
        ],
      })
    )[0];

  /** The sale of `ownerId`'s token, and `depositorId`'s ticket in it, as the chain holds them. */
  async function chainSale(ownerId: string, depositorId: string) {
    const mint = mints.get(ownerId)!;
    const [statePda] = await findTokenStatePda({ owner: walletOf(ownerId) });
    const state = await fetchMaybeTokenState(rpc, statePda);
    const [vault] = await findSaleVaultPda({ mint });
    const ticket = await fetchMaybeTicket(
      rpc,
      await ticketAddress(mint, walletOf(depositorId))
    );
    if (!state.exists) throw new Error("no token state");
    return {
      presaleTotal: state.data.presaleTotal,
      depositors: state.data.depositors,
      vault: await balance(vault),
      ticket: ticket.exists ? ticket.data : null,
    };
  }

  /** The member signs the prepared transaction with their wallet, as their browser does through Turnkey. */
  async function signAsMember(id: string, wire: string): Promise<string> {
    const transaction = getTransactionDecoder().decode(
      getBase64Encoder().encode(wire)
    );
    const signer = signerOf(id);
    const signature = await signBytes(
      signer.keyPair.privateKey,
      new Uint8Array(transaction.messageBytes)
    );
    const signed: Transaction = {
      ...transaction,
      signatures: { ...transaction.signatures, [signer.address]: signature },
    };
    return getBase64Decoder().decode(getTransactionEncoder().encode(signed));
  }

  /**
   * What a deposit or withdrawal from the browser runs through: the page's
   * own client (app/lib/trusted-sale/client.ts), which holds what Bench
   * prepared to what was asked before the member signs, and Bench's prepare
   * and relay behind the two routes it asks.
   */
  async function throughBench(
    id: string,
    request:
      | { action: "deposit"; mint: string; lamports: bigint }
      | { action: "withdraw"; mint: string }
  ) {
    await syncClock();
    let relayed:
      Awaited<ReturnType<typeof relayTrustedSaleTransaction>> | undefined;
    // The two routes, as their handlers answer: Bench's refusal by its code.
    const fetch: FetchLike = async (path, init) => {
      const body = JSON.parse(String(init.body));
      try {
        if (path === "/api/trusted-sale/prepare")
          return Response.json(
            await prepareTrustedSaleTransaction(
              requester(id),
              body.action === "deposit"
                ? {
                    action: "deposit",
                    mint: body.mint,
                    lamports: BigInt(body.lamports),
                    // The order's level and secret, as the handler reads them.
                    level:
                      body.level === "none" ? NO_LIMIT : BigInt(body.level),
                    secret: fromHex(body.secret, 32),
                    typed: body.typed ?? null,
                  }
                : { action: "withdraw", mint: body.mint },
              sale()
            )
          );
        expect(path).toBe("/api/trusted-sale/relay");
        relayed = await relayTrustedSaleTransaction(
          requester(id),
          body.transaction,
          sale()
        );
        return Response.json({ signature: relayed.signature });
      } catch (error) {
        if (!(error instanceof TrustedSaleError)) throw error;
        return Response.json(
          { error: { code: error.code, message: error.message } },
          { status: error.status }
        );
      }
    };
    const deps = {
      fetch,
      signTransaction: (wire: string) => signAsMember(id, wire),
      wallet: walletOf(id),
      // Bench's payer as the local chain's settings name it, read the way
      // the member's browser reads it (the second review's H-38).
      chain: createTrustedSaleChain(
        createPullChainReader(RPC ?? "http://127.0.0.1:8997")
      ),
    };
    if (request.action === "deposit")
      // An order without a limit; its secret signed by the member's wallet.
      await depositIntoTrustedSale(request.mint, request.lamports, {
        ...deps,
        level: NO_LIMIT,
        typed: null,
      });
    else await withdrawFromTrustedSale(request.mint, deps);
    return relayed!;
  }

  /** A deposit sent straight to the program: Bench's approval, then presale_deposit, paid by Bench's payer. */
  async function depositDirectly(
    ownerId: string,
    depositorId: string,
    amount: bigint,
    expiresAt: bigint
  ): Promise<SendOutcome> {
    const mint = mints.get(ownerId)!;
    const depositor = signerOf(depositorId);
    // A seal of an order without a limit: straight to the program, nothing
    // is stored for it.
    const seal = await sealOf(
      mint,
      depositor.address,
      NO_LIMIT,
      new Uint8Array(32).fill(7)
    );
    const approval = await signApproval(
      { wallet: depositor.address, mint, expiresAt, seal },
      approvalKey
    );
    const [tokenState] = await findTokenStatePda({ owner: walletOf(ownerId) });
    const [saleVault] = await findSaleVaultPda({ mint });
    const deposit = await getPresaleDepositInstructionAsync({
      depositor,
      benchPayer: createNoopSigner(payer.address),
      tokenState,
      saleVault,
      ticket: await ticketAddress(mint, depositor.address),
      amount,
    });
    return sendBenchTransaction(
      {
        instructions: [approvalInstruction(approval), deposit],
        signers: [depositor],
        computeUnitLimit: DIRECT_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit: DIRECT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        landed: async () => false,
      },
      { rpc: createSenderRpc(RPC!), benchPayer: payer }
    );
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

    // bench_payer and the approval key: new keys, set in Global by the admin.
    const payerKeys = await generateKeyPair();
    payer = {
      address: await getAddressFromPublicKey(payerKeys.publicKey),
      sign: (message) => signBytes(payerKeys.privateKey, message),
    };
    await airdrop(payer.address);
    await send(
      admin,
      getSetBenchPayerInstruction({ admin, global, benchPayer: payer.address })
    );
    // The payer the admin named confirms with its own key (step 10).
    const payerSigner = await createSignerFromKeyPair(payerKeys);
    await send(
      payerSigner,
      getAcceptBenchPayerInstruction({ benchPayer: payerSigner, global })
    );
    const approvalKeys = await generateKeyPair();
    approvalKey = {
      address: await getAddressFromPublicKey(approvalKeys.publicKey),
      sign: (message) => signBytes(approvalKeys.privateKey, message),
    };
    setApprovalSignerSignature = await send(
      admin,
      getSetApprovalSignerInstruction({
        admin,
        global,
        approvalSigner: approvalKey.address,
      })
    );
    const settings = await fetchMaybeGlobal(rpc, global);
    if (
      !settings.exists ||
      settings.data.benchPayer !== payer.address ||
      settings.data.approvalSigner !== approvalKey.address
    )
      throw new Error("bench_payer or the approval key wasn't set");

    // The members: two owners, a depositor connected to both, an outsider
    // connected to nobody here. The depositor holds SOL to deposit.
    ids.owner = await addMember("owner");
    ids.owner2 = await addMember("owner2");
    ids.depositor = await addMember("depositor");
    ids.outsider = await addMember("outsider");
    pairs.add(pairKey(ids.owner, ids.depositor));
    pairs.add(pairKey(ids.owner2, ids.depositor));
    await airdrop(walletOf(ids.depositor));
    await airdrop(walletOf(ids.outsider));

    // The owners' tokens, opened by step 3's opener (their trusted sales open with them).
    for (const owner of [ids.owner, ids.owner2]) {
      const outcome = await openToken(owner, opening());
      if (outcome.status !== "opened")
        throw new Error(`the owner's token didn't open: ${outcome.status}`);
      const [statePda] = await findTokenStatePda({ owner: walletOf(owner) });
      const state = await fetchMaybeTokenState(rpc, statePda);
      if (!state.exists) throw new Error("no token state after opening");
      mints.set(owner, state.data.mint);
    }
  }, TIMEOUT_MS);

  test(
    "setup: bench_payer and the approval key are set (version 1), and both trusted sales are open and empty",
    async () => {
      expect(await transactionVersion(setApprovalSignerSignature)).toBe(1);
      for (const owner of [ids.owner, ids.owner2]) {
        const now = await chainSale(owner, ids.depositor);
        expect(now.presaleTotal).toBe(0n);
        expect(now.depositors).toBe(0);
        expect(now.ticket).toBeNull();
      }
    },
    TIMEOUT_MS
  );

  test(
    "an approval works once: the same approval sent again is refused on-chain",
    async () => {
      const expiresAt = (await chainNow()) + TEN_MINUTES;
      const first = await depositDirectly(
        ids.owner2,
        ids.depositor,
        2n * MIN_DEPOSIT,
        expiresAt
      );
      expect(first.status).toBe("confirmed");
      const again = await depositDirectly(
        ids.owner2,
        ids.depositor,
        2n * MIN_DEPOSIT,
        expiresAt
      );
      expect(again.status).toBe("failed");
      if (again.status !== "failed") return;
      expect(again.kind).toBe("simulation-failed");
      expect((again.logs ?? []).join("\n")).toContain("ApprovalAlreadyUsed");
      // Only the first deposit counts.
      const now = await chainSale(ids.owner2, ids.depositor);
      expect(now.presaleTotal).toBe(2n * MIN_DEPOSIT);
      expect(now.depositors).toBe(1);
      expect(now.ticket?.amount).toBe(2n * MIN_DEPOSIT);
      expect(now.ticket?.lastApprovalExpiresAt).toBe(expiresAt);
    },
    TIMEOUT_MS
  );

  test(
    "a depositor takes their deposit back alone, paying their own fee: Bench can't block it",
    async () => {
      const mint = mints.get(ids.owner2)!;
      const depositor = signerOf(ids.depositor);
      const [tokenState] = await findTokenStatePda({
        owner: walletOf(ids.owner2),
      });
      const [saleVault] = await findSaleVaultPda({ mint });
      const withdraw = await getPresaleWithdrawInstructionAsync({
        depositor,
        benchPayer: payer.address,
        tokenState,
        saleVault,
        ticket: await ticketAddress(mint, depositor.address),
      });
      const payerBefore = await balance(payer.address);
      const before = await chainSale(ids.owner2, ids.depositor);
      const signature = await send(depositor, withdraw);
      expect(await transactionVersion(signature)).toBe(1);
      // Bench's payer neither signed nor paid; the vault paid back the deposit only.
      expect(await balance(payer.address)).toBe(payerBefore);
      const after = await chainSale(ids.owner2, ids.depositor);
      expect(after.presaleTotal).toBe(0n);
      expect(after.depositors).toBe(0);
      expect(after.vault).toBe(before.vault - 2n * MIN_DEPOSIT);
      // The ticket stays, empty, while its last approval lives.
      expect(after.ticket?.amount).toBe(0n);
    },
    TIMEOUT_MS
  );

  test(
    "deposit, deposit again, take it back, deposit again at once: through Bench's prepare and relay",
    async () => {
      const mint = mints.get(ids.owner)!;
      const depositor = walletOf(ids.depositor);
      const start = await chainSale(ids.owner, ids.depositor);
      // The depositor's own token account of the token: the first deposit
      // opens it, paid by their wallet (the second review's H-11).
      const [tokenAccount] = await findAssociatedTokenPda({
        owner: depositor,
        mint,
        tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address,
      });
      expect((await fetchMaybeToken(rpc, tokenAccount)).exists).toBe(false);
      const tokenAccountRent = await rpc
        .getMinimumBalanceForRentExemption(165n)
        .send();
      const depositorBefore = await balance(depositor);
      const payerBeforeDeposit = await balance(payer.address);

      const first = await throughBench(ids.depositor, {
        action: "deposit",
        mint,
        lamports: 10n * MIN_DEPOSIT,
      });
      expect(first.action).toBe("deposit");
      expect(await transactionVersion(first.signature)).toBe(1);
      const opened = await fetchMaybeToken(rpc, tokenAccount);
      expect(opened.exists && opened.data.owner).toBe(depositor);
      expect(opened.exists && opened.data.amount).toBe(0n);
      // The wallet paid the deposit and the account's rent; Bench's payer
      // the fee and the ticket's rent, and nothing of the account.
      expect(depositorBefore - (await balance(depositor))).toBe(
        10n * MIN_DEPOSIT + tokenAccountRent
      );
      expect(payerBeforeDeposit - (await balance(payer.address))).toBeLessThan(
        tokenAccountRent
      );
      let now = await chainSale(ids.owner, ids.depositor);
      expect(now.presaleTotal).toBe(10n * MIN_DEPOSIT);
      expect(now.depositors).toBe(1);
      expect(now.ticket?.amount).toBe(10n * MIN_DEPOSIT);
      expect(now.vault).toBe(start.vault + 10n * MIN_DEPOSIT);

      // Again: the account is there, so the creation costs nothing now.
      const depositorAgain = await balance(depositor);
      await throughBench(ids.depositor, {
        action: "deposit",
        mint,
        lamports: 2n * MIN_DEPOSIT,
      });
      expect(depositorAgain - (await balance(depositor))).toBe(
        2n * MIN_DEPOSIT
      );
      now = await chainSale(ids.owner, ids.depositor);
      expect(now.presaleTotal).toBe(12n * MIN_DEPOSIT);
      expect(now.depositors).toBe(1);
      expect(now.ticket?.amount).toBe(12n * MIN_DEPOSIT);

      // Taking it back: everything, and Bench pays the fee.
      const walletBefore = await balance(depositor);
      const withdrawn = await throughBench(ids.depositor, {
        action: "withdraw",
        mint,
      });
      expect(withdrawn.action).toBe("withdraw");
      expect(await balance(depositor)).toBe(walletBefore + 12n * MIN_DEPOSIT);
      now = await chainSale(ids.owner, ids.depositor);
      expect(now.presaleTotal).toBe(0n);
      expect(now.depositors).toBe(0);
      expect(now.vault).toBe(start.vault);
      const lastExpiry = now.ticket?.lastApprovalExpiresAt ?? 0n;

      // And in again right away: a fresh approval, later than the last.
      await throughBench(ids.depositor, {
        action: "deposit",
        mint,
        lamports: 3n * MIN_DEPOSIT,
      });
      now = await chainSale(ids.owner, ids.depositor);
      expect(now.presaleTotal).toBe(3n * MIN_DEPOSIT);
      expect(now.depositors).toBe(1);
      expect(now.ticket?.amount).toBe(3n * MIN_DEPOSIT);
      expect(now.ticket!.lastApprovalExpiresAt > lastExpiry).toBe(true);
    },
    TIMEOUT_MS
  );

  test(
    "Bench refuses the owner, a member who isn't connected, and less than the minimum",
    async () => {
      const mint = mints.get(ids.owner)!;
      await syncClock();
      const deposit = (id: string, amount: bigint) =>
        prepareTrustedSaleTransaction(
          requester(id),
          {
            action: "deposit",
            mint,
            lamports: amount,
            level: NO_LIMIT,
            secret: new Uint8Array(32).fill(1),
            typed: null,
          },
          sale()
        );
      await expect(deposit(ids.owner, MIN_DEPOSIT)).rejects.toMatchObject({
        code: "own_token",
      });
      await expect(deposit(ids.outsider, MIN_DEPOSIT)).rejects.toMatchObject({
        code: "not_connected",
      });
      await expect(
        deposit(ids.depositor, MIN_DEPOSIT - 1n)
      ).rejects.toMatchObject({ code: "below_minimum" });
      // Nothing changed.
      const now = await chainSale(ids.owner, ids.depositor);
      expect(now.presaleTotal).toBe(3n * MIN_DEPOSIT);
    },
    TIMEOUT_MS
  );

  test(
    "an empty ticket closes once its last approval expired, refunding Bench's payer",
    async () => {
      // A ticket of its own, from an approval that lives only seconds (the
      // program takes any expiry up to 15 minutes ahead), so the test waits
      // in real time instead of moving the shared surfnet's clock.
      const mint = mints.get(ids.owner2)!;
      const depositor = signerOf(ids.outsider);
      const ticket = { mint, depositor: depositor.address };
      // "Due" follows the surfnet's clock; resent every 0.5 s, not every 2.
      const closeDeps = {
        accounts: createAccountReader(RPC!),
        sender: { rpc: createSenderRpc(RPC!), benchPayer: payer },
        now: () => clock,
        send: { resendIntervalMs: 500 },
      };
      const expiresAt = (await chainNow()) + SHORT_APPROVAL_SECONDS;
      const deposited = await depositDirectly(
        ids.owner2,
        ids.outsider,
        MIN_DEPOSIT,
        expiresAt
      );
      expect(deposited.status).toBe("confirmed");
      // Taken back while that approval lives: the ticket stays, empty.
      const [tokenState] = await findTokenStatePda({
        owner: walletOf(ids.owner2),
      });
      const [saleVault] = await findSaleVaultPda({ mint });
      await send(
        depositor,
        await getPresaleWithdrawInstructionAsync({
          depositor,
          benchPayer: payer.address,
          tokenState,
          saleVault,
          ticket: await ticketAddress(mint, depositor.address),
        })
      );
      const before = await chainSale(ids.owner2, ids.outsider);
      expect(before.ticket?.amount).toBe(0n);
      expect(before.ticket?.lastApprovalExpiresAt).toBe(expiresAt);

      await syncClock();
      expect(clock <= expiresAt).toBe(true);
      expect(await closeExpiredTicket(ticket, closeDeps)).toBe("not-due");

      // Past the approval's expiry on the surfnet's clock, in real time.
      const deadline = Date.now() + 2 * Number(SHORT_APPROVAL_SECONDS) * 1000;
      while ((await chainNow()) <= expiresAt) {
        if (Date.now() > deadline)
          throw new Error(
            "The surfnet's clock didn't pass the approval's expiry"
          );
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      await syncClock();

      const payerBefore = await balance(payer.address);
      expect(await closeExpiredTicket(ticket, closeDeps)).toBe("closed");
      const after = await chainSale(ids.owner2, ids.outsider);
      expect(after.ticket).toBeNull();
      // The rent came back (less the close transaction's fee).
      expect((await balance(payer.address)) > payerBefore).toBe(true);
      expect(await closeExpiredTicket(ticket, closeDeps)).toBe("no-ticket");
    },
    TIMEOUT_MS
  );
});
