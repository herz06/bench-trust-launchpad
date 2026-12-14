/**
 * What the DLMM Pro end-to-end tests share (tests/dlmm-e2e/): a local
 * surfnet prepared for DLMM Pro launches, and Bench's own code wired to it
 * the way the app wires it, with members injected instead of a database.
 * Each test file makes one world (`createDlmmWorld`) and its own members and
 * tokens; the files share the surfnet, one after the other.
 *
 * The surfnet is DLMM_E2E_RPC: a surfnet only (Surfpool's cheatcodes), never
 * devnet. On a fresh one the world loads Bench's program
 * (DLMM_E2E_PROGRAM_SO), Metaplex's and Meteora DLMM Pro, and creates
 * Bench's config on DLMM Pro the way Meteora created it, at the address it
 * has on mainnet (scripts/lib/surfnet.ts): a token's pool is the pool of
 * the token and wrapped SOL through that config. Start it with mainnet's
 * limit on nested calls:
 *
 *   surfpool start --offline --ci --daemon --no-deploy --airdrop-amount 0 \
 *     --port 8897 --ws-port 8898 --disable-feature 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj
 *   DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *     npm run test:e2e:dlmm
 *
 * The global settings are created if missing; if they exist, the world makes
 * its own key their admin (surfnet_setAccount), then sets its own
 * bench_payer and approval key. The settings end with launches open, a
 * starting market cap of 100 SOL, the DLMM Pro template at tick spacing 32
 * with an order of 0.001 SOL, Bench's config named in the DLMM Pro
 * settings, and new launches going to DLMM Pro. A file
 * that shows what a close meets before launches are open asks `prepare`
 * to leave them closed where it finds them so, and opens them itself
 * (`openLaunches`): opening can't be undone, so only the world that is a
 * chain's first finds them closed.
 */
import "@/app/lib/server/test-env";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  findAssociatedTokenPda,
  getCloseAccountInstruction,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getSyncNativeInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  createSignerFromKeyPair,
  createSolanaRpc,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  getU32Encoder,
  getU64Decoder,
  getU64Encoder,
  lamports,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type AccountSignerMeta,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  type Signature,
  type Transaction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchGlobal,
  fetchMaybeDlmmSettings,
  fetchMaybeTokenState,
  findDlmmSettingsPda,
  findGlobalPda,
  findTokenStatePda,
  getAcceptBenchPayerInstruction,
  getInitializeGlobalInstructionAsync,
  getFreezeTemplateInstructionAsync,
  getOpenLaunchesInstructionAsync,
  getSetApprovalSignerInstruction,
  getSetBenchPayerInstruction,
  getSetDlmmConfigInstructionAsync,
  getSetDlmmTemplateInstructionAsync,
  getSetTreasuryInstructionAsync,
} from "@/app/generated/bench";
import { SEVERAL_PROGRAMS_LOADED_DATA_LIMIT } from "@/app/lib/chain/loaded-data";
import {
  toWatchTransaction,
  type RpcTransaction,
  type WatchTransaction,
} from "@/app/lib/chain/transactions";
import { dlmmTemplateArguments } from "@/app/lib/dlmm/bench-settings";
import { benchPoolOf } from "@/app/lib/dlmm/pool";
import { getDlmmSwapInstruction } from "@/app/lib/dlmm/swap";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "@/app/lib/launch-addresses";
import {
  approvalExpiry,
  KEY_APPROVAL_LIFETIME,
  KeyApprovalStep,
  pullKeyChallenge,
} from "@/app/lib/pull-keys/encoding";
import {
  approvalInstruction,
  signKeyApproval,
} from "@/app/lib/server/approval-signer";
import { createSoftwarePasskey } from "@/app/lib/pull-keys/software-passkey.dev";
import { buildRegisterPullKeyTransaction } from "@/app/lib/pull-keys/transactions";
import type { MessageSigner } from "@/app/lib/server/bench-payer";
import { createSenderRpc } from "@/app/lib/server/bench-sender";
import {
  prepareCloseSale,
  relayCloseSale,
  type CloseSaleDependencies,
} from "@/app/lib/server/close-sale-relay";
import { createCloseSaleRpc } from "@/app/lib/server/close-sale-runtime";
import {
  fakeTurnkeyServer,
  fakeTurnkeyWalletDetails,
  fakeTurnkeyWalletSigner,
  fakeXUserId,
  registerFakeTurnkeyAccounts,
} from "@/app/lib/server/fake-turnkey.dev";
import { readDlmmPoolRecord } from "@/app/lib/server/launch-chain";
import {
  launchToken,
  payOutToken,
  type LauncherDependencies,
  type TokenRef,
} from "@/app/lib/server/launcher";
import { createLauncherDependencies } from "@/app/lib/server/launcher-runtime";
import { createFakePermanentStorage } from "@/app/lib/server/permanent-storage-fake.dev";
import { relayPullKeyTransaction } from "@/app/lib/server/pull-key-relay";
import { createRpcPullSubmitter } from "@/app/lib/server/pull-submitter";
import { createRelayRpc } from "@/app/lib/server/relay-rpc";
import { saleRoundThrough } from "@/app/lib/chain/sale-round";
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
  type TrustedSaleDependencies,
} from "@/app/lib/server/trusted-sale-relay";
import { checkWalletWithTurnkey } from "@/app/lib/server/turnkey-wallet";
import { createMemoryTrustLevels } from "@/app/lib/server/trust-levels";
import {
  NO_LIMIT,
  secretFromSigned,
  secretTransaction,
} from "@/app/lib/trusted-sale/seal";
import {
  DLMM_PRO_PROGRAM,
  enlargeProgram,
  writeAccount,
  writeDlmmFixtures,
  writeProgram,
} from "../../scripts/lib/surfnet";

export const RPC = process.env.DLMM_E2E_RPC;
const PROGRAM_SO = process.env.DLMM_E2E_PROGRAM_SO;
const METAPLEX_SO =
  process.env.DLMM_E2E_METAPLEX_SO ??
  "anchor/programs/bench/tests/fixtures/mpl_token_metadata.so";

export const SOL = 1_000_000_000n;
/** Long enough for a launch in two transactions and its payouts on a busy runner. */
export const TIMEOUT_MS = 300_000;
/** The origin the global settings name on a fresh surfnet (as the other e2e tests). */
export const FRESH_ORIGIN = "http://localhost:3002";
/** The starting market cap and the DLMM Pro template the settings end with: decided 2026-11-20. */
export const STARTING_MARKET_CAP = 100n * SOL;
export const TICK_SPACING = 32;
export const DLMM_TEMPLATE = dlmmTemplateArguments({
  startingMarketCap: STARTING_MARKET_CAP,
  tickSpacing: TICK_SPACING,
});
/** The Clock sysvar: unix_timestamp is the i64 at bytes 32..40. */
const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111" as Address;
const UNSET = "11111111111111111111111111111111" as Address;

/** A world: one test file's view of the surfnet and of Bench's code. */
export type DlmmWorld = Awaited<ReturnType<typeof createDlmmWorld>>;

/**
 * One test file's world on the surfnet `RPC`: call `prepare()` in its
 * `beforeAll`. `name` keeps its members' fake X accounts apart from other
 * files' and runs'.
 */
export async function createDlmmWorld(name: string) {
  if (!RPC) throw new Error("DLMM_E2E_RPC isn't set");
  const rpcUrl = RPC;
  const rpc = createSolanaRpc(rpcUrl);
  const atConfirmed = { commitment: "confirmed" } as const;
  const run = `${name}_${randomUUID().slice(0, 8)}`;
  /** Token numbers from a random range, so runs on one surfnet don't collide. */
  let nextNumber = randomInt(10_000_000, 90_000_000);
  const storage = createFakePermanentStorage();

  /** Signatures of what this world saw confirmed, to check they were all version 1. */
  const sent: Signature[] = [];
  /** Signatures of everything Bench's sender and relays sent through `recording`. */
  const seen = new Set<Signature>();
  let sends = 0;

  const members = new Map<string, OpeningMember>();
  const signers = new Map<string, KeyPairSigner>();
  const pairs = new Set<string>();
  const pairKey = (a: string, b: string) => [a, b].sort().join(":");
  const mints = new Map<string, Address>();
  /** Every owner whose sale this world set up (`ownerWithSale`). */
  const owners: string[] = [];

  let payer!: MessageSigner;
  let approvalKey!: MessageSigner;
  let admin!: KeyPairSigner;
  /** The surfnet's clock as last read (unix seconds): approvals and closes follow it. */
  let clock = 0n;
  /** Whether launches were open already when this world prepared: an earlier world on this surfnet opened them. */
  let launchesWereOpen = false;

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

  async function airdrop(to: Address, sol: bigint = 10n) {
    await confirmed(await rpc.requestAirdrop(to, lamports(sol * SOL)).send());
  }

  /** Instructions in a version 1 transaction paid by `signer`, budget measured by simulation. */
  async function send(
    signer: KeyPairSigner,
    instructions: Instruction | readonly Instruction[]
  ): Promise<Signature> {
    const { value: lifetime } = await rpc
      .getLatestBlockhash(atConfirmed)
      .send();
    const message = await estimateAndSetResourceLimitsFactory(
      estimateResourceLimitsFactory({ rpc })
    )(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) =>
          appendTransactionMessageInstructions(
            Array.isArray(instructions)
              ? (instructions as Instruction[])
              : [instructions as Instruction],
            m
          ),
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
    sent.push(signature);
    return signature;
  }

  /** `instructions` in a version 1 transaction of `signer`'s with fixed limits, signed: nothing measures it by simulation first. */
  async function signedWithFixedLimits(
    signer: KeyPairSigner,
    instructions: readonly Instruction[]
  ) {
    const { value: lifetime } = await rpc
      .getLatestBlockhash(atConfirmed)
      .send();
    return await signTransactionMessageWithSigners(
      setTransactionMessageConfig(
        {
          computeUnitLimit: 400_000,
          loadedAccountsDataSizeLimit: SEVERAL_PROGRAMS_LOADED_DATA_LIMIT,
        },
        pipe(
          createTransactionMessage({ version: 1 }),
          (m) => setTransactionMessageFeePayerSigner(signer, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
          (m) => appendTransactionMessageInstructions([...instructions], m)
        )
      )
    );
  }

  /**
   * `instructions` in a version 1 transaction of `signer`'s with fixed
   * limits, simulated and never sent: how the node says it would end
   * (`err` is null where it would go through), with its log.
   */
  async function simulate(
    signer: KeyPairSigner,
    instructions: readonly Instruction[]
  ): Promise<{ err: unknown; logs: readonly string[] | null }> {
    const transaction = await signedWithFixedLimits(signer, instructions);
    const { value } = await rpc
      .simulateTransaction(getBase64EncodedWireTransaction(transaction), {
        encoding: "base64",
        commitment: "confirmed",
        sigVerify: false,
      })
      .send();
    return { err: value.err as unknown, logs: value.logs };
  }

  /**
   * `instructions` in a version 1 transaction of `signer`'s with fixed
   * limits, sent without the node's own simulation, so that one the chain
   * refuses lands too: its signature, and how it ended (`err` is null where
   * it went through).
   */
  async function sendUnchecked(
    signer: KeyPairSigner,
    instructions: readonly Instruction[]
  ): Promise<{ signature: Signature; err: unknown }> {
    const transaction = await signedWithFixedLimits(signer, instructions);
    const signature = getSignatureFromTransaction(transaction);
    await rpc
      .sendTransaction(getBase64EncodedWireTransaction(transaction), {
        encoding: "base64",
        skipPreflight: true,
      })
      .send();
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const {
        value: [status],
      } = await rpc.getSignatureStatuses([signature]).send();
      if (
        status?.confirmationStatus === "confirmed" ||
        status?.confirmationStatus === "finalized"
      )
        return { signature, err: status.err };
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${signature} wasn't confirmed`);
  }

  const balance = async (address: Address): Promise<bigint> =>
    BigInt((await rpc.getBalance(address, atConfirmed).send()).value);

  /**
   * A landed transaction as the surfnet keeps it at "confirmed", version 1
   * included, failed or not; null if the surfnet has none by that signature.
   */
  async function transaction(signature: Signature) {
    const found = await rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 1,
      } as never)
      .send();
    return found?.meta ? found : null;
  }

  /**
   * A landed transaction as Bench's readers take one
   * (app/lib/chain/transactions.ts): every instruction that ran in it, the
   * ones other programs called included, with its log.
   */
  async function watch(signature: Signature): Promise<WatchTransaction> {
    const found = await transaction(signature);
    if (!found) throw new Error("the transaction isn't served");
    return toWatchTransaction(signature, found as unknown as RpcTransaction);
  }

  /** The wallet at `address` holding exactly `lamportsHeld`, written with the surfnet's cheat code: any amount, to the lamport. */
  async function holding(address: Address, lamportsHeld: bigint) {
    await writeAccount(rpcUrl, address, {
      owner: UNSET,
      data: new Uint8Array(0),
      lamports: lamportsHeld,
    });
  }

  /** An account's owner, lamports and data; null if nothing lives there. */
  async function account(address: Address) {
    const { value } = await rpc
      .getAccountInfo(address, { ...atConfirmed, encoding: "base64" })
      .send();
    if (!value) return null;
    return {
      owner: value.owner,
      lamports: BigInt(value.lamports),
      data: new Uint8Array(getBase64Encoder().encode(value.data[0])),
    };
  }

  /** A token account's mint, owner and amount (the same layout in SPL Token and Token-2022). */
  async function tokenAccount(address: Address) {
    const found = await account(address);
    if (!found || found.data.length < 72) return null;
    return {
      mint: getAddressDecoder().decode(found.data.subarray(0, 32)),
      owner: getAddressDecoder().decode(found.data.subarray(32, 64)),
      amount: getU64Decoder().decode(found.data, 64),
    };
  }

  const associatedAccount = async (owner: Address, mint: Address) =>
    (
      await findAssociatedTokenPda({
        owner,
        mint,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
    )[0];

  /** The surfnet's clock (unix seconds): approvals follow it, not the wall clock. */
  async function chainNow(): Promise<bigint> {
    const found = await account(CLOCK_SYSVAR);
    return Buffer.from(found!.data).readBigInt64LE(32);
  }

  async function ensureProgram(
    programId: Address,
    path: string | undefined,
    authority: KeyPairSigner
  ): Promise<boolean> {
    if (await account(programId)) return false;
    if (!path)
      throw new Error(
        `${programId} isn't on this surfnet: on a fresh one, set DLMM_E2E_PROGRAM_SO`
      );
    await writeProgram(
      rpcUrl,
      programId,
      readFileSync(path),
      authority.address
    );
    await enlargeProgram(rpcUrl, programId, authority.address);
    return true;
  }

  /** A new member: a fake X account (so a fresh wallet) and the next token number. */
  async function addMember(label: string) {
    const id = randomUUID();
    const xUserId = fakeXUserId(`dl_${run}_${label}`);
    registerFakeTurnkeyAccounts([xUserId]);
    members.set(id, {
      id,
      xUserId,
      tokenNumber: nextNumber++,
      wallet: await fakeTurnkeyWalletDetails(xUserId),
    });
    signers.set(id, await fakeTurnkeyWalletSigner(xUserId));
    return id;
  }
  const walletOf = (id: string) =>
    members.get(id)!.wallet.walletAddress as Address;
  const signerOf = (id: string) => signers.get(id)!;
  const connect = (a: string, b: string) => pairs.add(pairKey(a, b));
  /** As Bench's session hands the member to the prepare and relay code. */
  const requester = (id: string): DepositRequester => ({
    id,
    onboardedAt: new Date(),
    walletCiphertext: "sealed",
  });

  /** Notes the signature of everything sent through `rpc`. */
  const recording = <
    T extends {
      send(transaction: Base64EncodedWireTransaction): Promise<void>;
    },
  >(
    inner: T
  ): T => ({
    ...inner,
    send: async (transaction) => {
      sends += 1;
      seen.add(
        getSignatureFromTransaction(
          getTransactionDecoder().decode(getBase64Encoder().encode(transaction))
        )
      );
      await inner.send(transaction);
    },
  });
  const sender = () => ({
    rpc: recording(createSenderRpc(rpcUrl)),
    benchPayer: payer,
  });
  const tokenRef = (ownerId: string): TokenRef => ({
    owner: walletOf(ownerId),
    mint: mints.get(ownerId)!,
  });

  /**
   * The orders' trust levels Bench keeps (trust-levels.ts), in memory: the
   * deposits store them, the launch reveals them, the last payout deletes
   * them.
   */
  const levels = createMemoryTrustLevels();

  /** The launcher as the app wires it (launcher-runtime.ts), on this surfnet, its clock the surfnet's. */
  const launcher = async (): Promise<LauncherDependencies> => ({
    ...(await createLauncherDependencies({
      benchPayer: payer,
      rpcUrl,
      trustLevels: levels,
    })),
    sender: sender(),
    now: () => clock,
  });

  /** What the close flow runs on here: the real chain, RPC and sender, injected members. */
  const closeDeps = (
    overrides: Partial<CloseSaleDependencies> = {}
  ): CloseSaleDependencies => {
    const closeRpc = recording(createCloseSaleRpc(rpcUrl));
    return {
      accounts: createAccountReader(rpcUrl),
      memberWallet: async (id) => walletOf(id),
      allow: () => true,
      benchPayer: payer,
      rpc: closeRpc,
      sender: createRpcPullSubmitter({ rpc: closeRpc }),
      // As where the launch is left to the launcher or the settle job.
      launch: async () => "pending",
      now: () => clock,
      ...overrides,
    };
  };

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
      accounts: createAccountReader(rpcUrl),
      sender: sender(),
    });

  let saleDeps: TrustedSaleDependencies | undefined;
  const sale = (): TrustedSaleDependencies =>
    (saleDeps ??= {
      trustLevels: levels,
      accounts: createAccountReader(rpcUrl),
      memberBarred: async () => false,
      memberIdForWallet: async (wallet) =>
        [...members.values()].find((m) => m.wallet.walletAddress === wallet)
          ?.id ?? null,
      areConnected: async (a, b) => pairs.has(pairKey(a, b)),
      acceptedTerms: async () => true,
      memberWallet: async (id) =>
        (members.get(id)?.wallet.walletAddress as Address | undefined) ?? null,
      allow: () => true,
      benchPayer: payer,
      approvalKey: async () => approvalKey,
      rpc: {
        ...createRelayRpc(rpcUrl),
        latestBlockhash: () => createSenderRpc(rpcUrl).latestBlockhash(),
      },
      now: () => clock,
    });

  /** The member signs a prepared transaction with their wallet, as their browser does through Turnkey. */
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
   * The secret the member's wallet seals its levels with in `mint`'s sale,
   * as their browser derives it (app/lib/trusted-sale/seal.ts): for the
   * sale's round, read from the chain as the browser reads it (H-24).
   */
  async function secretOf(id: string, mint: Address): Promise<Uint8Array> {
    const wallet = walletOf(id);
    const kind = {
      version: 2,
      round: await saleRoundThrough(createAccountReader(rpcUrl), mint),
    } as const;
    const signed = await signAsMember(
      id,
      getBase64Decoder().decode(secretTransaction(mint, wallet, kind))
    );
    return secretFromSigned(
      mint,
      wallet,
      getBase64Encoder().encode(signed),
      kind
    );
  }

  /** A deposit from the browser: prepare, sign as the member, relay. The order has no limit unless `level` names one. */
  async function deposit(
    depositorId: string,
    ownerId: string,
    amount: bigint,
    level: bigint = NO_LIMIT
  ) {
    clock = await chainNow();
    const mint = mints.get(ownerId)!;
    const { transaction } = await prepareTrustedSaleTransaction(
      requester(depositorId),
      {
        action: "deposit",
        mint,
        lamports: amount,
        level,
        secret: await secretOf(depositorId, mint),
        typed: null,
      },
      sale()
    );
    const result = await relayTrustedSaleTransaction(
      requester(depositorId),
      await signAsMember(depositorId, transaction),
      sale()
    );
    sent.push(result.signature);
  }

  async function tokenState(ownerId: string) {
    const [address] = await findTokenStatePda({ owner: walletOf(ownerId) });
    const state = await fetchMaybeTokenState(rpc, address, atConfirmed);
    if (!state.exists) throw new Error("no token state");
    return { address, ...state.data };
  }

  /** Opens `ownerId`'s token with step 3's opener; returns its mint. */
  async function openOwnersToken(ownerId: string): Promise<Address> {
    const outcome = await openToken(ownerId, opening());
    if (outcome.status !== "opened")
      throw new Error(`the owner's token didn't open: ${outcome.status}`);
    const mint = (await tokenState(ownerId)).mint;
    mints.set(ownerId, mint);
    return mint;
  }

  /**
   * The owner registers a passkey as their pull key, through Bench's builder
   * and relay, with Bench's approval of it signed by the surfnet's approval
   * key (since 2026-11-26; Bench's own route gives one only for a sign-in
   * passkey, which a software passkey here isn't); returns the passkey.
   */
  async function registerPullKey(ownerId: string) {
    const [global] = await findGlobalPda();
    const settings = (await fetchGlobal(rpc, global, atConfirmed)).data;
    const origin = new TextDecoder().decode(
      Uint8Array.from(settings.passkeyOrigin).subarray(
        0,
        settings.passkeyOriginLen
      )
    );
    const passkey = await createSoftwarePasskey(origin);
    const expiresAt = approvalExpiry(await chainNow());
    const proof = await passkey.approve(
      pullKeyChallenge(
        BENCH_PROGRAM_ADDRESS,
        walletOf(ownerId),
        passkey.publicKey,
        expiresAt
      ),
      expiresAt
    );
    const approval = await signKeyApproval(
      {
        programId: BENCH_PROGRAM_ADDRESS,
        owner: walletOf(ownerId),
        key: passkey.publicKey,
        step: KeyApprovalStep.FirstKey,
        expiresAt: (await chainNow()) + BigInt(KEY_APPROVAL_LIFETIME),
      },
      approvalKey
    );
    const unsigned = await buildRegisterPullKeyTransaction(
      {
        programId: BENCH_PROGRAM_ADDRESS,
        benchPayer: payer.address,
        owner: walletOf(ownerId),
        lifetime: (await rpc.getLatestBlockhash(atConfirmed).send()).value,
        estimateResourceLimits: estimateResourceLimitsFactory({ rpc }),
      },
      {
        key: passkey.publicKey,
        proof,
        benchApproval: {
          instructionData: Uint8Array.from(approvalInstruction(approval).data!),
        },
      }
    );
    const { signature } = await relayPullKeyTransaction(
      { memberId: ownerId, transaction: await signAsMember(ownerId, unsigned) },
      {
        memberWallet: async (id) => walletOf(id),
        benchPayer: payer,
        rpc: createRelayRpc(rpcUrl),
        allow: () => true,
        approvalSigner: async () => approvalKey.address,
        chainTime: chainNow,
      }
    );
    sent.push(signature);
    return passkey;
  }

  /** The owner closes through prepare and the relay, with one signature; the launch is left to the caller. */
  async function close(
    ownerId: string,
    overrides: Partial<CloseSaleDependencies> = {}
  ) {
    clock = await chainNow();
    const { transaction, lastValidBlockHeight } = await prepareCloseSale(
      { id: ownerId },
      closeDeps(overrides)
    );
    const result = await relayCloseSale(
      { id: ownerId },
      await signAsMember(ownerId, transaction),
      closeDeps(overrides),
      lastValidBlockHeight
    );
    if (result.status !== "closed")
      throw new Error(`the close didn't land: ${JSON.stringify(result)}`);
    if (result.signature) sent.push(result.signature);
    clock = await chainNow();
    return result;
  }

  /**
   * An owner with an open token, a pull key, and `deposits` from as many
   * connected depositors (each a new member with SOL), each order with the
   * trust level of the same place in `orderLevels` (no limit without one);
   * returns their ids.
   */
  async function ownerWithSale(
    label: string,
    deposits: readonly bigint[],
    orderLevels: readonly bigint[] = []
  ) {
    const owner = await addMember(label);
    const depositors: string[] = [];
    for (const [index] of deposits.entries()) {
      const depositor = await addMember(`${label}_d${index}`);
      connect(owner, depositor);
      await airdrop(walletOf(depositor), 20n);
      depositors.push(depositor);
    }
    await openOwnersToken(owner);
    const passkey = await registerPullKey(owner);
    for (const [index, amount] of deposits.entries())
      await deposit(depositors[index], owner, amount, orderLevels[index]);
    owners.push(owner);
    return { owner, depositors, passkey };
  }

  /**
   * An owner's token launched on DLMM Pro and paid out, through the close,
   * the launcher and its payouts (close-and-launch.e2e.test.ts tests each
   * of them); its depositors hold their tokens.
   */
  async function launched(label: string, deposits: readonly bigint[]) {
    const sale = await ownerWithSale(label, deposits);
    await close(sale.owner);
    const deps = await launcher();
    const outcome = await launchToken(tokenRef(sale.owner), deps);
    if (outcome.status !== "launched")
      throw new Error(`the launch didn't land: ${JSON.stringify(outcome)}`);
    const paid = await payOutToken(tokenRef(sale.owner), deps);
    if (paid.status !== "complete")
      throw new Error(`the payout didn't complete: ${JSON.stringify(paid)}`);
    return { ...sale, mint: mints.get(sale.owner)! };
  }

  /** The token's pool as the app reads it (app/lib/dlmm/pool.ts), with its DLMM Pro record; the pool null where it no longer reads as Bench's. */
  async function dlmmPool(mint: Address) {
    const reader = createAccountReader(rpcUrl);
    const record = await readDlmmPoolRecord(reader, mint);
    if (!record) throw new Error("the token has no DLMM Pro record");
    const [pool, floorTickArray, topTickArray, position] =
      await reader.getAccounts([
        record.pool,
        record.tickArrayLower,
        record.tickArrayUpper,
        record.position,
      ]);
    return {
      record,
      pool: benchPoolOf({
        address: record.pool,
        mint,
        pool,
        floorTickArray,
        topTickArray,
        position,
      }),
    };
  }

  /** A plain SOL transfer. */
  const transfer = (
    from: KeyPairSigner,
    to: Address,
    amount: bigint
  ): Instruction => ({
    programAddress: UNSET,
    accounts: [
      {
        address: from.address,
        role: AccountRole.WRITABLE_SIGNER,
        signer: from,
      } as AccountSignerMeta,
      { address: to, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.from([
      ...getU32Encoder().encode(2),
      ...getU64Encoder().encode(amount),
    ]),
  });

  /**
   * A buy of `amount` lamports by `buyer`, as any wallet can send one: its
   * token and wrapped-SOL accounts, the SOL wrapped, DLMM Pro's swap naming
   * the floor's and the top's tick arrays (the rule run 2 settled), the
   * wrapped SOL closed again. At least one base unit asked back.
   */
  async function buy(buyer: KeyPairSigner, mint: Address, amount: bigint) {
    const { pool } = await dlmmPool(mint);
    if (!pool) throw new Error("the pool doesn't read as Bench's");
    const wsol = await associatedAccount(buyer.address, WSOL_MINT_ADDRESS);
    return await send(buyer, [
      await getCreateAssociatedTokenIdempotentInstructionAsync({
        payer: buyer,
        owner: buyer.address,
        mint,
      }),
      await getCreateAssociatedTokenIdempotentInstructionAsync({
        payer: buyer,
        owner: buyer.address,
        mint: WSOL_MINT_ADDRESS,
      }),
      transfer(buyer, wsol, amount),
      getSyncNativeInstruction({ account: wsol }),
      await getDlmmSwapInstruction(pool, {
        trader: buyer,
        side: "buy",
        amountIn: amount,
        minimumOut: 1n,
        referralAccount: null,
        tickArrayIndexes: [pool.floor.tickArrayIndex, pool.top.tickArrayIndex],
      }),
      getCloseAccountInstruction({
        account: wsol,
        destination: buyer.address,
        owner: buyer,
      }),
    ]);
  }

  /** A wallet with `sol` SOL, to trade with. */
  async function trader(sol: bigint = 20n) {
    const someone = await generateKeyPairSigner();
    await airdrop(someone.address, sol);
    return someone;
  }

  /** A wallet outside Bench holding exactly `lamportsHeld`: more than an airdrop gives, or an amount to the lamport. */
  async function wallet(lamportsHeld: bigint) {
    const someone = await generateKeyPairSigner();
    await holding(someone.address, lamportsHeld);
    return someone;
  }

  /**
   * The surfnet ready for DLMM Pro launches (see the top of this file).
   * Run once per file, in its `beforeAll`. With `openLaunches: false`
   * launches stay closed where this world finds them closed
   * (`launchesWereOpen` says which), and everything else is set: the file
   * then opens them itself (`openLaunches`).
   */
  async function prepare(options: { openLaunches?: boolean } = {}) {
    const authority = await generateKeyPairSigner();
    await airdrop(authority.address, 50n);
    const loadedBench = await ensureProgram(
      BENCH_PROGRAM_ADDRESS,
      PROGRAM_SO,
      authority
    );
    await ensureProgram(TOKEN_METADATA_PROGRAM_ADDRESS, METAPLEX_SO, authority);
    const dlmm = await writeDlmmFixtures(rpcUrl, authority.address);
    // The other two programs of a launch that anybody can enlarge. A surfnet
    // that forks a cluster has DLMM Pro already: there both stay as the
    // cluster's own (.github/workflows/live-programs.yml).
    if (dlmm.program)
      for (const program of [DLMM_PRO_PROGRAM, TOKEN_2022_PROGRAM_ADDRESS])
        await enlargeProgram(rpcUrl, program, authority.address);
    if (!dlmm.memo)
      throw new Error(
        "SPL Memo isn't on this surfnet: DLMM Pro's instructions as Bench sends them name it"
      );

    // The global settings: created with the world's authority, or made its
    // own to administer (admin at bytes 8..40, after the discriminator).
    const [global] = await findGlobalPda();
    admin = authority;
    const existing = await account(global);
    if (!existing) {
      if (!loadedBench)
        throw new Error(
          "No global settings on this surfnet, and the world didn't load the program"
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
      await airdrop(admin.address, 50n);
      const data = Uint8Array.from(existing.data);
      data.set(getAddressEncoder().encode(admin.address), 8);
      await writeAccount(rpcUrl, global, {
        owner: existing.owner,
        data,
        lamports: existing.lamports,
      });
    }

    // bench_payer and the approval key: new keys, set by the admin.
    const payerKeys = await generateKeyPair();
    payer = {
      address: await getAddressFromPublicKey(payerKeys.publicKey),
      sign: (message) => signBytes(payerKeys.privateKey, message),
    };
    await airdrop(payer.address, 100n);
    await send(
      admin,
      getSetBenchPayerInstruction({ admin, global, benchPayer: payer.address })
    );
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
    await send(
      admin,
      getSetApprovalSignerInstruction({
        admin,
        global,
        approvalSigner: approvalKey.address,
      })
    );

    // The launch settings: the template for today's starting market cap
    // (opening launches asks for it, and it holds the starting market cap
    // itself), a treasury, launches open.
    let settings = (await fetchGlobal(rpc, global, atConfirmed)).data;
    if (!settings.templateFrozen)
      await send(
        admin,
        await getSetDlmmTemplateInstructionAsync({
          admin,
          startingMarketCap: DLMM_TEMPLATE.startingMarketCap,
          startingSqrtPrice: DLMM_TEMPLATE.startingSqrtPrice,
          tickSpacing: DLMM_TEMPLATE.tickSpacing,
          floorTick: DLMM_TEMPLATE.floorTick,
          feeSqrtPriceStepBps: DLMM_TEMPLATE.feeSqrtPriceStepBps,
          orderLamports: DLMM_TEMPLATE.orderLamports,
        })
      );
    // Bench's config on DLMM Pro, which every pool is created through: the
    // admin names it once the template is set, and may change it after the
    // template's freeze too.
    const [dlmmSettingsAt] = await findDlmmSettingsPda();
    const named = await fetchMaybeDlmmSettings(
      rpc,
      dlmmSettingsAt,
      atConfirmed
    );
    if (!named.exists || named.data.poolConfig !== dlmm.config)
      await send(
        admin,
        await getSetDlmmConfigInstructionAsync({
          admin,
          dlmmConfig: dlmm.config,
        })
      );
    if (settings.treasury === UNSET)
      await send(
        admin,
        await getSetTreasuryInstructionAsync({
          admin,
          treasury: (await generateKeyPairSigner()).address,
        })
      );
    launchesWereOpen = settings.launchesOpen;
    if (!launchesWereOpen && (options.openLaunches ?? true))
      await openLaunches();
    settings = (await fetchGlobal(rpc, global, atConfirmed)).data;
    const template = await fetchMaybeDlmmSettings(
      rpc,
      dlmmSettingsAt,
      atConfirmed
    );
    if (
      settings.launchesOpen !==
        (launchesWereOpen || (options.openLaunches ?? true)) ||
      !template.exists ||
      template.data.startingMarketCap !== STARTING_MARKET_CAP ||
      template.data.poolConfig !== dlmm.config
    )
      throw new Error("the surfnet's launch settings aren't the world's");
    clock = await chainNow();
  }

  /**
   * Opens launches, for good: the admin's switch, which the program takes
   * only once the template and a treasury are set (`prepare` sets both) and,
   * since the first review's H017, the template is frozen: so it freezes
   * the template first where it isn't yet.
   */
  async function openLaunches() {
    const [global] = await findGlobalPda();
    const now = (await fetchGlobal(rpc, global, atConfirmed)).data;
    if (!now.templateFrozen)
      await send(admin, await getFreezeTemplateInstructionAsync({ admin }));
    await send(admin, await getOpenLaunchesInstructionAsync({ admin }));
  }

  return {
    rpc,
    rpcUrl,
    atConfirmed,
    sent,
    seen,
    get sends() {
      return sends;
    },
    get payer() {
      return payer;
    },
    get approvalKey() {
      return approvalKey;
    },
    get admin() {
      return admin;
    },
    get clock() {
      return clock;
    },
    get launchesWereOpen() {
      return launchesWereOpen;
    },
    async tick() {
      clock = await chainNow();
      return clock;
    },
    mints,
    owners,
    prepare,
    openLaunches,
    confirmed,
    airdrop,
    send,
    simulate,
    sendUnchecked,
    balance,
    transaction,
    watch,
    holding,
    account,
    tokenAccount,
    associatedAccount,
    chainNow,
    addMember,
    walletOf,
    signerOf,
    connect,
    requester,
    recording,
    sender,
    tokenRef,
    launcher,
    levels,
    closeDeps,
    opening,
    sale,
    signAsMember,
    deposit,
    tokenState,
    openOwnersToken,
    registerPullKey,
    close,
    ownerWithSale,
    launched,
    dlmmPool,
    transfer,
    buy,
    trader,
    wallet,
    reader: () => createAccountReader(rpcUrl),
  };
}
