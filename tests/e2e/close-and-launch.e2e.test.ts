/**
 * The close, the launch and the payout end to end on a surfnet (build step
 * 5), through Bench's own backend code: connections deposit into three
 * owners' trusted sales, the admin opens launches, each owner closes with one
 * signature on a durable nonce (prepare, sign, relay), and Bench's payer
 * launches the token on the real Meteora DAMM v2 program, reads the launch
 * back and pays the depositors out (the launcher, the relay's follow-up and
 * the settle job). The members sign as their fake-Turnkey wallets. No
 * database: members and connections are injected, the pending closes are
 * kept in memory, and tokens are opened with step 3's opener.
 *
 * The three owners:
 * - the first closes through the relay at the first send; the launcher then
 *   launches and pays out, one call each;
 * - the second's close doesn't reach the cluster at first: Bench keeps the
 *   signed bytes, the resend lands them, and the relay's own follow-up
 *   launches and pays out;
 * - the third's sale is closed another way while their relayed close still
 *   waits: that close is sent until the program has refused it, and the
 *   settle job launches and pays out.
 *
 * Runs against the surfnet in CLOSE_LAUNCH_E2E_RPC and skips without it. It
 * uses Surfpool's cheatcodes, so a surfnet only, never devnet itself:
 * - a fresh surfnet: set CLOSE_LAUNCH_E2E_PROGRAM_SO to the built program,
 *   which the test loads, with Metaplex's and Meteora's mainnet programs and
 *   Bench's devnet DAMM v2 config from the fixtures;
 * - a surfnet that has them already (after the other e2e tests in the same
 *   run, as CI runs them).
 * The global settings are created if missing; if they exist, the test makes
 * its own key their admin (surfnet_setAccount), then sets its own bench_payer
 * and approval key, the DAMM v2 config and the template, and creates its
 * payer's close nonce accounts. Opening launches can't be undone, so on a
 * surfnet where an earlier run opened them the refusal before the switch
 * can't be shown again and is skipped. The settle job settles whatever it
 * finds on the surfnet, earlier runs' leftovers included, so the test only
 * asserts what became of its own tokens. It never moves the surfnet's clock
 * (the e2e files share one surfnet); the lapse of a close is tested in the
 * program's own tests.
 *
 *   CLOSE_LAUNCH_E2E_RPC=http://127.0.0.1:8997 \
 *   CLOSE_LAUNCH_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
 */
import "@/app/lib/server/test-env";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  findAssociatedTokenPda,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  appendTransactionMessageInstruction,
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
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  getU64Decoder,
  lamports,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  type Signature,
  type Transaction,
  createSignerFromKeyPair,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchGlobal,
  fetchMaybeGlobal,
  fetchMaybeLaunchRecord,
  fetchMaybePullKeys,
  fetchMaybeTokenState,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getInitializeGlobalInstructionAsync,
  getOpenLaunchesInstructionAsync,
  getSetApprovalSignerInstruction,
  getAcceptBenchPayerInstruction,
  getSetBenchPayerInstruction,
  getSetDammConfigInstructionAsync,
  getSetTemplateInstructionAsync,
  getSetTreasuryInstructionAsync,
  SalePhase,
} from "@/app/generated/bench";
import { decodeDammPool, decodeDammPosition } from "@/app/lib/damm-pool";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
  WSOL_MINT_ADDRESS,
} from "@/app/lib/launch-addresses";
import {
  DAMM_MAX_SQRT_PRICE,
  launchTemplate,
  openingSqrtPrice,
  presaleTokens,
} from "@/app/lib/launch-template";
import { approvalExpiry, pullKeyChallenge } from "@/app/lib/pull-keys/encoding";
import { createSoftwarePasskey } from "@/app/lib/pull-keys/software-passkey.dev";
import { buildRegisterPullKeyTransaction } from "@/app/lib/pull-keys/transactions";
import type { MessageSigner } from "@/app/lib/server/bench-payer";
import {
  createSenderRpc,
  sendBenchTransaction,
  type SendOutcome,
} from "@/app/lib/server/bench-sender";
import {
  buildCreateCloseNonceInstructions,
  closeNonceAddresses,
  NONCE_ACCOUNT_SIZE,
  readNonceAccount,
} from "@/app/lib/server/close-nonces";
import {
  prepareCloseSale,
  relayCloseSale,
  resendPendingCloses,
  type CloseSaleDependencies,
  type CloseSaleRpc,
} from "@/app/lib/server/close-sale-relay";
import {
  createCloseFollowUp,
  createCloseSaleAccounts,
  createCloseSaleRpc,
} from "@/app/lib/server/close-sale-runtime";
import {
  fakeTurnkeyServer,
  fakeTurnkeyWalletDetails,
  fakeTurnkeyWalletSigner,
  fakeXUserId,
  registerFakeTurnkeyAccounts,
} from "@/app/lib/server/fake-turnkey.dev";
import {
  buildCloseSaleInstruction,
  buildLaunchInstruction,
  buildPayoutInstruction,
  LAUNCH_COMPUTE_UNIT_LIMIT,
  LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  listUnpaidTickets,
} from "@/app/lib/server/launch-chain";
import {
  launchToken,
  payOutToken,
  settleSales,
  verifyLaunch,
  type LauncherDependencies,
  type TokenRef,
} from "@/app/lib/server/launcher";
import {
  createLauncherDependencies,
  createSettleDependencies,
} from "@/app/lib/server/launcher-runtime";
import { createMemoryPendingCloseStore } from "@/app/lib/server/pending-closes";
import { createFakePermanentStorage } from "@/app/lib/server/permanent-storage-fake.dev";
import { relayPullKeyTransaction } from "@/app/lib/server/pull-key-relay";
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
  type TrustedSaleDependencies,
} from "@/app/lib/server/trusted-sale-relay";
import { checkWalletWithTurnkey } from "@/app/lib/server/turnkey-wallet";
import {
  BENCH_DEVNET_DAMM_CONFIG,
  writeAccount,
  writeDammFixtures,
  writeProgram,
} from "../../scripts/lib/surfnet";

const RPC = process.env.CLOSE_LAUNCH_E2E_RPC;
const PROGRAM_SO = process.env.CLOSE_LAUNCH_E2E_PROGRAM_SO;
const METAPLEX_SO =
  process.env.CLOSE_LAUNCH_E2E_METAPLEX_SO ??
  "anchor/programs/bench/tests/fixtures/mpl_token_metadata.so";
/** The origin the test's global settings name on a fresh surfnet (as the other e2e tests). */
const FRESH_ORIGIN = "http://localhost:3002";
const TIMEOUT_MS = 240_000;
const SOL = 1_000_000_000n;
/** The template every token launches with: a starting market cap of 50 SOL. */
const TEMPLATE = launchTemplate(50n * SOL);
/** The technical minimum per deposit (0.001 SOL). */
const MIN_DEPOSIT = 1_000_000n;
/** The two deposits into the first owner's sale. */
const DEPOSIT_A = 20_000_000n;
const DEPOSIT_B = 10_000_001n;
/** The one deposit into the third owner's sale. */
const DEPOSIT_THIRD = 5_000_000n;
/** How many of its payer's close nonce accounts the test creates: one per close on its way at once, and one to spare. */
const CLOSE_NONCES = 2;
/** The relay's waits while its sends don't reach the cluster: it answers "pending" after two seconds. */
const SHORT_WAIT = { resendIntervalMs: 250, confirmTimeoutMs: 2_000 };
/** The Clock sysvar: unix_timestamp is the i64 at bytes 32..40. */
const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111" as Address;
const CLOSE_COMPUTE_UNIT_LIMIT = 30_000;
const SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;
const PAYOUT_COMPUTE_UNIT_LIMIT = 200_000;
const PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 4 * 1024 * 1024;
/** Two System Program instructions: 150 compute units each. */
const CREATE_NONCE_COMPUTE_UNIT_LIMIT = 1_000;

const suite = RPC ? describe : describe.skip;

suite(
  "the close, the launch and the payout end to end (version 1, real DAMM v2)",
  () => {
    const rpc = createSolanaRpc(RPC ?? "http://127.0.0.1:8997");
    const atConfirmed = { commitment: "confirmed" } as const;
    let payer: MessageSigner;
    let approvalKey: MessageSigner;
    let admin: KeyPairSigner;
    /** Whether launches were open already when this run started (an earlier run on this surfnet). */
    let launchesWereOpen = false;
    const storage = createFakePermanentStorage();
    const run = randomUUID().slice(0, 8);
    /** Numbers from a random range, so runs on one surfnet don't collide. */
    let nextNumber = randomInt(10_000_000, 90_000_000);
    /** Signatures of what this test saw confirmed, to check they were all version 1. */
    const sent: Signature[] = [];
    /** Signatures of everything Bench's sender and close relay sent; some never landed (a later blockhash's did). */
    const seen = new Set<Signature>();

    /** This run's members (memory only), their signers, and who is connected to whom. */
    const members = new Map<string, OpeningMember>();
    const signers = new Map<string, KeyPairSigner>();
    const pairs = new Set<string>();
    const pairKey = (a: string, b: string) => [a, b].sort().join(":");
    /** Three owners (the second with the smallest sale there is) and two depositors. */
    const ids = {
      owner: "",
      small: "",
      third: "",
      depositorA: "",
      depositorB: "",
    };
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
        .getLatestBlockhash(atConfirmed)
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
      sent.push(signature);
      return signature;
    }

    const balance = async (address: Address): Promise<bigint> =>
      BigInt((await rpc.getBalance(address, atConfirmed).send()).value);

    /** An account's owner and data; null if nothing lives there. */
    async function account(address: Address) {
      const { value } = await rpc
        .getAccountInfo(address, { ...atConfirmed, encoding: "base64" })
        .send();
      if (!value) return null;
      return {
        owner: value.owner,
        data: new Uint8Array(getBase64Encoder().encode(value.data[0])),
      };
    }

    /** A token account's owner and amount (the same layout in SPL Token and Token-2022). */
    async function tokenAccount(address: Address) {
      const found = await account(address);
      if (!found || found.data.length < 72) return null;
      return {
        owner: getAddressDecoder().decode(found.data.subarray(32, 64)),
        amount: getU64Decoder().decode(found.data, 64),
      };
    }

    /** The surfnet's clock (unix seconds): approvals follow it, not the wall clock. */
    async function chainNow(): Promise<bigint> {
      const found = await account(CLOCK_SYSVAR);
      return Buffer.from(found!.data).readBigInt64LE(32);
    }
    let clock = 0n;

    async function ensureProgram(
      programId: Address,
      path: string | undefined,
      authority: KeyPairSigner
    ): Promise<boolean> {
      if (await account(programId)) return false;
      if (!path)
        throw new Error(
          `${programId} isn't on this surfnet: on a fresh one, set CLOSE_LAUNCH_E2E_PROGRAM_SO`
        );
      await writeProgram(
        RPC!,
        programId,
        readFileSync(path),
        authority.address
      );
      return true;
    }

    /** A new member: a fake X account (so a fresh wallet) and the next token number. */
    async function addMember(name: string) {
      const id = randomUUID();
      const xUserId = fakeXUserId(`cl_${run}_${name}`);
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
      rpc: T
    ): T => ({
      ...rpc,
      send: async (transaction) => {
        seen.add(
          getSignatureFromTransaction(
            getTransactionDecoder().decode(
              getBase64Encoder().encode(transaction)
            )
          )
        );
        await rpc.send(transaction);
      },
    });
    const sender = () => ({
      rpc: recording(createSenderRpc(RPC!)),
      benchPayer: payer,
    });
    const tokenRef = (ownerId: string): TokenRef => ({
      owner: walletOf(ownerId),
      mint: mints.get(ownerId)!,
    });

    /** The launcher as the app wires it (launcher-runtime.ts), on this surfnet, its clock the surfnet's. */
    const launcher = async (): Promise<LauncherDependencies> => ({
      ...(await createLauncherDependencies({
        benchPayer: payer,
        rpcUrl: RPC!,
      })),
      sender: sender(),
      now: () => clock,
    });

    /** The owners' signed closes that haven't landed: in memory here, the pending_closes table in the app. */
    const pendingCloses = createMemoryPendingCloseStore();
    /** What the relay's follow-up handed over to be kept alive (next/server's `after` in the app). */
    const followUps: Promise<unknown>[] = [];
    const closeRpc = (): CloseSaleRpc => recording(createCloseSaleRpc(RPC!));
    /** A close relay whose sends never reach the cluster. */
    const unheardRpc = (): CloseSaleRpc => ({
      ...createCloseSaleRpc(RPC!),
      send: async () => {},
    });

    /** What the close flow runs on here: the real chain and RPC, injected members. */
    const closeDeps = (
      overrides: Partial<CloseSaleDependencies> = {}
    ): CloseSaleDependencies => ({
      accounts: createCloseSaleAccounts(RPC!),
      memberWallet: async (id) => walletOf(id),
      allow: () => true,
      benchPayer: payer,
      rpc: closeRpc(),
      pending: pendingCloses,
      // As where the launch is left to the settle job. The tests that follow
      // a close with its launch pass the relay's real follow-up.
      launch: async () => "pending",
      now: () => clock,
      ...overrides,
    });
    /** The settle job's resend of the pending closes: no key, no member. */
    const resendCloses = () =>
      resendPendingCloses({
        accounts: createCloseSaleAccounts(RPC!),
        rpc: closeRpc(),
        pending: pendingCloses,
        now: () => clock,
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
        sender: sender(),
      });

    /** What the trusted-sale code runs on here: injected members and connections, the real RPC. */
    let saleDeps: TrustedSaleDependencies | undefined;
    const sale = (): TrustedSaleDependencies =>
      (saleDeps ??= {
        accounts: createAccountReader(RPC!),
        memberIdForWallet: async (wallet) =>
          [...members.values()].find((m) => m.wallet.walletAddress === wallet)
            ?.id ?? null,
        areConnected: async (a, b) => pairs.has(pairKey(a, b)),
        // Generated members have accepted the terms.
        acceptedTerms: async () => true,
        memberWallet: async (id) =>
          (members.get(id)?.wallet.walletAddress as Address | undefined) ??
          null,
        allow: () => true,
        benchPayer: payer,
        approvalKey,
        rpc: {
          ...createRelayRpc(RPC!),
          latestBlockhash: () => createSenderRpc(RPC!).latestBlockhash(),
        },
        now: () => clock,
      });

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

    /** A deposit from the browser: prepare, sign as the member, relay. */
    async function deposit(
      depositorId: string,
      ownerId: string,
      amount: bigint
    ) {
      clock = await chainNow();
      const { transaction } = await prepareTrustedSaleTransaction(
        requester(depositorId),
        { action: "deposit", mint: mints.get(ownerId)!, lamports: amount },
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

    const launchAddresses = (ownerId: string) =>
      findLaunchAddresses({
        mint: mints.get(ownerId)!,
        dammConfig: BENCH_DEVNET_DAMM_CONFIG,
      });

    /** The owner registers a passkey as their pull key, through Bench's builder and relay. */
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
      // The surfnet's clock, which the program holds the expiry to.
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
      const unsigned = await buildRegisterPullKeyTransaction(
        {
          programId: BENCH_PROGRAM_ADDRESS,
          benchPayer: payer.address,
          owner: walletOf(ownerId),
          lifetime: (await rpc.getLatestBlockhash(atConfirmed).send()).value,
          estimateResourceLimits: estimateResourceLimitsFactory({ rpc }),
        },
        { key: passkey.publicKey, proof }
      );
      const { signature } = await relayPullKeyTransaction(
        {
          memberId: ownerId,
          transaction: await signAsMember(ownerId, unsigned),
        },
        {
          memberWallet: async (id) => walletOf(id),
          benchPayer: payer,
          rpc: createRelayRpc(RPC!),
          allow: () => true,
        }
      );
      sent.push(signature);
    }

    /** The owner's close as their browser makes it: prepared by Bench, signed with their wallet. */
    async function signedClose(ownerId: string): Promise<string> {
      clock = await chainNow();
      const { transaction } = await prepareCloseSale(
        { id: ownerId },
        closeDeps()
      );
      return await signAsMember(ownerId, transaction);
    }

    /** The nonce account a close uses, and the value it is valid for. */
    async function nonceOf(wire: string) {
      const compiled = getCompiledTransactionMessageDecoder().decode(
        getTransactionDecoder().decode(getBase64Encoder().encode(wire))
          .messageBytes
      );
      if (compiled.version !== 1) throw new Error("not a version 1 message");
      const value = compiled.lifetimeToken as string;
      const reader = createAccountReader(RPC!);
      for (const address of await closeNonceAddresses(
        payer.address,
        CLOSE_NONCES
      )) {
        if ((await readNonceAccount(reader, address))?.nonce === value)
          return { address, value };
      }
      throw new Error("the close names none of the payer's nonce values");
    }
    const nonceAt = async (address: Address) =>
      (await readNonceAccount(createAccountReader(RPC!), address))?.nonce as
        string | undefined;

    /**
     * `close_sale` straight to the program, with a blockhash: signed by the
     * owner and paid by Bench's payer. A close that reaches the chain another
     * way than Bench's relay, and how the program's own refusals are shown.
     */
    async function closeDirectly(ownerId: string): Promise<SendOutcome> {
      const outcome = await sendBenchTransaction(
        {
          instructions: [await buildCloseSaleInstruction(walletOf(ownerId))],
          signers: [signerOf(ownerId)],
          computeUnitLimit: CLOSE_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          landed: async () => false,
        },
        sender()
      );
      if (outcome.status === "confirmed") sent.push(outcome.signature);
      return outcome;
    }

    /** A signature's status once the cluster has confirmed it, an error included. */
    async function settledStatus(signature: Signature) {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const {
          value: [status],
        } = await rpc
          .getSignatureStatuses([signature], { searchTransactionHistory: true })
          .send();
        if (
          status?.confirmationStatus === "confirmed" ||
          status?.confirmationStatus === "finalized"
        )
          return status;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error(`${signature} wasn't confirmed`);
    }

    /** `launch` straight to the program, without the launcher: for the program's own refusal of a second one. */
    async function launchDirectly(ownerId: string): Promise<SendOutcome> {
      return await sendBenchTransaction(
        {
          instructions: [
            await buildLaunchInstruction({
              payer: payer.address,
              owner: walletOf(ownerId),
              mint: mints.get(ownerId)!,
              dammConfig: BENCH_DEVNET_DAMM_CONFIG,
            }),
          ],
          signers: [],
          computeUnitLimit: LAUNCH_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          landed: async () => false,
        },
        sender()
      );
    }

    const associatedAccount = async (owner: Address, mint: Address) =>
      (
        await findAssociatedTokenPda({
          owner,
          mint,
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
        })
      )[0];

    /** `payout` straight to the program for no ticket at all: what a late resend amounts to once everyone is paid. */
    async function payOutDirectly(ownerId: string): Promise<SendOutcome> {
      return await sendBenchTransaction(
        {
          instructions: [
            await buildPayoutInstruction({
              benchPayer: payer.address,
              owner: walletOf(ownerId),
              mint: mints.get(ownerId)!,
              dammConfig: BENCH_DEVNET_DAMM_CONFIG,
              pairs: [],
            }),
          ],
          signers: [],
          computeUnitLimit: PAYOUT_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          landed: async () => false,
        },
        sender()
      );
    }

    /** What a depositor holds of an owner's token. */
    const held = async (depositorId: string, ownerId: string) =>
      await tokenAccount(
        await associatedAccount(walletOf(depositorId), mints.get(ownerId)!)
      );

    async function launchRecord(ownerId: string) {
      const a = await launchAddresses(ownerId);
      const record = await fetchMaybeLaunchRecord(
        rpc,
        a.launchRecord,
        atConfirmed
      );
      if (!record.exists) throw new Error("no launch record");
      return record.data;
    }

    beforeAll(async () => {
      // Bench's program, Metaplex, Meteora DAMM v2 and Bench's config: loaded on
      // a fresh surfnet, otherwise there.
      const authority = await generateKeyPairSigner();
      await airdrop(authority.address);
      const loadedBench = await ensureProgram(
        BENCH_PROGRAM_ADDRESS,
        PROGRAM_SO,
        authority
      );
      await ensureProgram(
        TOKEN_METADATA_PROGRAM_ADDRESS,
        METAPLEX_SO,
        authority
      );
      await writeDammFixtures(RPC!, authority.address);

      // The global settings: created with the test's authority, or made the
      // test's to administer (admin at bytes 8..40, after the discriminator).
      const [global] = await findGlobalPda();
      admin = authority;
      const existing = await account(global);
      if (!existing) {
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
        const data = Uint8Array.from(existing.data);
        data.set(getAddressEncoder().encode(admin.address), 8);
        await writeAccount(RPC!, global, {
          owner: existing.owner,
          data,
          lamports: await balance(global),
        });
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
        getSetBenchPayerInstruction({
          admin,
          global,
          benchPayer: payer.address,
        })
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
      await send(
        admin,
        getSetApprovalSignerInstruction({
          admin,
          global,
          approvalSigner: approvalKey.address,
        })
      );
      launchesWereOpen = (await fetchGlobal(rpc, global, atConfirmed)).data
        .launchesOpen;

      // The payer's close nonce accounts, as scripts/create-close-nonces.ts
      // creates them: derived from its address, with itself as the authority.
      const nonceRent = await rpc
        .getMinimumBalanceForRentExemption(BigInt(NONCE_ACCOUNT_SIZE))
        .send();
      for (let index = 0; index < CLOSE_NONCES; index += 1) {
        const { instructions } = await buildCreateCloseNonceInstructions({
          benchPayer: payer.address,
          index,
          lamports: nonceRent,
        });
        const created = await sendBenchTransaction(
          {
            instructions,
            signers: [],
            computeUnitLimit: CREATE_NONCE_COMPUTE_UNIT_LIMIT,
            loadedAccountsDataSizeLimit: SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
            landed: async () => false,
          },
          sender()
        );
        if (created.status !== "confirmed")
          throw new Error(`close nonce ${index} wasn't created`);
        sent.push(created.signature);
      }

      // The members: three owners and two depositors. Both depositors are
      // connected to the first owner, the first to the second owner, the
      // second to the third.
      ids.owner = await addMember("owner");
      ids.small = await addMember("small");
      ids.third = await addMember("third");
      ids.depositorA = await addMember("a");
      ids.depositorB = await addMember("b");
      pairs.add(pairKey(ids.owner, ids.depositorA));
      pairs.add(pairKey(ids.owner, ids.depositorB));
      pairs.add(pairKey(ids.small, ids.depositorA));
      pairs.add(pairKey(ids.third, ids.depositorB));
      await airdrop(walletOf(ids.depositorA));
      await airdrop(walletOf(ids.depositorB));

      // The owners' tokens, opened by step 3's opener, and the deposits.
      for (const owner of [ids.owner, ids.small, ids.third]) {
        const outcome = await openToken(owner, opening());
        if (outcome.status !== "opened")
          throw new Error(`the owner's token didn't open: ${outcome.status}`);
        mints.set(owner, (await tokenState(owner)).mint);
      }
      await deposit(ids.depositorA, ids.owner, DEPOSIT_A);
      await deposit(ids.depositorB, ids.owner, DEPOSIT_B);
      await deposit(ids.depositorA, ids.small, MIN_DEPOSIT);
      await deposit(ids.depositorB, ids.third, DEPOSIT_THIRD);
    }, TIMEOUT_MS);

    test(
      "before Bench opens launches a close is refused, by Bench and by the program; then the admin sets the config and the template and opens them",
      async () => {
        await registerPullKey(ids.owner);
        const adminSends = async (instruction: Instruction) =>
          send(admin, instruction);
        await adminSends(
          await getSetDammConfigInstructionAsync({
            admin,
            dammConfig: BENCH_DEVNET_DAMM_CONFIG,
          })
        );
        const [global] = await findGlobalPda();
        if (!(await fetchGlobal(rpc, global, atConfirmed)).data.templateFrozen)
          await adminSends(
            await getSetTemplateInstructionAsync({
              admin,
              startingMarketCap: TEMPLATE.startingMarketCap,
              sqrtMinPrice: TEMPLATE.sqrtMinPrice,
              feeSqrtPriceStepBps: TEMPLATE.feeSqrtPriceStepBps,
            })
          );

        if (launchesWereOpen) {
          console.log(
            "[e2e] launches were open on this surfnet already: the refusal before the switch is skipped"
          );
        } else {
          // The owner has a pull key and a sale with deposits: only the switch
          // is missing. Bench refuses before the owner signs anything.
          clock = await chainNow();
          await expect(
            prepareCloseSale({ id: ids.owner }, closeDeps())
          ).rejects.toMatchObject({ code: "launches_not_open" });
          // And so does the program, for a close that isn't Bench's.
          const refused = await closeDirectly(ids.owner);
          expect(refused.status).toBe("failed");
          if (refused.status !== "failed") return;
          expect(refused.kind).toBe("simulation-failed");
          expect(
            (refused.logs ?? []).some((line) =>
              line.includes("LaunchesNotOpen")
            )
          ).toBe(true);
          expect((await tokenState(ids.owner)).phase).toBe(SalePhase.Open);
          // Launches open only once a treasury is set: that creates the
          // account Bench's half of the fees collects in.
          if (
            (await fetchGlobal(rpc, global, atConfirmed)).data.treasury ===
            "11111111111111111111111111111111"
          )
            await adminSends(
              await getSetTreasuryInstructionAsync({
                admin,
                treasury: (await generateKeyPairSigner()).address,
              })
            );
          await adminSends(await getOpenLaunchesInstructionAsync({ admin }));
        }

        const settings = (await fetchGlobal(rpc, global, atConfirmed)).data;
        expect(settings.launchesOpen).toBe(true);
        expect(settings.dammConfig).toBe(BENCH_DEVNET_DAMM_CONFIG);
        // The program computed the launch liquidity itself.
        expect(settings.launchLiquidity).toBe(TEMPLATE.launchLiquidity);
        expect(settings.sqrtMinPrice).toBe(TEMPLATE.sqrtMinPrice);
      },
      TIMEOUT_MS
    );

    test(
      "the owner closes with one signature on a durable nonce, through prepare and the relay, and the close freezes the sale",
      async () => {
        const before = await tokenState(ids.owner);
        expect(before.presaleTotal).toBe(DEPOSIT_A + DEPOSIT_B);
        expect(before.depositors).toBe(2);
        const payerBefore = await balance(payer.address);

        // Prepared by Bench (simulated without any signature), signed once by
        // the owner. Bench's payer hasn't signed yet.
        const signed = await signedClose(ids.owner);
        const nonce = await nonceOf(signed);
        const result = await relayCloseSale(
          { id: ids.owner },
          signed,
          closeDeps()
        );
        expect(result).toEqual({
          status: "closed",
          signature: expect.any(String) as never,
          // Nothing launches from this relay: see closeDeps.
          launch: "pending",
        });
        if (result.status !== "closed" || !result.signature) return;
        sent.push(result.signature);

        const state = await tokenState(ids.owner);
        expect(state.phase).toBe(SalePhase.Closed);
        expect(state.presaleTotal).toBe(DEPOSIT_A + DEPOSIT_B);
        expect(state.closedAt > 0n).toBe(true);
        // Its nonce is used up, its row is gone, and it cost two signatures.
        expect(await nonceAt(nonce.address)).not.toBe(nonce.value);
        expect(await pendingCloses.list()).toEqual([]);
        expect(payerBefore - (await balance(payer.address))).toBe(10_000n);

        // The same signed close relayed again: closed, and nothing is sent.
        clock = await chainNow();
        expect(
          await relayCloseSale({ id: ids.owner }, signed, closeDeps())
        ).toEqual({ status: "closed", launch: "pending" });
        // No second close, and no more deposits: Bench's own code refuses
        // before anything is signed.
        await expect(
          prepareCloseSale({ id: ids.owner }, closeDeps())
        ).rejects.toMatchObject({ code: "sale_not_open" });
        await expect(
          deposit(ids.depositorB, ids.owner, MIN_DEPOSIT)
        ).rejects.toThrow();
        // And a second close that reaches the program fails harmlessly.
        const again = await closeDirectly(ids.owner);
        expect(again.status).toBe("failed");
        if (again.status === "failed")
          expect(
            (again.logs ?? []).some((line) => line.includes("SaleNotOpen"))
          ).toBe(true);
        expect((await tokenState(ids.owner)).presaleTotal).toBe(
          DEPOSIT_A + DEPOSIT_B
        );
      },
      TIMEOUT_MS
    );

    test(
      "the launcher launches the token and reads it back: the pool, its anchor and the presale buy in one instruction",
      async () => {
        const presale = DEPOSIT_A + DEPOSIT_B;
        const state = await tokenState(ids.owner);
        const a = await launchAddresses(ids.owner);
        const payerBefore = await balance(payer.address);

        // Sent by Bench's payer alone, with its priority fee; "launched" says
        // the read-back against the template held too.
        clock = await chainNow();
        expect(
          await launchToken(tokenRef(ids.owner), await launcher())
        ).toEqual({ status: "launched" });
        expect((await tokenState(ids.owner)).phase).toBe(SalePhase.Live);
        console.log(
          `[e2e] the launch cost Bench's payer ${payerBefore - (await balance(payer.address))} lamports`
        );

        const record = await launchRecord(ids.owner);
        expect(record.pool).toBe(a.pool);
        expect(record.position).toBe(a.position);
        expect(record.unpaidTickets).toBe(2);
        // What the curve gives for the presale, to the base unit.
        const expected = presaleTokens(TEMPLATE, presale);
        const off =
          record.tokensBought > expected
            ? record.tokensBought - expected
            : expected - record.tokensBought;
        expect(off <= 2n).toBe(true);
        expect((await tokenAccount(a.payoutVault))?.amount).toBe(
          record.tokensBought
        );

        // The pool as DAMM v2 holds it: Bench's template, the token state its creator.
        const poolAccount = await account(a.pool);
        expect(poolAccount?.owner).toBe(DAMM_V2_PROGRAM_ADDRESS);
        const pool = decodeDammPool(poolAccount!.data);
        expect(pool.tokenAMint).toBe(mints.get(ids.owner)!);
        expect(pool.tokenBMint).toBe(WSOL_MINT_ADDRESS);
        expect(pool.sqrtMinPrice).toBe(TEMPLATE.sqrtMinPrice);
        expect(pool.sqrtMaxPrice).toBe(DAMM_MAX_SQRT_PRICE);
        expect(pool.liquidity).toBe(TEMPLATE.launchLiquidity);
        expect(pool.permanentLockLiquidity).toBe(TEMPLATE.anchorLiquidity);
        expect(pool.fee.sqrtPriceStepBps).toBe(TEMPLATE.feeSqrtPriceStepBps);
        expect(pool.collectFeeMode).toBe(1);
        expect(pool.creator).toBe(state.address);
        expect(pool.sqrtPrice).toBe(openingSqrtPrice(TEMPLATE, presale));
        const position = decodeDammPosition((await account(a.position))!.data);
        expect(position.permanentLockedLiquidity).toBe(
          TEMPLATE.anchorLiquidity
        );
        expect(position.unlockedLiquidity).toBe(
          TEMPLATE.launchLiquidity - TEMPLATE.anchorLiquidity
        );
        const nft = await tokenAccount(a.positionNftAccount);
        expect(nft?.owner).toBe(state.address);
        expect(nft?.amount).toBe(1n);

        // The pool got the whole presale; the launch's helpers are gone.
        expect((await tokenAccount(a.dammTokenBVault))?.amount).toBe(presale);
        expect(await account(a.launchPayer)).toBeNull();
        expect(await account(a.launchWsol)).toBeNull();

        // The read-back on its own, and a second launch: live already, with
        // nothing sent. One that reaches the program is refused.
        expect(
          await verifyLaunch(createAccountReader(RPC!), tokenRef(ids.owner))
        ).toEqual({ ok: true });
        const sentBefore = seen.size;
        expect(
          await launchToken(tokenRef(ids.owner), await launcher())
        ).toEqual({ status: "already-live" });
        expect(seen.size).toBe(sentBefore);
        expect((await launchDirectly(ids.owner)).status).toBe("failed");
      },
      TIMEOUT_MS
    );

    test(
      "the launcher pays the depositors their floored shares, their tickets close, and a payout sent again moves nothing",
      async () => {
        const mint = mints.get(ids.owner)!;
        const a = await launchAddresses(ids.owner);
        const presale = DEPOSIT_A + DEPOSIT_B;
        const bought = (await launchRecord(ids.owner)).tokensBought;
        const vaultBefore = (await tokenAccount(a.tokenVault))?.amount ?? 0n;
        const tickets = await listUnpaidTickets(RPC!, mint);
        expect(tickets.length).toBe(2);

        // One batch: each depositor's token account is created in front.
        expect(
          await payOutToken(tokenRef(ids.owner), await launcher())
        ).toEqual({ status: "complete", paid: 2 });

        const shareA = (DEPOSIT_A * bought) / presale;
        const shareB = (DEPOSIT_B * bought) / presale;
        const heldA = await held(ids.depositorA, ids.owner);
        const heldB = await held(ids.depositorB, ids.owner);
        expect(heldA?.amount).toBe(shareA);
        expect(heldA?.owner).toBe(walletOf(ids.depositorA));
        expect(heldB?.amount).toBe(shareB);
        for (const ticket of tickets)
          expect(await account(ticket.address)).toBeNull();

        // Everyone is paid: the flooring dust joined the unsold tokens and the payout vault closed.
        expect((await launchRecord(ids.owner)).unpaidTickets).toBe(0);
        expect(await account(a.payoutVault)).toBeNull();
        const dust = bought - shareA - shareB;
        expect(dust < 2n).toBe(true);
        expect((await tokenAccount(a.tokenVault))?.amount).toBe(
          vaultBefore + dust
        );
        expect(await listUnpaidTickets(RPC!, mint)).toEqual([]);

        // Again: complete, with nothing sent. A payout that reaches the
        // program after completion is refused, and nobody is paid twice.
        const sentBefore = seen.size;
        expect(
          await payOutToken(tokenRef(ids.owner), await launcher())
        ).toEqual({ status: "complete", paid: 0 });
        expect(seen.size).toBe(sentBefore);
        expect((await payOutDirectly(ids.owner)).status).toBe("failed");
        expect((await held(ids.depositorA, ids.owner))?.amount).toBe(shareA);
      },
      TIMEOUT_MS
    );

    test(
      "a close that doesn't reach the cluster is kept and sent again until it lands; then the relay's follow-up launches the smallest sale and pays it out",
      async () => {
        await registerPullKey(ids.small);
        // The third owner too: they prepare a close further down.
        await registerPullKey(ids.third);
        const signed = await signedClose(ids.small);
        const nonce = await nonceOf(signed);

        // The relay signs, claims the nonce account and sends, but nothing
        // gets through: it answers "pending" and keeps the signed bytes.
        const waiting = await relayCloseSale(
          { id: ids.small },
          signed,
          closeDeps({ rpc: unheardRpc(), timing: SHORT_WAIT })
        );
        expect(waiting.status).toBe("pending");
        if (waiting.status !== "pending") return;
        expect((await tokenState(ids.small)).phase).toBe(SalePhase.Open);
        expect(
          (await pendingCloses.list()).map((row) => row.nonceAccount)
        ).toEqual([nonce.address]);
        // No second close while this one is on its way.
        await expect(
          prepareCloseSale({ id: ids.small }, closeDeps())
        ).rejects.toMatchObject({ code: "close_pending" });
        // Another owner isn't held up, and gets another nonce account.
        expect((await nonceOf(await signedClose(ids.third))).address).not.toBe(
          nonce.address
        );

        // The settle job's resend: the same signed bytes, no key.
        expect(await resendCloses()).toEqual({
          landed: 0,
          pending: 1,
          dropped: 0,
        });

        // The owner's page asks again with the same transaction, which has
        // landed by now; then the relay's own follow-up launches the token
        // and goes on to pay its depositor. (Asked in the very moment of the
        // landing, the relay can find the sale closed before the cluster
        // reports the signature, and then answers "closed" without naming
        // it. So the test waits for the cluster's word first.)
        expect((await settledStatus(waiting.signature)).err).toBeNull();
        clock = await chainNow();
        const result = await relayCloseSale(
          { id: ids.small },
          signed,
          closeDeps({
            launch: createCloseFollowUp(
              (work) => followUps.push(work),
              launcher
            ),
          })
        );
        expect(result).toEqual({
          status: "closed",
          signature: waiting.signature,
          launch: "launched",
        });
        if (result.status === "closed" && result.signature)
          sent.push(result.signature);
        expect(await pendingCloses.list()).toEqual([]);
        expect(await nonceAt(nonce.address)).not.toBe(nonce.value);

        // What the server is kept alive for after the answer: the payouts.
        expect(followUps).toHaveLength(1);
        await Promise.all(followUps);
        const a = await launchAddresses(ids.small);
        const record = await launchRecord(ids.small);
        expect(record.tokensBought).toBe(presaleTokens(TEMPLATE, MIN_DEPOSIT));
        expect(record.unpaidTickets).toBe(0);
        // The only depositor gets everything the presale bought.
        expect((await held(ids.depositorA, ids.small))?.amount).toBe(
          record.tokensBought
        );
        expect(await account(a.payoutVault)).toBeNull();
        expect(
          await verifyLaunch(createAccountReader(RPC!), tokenRef(ids.small))
        ).toEqual({ ok: true });
      },
      TIMEOUT_MS
    );

    test(
      "a close another one got ahead of is sent until the program has refused it, and the settle job launches the sale and pays it out",
      async () => {
        const signed = await signedClose(ids.third);
        const nonce = await nonceOf(signed);
        const waiting = await relayCloseSale(
          { id: ids.third },
          signed,
          closeDeps({ rpc: unheardRpc(), timing: SHORT_WAIT })
        );
        expect(waiting.status).toBe("pending");
        if (waiting.status !== "pending") return;

        // Meanwhile the sale is closed another way: by a close of the
        // owner's that never went through Bench's relay.
        expect((await closeDirectly(ids.third)).status).toBe("confirmed");
        // Asked again, Bench says closed: not by this signature. The signed
        // close could still land, so its row stays.
        clock = await chainNow();
        expect(
          await relayCloseSale(
            { id: ids.third },
            signed,
            closeDeps({ rpc: unheardRpc(), timing: SHORT_WAIT })
          )
        ).toEqual({ status: "closed", launch: "pending" });
        expect(
          (await pendingCloses.list()).map((row) => row.nonceAccount)
        ).toEqual([nonce.address]);

        // The settle job, as `npm run settle-sales -- --run` runs it: it
        // sends the waiting close again, launches the closed sale and pays
        // its depositor.
        const lines: string[] = [];
        const job = async (mode: "run" | "dry-run") => {
          clock = await chainNow();
          return await settleSales(
            {
              ...(await createSettleDependencies({
                benchPayer: payer,
                rpcUrl: RPC!,
                pendingCloses: {
                  resendAll: resendCloses,
                  count: async () => (await pendingCloses.list()).length,
                },
                print: (line) => lines.push(line),
              })),
              sender: sender(),
              now: () => clock,
            },
            mode === "run" ? { mode, maxLamports: SOL } : { mode }
          );
        };
        const first = await job("run");
        console.log(lines.map((line) => `[e2e] ${line}`).join("\n"));
        expect(first.stopped).toBeUndefined();
        expect(first.closes).toEqual({ landed: 0, pending: 1, dropped: 0 });
        expect(first.launched).toBeGreaterThanOrEqual(1);

        expect((await tokenState(ids.third)).phase).toBe(SalePhase.Live);
        const record = await launchRecord(ids.third);
        expect(record.tokensBought).toBe(
          presaleTokens(TEMPLATE, DEPOSIT_THIRD)
        );
        expect(record.unpaidTickets).toBe(0);
        expect((await held(ids.depositorB, ids.third))?.amount).toBe(
          record.tokensBought
        );
        expect(
          await verifyLaunch(createAccountReader(RPC!), tokenRef(ids.third))
        ).toEqual({ ok: true });

        // The waiting close has landed, and the program refused it: it
        // "fails harmlessly", and can't land a second time. The next run
        // finds it done and drops its row.
        const status = await settledStatus(waiting.signature);
        expect(status.err).not.toBeNull();
        sent.push(waiting.signature);
        lines.length = 0;
        const second = await job("run");
        expect(second.closes).toEqual({ landed: 1, pending: 0, dropped: 0 });
        expect(await pendingCloses.list()).toEqual([]);
        expect((await tokenState(ids.third)).presaleTotal).toBe(DEPOSIT_THIRD);

        // A dry run afterwards sends nothing and finds no close waiting.
        lines.length = 0;
        const sentBefore = seen.size;
        const dry = await job("dry-run");
        console.log(lines.map((line) => `[e2e] ${line}`).join("\n"));
        expect(dry.stopped).toBeUndefined();
        expect(dry.pendingCloses).toBe(0);
        expect(seen.size).toBe(sentBefore);
      },
      TIMEOUT_MS
    );

    test(
      "every transaction was version 1, and every owner has a pull key",
      async () => {
        const versionOf = async (signature: Signature) =>
          (
            await rpc
              .getTransaction(signature, {
                ...atConfirmed,
                encoding: "base64",
                maxSupportedTransactionVersion: 1,
              })
              .send()
          )?.version;
        for (const signature of sent)
          expect(await versionOf(signature)).toBe(1);
        // What the sender and the close relay sent: whatever landed of it.
        let landed = 0;
        for (const signature of seen) {
          const version = await versionOf(signature);
          if (version === undefined) continue;
          expect(version).toBe(1);
          landed += 1;
        }
        // At least: two nonce accounts, three closes, three launches and
        // three payouts.
        expect(landed).toBeGreaterThanOrEqual(11);
        for (const owner of [ids.owner, ids.small, ids.third]) {
          const [pullKeys] = await findPullKeysPda({ owner: walletOf(owner) });
          expect(
            (await fetchMaybePullKeys(rpc, pullKeys, atConfirmed)).exists
          ).toBe(true);
        }
        expect(
          (await fetchMaybeGlobal(rpc, (await findGlobalPda())[0], atConfirmed))
            .exists
        ).toBe(true);
      },
      TIMEOUT_MS
    );
  }
);
