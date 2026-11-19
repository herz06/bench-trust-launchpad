/**
 * The pull and the fee claims end to end on a surfnet (build steps 6 and 7),
 * through Bench's own code and against the real Meteora DAMM v2 program:
 * three owners' tokens are opened, deposited into, closed and launched; then
 * two of the owners pull the way their browser does (the page's loader, a
 * passkey's approval, their wallet's signature, `POST /api/pull/relay`), and
 * Bench's relay checks the pull, simulates it, adds its payer's signature
 * and submits it. The members sign as their fake-Turnkey wallets, a software
 * passkey stands in for the browser's. No database: members and connections
 * are injected.
 *
 * - The first owner pulls after a holder bought, from a wallet holding just
 *   its rent minimum and the pull's fee, which the owner pays (decided
 *   2026-11-13): every SOL goes to their wallet, less that fee, Bench's
 *   payer ends where it began, the price is the pool's minimum, the
 *   position is restarted, and the same approval doesn't work twice. Then
 *   they pull again after another buy.
 * - The second owner's pool also holds an outsider's liquidity: the pull's
 *   price drop stops above the minimum, the restart stays owed and Bench
 *   refuses another pull. The settle job leaves the restart alone until
 *   holders have sold the price down, then finishes it (`reseed`), and it
 *   forwards Bench's share of the fees to the treasury (`sweep_treasury`).
 *   The owner's next pull pays out what the restart's finishing sell made.
 * - Fees leave a position without a pull too (build step 7). While the second
 *   owner's restart is owed, Bench collects its half of what the position's
 *   anchor earned (`collect_fees`) and the owner claims theirs from their
 *   browser (`claim_fees`: prepare, their wallet's signature, relay, with no
 *   passkey). A third owner never pulls: Bench refuses the claims that can't
 *   pay before anything is signed, a claim pays the owner exactly what their
 *   page showed, and the settle job collects Bench's half, forwards it to the
 *   treasury and leaves the owner's half waiting for their next claim.
 *
 * - What Bench's program did is read back and every pull is watched (build
 *   step 8). The chain's finalized history gives each pull, restart, claim
 *   and collection with the amounts its own event had; the watch finds no
 *   SOL taken out before the pulls nobody sold into, and a holder's sell
 *   placed just before the first owner's last pull; the job that does both
 *   (`npm run index-tokens`) ends not ok until that pull is settled.
 *
 * Pulls go the plain way here: a surfnet has no Jito. The Jito path has its
 * own tests (app/lib/server/pull-submitter.test.ts) and was checked on
 * mainnet (spike/scripts/16-jito-private-path.ts).
 *
 * Runs against the surfnet in PULL_E2E_RPC and skips without it. It uses
 * Surfpool's cheatcodes, so a surfnet only, never devnet itself: on a fresh
 * one, set PULL_E2E_PROGRAM_SO to the built program, which the test loads
 * with Metaplex's and Meteora's mainnet programs and Bench's devnet DAMM v2
 * config from the fixtures; a surfnet that has them already works too (after
 * the other e2e tests in the same run, as CI runs them). The global settings
 * are created if missing; if they exist, the test makes its own key their
 * admin, then sets its own bench_payer, approval key and treasury. The settle
 * job settles whatever it finds on the surfnet, so the test only asserts what
 * became of its own tokens. It never moves the surfnet's clock.
 *
 *   PULL_E2E_RPC=http://127.0.0.1:8899 \
 *   PULL_E2E_PROGRAM_SO=anchor/target/deploy/bench.so npm run test:e2e
 */
import "@/app/lib/server/test-env";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  decompileTransactionMessage,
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
  type Instruction,
  type KeyPairSigner,
  type Signature,
  type Transaction,
  createSignerFromKeyPair,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  FEES_CLAIMED_EVENT_DISCRIMINATOR,
  FEES_COLLECTED_EVENT_DISCRIMINATOR,
  fetchGlobal,
  fetchMaybeLaunchRecord,
  fetchMaybeTokenState,
  findBenchFeesPda,
  findGlobalPda,
  findTokenStatePda,
  getFeesClaimedEventDecoder,
  getFeesCollectedEventDecoder,
  getInitializeGlobalInstructionAsync,
  getOpenLaunchesInstructionAsync,
  getPulledEventDecoder,
  getReseededEventDecoder,
  getSetApprovalSignerInstruction,
  getAcceptBenchPayerInstruction,
  getSetBenchPayerInstruction,
  getSetDammConfigInstructionAsync,
  getSetTemplateInstructionAsync,
  getSetTreasuryInstructionAsync,
  PULLED_EVENT_DISCRIMINATOR,
  RESEEDED_EVENT_DISCRIMINATOR,
  SalePhase,
  type FeesClaimedEvent,
  type FeesCollectedEvent,
  type PulledEvent,
  type ReseededEvent,
} from "@/app/generated/bench";
import {
  createFeeChainReader,
  loadClaimable,
  type Claimable,
} from "@/app/lib/claim-fees/chain";
import {
  claimFees,
  ClaimFeesRequestError,
  type AskedClaim,
  type ClaimFeesOutcome,
} from "@/app/lib/claim-fees/client";
import { decodeDammPool, decodeDammPosition } from "@/app/lib/damm-pool";
import { findLaunchAddresses } from "@/app/lib/launch-addresses";
import { launchTemplate } from "@/app/lib/launch-template";
import { trustedWithLamports } from "@/app/lib/market/numbers";
import { approvalExpiry, pullKeyChallenge } from "@/app/lib/pull-keys/encoding";
import {
  createSoftwarePasskey,
  type SoftwarePasskey,
} from "@/app/lib/pull-keys/software-passkey.dev";
import { buildRegisterPullKeyTransaction } from "@/app/lib/pull-keys/transactions";
import {
  createPullChainReader,
  loadPullInput,
  readPullKeysState,
} from "@/app/lib/pull/chain";
import {
  pullLiquidity,
  PullRequestError,
  type FetchLike,
  type PullInput,
  type PullOutcome,
  type PullPageConfig,
} from "@/app/lib/pull/client";
import { PULL_FEE_LAMPORTS } from "@/app/lib/pull/transactions";
import type { MessageSigner } from "@/app/lib/server/bench-payer";
import {
  createSenderRpc,
  sendBenchTransaction,
} from "@/app/lib/server/bench-sender";
import {
  fakeTurnkeyServer,
  fakeTurnkeyWalletDetails,
  fakeTurnkeyWalletSigner,
  fakeXUserId,
  registerFakeTurnkeyAccounts,
} from "@/app/lib/server/fake-turnkey.dev";
import {
  handleClaimFeesPrepare,
  handleClaimFeesRelay,
  type ClaimFeesHandlerDependencies,
} from "@/app/lib/server/claim-fees-handlers";
import { createClaimFeesRpc } from "@/app/lib/server/claim-fees-runtime";
import { createChainHistory } from "@/app/lib/server/chain-history";
import { indexTokens } from "@/app/lib/server/index-tokens";
import {
  createIndexDependencies,
  readFinalizedVaults,
} from "@/app/lib/server/index-tokens-runtime";
import { buildCloseSaleInstruction } from "@/app/lib/server/launch-chain";
import {
  launchToken,
  payOutToken,
  settleSales,
  type LauncherDependencies,
  type TokenRef,
} from "@/app/lib/server/launcher";
import {
  createLauncherDependencies,
  createSettleDependencies,
} from "@/app/lib/server/launcher-runtime";
import { createFakePermanentStorage } from "@/app/lib/server/permanent-storage-fake.dev";
import {
  benchEventsOf,
  benchInstructionsAt,
  collectionAmounts,
  readBenchActions,
} from "@/app/lib/server/program-actions";
import { handlePullRelay } from "@/app/lib/server/pull-handler";
import { relayPullKeyTransaction } from "@/app/lib/server/pull-key-relay";
import {
  createPullRpc,
  createPullSubmitter,
} from "@/app/lib/server/pull-runtime";
import {
  buildCollectFeesInstruction,
  collectFees,
} from "@/app/lib/server/pull-upkeep";
import { checkPull, pullVerdict } from "@/app/lib/server/pull-watch";
import { createRelayRpc } from "@/app/lib/server/relay-rpc";
import {
  createAccountReader,
  TOKEN_METADATA_PROGRAM_ADDRESS,
} from "@/app/lib/server/token-chain";
import { syncTokenEvents } from "@/app/lib/server/token-events";
import { readFinalizedLaunch } from "@/app/lib/server/token-events-runtime";
import { createMemoryTokenEventStore } from "@/app/lib/server/token-events-store";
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
  findTraderAccounts,
  getFundTraderInstructions,
  getOutsidePositionInstructions,
  getSwapInstruction,
  tokenOnlyLiquidity,
  tokensToMinimum,
  type PoolRef,
} from "../../scripts/lib/damm-trades";
import {
  BENCH_DEVNET_DAMM_CONFIG,
  writeAccount,
  writeDammFixtures,
  writeProgram,
} from "../../scripts/lib/surfnet";

const RPC = process.env.PULL_E2E_RPC;
const PROGRAM_SO = process.env.PULL_E2E_PROGRAM_SO;
const METAPLEX_SO =
  process.env.PULL_E2E_METAPLEX_SO ??
  "anchor/programs/bench/tests/fixtures/mpl_token_metadata.so";
/** The origin the test's global settings name on a fresh surfnet (as the other e2e tests). */
const FRESH_ORIGIN = "http://localhost:3002";
const TIMEOUT_MS = 240_000;
const SOL = 1_000_000_000n;
/** The template every token launches with: a starting market cap of 50 SOL. */
const TEMPLATE = launchTemplate(50n * SOL);
/** The deposits into the two owners' trusted sales. */
const DEPOSIT_FIRST = 20_000_000n;
const DEPOSIT_SECOND = 10_000_000n;
/** What a holder buys of the first owner's token before each of its pulls. */
const BUY_FIRST = 2n * SOL;
const BUY_AGAIN = SOL;
/**
 * Around the second owner's pull: a holder's buy, and an outsider's, who puts
 * the tokens they bought into a position of their own with SOL of their own.
 * Large against the 50 SOL the template starts at, so that the outsider's
 * liquidity can take the half of the vault the price drop may sell.
 */
const BUY_HOLDER = 150n * SOL;
const BUY_OUTSIDER = 40n * SOL;
const OUTSIDER_SOL_SIDE = 100n * SOL;
/**
 * The third owner's token, whose fees leave the position without a pull. Its
 * deposit is small: the presale buy's fee alone is less than an empty wallet
 * can be paid. Then a holder buys three times: before the owner's first
 * claim; for the settle job, enough that Bench's half of the fee (0.6% of the
 * buy) is more than the 0.05 SOL the job forwards from; and once more, before
 * the owner's claim of what waited.
 */
const DEPOSIT_THIRD = 10_000_000n;
const BUY_THIRD = 3n * SOL;
const BUY_FOR_BENCH = 10n * SOL;
const BUY_SINCE = SOL;
/** A claim's fee: Bench's payer's signature and the owner's, with no priority fee. */
const CLAIM_FEE = 10_000n;
/** The Clock sysvar: unix_timestamp is the i64 at bytes 32..40. */
const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111" as Address;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const CLOSE_COMPUTE_UNIT_LIMIT = 30_000;
const SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;

const suite = RPC ? describe : describe.skip;

suite(
  "the pull and the fee claims end to end: through the browser's code and Bench's relays, then the restart, the collection and the forwarding through the settle job (version 1, real DAMM v2)",
  () => {
    const rpc = createSolanaRpc(RPC ?? "http://127.0.0.1:8899");
    const atConfirmed = { commitment: "confirmed" } as const;
    let payer: MessageSigner;
    let approvalKey: MessageSigner;
    let admin: KeyPairSigner;
    let treasury: Address;
    let benchFees: Address;
    /** What an account without data must hold at least, at this cluster's rent. */
    let rentMinimum = 0n;
    /** Bench's origin as the global settings name it: the passkeys are made for it. */
    let origin = FRESH_ORIGIN;
    const storage = createFakePermanentStorage();
    const run = randomUUID().slice(0, 8);
    /** Numbers from a random range, so runs on one surfnet don't collide. */
    let nextNumber = randomInt(10_000_000, 90_000_000);
    /** Signatures of what this test saw confirmed, to check they were all version 1. */
    const sent: Signature[] = [];

    /** This run's members (memory only), their signers and passkeys, and who is connected to whom. */
    const members = new Map<string, OpeningMember>();
    const signers = new Map<string, KeyPairSigner>();
    const passkeys = new Map<string, SoftwarePasskey>();
    const pairs = new Set<string>();
    const pairKey = (a: string, b: string) => [a, b].sort().join(":");
    /** Three owners and one depositor, connected to each of them. */
    const ids = { first: "", second: "", third: "", depositor: "" };
    const mints = new Map<string, Address>();
    /** Not members: wallets that trade on the pools, as anyone can. */
    let holder: KeyPairSigner;
    let outsider: KeyPairSigner;
    /** The first owner's first pull as their browser sent it, to send it again. */
    let firstPullWire = "";
    /** What the second owner's restart made, which waits for their next pull. */
    let waiting = 0n;
    /** The third owner's first claim as Bench prepared it and as they signed it, to send it again. */
    let firstClaimWire = "";
    /** A holder's sell placed just before the first owner's last pull, and that pull. */
    const staged = { sell: "" as Signature, pull: "" as Signature };
    /** What Bench's program did on this run's tokens, as the reader stores it (build step 8). */
    const eventStore = createMemoryTokenEventStore();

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

    /** Instructions in one version 1 transaction paid by `signer`, budget measured by simulation. */
    async function send(
      signer: KeyPairSigner,
      ...instructions: Instruction[]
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
          (m) => appendTransactionMessageInstructions(instructions, m),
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

    /** A token account's amount; 0 if it doesn't exist. */
    async function tokenAmount(address: Address): Promise<bigint> {
      const found = await account(address);
      if (!found || found.data.length < 72) return 0n;
      return getU64Decoder().decode(found.data, 64);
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
          `${programId} isn't on this surfnet: on a fresh one, set PULL_E2E_PROGRAM_SO`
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
      const xUserId = fakeXUserId(`pull_${run}_${name}`);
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
    const sender = () => ({ rpc: createSenderRpc(RPC!), benchPayer: payer });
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

    /** The member signs the transaction with their wallet, as their browser does through Turnkey. */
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

    const addresses = (ownerId: string) =>
      findLaunchAddresses({
        mint: mints.get(ownerId)!,
        dammConfig: BENCH_DEVNET_DAMM_CONFIG,
      });

    async function launchRecord(ownerId: string) {
      const a = await addresses(ownerId);
      const record = await fetchMaybeLaunchRecord(
        rpc,
        a.launchRecord,
        atConfirmed
      );
      if (!record.exists) throw new Error("no launch record");
      return record.data;
    }

    /** The token's pool and the program's position in it, as DAMM v2 holds them. */
    async function market(ownerId: string) {
      const a = await addresses(ownerId);
      return {
        pool: decodeDammPool((await account(a.pool))!.data),
        position: decodeDammPosition((await account(a.position))!.data),
        vault: await tokenAmount(a.tokenVault),
        /** What the pool holds in SOL, Meteora's own share of the fees included. */
        poolSol: await tokenAmount(a.dammTokenBVault),
      };
    }

    const poolRef = async (ownerId: string): Promise<PoolRef> => ({
      mint: mints.get(ownerId)!,
      pool: (await addresses(ownerId)).pool,
    });

    /** The owner registers a passkey as their pull key, through Bench's builder and relay. */
    async function registerPullKey(ownerId: string) {
      const passkey = await createSoftwarePasskey(origin);
      // From the surfnet's clock, as Bench's pages take it from the chain.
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
      passkeys.set(ownerId, passkey);
    }

    /**
     * From an opened token to a live one: a deposit, the owner's pull key,
     * `close_sale` signed by the owner and paid by Bench's payer, then the
     * launcher's launch and payout.
     */
    async function goLive(ownerId: string, amount: bigint) {
      await deposit(ids.depositor, ownerId, amount);
      await registerPullKey(ownerId);
      const closed = await sendBenchTransaction(
        {
          instructions: [await buildCloseSaleInstruction(walletOf(ownerId))],
          signers: [signerOf(ownerId)],
          computeUnitLimit: CLOSE_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          landed: async () => false,
        },
        sender()
      );
      if (closed.status !== "confirmed")
        throw new Error(`the sale didn't close: ${closed.status}`);
      sent.push(closed.signature);
      clock = await chainNow();
      expect(await launchToken(tokenRef(ownerId), await launcher())).toEqual({
        status: "launched",
      });
      expect(await payOutToken(tokenRef(ownerId), await launcher())).toEqual({
        status: "complete",
        paid: 1,
      });
      expect((await tokenState(ownerId)).phase).toBe(SalePhase.Live);
    }

    // ------------------------------------------------------------ trading

    /** A wallet outside Bench with SOL to trade with (the surfnet's cheatcode: more than an airdrop gives). */
    async function trader(sol: bigint): Promise<KeyPairSigner> {
      const wallet = await generateKeyPairSigner();
      await writeAccount(RPC!, wallet.address, {
        owner: SYSTEM_PROGRAM,
        data: new Uint8Array(0),
        lamports: sol * SOL,
      });
      return wallet;
    }

    /** What a trader holds of an owner's token. */
    const held = async (wallet: KeyPairSigner, ownerId: string) =>
      tokenAmount(
        (await findTraderAccounts(wallet.address, mints.get(ownerId)!)).tokens
      );

    /** The trader buys an owner's token for `amount` lamports; returns the tokens bought. */
    async function buy(wallet: KeyPairSigner, ownerId: string, amount: bigint) {
      const ref = await poolRef(ownerId);
      const before = await held(wallet, ownerId);
      await send(
        wallet,
        ...(await getFundTraderInstructions({
          trader: wallet,
          mint: ref.mint,
          lamports: amount,
        })),
        await getSwapInstruction(ref, { trader: wallet, side: "buy", amount })
      );
      return (await held(wallet, ownerId)) - before;
    }

    /** The trader sells `amount` base units of an owner's token. */
    async function sell(
      wallet: KeyPairSigner,
      ownerId: string,
      amount: bigint
    ): Promise<Signature> {
      return await send(
        wallet,
        await getSwapInstruction(await poolRef(ownerId), {
          trader: wallet,
          side: "sell",
          amount,
        })
      );
    }

    // ------------------------------------------------------------ the pull

    /** What every page loads: public values only (`GET /api/pull/config`). No Jito on a surfnet, so no tip. */
    const pageConfig = (): PullPageConfig => ({
      programId: BENCH_PROGRAM_ADDRESS,
      benchPayer: payer.address,
      rpId: new URL(origin).hostname,
      origin,
      tip: null,
    });

    /** What the owner's page has loaded from the chain, before the owner decides. */
    const page = (ownerId: string) =>
      loadPullInput(
        createPullChainReader(RPC!),
        pageConfig(),
        walletOf(ownerId)
      );

    /** Every pull this run's relay handed to the cluster. */
    const submitted: Signature[] = [];

    /**
     * Bench, as the owner's browser reaches it: `POST /api/pull/relay` for
     * the member signed in, with the relay as the app wires it for a cluster
     * without Jito (pull-runtime.ts), on this surfnet.
     */
    const bench =
      (ownerId: string, posted?: (transaction: string) => void): FetchLike =>
      async (path, init) => {
        if (posted)
          posted(
            (JSON.parse(String(init.body)) as { transaction: string })
              .transaction
          );
        const pullRpc = createPullRpc(RPC!);
        const submitter = createPullSubmitter("plain", pullRpc);
        return handlePullRelay(new Request(new URL(path, origin), init), {
          sameOrigin: () => true,
          sessionUser: async () => ({
            id: ownerId,
            xUserId: members.get(ownerId)!.xUserId,
          }),
          isNetworkMember: async () => true,
          dependencies: async () => ({
            accounts: createAccountReader(RPC!),
            memberWallet: async (id) => walletOf(id),
            allow: () => true,
            benchPayer: payer,
            rpc: pullRpc,
            submitter: {
              submit: async (submission) => {
                submitted.push(submission.signature);
                return submitter.submit(submission);
              },
            },
            tip: false,
          }),
        });
      };

    /**
     * The owner pulls from `input`, as their browser does: passkey, wallet,
     * then Bench. The approval's expiry follows the surfnet's clock as the
     * page read it (`input.chainTime`), whatever the machine's clock says.
     */
    async function pullFrom(
      ownerId: string,
      input: PullInput,
      posted?: (transaction: string) => void
    ): Promise<PullOutcome> {
      clock = await chainNow();
      return pullLiquidity(input, {
        approve: ({ challenge }) => passkeys.get(ownerId)!.assert(challenge),
        signTransaction: (wire) => signAsMember(ownerId, wire),
        fetch: bench(ownerId, posted),
      });
    }

    /**
     * The owner's wallet holding exactly what a pull needs it to (the
     * page's own rule): its rent minimum and the fee. No Jito on a surfnet,
     * so no tip.
     */
    async function fundForPull(ownerId: string) {
      await writeAccount(RPC!, walletOf(ownerId), {
        owner: SYSTEM_PROGRAM,
        data: new Uint8Array(0),
        lamports: rentMinimum + PULL_FEE_LAMPORTS,
      });
    }

    /** A landed transaction's fee payer and the fee it paid, as the chain recorded them. */
    async function paidBy(
      signature: Signature
    ): Promise<{ feePayer: Address; fee: bigint }> {
      const found = await rpc
        .getTransaction(signature, {
          ...atConfirmed,
          encoding: "base64",
          maxSupportedTransactionVersion: 1,
        })
        .send();
      if (!found?.meta) throw new Error("the transaction isn't served");
      const transaction = getTransactionDecoder().decode(
        getBase64Encoder().encode(found.transaction[0])
      );
      return {
        feePayer: getCompiledTransactionMessageDecoder().decode(
          transaction.messageBytes
        ).staticAccounts[0],
        fee: BigInt(found.meta.fee),
      };
    }

    /** The owner pulls from what their page has loaded; the pull must land. */
    async function pull(
      ownerId: string,
      posted?: (transaction: string) => void
    ): Promise<Signature> {
      const loaded = await page(ownerId);
      if (loaded.status !== "ready")
        throw new Error(`the page has no pull ready: ${loaded.status}`);
      const outcome = await pullFrom(ownerId, loaded.input, posted);
      if (outcome.status !== "landed")
        throw new Error(`the pull didn't land: ${outcome.status}`);
      const signature = outcome.signature as Signature;
      sent.push(signature);
      return signature;
    }

    /** A landed transaction's log lines. */
    async function logsOf(signature: Signature): Promise<readonly string[]> {
      const transaction = await rpc
        .getTransaction(signature, {
          ...atConfirmed,
          encoding: "base64",
          maxSupportedTransactionVersion: 1,
        })
        .send();
      return transaction?.meta?.logMessages ?? [];
    }

    /** The one event with this discriminator among a transaction's logs (Anchor's `Program data:` lines). */
    async function eventOf<T>(
      signature: Signature,
      discriminator: ArrayLike<number>,
      decoder: { decode(bytes: Uint8Array): T }
    ): Promise<T> {
      const found = (await logsOf(signature))
        .filter((line) => line.startsWith("Program data: "))
        .map(
          (line) =>
            new Uint8Array(
              getBase64Encoder().encode(line.slice("Program data: ".length))
            )
        )
        .filter((bytes) =>
          Array.from(discriminator).every((byte, i) => bytes[i] === byte)
        );
      if (found.length !== 1)
        throw new Error(`expected one event, found ${found.length}`);
      return decoder.decode(found[0]);
    }
    const pulledEvent = (signature: Signature): Promise<PulledEvent> =>
      eventOf(signature, PULLED_EVENT_DISCRIMINATOR, getPulledEventDecoder());
    const reseededEvent = (signature: Signature): Promise<ReseededEvent> =>
      eventOf(
        signature,
        RESEEDED_EVENT_DISCRIMINATOR,
        getReseededEventDecoder()
      );

    const feesCollectedEvent = (
      signature: Signature
    ): Promise<FeesCollectedEvent> =>
      eventOf(
        signature,
        FEES_COLLECTED_EVENT_DISCRIMINATOR,
        getFeesCollectedEventDecoder()
      );
    const feesClaimedEvent = (
      signature: Signature
    ): Promise<FeesClaimedEvent> =>
      eventOf(
        signature,
        FEES_CLAIMED_EVENT_DISCRIMINATOR,
        getFeesClaimedEventDecoder()
      );

    /** Bench's sender as its jobs use it, noting what it hands to the cluster: the way to a job's own transactions. */
    function notingSender() {
      const noted: Signature[] = [];
      const base = sender();
      return {
        noted,
        sender: {
          ...base,
          rpc: {
            ...base.rpc,
            send: async (
              transaction: Parameters<typeof base.rpc.send>[0]
            ): Promise<void> => {
              noted.push(
                getSignatureFromTransaction(
                  getTransactionDecoder().decode(
                    getBase64Encoder().encode(transaction)
                  )
                )
              );
              await base.rpc.send(transaction);
            },
          },
        },
      };
    }

    /** Among what a job sent, the transaction that carries this event for `mint`; undefined if none does. */
    async function sentWith<T extends { mint: Address }>(
      signatures: readonly Signature[],
      read: (signature: Signature) => Promise<T>,
      mint: Address
    ): Promise<{ signature: Signature; event: T } | undefined> {
      for (const signature of new Set(signatures)) {
        const event = await read(signature).catch(() => undefined);
        if (event?.mint === mint) return { signature, event };
      }
      return undefined;
    }

    /** The settle job, as `npm run settle-sales -- --run` runs it. */
    async function settle(mode: "run" | "dry-run") {
      const lines: string[] = [];
      /** What the job's sender sent, to find a restart's or a collection's transaction. */
      const { noted: jobSent, sender: noting } = notingSender();
      clock = await chainNow();
      const report = await settleSales(
        {
          ...(await createSettleDependencies({
            benchPayer: payer,
            rpcUrl: RPC!,
            print: (line) => lines.push(line),
          })),
          sender: noting,
          now: () => clock,
        },
        mode === "run" ? { mode, maxLamports: SOL } : { mode }
      );
      console.log(lines.map((line) => `[e2e] ${line}`).join("\n"));
      return { report, jobSent };
    }

    // ------------------------------------------------------------ the fees

    /** What the owner's page shows before a claim: read by the browser's own reader, never through Bench. */
    async function claimable(ownerId: string): Promise<Claimable> {
      const found = await loadClaimable(
        createFeeChainReader(RPC!),
        BENCH_PROGRAM_ADDRESS,
        {
          owner: walletOf(ownerId),
          mint: mints.get(ownerId)!,
          pool: (await addresses(ownerId)).pool,
        }
      );
      if (!found) throw new Error("the page can't read the token's fees");
      return found;
    }

    /** How many claims this run's relay handed to the cluster. */
    let claimsSubmitted = 0;

    /**
     * Bench, as a member's browser reaches it for a claim: `POST
     * /api/claim-fees/prepare` and `/relay` for the member signed in, with
     * the routes' dependencies as the app wires them (claim-fees-runtime.ts),
     * on this surfnet.
     */
    const benchClaims =
      (memberId: string): FetchLike =>
      async (path, init) => {
        const claimRpc = createClaimFeesRpc(RPC!);
        const deps: ClaimFeesHandlerDependencies = {
          sameOrigin: () => true,
          sessionUser: async () => ({
            id: memberId,
            xUserId: members.get(memberId)!.xUserId,
          }),
          isNetworkMember: async () => true,
          dependencies: async () => ({
            accounts: createAccountReader(RPC!),
            memberWallet: async (id) => walletOf(id),
            allow: () => true,
            benchPayer: payer,
            rpc: {
              ...claimRpc,
              send: async (transaction) => {
                claimsSubmitted += 1;
                await claimRpc.send(transaction);
              },
            },
          }),
        };
        const request = new Request(new URL(path, origin), init);
        if (path === "/api/claim-fees/prepare")
          return handleClaimFeesPrepare(request, deps);
        if (path === "/api/claim-fees/relay")
          return handleClaimFeesRelay(request, deps);
        throw new Error(`Bench has no such route: ${path}`);
      };

    /**
     * What the member's page has read before a claim: their wallet, their
     * token and the pool in its launch record. A member without a launched
     * token has neither; Bench refuses their claim before anything is
     * checked, so their wallet stands in.
     */
    async function askedClaim(memberId: string): Promise<AskedClaim> {
      const wallet = walletOf(memberId);
      const mint = mints.get(memberId);
      const record = mint
        ? await launchRecord(memberId).catch(() => null)
        : null;
      return mint && record
        ? { wallet, mint, pool: record.pool }
        : { wallet, mint: wallet, pool: wallet };
    }

    /**
     * The member claims as their browser does: Bench prepares the claim,
     * their browser holds it to what they asked for, their wallet signs it,
     * Bench relays it. `signed` collects what they signed.
     */
    const claimFrom = async (memberId: string, signed: string[] = []) =>
      claimFees(await askedClaim(memberId), {
        fetch: benchClaims(memberId),
        signTransaction: async (wire) => {
          const wireSigned = await signAsMember(memberId, wire);
          signed.push(wireSigned);
          return wireSigned;
        },
      });

    /** The owner's claim, which must land. */
    async function claim(
      ownerId: string,
      signed?: string[]
    ): Promise<ClaimFeesOutcome & { signature: Signature }> {
      const outcome = await claimFrom(ownerId, signed);
      const signature = outcome.signature as Signature;
      sent.push(signature);
      return { ...outcome, signature };
    }

    /**
     * The code Bench refuses the member's claim with. A refused claim leaves
     * nothing signed by the member, nothing handed to the cluster and
     * nothing paid by Bench's payer.
     */
    async function claimRefusal(memberId: string): Promise<string> {
      const submittedBefore = claimsSubmitted;
      const payerBefore = await balance(payer.address);
      const signed: string[] = [];
      const refused = await claimFrom(memberId, signed).catch(
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(ClaimFeesRequestError);
      expect(signed).toEqual([]);
      expect(claimsSubmitted).toBe(submittedBefore);
      expect(await balance(payer.address)).toBe(payerBefore);
      return (refused as ClaimFeesRequestError).code;
    }

    /** A signed claim posted to Bench's relay as it is, for the member signed in: the code Bench refuses it with. */
    async function relayRefusal(memberId: string, wire: string) {
      const response = await benchClaims(memberId)("/api/claim-fees/relay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ transaction: wire }),
      });
      expect(response.ok).toBe(false);
      const answer = (await response.json()) as { error?: { code?: string } };
      return answer.error?.code;
    }

    beforeAll(async () => {
      // Bench's program, Metaplex, Meteora DAMM v2 and Bench's config: loaded
      // on a fresh surfnet, otherwise there.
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

      // The launch settings, unless an earlier run on this surfnet set them.
      await send(
        admin,
        await getSetDammConfigInstructionAsync({
          admin,
          dammConfig: BENCH_DEVNET_DAMM_CONFIG,
        })
      );
      let settings = (await fetchGlobal(rpc, global, atConfirmed)).data;
      if (!settings.templateFrozen)
        await send(
          admin,
          await getSetTemplateInstructionAsync({
            admin,
            startingMarketCap: TEMPLATE.startingMarketCap,
            sqrtMinPrice: TEMPLATE.sqrtMinPrice,
            feeSqrtPriceStepBps: TEMPLATE.feeSqrtPriceStepBps,
          })
        );
      if (!settings.launchesOpen) {
        // Launches open only once a treasury is set: that creates the
        // account Bench's half of the fees collects in. The first test sets
        // the one this suite forwards to.
        if (settings.treasury === "11111111111111111111111111111111")
          await send(
            admin,
            await getSetTreasuryInstructionAsync({
              admin,
              treasury: (await generateKeyPairSigner()).address,
            })
          );
        await send(admin, await getOpenLaunchesInstructionAsync({ admin }));
      }
      settings = (await fetchGlobal(rpc, global, atConfirmed)).data;
      origin = new TextDecoder().decode(
        Uint8Array.from(settings.passkeyOrigin).subarray(
          0,
          settings.passkeyOriginLen
        )
      );
      [benchFees] = await findBenchFeesPda();
      rentMinimum = await rpc.getMinimumBalanceForRentExemption(0n).send();

      // The members: three owners and a depositor connected to each. The
      // owners' tokens are opened by step 3's opener.
      ids.first = await addMember("first");
      ids.second = await addMember("second");
      ids.third = await addMember("third");
      ids.depositor = await addMember("depositor");
      const owners = [ids.first, ids.second, ids.third];
      for (const owner of owners) pairs.add(pairKey(owner, ids.depositor));
      await airdrop(walletOf(ids.depositor));
      for (const owner of owners) {
        const outcome = await openToken(owner, opening());
        if (outcome.status !== "opened")
          throw new Error(`the owner's token didn't open: ${outcome.status}`);
        mints.set(owner, (await tokenState(owner)).mint);
      }
      await goLive(ids.first, DEPOSIT_FIRST);
      await goLive(ids.second, DEPOSIT_SECOND);
      await goLive(ids.third, DEPOSIT_THIRD);

      holder = await trader(400n);
      outsider = await trader(400n);
    }, TIMEOUT_MS);

    test(
      "the admin sets the treasury, which brings the program's fee account up to its rent minimum",
      async () => {
        treasury = (await generateKeyPairSigner()).address;
        const adminBefore = await balance(admin.address);
        const feesBefore = await balance(benchFees);
        await send(
          admin,
          await getSetTreasuryInstructionAsync({ admin, treasury })
        );

        const [global] = await findGlobalPda();
        expect(
          (await fetchGlobal(rpc, global, atConfirmed)).data.treasury
        ).toBe(treasury);
        // The fee account holds its rent minimum at least; the admin paid
        // what it lacked, and the fee.
        const feesAfter = await balance(benchFees);
        expect(feesAfter >= rentMinimum).toBe(true);
        expect(adminBefore - (await balance(admin.address))).toBe(
          feesAfter - feesBefore + 5_000n
        );
        // The treasury itself is only named: nothing is paid to it yet.
        expect(await balance(treasury)).toBe(0n);
      },
      TIMEOUT_MS
    );

    test(
      "the owner pulls from their browser: one request to Bench, paid by their wallet, every SOL to it, the price at the pool's minimum and the position restarted",
      async () => {
        // A holder bought since the launch.
        const bought = await buy(holder, ids.first, BUY_FIRST);
        expect(bought > 0n).toBe(true);
        // The owner's wallet holds just what the page asks of it.
        await fundForPull(ids.first);

        const a = await addresses(ids.first);
        const before = await market(ids.first);
        expect(before.pool.sqrtPrice > before.pool.sqrtMinPrice).toBe(true);
        const loaded = await page(ids.first);
        expect(loaded.status).toBe("ready");
        if (loaded.status !== "ready") return;
        const counter = loaded.input.pullKeys.counter;
        // The page read the surfnet's clock and the wallet with the rest.
        expect(loaded.input.walletLamports).toBe(
          rentMinimum + PULL_FEE_LAMPORTS
        );
        expect(loaded.input.walletMinimum).toBe(rentMinimum);
        const chainTime = await chainNow();
        expect(
          loaded.input.chainTime <= chainTime &&
            loaded.input.chainTime > chainTime - 60n
        ).toBe(true);
        const ownerBefore = await balance(walletOf(ids.first));
        const payerBefore = await balance(payer.address);
        const feesBefore = await balance(benchFees);
        const saleVaultBefore = await balance(a.saleVault);

        const posted: string[] = [];
        const signature = await pull(ids.first, (wire) => posted.push(wire));
        // One request to Bench, and it is what landed.
        expect(posted.length).toBe(1);
        firstPullWire = posted[0];
        expect(submitted.at(-1)).toBe(signature);

        // The program's own account of it.
        const event = await pulledEvent(signature);
        expect(event.mint).toBe(mints.get(ids.first)!);
        expect(event.owner).toBe(walletOf(ids.first));
        expect(event.pulls).toBe(1);
        expect(event.restartPending).toBe(false);
        expect(event.kept).toBe(0n);
        expect(event.feesClaimed > 0n).toBe(true);
        expect(event.benchFees).toBe(event.feesClaimed / 2n);

        // The owner's wallet paid the fee, as the fee payer (two signatures
        // and the passkey check), and gained what the event says; Bench's
        // account got its half of the fees; Bench's payer ends where it
        // began: what it lent for the wrapped SOL account came back.
        expect(await paidBy(signature)).toEqual({
          feePayer: walletOf(ids.first),
          fee: PULL_FEE_LAMPORTS,
        });
        const ownerGained = (await balance(walletOf(ids.first))) - ownerBefore;
        expect(ownerGained).toBe(event.paid - PULL_FEE_LAMPORTS);
        expect((await balance(benchFees)) - feesBefore).toBe(event.benchFees);
        expect(await balance(payer.address)).toBe(payerBefore);
        // "Trusted with", as a page showed it before the pull: what the pull
        // would take out of the pool for the owner (app/lib/market/
        // numbers.ts). The pull paid exactly that, with the owner's half of
        // the fees and what waited for them in the token's SOL vault.
        const trusted = trustedWithLamports({
          pool: before.pool,
          position: before.position,
          vaultTokens: before.vault,
          restartPending: false,
        });
        const waited =
          saleVaultBefore > rentMinimum ? saleVaultBefore - rentMinimum : 0n;
        const fromPool =
          event.paid - (event.feesClaimed - event.benchFees) - waited;
        expect(fromPool).toBe(trusted);
        console.log(
          `[e2e] "trusted with" before the first pull: ${trusted} lamports; the pull paid exactly that from the pool`
        );
        // Everything buyers put in but the trading fees' other shares: the
        // deposit and the buy, less what they paid in fees, plus the owner's
        // part of those fees.
        const paidIn = DEPOSIT_FIRST + BUY_FIRST;
        expect(event.paid < paidIn).toBe(true);
        expect(event.paid > (paidIn * 98n) / 100n).toBe(true);
        console.log(
          `[e2e] the first pull paid the owner ${event.paid} of the ${paidIn} lamports buyers put in, ${PULL_FEE_LAMPORTS} of it back to the network as the fee; fees claimed ${event.feesClaimed}`
        );

        // The pool: exactly on its minimum price, holding no more SOL than
        // Meteora's own share of the fees; the token's SOL vault is back at
        // its rent; the wrapped-SOL account is gone again.
        const after = await market(ids.first);
        expect(after.pool.sqrtPrice).toBe(after.pool.sqrtMinPrice);
        expect(after.poolSol < before.poolSol / 50n).toBe(true);
        expect(await balance(a.saleVault)).toBe(
          saleVaultBefore > rentMinimum ? rentMinimum : saleVaultBefore
        );
        // The position: restarted with the vault's tokens, its anchor intact.
        expect(after.position.permanentLockedLiquidity).toBe(
          before.position.permanentLockedLiquidity
        );
        expect(after.position.unlockedLiquidity).toBe(event.restartLiquidity);
        expect(event.restartLiquidity > 0n).toBe(true);
        expect(after.vault < 1_000n).toBe(true);

        // The record and the keys: one pull, nothing owed, the counter moved.
        const record = await launchRecord(ids.first);
        expect(record.pulls).toBe(1);
        expect(record.restartPending).toBe(false);
        expect(record.lastPullAt > 0n).toBe(true);
        const keys = await readPullKeysState(
          createPullChainReader(RPC!),
          BENCH_PROGRAM_ADDRESS,
          walletOf(ids.first)
        );
        expect(keys?.counter).toBe(counter + 1n);
      },
      TIMEOUT_MS
    );

    test(
      "the same approval doesn't work twice: Bench's simulation refuses the pull sent again, and nothing is submitted",
      async () => {
        const submittedBefore = submitted.length;
        const payerBefore = await balance(payer.address);
        const response = await bench(ids.first)("/api/pull/relay", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ transaction: firstPullWire }),
        });
        expect(response.ok).toBe(false);
        const answer = (await response.json()) as {
          error?: { code?: string };
        };
        expect(answer.error?.code).toBe("simulation_failed");
        expect(submitted.length).toBe(submittedBefore);
        expect(await balance(payer.address)).toBe(payerBefore);
        expect((await launchRecord(ids.first)).pulls).toBe(1);
      },
      TIMEOUT_MS
    );

    test(
      "the token keeps trading: after another buy the owner pulls again",
      async () => {
        // At exactly the minimum the pool holds no SOL to sell into; buying
        // works, at the first cycle's starting price.
        const bought = await buy(holder, ids.first, BUY_AGAIN);
        expect(bought > 0n).toBe(true);
        const ownerBefore = await balance(walletOf(ids.first));

        const payerBefore = await balance(payer.address);
        const signature = await pull(ids.first);
        const event = await pulledEvent(signature);
        expect(event.pulls).toBe(2);
        expect(event.restartPending).toBe(false);
        const ownerGained = (await balance(walletOf(ids.first))) - ownerBefore;
        expect(ownerGained).toBe(event.paid - PULL_FEE_LAMPORTS);
        expect(await balance(payer.address)).toBe(payerBefore);
        expect(event.paid < BUY_AGAIN).toBe(true);
        expect(event.paid > (BUY_AGAIN * 98n) / 100n).toBe(true);

        const after = await market(ids.first);
        expect(after.pool.sqrtPrice).toBe(after.pool.sqrtMinPrice);
        expect(after.position.unlockedLiquidity > 0n).toBe(true);
        expect((await launchRecord(ids.first)).pulls).toBe(2);
      },
      TIMEOUT_MS
    );

    test(
      "into an outsider's liquidity the price drop stops above the minimum: the restart stays owed, and Bench refuses another pull",
      async () => {
        // A holder buys, then an outsider, who puts those tokens into a
        // position of their own at the current price, with SOL of their own.
        await buy(holder, ids.second, BUY_HOLDER);
        const tokens = await buy(outsider, ids.second, BUY_OUTSIDER);
        const ref = await poolRef(ids.second);
        const { pool } = await market(ids.second);
        // A little less than those tokens are worth, so rounding can't ask
        // for more than the outsider holds.
        const liquidity =
          (tokenOnlyLiquidity(tokens, pool.sqrtPrice, pool.sqrtMaxPrice) /
            100n) *
          99n;
        const position = await getOutsidePositionInstructions(ref, {
          owner: outsider,
          nftMint: await generateKeyPairSigner(),
          liquidity,
        });
        await send(
          outsider,
          ...(await getFundTraderInstructions({
            trader: outsider,
            mint: ref.mint,
            lamports: OUTSIDER_SOL_SIDE,
          })),
          ...position.instructions
        );
        expect(
          decodeDammPosition((await account(position.position))!.data)
            .unlockedLiquidity
        ).toBe(liquidity);

        await fundForPull(ids.second);
        const before = await market(ids.second);
        const ownerBefore = await balance(walletOf(ids.second));
        const payerBefore = await balance(payer.address);
        const signature = await pull(ids.second);
        const event = await pulledEvent(signature);
        expect(event.restartPending).toBe(true);
        expect(event.restartLiquidity).toBe(0n);
        expect(await balance(payer.address)).toBe(payerBefore);

        // The drop sold the half of the vault it may, into the outsider's
        // liquidity: the price is still above the minimum, the position holds
        // only its anchor, and the other half waits in the vault.
        const after = await market(ids.second);
        expect(after.pool.sqrtPrice > after.pool.sqrtMinPrice).toBe(true);
        expect(after.pool.sqrtPrice < before.pool.sqrtPrice).toBe(true);
        expect(after.position.unlockedLiquidity).toBe(0n);
        expect(after.position.permanentLockedLiquidity).toBe(
          before.position.permanentLockedLiquidity
        );
        expect(after.vault > 0n).toBe(true);
        const offered = (after.vault + event.tokensSold) / 2n;
        expect(event.tokensSold).toBe(offered);
        // The owner got more than buyers put into Bench's own position: the
        // drop took SOL from the outsider's too.
        const ownerGained = (await balance(walletOf(ids.second))) - ownerBefore;
        expect(ownerGained).toBe(event.paid - PULL_FEE_LAMPORTS);
        expect(event.paid > BUY_HOLDER).toBe(true);
        // And "trusted with" counted it before the pull: the pool paid out
        // exactly that, besides the fees the pull claimed, though the drop
        // stopped short of the minimum.
        expect(before.poolSol - after.poolSol - event.feesClaimed).toBe(
          trustedWithLamports({
            pool: before.pool,
            position: before.position,
            vaultTokens: before.vault,
            restartPending: false,
          })
        );
        console.log(
          `[e2e] the pull into outside liquidity paid the owner ${event.paid} lamports; the drop sold ${event.tokensSold} tokens`
        );

        const record = await launchRecord(ids.second);
        expect(record.restartPending).toBe(true);
        expect(record.pulls).toBe(1);

        // The owner's page offers no pull now, and one sent anyway is
        // refused by Bench before anything is simulated or signed.
        const loaded = await page(ids.second);
        expect(loaded.status).toBe("restart-pending");
        const keys = await readPullKeysState(
          createPullChainReader(RPC!),
          BENCH_PROGRAM_ADDRESS,
          walletOf(ids.second)
        );
        const submittedBefore = submitted.length;
        const refused = await pullFrom(ids.second, {
          config: pageConfig(),
          owner: walletOf(ids.second),
          mint: ref.mint,
          pool: ref.pool,
          pullKeys: keys!,
          lifetime: (await rpc.getLatestBlockhash(atConfirmed).send()).value,
          chainTime: await chainNow(),
          walletLamports: await balance(walletOf(ids.second)),
          walletMinimum: rentMinimum,
        }).catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(PullRequestError);
        expect((refused as PullRequestError).code).toBe("restart_pending");
        expect(submitted.length).toBe(submittedBefore);
        expect((await launchRecord(ids.second)).pulls).toBe(1);
      },
      TIMEOUT_MS
    );

    test(
      "the settle job forwards Bench's share of the fees to the treasury, and leaves the restart alone while the price is far from the minimum",
      async () => {
        const [global] = await findGlobalPda();
        expect(
          (await fetchGlobal(rpc, global, atConfirmed)).data.treasury
        ).toBe(treasury);
        const collected = (await balance(benchFees)) - rentMinimum;
        expect(collected > 0n).toBe(true);
        const vaultBefore = (await market(ids.second)).vault;

        // A dry run reports both and sends nothing.
        const dry = await settle("dry-run");
        expect(dry.report.stopped).toBeUndefined();
        expect(dry.report.pendingRestarts).toBeGreaterThanOrEqual(1);
        expect(dry.report.feesCollectedLamports).toBe(collected);
        expect(dry.report.feesSweptLamports).toBe(0n);
        expect(dry.jobSent).toEqual([]);
        expect(await balance(treasury)).toBe(0n);

        const { report } = await settle("run");
        expect(report.stopped).toBeUndefined();
        // The restart: the program's own answer is "not yet".
        expect(report.pendingRestarts).toBeGreaterThanOrEqual(1);
        expect(report.restartsWaiting).toBeGreaterThanOrEqual(1);
        expect(report.reseedFailures).toEqual({});
        expect((await launchRecord(ids.second)).restartPending).toBe(true);
        expect((await market(ids.second)).vault).toBe(vaultBefore);
        // The fees: everything above the account's rent minimum. The run
        // collects first, where Bench's half of a position's fees has
        // reached 0.01 SOL: none of this test's tokens holds that much yet,
        // and whatever another token on this surfnet brought in is forwarded
        // with the rest.
        expect(report.collectionFailures).toEqual({});
        const forwarded = collected + report.collectionLamports;
        expect(report.feesSweptLamports).toBe(forwarded);
        expect(report.sweepFailure).toBeUndefined();
        expect(await balance(treasury)).toBe(forwarded);
        expect(await balance(benchFees)).toBe(rentMinimum);

        // Nothing is left to forward: the next run sends no sweep.
        const again = await settle("run");
        expect(again.report.collections).toBe(0);
        expect(again.report.feesSweptLamports).toBe(0n);
        expect(again.report.sweepFailure).toBeUndefined();
        expect(await balance(treasury)).toBe(forwarded);
      },
      TIMEOUT_MS
    );

    test(
      "while the restart is owed, the fees still leave the position: Bench collects its half, and the owner claims theirs from their browser",
      async () => {
        const a = await addresses(ids.second);
        const mint = mints.get(ids.second)!;
        // The pull's price drop paid the pool's fee like any trade, and the
        // anchor, all that is left in the position, earned its share of it.
        // Far less than the settle job collects for: it left it alone above.
        const shown = await claimable(ids.second);
        expect(shown.fees > 0n).toBe(true);
        expect(shown.bench).toBe(shown.fees / 2n);
        expect(shown.waiting).toBe(0n);
        expect(shown.owner).toBe(shown.fees - shown.bench);
        const before = await market(ids.second);
        const feesBefore = await balance(benchFees);
        const ownerBefore = await balance(walletOf(ids.second));
        const payerBefore = await balance(payer.address);

        // Bench's collection, as the job sends one, here for any amount.
        const { noted, sender: noting } = notingSender();
        expect(
          await collectFees(
            mint,
            { accounts: createAccountReader(RPC!), sender: noting },
            { minLamports: 1n }
          )
        ).toEqual({ status: "collected", lamports: shown.bench });
        const collection = await sentWith(noted, feesCollectedEvent, mint);
        expect(collection).toBeDefined();
        if (!collection) return;
        sent.push(collection.signature);
        expect(collection.event.feesClaimed).toBe(shown.fees);
        expect(collection.event.benchFees).toBe(shown.bench);
        expect(collection.event.kept).toBe(shown.fees - shown.bench);

        // Bench's half is in the program's account, the owner's half waits
        // in the token's SOL vault, and the owner's wallet didn't move.
        // Bench's payer paid the fee and its priority fee, nothing else:
        // what it lent for the wrapped SOL account came back.
        expect((await balance(benchFees)) - feesBefore).toBe(shown.bench);
        expect((await balance(a.saleVault)) - rentMinimum).toBe(
          shown.fees - shown.bench
        );
        expect(await balance(walletOf(ids.second))).toBe(ownerBefore);
        const spent = payerBefore - (await balance(payer.address));
        expect(spent >= 5_000n && spent <= 205_000n).toBe(true);
        // The market is as it was, and the restart is still owed.
        const between = await market(ids.second);
        expect(between.pool.sqrtPrice).toBe(before.pool.sqrtPrice);
        expect(between.pool.liquidity).toBe(before.pool.liquidity);
        expect(between.position.unlockedLiquidity).toBe(0n);
        expect(between.position.permanentLockedLiquidity).toBe(
          before.position.permanentLockedLiquidity
        );
        expect(between.vault).toBe(before.vault);
        expect((await launchRecord(ids.second)).restartPending).toBe(true);
        // A second collection has nothing to bring Bench: nothing is sent.
        expect(
          await collectFees(
            mint,
            { accounts: createAccountReader(RPC!), sender: noting },
            { minLamports: 1n }
          )
        ).toEqual({ status: "below-threshold", lamports: 0n });

        // The owner's page: no fees in the position any more, their half
        // waiting. Their claim pays exactly that, with one signature and no
        // passkey, and Bench's payer pays the fee only.
        const waitingNow = await claimable(ids.second);
        expect(waitingNow.fees).toBe(0n);
        expect(waitingNow.bench).toBe(0n);
        expect(waitingNow.waiting).toBe(shown.fees - shown.bench);
        expect(waitingNow.owner).toBe(waitingNow.waiting);
        expect(waitingNow.payable).toBe(true);
        const feesBetween = await balance(benchFees);
        const payerBetween = await balance(payer.address);
        const outcome = await claim(ids.second);
        expect(outcome.payout).toEqual({ owner: waitingNow.owner, bench: 0n });
        const event = await feesClaimedEvent(outcome.signature);
        expect(event.mint).toBe(mint);
        expect(event.owner).toBe(walletOf(ids.second));
        expect(event.feesClaimed).toBe(0n);
        expect(event.benchFees).toBe(0n);
        expect(event.paid).toBe(waitingNow.owner);
        expect((await balance(walletOf(ids.second))) - ownerBefore).toBe(
          waitingNow.owner
        );
        expect(await balance(benchFees)).toBe(feesBetween);
        expect(await balance(a.saleVault)).toBe(rentMinimum);
        expect(payerBetween - (await balance(payer.address))).toBe(CLAIM_FEE);
        console.log(
          `[e2e] while the restart was owed, the anchor's fees were ${shown.fees} lamports: Bench collected ${shown.bench}, the owner claimed ${waitingNow.owner}`
        );

        // Neither touched the restart: it is still owed, and no pull is offered.
        const after = await market(ids.second);
        expect(after.pool.sqrtPrice).toBe(before.pool.sqrtPrice);
        expect(after.position.unlockedLiquidity).toBe(0n);
        expect(after.vault).toBe(before.vault);
        expect((await launchRecord(ids.second)).restartPending).toBe(true);
        expect((await page(ids.second)).status).toBe("restart-pending");
      },
      TIMEOUT_MS
    );

    test(
      "once holders have sold the price down, the settle job finishes the restart: exactly on the minimum, the vault's tokens in the owner's position",
      async () => {
        const a = await addresses(ids.second);
        const left = (await market(ids.second)).vault;
        // What a sale must still bring: more than the 0.1% of the vault the
        // restart's own finishing sell may be.
        const needed = tokensToMinimum((await market(ids.second)).pool);
        expect(needed > left / 1_000n).toBe(true);
        expect((await held(holder, ids.second)) > needed).toBe(true);

        // Halfway there, the restart is still refused.
        await sell(holder, ids.second, needed / 2n);
        const early = await settle("run");
        expect(early.report.restartsWaiting).toBeGreaterThanOrEqual(1);
        expect((await launchRecord(ids.second)).restartPending).toBe(true);

        // Close enough: what's missing is less than 0.1% of the vault.
        const gap = left / 5_000n;
        await sell(
          holder,
          ids.second,
          tokensToMinimum((await market(ids.second)).pool) - gap
        );
        const saleVaultBefore = await balance(a.saleVault);
        const payerBefore = await balance(payer.address);
        const { report, jobSent } = await settle("run");
        expect(report.stopped).toBeUndefined();
        expect(report.reseeded).toBeGreaterThanOrEqual(1);
        expect(report.reseedFailures).toEqual({});

        const after = await market(ids.second);
        expect(after.pool.sqrtPrice).toBe(after.pool.sqrtMinPrice);
        expect(after.position.unlockedLiquidity > 0n).toBe(true);
        expect(after.vault < 1_000n).toBe(true);
        const record = await launchRecord(ids.second);
        expect(record.restartPending).toBe(false);
        expect(record.pulls).toBe(1);

        // The restart's own transaction: the finishing sell was within its
        // cap, and what it made waits in the token's SOL vault.
        let event: ReseededEvent | undefined;
        for (const signature of jobSent) {
          const found = await reseededEvent(signature).catch(() => undefined);
          if (found?.mint === mints.get(ids.second)!) {
            event = found;
            sent.push(signature);
          }
        }
        expect(event).toBeDefined();
        if (!event) return;
        expect(event.tokensSold <= left / 1_000n).toBe(true);
        expect(event.restartLiquidity).toBe(after.position.unlockedLiquidity);
        waiting = (await balance(a.saleVault)) - saleVaultBefore;
        expect(waiting).toBe(event.lamports);
        expect(waiting > 0n).toBe(true);
        // Bench's payer paid the fee and its priority fee, nothing else.
        const spent = payerBefore - (await balance(payer.address));
        expect(spent >= 5_000n && spent < 100_000n).toBe(true);
        console.log(
          `[e2e] the restart sold ${event.tokensSold} of ${left} vault tokens for ${waiting} lamports and cost Bench's payer ${spent} lamports`
        );

        // Nothing is owed any more: the next run finds no restart of this token.
        const next = await settle("run");
        expect(next.report.reseedFailures).toEqual({});
        expect((await launchRecord(ids.second)).restartPending).toBe(false);
      },
      TIMEOUT_MS
    );

    test(
      "the owner can pull again, and gets what the restart's finishing sell made",
      async () => {
        const a = await addresses(ids.second);
        expect((await page(ids.second)).status).toBe("ready");
        await buy(holder, ids.second, BUY_AGAIN);
        const ownerBefore = await balance(walletOf(ids.second));
        const payerBefore = await balance(payer.address);

        const signature = await pull(ids.second);
        const event = await pulledEvent(signature);
        expect(event.pulls).toBe(2);
        expect(event.restartPending).toBe(false);
        const ownerGained = (await balance(walletOf(ids.second))) - ownerBefore;
        expect(ownerGained).toBe(event.paid - PULL_FEE_LAMPORTS);
        expect(await balance(payer.address)).toBe(payerBefore);
        // What waited, and the new buy less fees. The outsider's position
        // is still in the pool and took its part of the buy; the pull's
        // price drop sold it back out, at the pool's fee.
        expect(event.tokensSold > 0n).toBe(true);
        expect(event.paid > waiting + (BUY_AGAIN * 96n) / 100n).toBe(true);
        expect(event.paid < waiting + BUY_AGAIN).toBe(true);
        console.log(
          `[e2e] the pull after the restart paid the owner ${event.paid} lamports: ${waiting} had waited, a holder had bought for ${BUY_AGAIN}`
        );
        expect(await balance(a.saleVault)).toBe(rentMinimum);

        const after = await market(ids.second);
        expect(after.pool.sqrtPrice).toBe(after.pool.sqrtMinPrice);
        expect(after.position.unlockedLiquidity > 0n).toBe(true);
      },
      TIMEOUT_MS
    );

    test(
      "Bench refuses a claim that can't pay before anything is signed: an empty wallet that would end below its rent minimum, less than a claim's fee, and a member without a token",
      async () => {
        // The third owner's token has only launched. Its position earned the
        // presale buy's fee, and half of that is the owner's: more than a
        // claim costs Bench, but their wallet has never held a lamport
        // (Bench pays for everything they send), and Solana lets no payment
        // leave a wallet below its rent minimum.
        const shown = await claimable(ids.third);
        expect(shown.fees > 0n).toBe(true);
        expect(shown.owner > CLAIM_FEE).toBe(true);
        expect(shown.owner < rentMinimum).toBe(true);
        expect(shown.walletLamports).toBe(0n);
        // The page knows it, with the reason Bench will give.
        expect(shown.payable).toBe(false);
        expect(shown.refusal).toBe("owner_below_rent");
        expect(await claimRefusal(ids.third)).toBe("owner_below_rent");

        // The first owner pulled everything twice. What their position
        // holds is the fee of the last pull's price drop, on the little SOL
        // the anchor held: less than the fee Bench would pay for a claim.
        const little = await claimable(ids.first);
        expect(little.owner > 0n).toBe(true);
        expect(little.owner < CLAIM_FEE).toBe(true);
        expect(little.refusal).toBe("below_minimum");
        expect(await claimRefusal(ids.first)).toBe("below_minimum");

        // The depositor is a member without a token of their own.
        expect(await claimRefusal(ids.depositor)).toBe("no_token");
      },
      TIMEOUT_MS
    );

    test(
      "the owner claims their fees from their browser: one signature and no passkey, exactly what their page showed into their wallet, Bench's half into the program's account, the market untouched",
      async () => {
        const a = await addresses(ids.third);
        const mint = mints.get(ids.third)!;
        await buy(holder, ids.third, BUY_THIRD);

        // What the position earned: 1.5% of the presale buy and of this
        // one, less Meteora's fifth. Bench's half of it, and the owner's,
        // which now is more than an empty wallet needs.
        const shown = await claimable(ids.third);
        const traded = DEPOSIT_THIRD + BUY_THIRD;
        expect(shown.fees > (traded * 119n) / 10_000n).toBe(true);
        expect(shown.fees < (traded * 121n) / 10_000n).toBe(true);
        expect(shown.bench).toBe(shown.fees / 2n);
        expect(shown.owner).toBe(shown.fees - shown.bench + shown.waiting);
        expect(shown.owner >= rentMinimum).toBe(true);
        expect(shown.refusal).toBeNull();

        const before = await market(ids.third);
        const feesBefore = await balance(benchFees);
        const payerBefore = await balance(payer.address);
        const submittedBefore = claimsSubmitted;
        const signed: string[] = [];
        const outcome = await claim(ids.third, signed);
        // Bench prepared the claim for what the page showed; the owner
        // signed one transaction, and it went to the cluster once.
        expect(outcome.payout).toEqual({
          owner: shown.owner,
          bench: shown.bench,
        });
        expect(signed.length).toBe(1);
        firstClaimWire = signed[0];
        expect(claimsSubmitted).toBe(submittedBefore + 1);

        // The program's own account of it.
        const event = await feesClaimedEvent(outcome.signature);
        expect(event.mint).toBe(mint);
        expect(event.owner).toBe(walletOf(ids.third));
        expect(event.feesClaimed).toBe(shown.fees);
        expect(event.benchFees).toBe(shown.bench);
        expect(event.paid).toBe(shown.owner);

        // The owner's wallet holds exactly what the page showed, Bench's
        // account gained its half, and Bench's payer paid the fee only: two
        // signatures. What it lent for the wrapped SOL account came back.
        expect(await balance(walletOf(ids.third))).toBe(shown.owner);
        expect((await balance(benchFees)) - feesBefore).toBe(shown.bench);
        expect(payerBefore - (await balance(payer.address))).toBe(CLAIM_FEE);
        expect(await balance(a.saleVault)).toBe(rentMinimum);
        console.log(
          `[e2e] the claim paid the owner ${shown.owner} and Bench ${shown.bench} of ${shown.fees} lamports of fees`
        );

        // Only the fees left the pool: the price, the liquidity, the
        // position and the token vault are as they were, and no pull counts.
        const after = await market(ids.third);
        expect(before.poolSol - after.poolSol).toBe(shown.fees);
        expect(after.pool.sqrtPrice).toBe(before.pool.sqrtPrice);
        expect(after.pool.liquidity).toBe(before.pool.liquidity);
        expect(after.position.unlockedLiquidity).toBe(
          before.position.unlockedLiquidity
        );
        expect(after.position.permanentLockedLiquidity).toBe(
          before.position.permanentLockedLiquidity
        );
        expect(after.vault).toBe(before.vault);
        const record = await launchRecord(ids.third);
        expect(record.pulls).toBe(0);
        expect(record.restartPending).toBe(false);

        // Nothing is left: the page shows it, Bench refuses another claim
        // before the owner signs, and the claim they signed doesn't work
        // twice. Nor does it work for another member.
        const left = await claimable(ids.third);
        expect(left.fees).toBe(0n);
        expect(left.owner).toBe(0n);
        expect(left.refusal).toBe("nothing_to_claim");
        expect(await claimRefusal(ids.third)).toBe("nothing_to_claim");
        const payerAfter = await balance(payer.address);
        expect(await relayRefusal(ids.third, firstClaimWire)).toBe(
          "nothing_to_claim"
        );
        expect(await relayRefusal(ids.first, firstClaimWire)).toBe(
          "not_own_wallet"
        );
        expect(claimsSubmitted).toBe(submittedBefore + 1);
        expect(await balance(payer.address)).toBe(payerAfter);
      },
      TIMEOUT_MS
    );

    test(
      "the settle job collects Bench's half of a token's fees and forwards it to the treasury; the owner's half waits, and their next claim pays it with their half of what came in since",
      async () => {
        const a = await addresses(ids.third);
        const mint = mints.get(ids.third)!;
        await buy(holder, ids.third, BUY_FOR_BENCH);
        const shown = await claimable(ids.third);
        expect(shown.bench).toBe(shown.fees / 2n);
        // More than the 0.01 SOL the job collects for, and than the 0.05 SOL
        // it forwards from.
        expect(shown.bench > SOL / 20n).toBe(true);
        const before = await market(ids.third);
        const ownerBefore = await balance(walletOf(ids.third));
        const inAccount = (await balance(benchFees)) - rentMinimum;
        const treasuryBefore = await balance(treasury);

        // A dry run lists the collection, counts it towards what a run
        // would forward, and sends nothing.
        const dry = await settle("dry-run");
        expect(dry.report.stopped).toBeUndefined();
        expect(dry.report.collectableTokens).toBeGreaterThanOrEqual(1);
        expect(dry.report.collectableLamports >= shown.bench).toBe(true);
        expect(dry.report.collections).toBe(0);
        expect(dry.report.feesCollectedLamports).toBe(inAccount);
        expect(dry.report.feesSweptLamports).toBe(0n);
        expect(dry.jobSent).toEqual([]);
        expect((await claimable(ids.third)).fees).toBe(shown.fees);
        expect(await balance(treasury)).toBe(treasuryBefore);

        const payerBefore = await balance(payer.address);
        const { report, jobSent } = await settle("run");
        expect(report.stopped).toBeUndefined();
        expect(report.collections).toBeGreaterThanOrEqual(1);
        expect(report.collectionFailures).toEqual({});
        expect(report.collectionLamports >= shown.bench).toBe(true);
        // The collection's own transaction: all of the position's fees came
        // out, Bench's half went to the program's account, the rest stayed.
        const collection = await sentWith(jobSent, feesCollectedEvent, mint);
        expect(collection).toBeDefined();
        if (!collection) return;
        sent.push(collection.signature);
        expect(collection.event.feesClaimed).toBe(shown.fees);
        expect(collection.event.benchFees).toBe(shown.bench);
        expect(collection.event.kept).toBe(shown.fees - shown.bench);
        // The same run forwarded it, with what the account already held.
        expect(report.feesSweptLamports).toBe(
          inAccount + report.collectionLamports
        );
        expect(report.sweepFailure).toBeUndefined();
        expect((await balance(treasury)) - treasuryBefore).toBe(
          report.feesSweptLamports
        );
        expect(await balance(benchFees)).toBe(rentMinimum);
        // The owner's half waits in the token's SOL vault; their wallet
        // didn't move, and the market is as it was.
        expect(await balance(walletOf(ids.third))).toBe(ownerBefore);
        expect((await balance(a.saleVault)) - rentMinimum).toBe(
          shown.fees - shown.bench
        );
        const between = await market(ids.third);
        expect(before.poolSol - between.poolSol).toBe(shown.fees);
        expect(between.pool.sqrtPrice).toBe(before.pool.sqrtPrice);
        expect(between.pool.liquidity).toBe(before.pool.liquidity);
        expect(between.position.unlockedLiquidity).toBe(
          before.position.unlockedLiquidity
        );
        expect(between.vault).toBe(before.vault);
        // Bench's payer paid the two fees and the collection's priority fee.
        const spent = payerBefore - (await balance(payer.address));
        expect(spent >= 10_000n && spent < 500_000n).toBe(true);
        console.log(
          `[e2e] the settle job collected ${shown.bench} lamports for Bench, forwarded ${report.feesSweptLamports} to the treasury and spent ${spent}; ${shown.fees - shown.bench} wait for the owner`
        );

        // Nothing is left to collect: the next run sends no collection.
        const again = await settle("run");
        expect(again.report.collections).toBe(0);
        expect(again.report.collectionFailures).toEqual({});
        expect(
          await sentWith(again.jobSent, feesCollectedEvent, mint)
        ).toBeUndefined();

        // The owner's page: no fees in the position, their half waiting.
        // After another buy, their claim pays what waited and their half of
        // the new fees, to the lamport.
        const waitingNow = await claimable(ids.third);
        expect(waitingNow.fees).toBe(0n);
        expect(waitingNow.waiting).toBe(shown.fees - shown.bench);
        expect(waitingNow.owner).toBe(waitingNow.waiting);
        await buy(holder, ids.third, BUY_SINCE);
        const shownNow = await claimable(ids.third);
        expect(shownNow.waiting).toBe(waitingNow.waiting);
        expect(shownNow.fees > 0n).toBe(true);
        expect(shownNow.bench).toBe(shownNow.fees / 2n);
        expect(shownNow.owner).toBe(
          shownNow.waiting + shownNow.fees - shownNow.bench
        );
        const feesBefore = await balance(benchFees);
        const outcome = await claim(ids.third);
        expect(outcome.payout).toEqual({
          owner: shownNow.owner,
          bench: shownNow.bench,
        });
        const event = await feesClaimedEvent(outcome.signature);
        expect(event.feesClaimed).toBe(shownNow.fees);
        expect(event.benchFees).toBe(shownNow.bench);
        expect(event.paid).toBe(shownNow.owner);
        expect((await balance(walletOf(ids.third))) - ownerBefore).toBe(
          shownNow.owner
        );
        expect((await balance(benchFees)) - feesBefore).toBe(shownNow.bench);
        expect(await balance(a.saleVault)).toBe(rentMinimum);
      },
      TIMEOUT_MS
    );

    // ------------------------------------------------------------ what was done, read back (build step 8)

    /** This run's three tokens, by their owners. */
    const owners = () => [ids.first, ids.second, ids.third];

    /** Waits until the surfnet has finalized a transaction's slot: Bench stores only what is finalized. */
    async function finalized(signature: Signature) {
      const found = await rpc
        .getTransaction(signature, {
          ...atConfirmed,
          encoding: "base64",
          maxSupportedTransactionVersion: 1,
        })
        .send();
      if (!found) throw new Error("the transaction isn't served");
      for (let attempt = 0; attempt < 240; attempt += 1) {
        const slot = await rpc.getSlot({ commitment: "finalized" }).send();
        if (slot >= found.slot) return;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error("the surfnet didn't finalize the slot");
    }

    test(
      "a holder sells just before a pull: the pull lands all the same, and pays what is left",
      async () => {
        const bought = await buy(holder, ids.first, BUY_AGAIN);
        staged.sell = await sell(holder, ids.first, bought / 2n);
        staged.pull = await pull(ids.first);
        const event = await pulledEvent(staged.pull);
        expect(event.pulls).toBe(3);
        expect(event.restartPending).toBe(false);
        // Less than the buy put in: the holder took part of it back first.
        expect(event.paid < BUY_AGAIN).toBe(true);
        expect(event.paid > BUY_AGAIN / 4n).toBe(true);
      },
      TIMEOUT_MS
    );

    test(
      "what Bench's program did is read from the chain's finalized history: every pull, restart, claim and collection, with the amounts its own event gave",
      async () => {
        await finalized(staged.pull);
        const history = createChainHistory(RPC!);
        for (const owner of owners()) {
          const mint = mints.get(owner)!;
          const launch = await readFinalizedLaunch(history, mint);
          expect(launch).not.toBeNull();
          const token = { mint, launchRecord: launch!.address };
          const deps = {
            rpc: history,
            store: eventStore,
            launchCounts: async () => launch,
          };
          const report = await syncTokenEvents(deps, token);
          // Read to its newest transaction from a list that was whole, and
          // nothing the launch record counts is missing.
          expect(report).toMatchObject({
            unreadable: 0,
            more: false,
            waiting: false,
            incomplete: false,
            pullsUnstored: 0,
            gaps: [],
          });
          expect(report.read).toBe(report.found);
          expect(report.read > 0).toBe(true);
          // A second look finds nothing new.
          expect(await syncTokenEvents(deps, token)).toMatchObject({
            found: 0,
            read: 0,
            stored: 0,
            gaps: [],
          });

          // The other way through a slot, which a crowded one takes: every
          // slot read as its whole block stores the same rows, in the same
          // order.
          const fromBlocks = createMemoryTokenEventStore();
          const blocks = await syncTokenEvents(
            { ...deps, store: fromBlocks, slotReadAsBlockAbove: -1 },
            token
          );
          expect(blocks).toMatchObject({
            read: report.read,
            stored: report.stored,
            unreadable: 0,
            more: false,
            waiting: false,
            incomplete: false,
            gaps: [],
          });
          expect(await fromBlocks.events(mint)).toEqual(
            await eventStore.events(mint)
          );
        }

        // What ran is read from each transaction's instructions, and every
        // one of them came with its event in logs that were whole: no row
        // is without its amounts, and none says a transaction couldn't be
        // read.
        expect(await eventStore.flagged()).toEqual([]);

        // Each stored event is the program's own, amount for amount: read
        // here the test's own way, from every `Program data:` line.
        const stored = new Map<
          string,
          Awaited<ReturnType<typeof eventStore.events>>
        >();
        for (const owner of owners()) {
          const events = await eventStore.events(mints.get(owner)!);
          stored.set(owner, events);
          for (const event of events) {
            expect(event.mint).toBe(mints.get(owner)!);
            switch (event.kind) {
              case "pulled": {
                const own = await pulledEvent(event.signature);
                expect([
                  event.pullNumber,
                  event.paidLamports,
                  event.keptLamports,
                  event.feesLamports,
                  event.benchFeesLamports,
                  event.tokensSold,
                  event.restartPending,
                ]).toEqual([
                  own.pulls,
                  own.paid,
                  own.kept,
                  own.feesClaimed,
                  own.benchFees,
                  own.tokensSold,
                  own.restartPending,
                ]);
                break;
              }
              case "reseeded": {
                const own = await reseededEvent(event.signature);
                expect([event.tokensSold, event.reseedLamports]).toEqual([
                  own.tokensSold,
                  own.lamports,
                ]);
                break;
              }
              case "fees_claimed": {
                const own = await feesClaimedEvent(event.signature);
                expect([
                  event.paidLamports,
                  event.feesLamports,
                  event.benchFeesLamports,
                ]).toEqual([own.paid, own.feesClaimed, own.benchFees]);
                break;
              }
              case "fees_collected": {
                const own = await feesCollectedEvent(event.signature);
                expect([
                  event.keptLamports,
                  event.feesLamports,
                  event.benchFeesLamports,
                ]).toEqual([own.kept, own.feesClaimed, own.benchFees]);
                break;
              }
              default:
                throw new Error(`a stored event of kind ${event.kind}`);
            }
          }
        }
        const kinds = (owner: string) =>
          stored.get(owner)!.map((event) => event.kind);
        const pulls = (owner: string) =>
          stored.get(owner)!.filter((event) => event.kind === "pulled");

        // The first owner pulled three times, the last time after the
        // holder's sell; nothing else of Bench's happened on their token.
        expect(kinds(ids.first)).toEqual(["pulled", "pulled", "pulled"]);
        expect(pulls(ids.first).map((event) => event.pullNumber)).toEqual([
          1, 2, 3,
        ]);
        expect(pulls(ids.first).at(-1)!.signature).toBe(staged.pull);
        // The second owner's first pull left its restart to `reseed`, which
        // ran once and made what waited for their second pull.
        expect(
          pulls(ids.second).map((event) => [
            event.pullNumber,
            event.restartPending,
          ])
        ).toEqual([
          [1, true],
          [2, false],
        ]);
        const restarts = stored
          .get(ids.second)!
          .filter((event) => event.kind === "reseeded");
        expect(restarts.map((event) => event.reseedLamports)).toEqual([
          waiting,
        ]);
        expect(kinds(ids.second)).toContain("fees_collected");
        expect(kinds(ids.second)).toContain("fees_claimed");
        // The third owner never pulled: claims and a collection only.
        expect(pulls(ids.third)).toEqual([]);
        expect(kinds(ids.third)).toContain("fees_collected");
        expect(
          kinds(ids.third).filter((kind) => kind === "fees_claimed").length >= 2
        ).toBe(true);

        // Every pull the relay handed to the cluster is stored, and no other.
        expect(
          [...pulls(ids.first), ...pulls(ids.second)]
            .map((event) => event.signature)
            .sort()
        ).toEqual([...submitted].sort());
        // `Pulled` is a pull's last log line, and Solana keeps 10,000 bytes
        // of a transaction's logs: a pull stays far below that.
        for (const signature of submitted) {
          const bytes = (await logsOf(signature)).reduce(
            (sum, line) => sum + Buffer.byteLength(line),
            0
          );
          expect(bytes < 6_000).toBe(true);
        }
        console.log(
          `[e2e] events read back: ${owners()
            .map((owner) => kinds(owner).length)
            .join(", ")} for the three tokens`
        );
      },
      TIMEOUT_MS
    );

    test(
      "every pull is checked for SOL taken out of its pool before it: none before the pulls nobody sold into, and the holder's sell before the last one",
      async () => {
        const history = createChainHistory(RPC!);
        for (const pull of await eventStore.uncheckedPulls()) {
          const launch = await readFinalizedLaunch(history, pull.mint);
          const vaults = await readFinalizedVaults(history, launch!.pool);
          expect(vaults).not.toBeNull();
          const result = await checkPull(
            {
              rpc: history,
              benchEvents: async (transaction, mint) =>
                benchEventsOf(transaction, { mint }),
              benchPayer: payer.address,
            },
            {
              signature: pull.signature,
              slot: pull.slot,
              blockTime: pull.blockTime,
              mint: pull.mint,
              tokenVault: vaults!.tokenVault,
              solVault: vaults!.solVault,
              paidLamports: pull.paidLamports ?? 0n,
              keptLamports: pull.keptLamports ?? 0n,
            }
          );
          if (!("checked" in result))
            throw new Error(`a pull couldn't be checked: ${result.unchecked}`);
          await eventStore.recordCheck(result.checked);
        }
        const checks = await eventStore.checks();
        expect(checks.map(({ pull }) => pull.signature).sort()).toEqual(
          [...submitted].sort()
        );
        const judged = (signature: Signature) => {
          const { pull, check } = checks.find(
            (entry) => entry.pull.signature === signature
          )!;
          return { check, ...pullVerdict(check, pull) };
        };
        // Each came through Bench's relay, signed by Bench's payer as
        // withdraw_all's payer (the owner paid its fee): its window is the
        // 151 blocks its blockhash can have lived.
        for (const { check } of checks) {
          expect(check.windowStartSlot).not.toBeNull();
          expect(check.windowStartSlot! < check.slot).toBe(true);
        }

        // In the order they landed: the first owner's two pulls, the second
        // owner's two, then the first owner's last.
        const [first, again, intoOutsider, afterRestart, last] = submitted;
        expect(last).toBe(staged.pull);
        // Before these, people only bought or put liquidity in. The first
        // owner's second pull has their first one in its context: the
        // owner's own, which isn't SOL anyone took from them.
        for (const signature of [first, again, intoOutsider])
          expect(judged(signature)).toMatchObject({
            verdict: "clean",
            outflows: [],
          });

        // Before the second owner's second pull, holders sold the price
        // down, Bench collected its fees, the owner claimed theirs and the
        // settle job finished the restart. The sells took SOL out; Bench's
        // own transactions are accounted for by their events, to the lamport.
        const benchOwn = new Set(
          (await eventStore.events(mints.get(ids.second)!)).map(
            (event) => event.signature
          )
        );
        const later = judged(afterRestart);
        expect(later.check.outflows.length > 0).toBe(true);
        for (const outflow of later.check.outflows) {
          expect(benchOwn.has(outflow.signature)).toBe(false);
          // A sell: tokens went into the pool as SOL came out.
          expect(outflow.tokenDelta > 0n).toBe(true);
          expect(outflow.solOutLamports > 0n).toBe(true);
        }

        // The holder's sell just before the first owner's last pull, and
        // nothing else. A surfnet has one validator, so the sell's slot was
        // led by the validator of the pull's own block: a front-run.
        const flagged = judged(last);
        expect(
          flagged.check.outflows.map((outflow) => outflow.signature)
        ).toEqual([staged.sell]);
        const [outflow] = flagged.check.outflows;
        expect(outflow.tokenDelta > 0n).toBe(true);
        expect(outflow.solOutLamports > BUY_AGAIN / 4n).toBe(true);
        expect(outflow.slot < flagged.check.slot).toBe(true);
        expect(outflow.slot >= flagged.check.windowStartSlot!).toBe(true);
        expect(flagged.check.leader).not.toBeNull();
        expect(outflow.leader).toBe(flagged.check.leader);
        expect(flagged.verdict).toBe("front-run");
        expect(flagged.outflows.map((entry) => entry.signature)).toEqual([
          staged.sell,
        ]);
        console.log(
          `[e2e] the watch: ${checks.length} pulls checked; the sell before the last pull took ${outflow.solOutLamports} lamports, ${flagged.check.slot - outflow.slot} slots before it`
        );
      },
      TIMEOUT_MS
    );

    test(
      "the job reads and checks the same way: not ok while a finding waits for a decision, ok once someone has settled it",
      async () => {
        const lines: string[] = [];
        const store = createMemoryTokenEventStore();
        const deps = {
          ...createIndexDependencies({
            rpcUrl: RPC!,
            store,
            print: (line) => lines.push(line),
          }),
          // This run's tokens only: the surfnet may hold others.
          listLiveTokens: async () =>
            owners().map((owner) => ({ mint: mints.get(owner)! })),
          blocklist: [],
          reviewed: [],
        };
        // A dry run stores nothing.
        expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({
          ok: true,
        });
        expect(await store.events(mints.get(ids.first)!)).toEqual([]);

        // A run stores what was read one by one above, and checks each pull
        // the same way.
        expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
        for (const owner of owners())
          expect(await store.events(mints.get(owner)!)).toEqual(
            await eventStore.events(mints.get(owner)!)
          );
        expect(await store.checks()).toEqual(await eventStore.checks());
        console.log(lines.map((line) => `[e2e] ${line}`).join("\n"));
        // Counts only: no mint and no signature.
        const text = lines.join("\n");
        for (const owner of owners())
          expect(text).not.toContain(mints.get(owner)!);
        for (const signature of submitted)
          expect(text).not.toContain(signature);

        // The report shows the finding with its evidence.
        const report: string[] = [];
        expect(
          await indexTokens(
            { ...deps, print: (line) => report.push(line) },
            { mode: "report" }
          )
        ).toEqual({ ok: false });
        expect(report.join("\n")).toContain(`front-run: pull ${staged.pull}`);
        expect(report.join("\n")).toContain(staged.sell);

        // Settled by a person: every flagged pull listed as reviewed.
        const reviewed = (await store.checks())
          .filter(({ pull, check }) =>
            ["front-run", "leak suspected"].includes(
              pullVerdict(check, pull).verdict
            )
          )
          .map(({ pull }) => ({
            signature: pull.signature as string,
            settles: ["front-run", "leak suspected"] as const,
            reason: "the end-to-end test's own sell",
            since: "2026-11-11",
          }));
        expect(
          reviewed.some(({ signature }) => signature === staged.pull)
        ).toBe(true);
        expect(
          await indexTokens({ ...deps, reviewed }, { mode: "run" })
        ).toEqual({ ok: true });
      },
      TIMEOUT_MS
    );

    test(
      "one transaction that collects for two tokens is read for both: each token has its own row, whichever is read first",
      async () => {
        // Fees for both positions: the holder buys each token. Then anyone
        // can collect for both in one transaction; here the holder pays.
        const pair = [ids.second, ids.third];
        for (const owner of pair) await buy(holder, owner, BUY_AGAIN / 10n);
        const both = await send(
          holder,
          ...(await Promise.all(
            pair.map(async (owner) => {
              const instruction = await buildCollectFeesInstruction({
                payer: holder.address,
                owner: walletOf(owner),
                mint: mints.get(owner)!,
                pool: (await poolRef(owner)).pool,
              });
              // The builder names the payer through a signer of its own;
              // here the holder's wallet signs, as the fee payer.
              return {
                ...instruction,
                accounts: instruction.accounts?.map(({ address, role }) => ({
                  address,
                  role,
                })),
              };
            })
          ))
        );
        await finalized(both);

        // The program's two events, read the test's own way.
        const own = (await logsOf(both))
          .filter((line) => line.startsWith("Program data: "))
          .map(
            (line) =>
              new Uint8Array(
                getBase64Encoder().encode(line.slice("Program data: ".length))
              )
          )
          .filter((bytes) =>
            Array.from(FEES_COLLECTED_EVENT_DISCRIMINATOR).every(
              (byte, i) => bytes[i] === byte
            )
          )
          .map((bytes) => getFeesCollectedEventDecoder().decode(bytes));
        expect(own.map((event) => event.mint)).toEqual(
          pair.map((owner) => mints.get(owner)!)
        );

        // The token whose instruction came second is read first.
        const history = createChainHistory(RPC!);
        for (const owner of [...pair].reverse()) {
          const mint = mints.get(owner)!;
          const launch = await readFinalizedLaunch(history, mint);
          expect(
            await syncTokenEvents(
              {
                rpc: history,
                store: eventStore,
                launchCounts: async () => launch,
              },
              { mint, launchRecord: launch!.address }
            )
          ).toMatchObject({
            read: 1,
            stored: 1,
            unreadable: 0,
            incomplete: false,
            gaps: [],
          });
        }
        for (const event of own) {
          expect(event.benchFees > 0n).toBe(true);
          const row = (await eventStore.events(event.mint)).at(-1)!;
          expect([
            row.signature,
            row.ordinal,
            row.kind,
            row.keptLamports,
            row.feesLamports,
            row.benchFeesLamports,
          ]).toEqual([
            both,
            0,
            "fees_collected",
            event.kept,
            event.feesClaimed,
            event.benchFees,
          ]);
        }
        expect(await eventStore.flagged()).toEqual([]);

        // A collection's amounts are also in the transfers it made, which
        // no log can cut off: for each of the two, what the real program's
        // own transfers moved is what its event says, to the lamport.
        const landed = await history.transaction(both);
        expect(landed?.instructions).not.toBeNull();
        for (const event of own) {
          const [collect] = benchInstructionsAt(
            landed!.instructions!,
            event.mint
          );
          expect(collect.kind).toBe("fees_collected");
          expect(collectionAmounts(landed!.instructions!, collect.at)).toEqual({
            feesClaimed: event.feesClaimed,
            benchFees: event.benchFees,
            kept: event.kept,
          });
          // And with the logs gone, that is what the reader takes.
          expect(
            readBenchActions(
              { instructions: landed!.instructions, logMessages: null },
              { mint: event.mint }
            )
          ).toEqual({
            unreadable: false,
            actions: [
              {
                kind: "fees_collected",
                event: {
                  kind: "fees_collected",
                  mint: event.mint,
                  feesClaimed: event.feesClaimed,
                  benchFees: event.benchFees,
                  kept: event.kept,
                },
              },
            ],
          });
        }
        console.log(
          `[e2e] one transaction collected for two tokens: ${own
            .map((event) => event.benchFees)
            .join(
              " and "
            )} lamports for Bench, each stored under its own token; the same amounts read from each collection's own transfers`
        );
      },
      TIMEOUT_MS
    );

    test(
      "every transaction was version 1; a pull is the passkey check and the pull itself, paid by the owner, a claim is the claim alone, paid by Bench's payer, each signed by both",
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
        // The five pulls that landed, each submitted once.
        expect(submitted.length).toBe(5);
        for (const signature of submitted)
          expect(await versionOf(signature)).toBe(1);
        // The pull as the first owner's browser built it: the owner's wallet
        // first, as the fee payer. No tip: a surfnet has no Jito.
        const transaction = getTransactionDecoder().decode(
          getBase64Encoder().encode(firstPullWire)
        );
        expect(Object.keys(transaction.signatures)).toEqual([
          walletOf(ids.first),
          payer.address,
        ]);
        const message = getCompiledTransactionMessageDecoder().decode(
          transaction.messageBytes
        );
        expect(message.version).toBe(1);
        if (message.version !== 1) return;
        expect(decompileTransactionMessage(message).instructions.length).toBe(
          2
        );
        console.log(
          `[e2e] a pull is ${getBase64Encoder().encode(firstPullWire).length} bytes as a version 1 transaction`
        );
        // The claim as the third owner's browser signed it, before Bench's
        // payer did: the same two signers, one instruction, no passkey.
        const claimed = getTransactionDecoder().decode(
          getBase64Encoder().encode(firstClaimWire)
        );
        expect(Object.keys(claimed.signatures)).toEqual([
          payer.address,
          walletOf(ids.third),
        ]);
        const claimMessage = getCompiledTransactionMessageDecoder().decode(
          claimed.messageBytes
        );
        expect(claimMessage.version).toBe(1);
        if (claimMessage.version !== 1) return;
        expect(
          decompileTransactionMessage(claimMessage).instructions.length
        ).toBe(1);
        console.log(
          `[e2e] a claim is ${getBase64Encoder().encode(firstClaimWire).length} bytes as a version 1 transaction`
        );
      },
      TIMEOUT_MS
    );
  }
);
