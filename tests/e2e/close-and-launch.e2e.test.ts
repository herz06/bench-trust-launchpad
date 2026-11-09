/**
 * The close, the launch and the payout end to end on a surfnet (build step
 * 5): connections deposit into two owners' trusted sales, the admin opens
 * launches, each owner closes with one signature, Bench's payer launches the
 * token on the real Meteora DAMM v2 program and pays the depositors out. The
 * members sign as their fake-Turnkey wallets. No database: members and
 * connections are injected; tokens are opened with step 3's opener.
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
 * and approval key, the DAMM v2 config and the template. Opening launches
 * can't be undone, so on a surfnet where an earlier run opened them the
 * refusal before the switch can't be shown again and is skipped. It never
 * moves the surfnet's clock (the e2e files share one surfnet); the lapse of a
 * close is tested in the program's own tests.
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
  getCreateAssociatedTokenIdempotentInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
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
  getAddressDecoder,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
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
  getSetBenchPayerInstruction,
  getSetDammConfigInstructionAsync,
  getSetTemplateInstructionAsync,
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
/** The Clock sysvar: unix_timestamp is the i64 at bytes 32..40. */
const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111" as Address;
const CLOSE_COMPUTE_UNIT_LIMIT = 30_000;
const SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;
const PAYOUT_COMPUTE_UNIT_LIMIT = 200_000;
const PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 4 * 1024 * 1024;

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
    /** Signatures of what this test sent, to check they were all version 1. */
    const sent: Signature[] = [];

    /** This run's members (memory only), their signers, and who is connected to whom. */
    const members = new Map<string, OpeningMember>();
    const signers = new Map<string, KeyPairSigner>();
    const pairs = new Set<string>();
    const pairKey = (a: string, b: string) => [a, b].sort().join(":");
    /** Two owners (the second with the smallest sale there is) and two depositors. */
    const ids = { owner: "", small: "", depositorA: "", depositorB: "" };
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
    const sender = () => ({ rpc: createSenderRpc(RPC!), benchPayer: payer });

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
      const expiresAt = approvalExpiry();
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

    /** `close_sale`, signed by the owner and paid by Bench's payer. */
    async function closeSale(ownerId: string): Promise<SendOutcome> {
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

    /** `launch`, sent by Bench's payer: nobody else signs. */
    async function launch(ownerId: string): Promise<SendOutcome> {
      const outcome = await sendBenchTransaction(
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
      if (outcome.status === "confirmed") sent.push(outcome.signature);
      return outcome;
    }

    const associatedAccount = async (owner: Address, mint: Address) =>
      (
        await findAssociatedTokenPda({
          owner,
          mint,
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
        })
      )[0];

    /** `payout` for every unpaid ticket of the owner's sale, each depositor's token account created in front. */
    async function payOut(ownerId: string): Promise<SendOutcome> {
      const mint = mints.get(ownerId)!;
      const tickets = await listUnpaidTickets(RPC!, mint);
      const pairsToPay = await Promise.all(
        tickets.map(async (ticket) => ({
          ticket: ticket.address,
          destination: await associatedAccount(ticket.depositor, mint),
        }))
      );
      const outcome = await sendBenchTransaction(
        {
          instructions: [
            ...tickets.map((ticket, index) =>
              getCreateAssociatedTokenIdempotentInstruction({
                payer: createNoopSigner(payer.address),
                ata: pairsToPay[index].destination,
                owner: ticket.depositor,
                mint,
              })
            ),
            await buildPayoutInstruction({
              benchPayer: payer.address,
              owner: walletOf(ownerId),
              mint,
              dammConfig: BENCH_DEVNET_DAMM_CONFIG,
              pairs: pairsToPay,
            }),
          ],
          signers: [],
          computeUnitLimit: PAYOUT_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          landed: async () => false,
        },
        sender()
      );
      if (outcome.status === "confirmed") sent.push(outcome.signature);
      return outcome;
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

      // The members: two owners, and two depositors connected to the first
      // owner; the first depositor is connected to the second owner too.
      ids.owner = await addMember("owner");
      ids.small = await addMember("small");
      ids.depositorA = await addMember("a");
      ids.depositorB = await addMember("b");
      pairs.add(pairKey(ids.owner, ids.depositorA));
      pairs.add(pairKey(ids.owner, ids.depositorB));
      pairs.add(pairKey(ids.small, ids.depositorA));
      await airdrop(walletOf(ids.depositorA));
      await airdrop(walletOf(ids.depositorB));

      // The owners' tokens, opened by step 3's opener, and the deposits.
      for (const owner of [ids.owner, ids.small]) {
        const outcome = await openToken(owner, opening());
        if (outcome.status !== "opened")
          throw new Error(`the owner's token didn't open: ${outcome.status}`);
        mints.set(owner, (await tokenState(owner)).mint);
      }
      await deposit(ids.depositorA, ids.owner, DEPOSIT_A);
      await deposit(ids.depositorB, ids.owner, DEPOSIT_B);
      await deposit(ids.depositorA, ids.small, MIN_DEPOSIT);
    }, TIMEOUT_MS);

    test(
      "before Bench opens launches a close is refused; then the admin sets the config and the template and opens them",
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
          // The owner has a pull key and a sale with deposits: only the switch is missing.
          const refused = await closeSale(ids.owner);
          expect(refused.status).toBe("failed");
          if (refused.status !== "failed") return;
          expect(refused.kind).toBe("simulation-failed");
          expect(
            (refused.logs ?? []).some((line) =>
              line.includes("LaunchesNotOpen")
            )
          ).toBe(true);
          expect((await tokenState(ids.owner)).phase).toBe(SalePhase.Open);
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
      "the owner closes with one signature, and the close freezes the sale",
      async () => {
        const before = await tokenState(ids.owner);
        expect(before.presaleTotal).toBe(DEPOSIT_A + DEPOSIT_B);
        expect(before.depositors).toBe(2);

        const closed = await closeSale(ids.owner);
        expect(closed.status).toBe("confirmed");
        const state = await tokenState(ids.owner);
        expect(state.phase).toBe(SalePhase.Closed);
        expect(state.presaleTotal).toBe(DEPOSIT_A + DEPOSIT_B);
        expect(state.closedAt > 0n).toBe(true);

        // No more deposits: Bench's own code refuses before anything is signed.
        await expect(
          deposit(ids.depositorB, ids.owner, MIN_DEPOSIT)
        ).rejects.toThrow();
        // And a second close fails harmlessly.
        const again = await closeSale(ids.owner);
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
      "Bench's payer launches the token: the pool, its anchor and the presale buy in one instruction",
      async () => {
        const presale = DEPOSIT_A + DEPOSIT_B;
        const state = await tokenState(ids.owner);
        const a = await launchAddresses(ids.owner);
        const payerBefore = await balance(payer.address);

        const launched = await launch(ids.owner);
        expect(launched.status).toBe("confirmed");
        expect((await tokenState(ids.owner)).phase).toBe(SalePhase.Live);

        const record = await fetchMaybeLaunchRecord(
          rpc,
          a.launchRecord,
          atConfirmed
        );
        expect(record.exists).toBe(true);
        if (!record.exists) return;
        expect(record.data.pool).toBe(a.pool);
        expect(record.data.position).toBe(a.position);
        expect(record.data.unpaidTickets).toBe(2);
        // What the curve gives for the presale, to the base unit.
        const expected = presaleTokens(TEMPLATE, presale);
        const off =
          record.data.tokensBought > expected
            ? record.data.tokensBought - expected
            : expected - record.data.tokensBought;
        expect(off <= 2n).toBe(true);
        expect((await tokenAccount(a.payoutVault))?.amount).toBe(
          record.data.tokensBought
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
        console.log(
          `[e2e] the launch cost Bench's payer ${payerBefore - (await balance(payer.address))} lamports`
        );

        // A token launches once.
        const again = await launch(ids.owner);
        expect(again.status).toBe("failed");
      },
      TIMEOUT_MS
    );

    test(
      "the depositors get their floored shares, their tickets close, and a payout sent again moves nothing",
      async () => {
        const mint = mints.get(ids.owner)!;
        const a = await launchAddresses(ids.owner);
        const presale = DEPOSIT_A + DEPOSIT_B;
        const record = await fetchMaybeLaunchRecord(
          rpc,
          a.launchRecord,
          atConfirmed
        );
        if (!record.exists) throw new Error("no launch record");
        const bought = record.data.tokensBought;
        const vaultBefore = (await tokenAccount(a.tokenVault))?.amount ?? 0n;
        const tickets = await listUnpaidTickets(RPC!, mint);
        expect(tickets.length).toBe(2);

        const paid = await payOut(ids.owner);
        expect(paid.status).toBe("confirmed");

        const shareA = (DEPOSIT_A * bought) / presale;
        const shareB = (DEPOSIT_B * bought) / presale;
        const heldA = await tokenAccount(
          await associatedAccount(walletOf(ids.depositorA), mint)
        );
        const heldB = await tokenAccount(
          await associatedAccount(walletOf(ids.depositorB), mint)
        );
        expect(heldA?.amount).toBe(shareA);
        expect(heldA?.owner).toBe(walletOf(ids.depositorA));
        expect(heldB?.amount).toBe(shareB);
        for (const ticket of tickets)
          expect(await account(ticket.address)).toBeNull();

        // Everyone is paid: the flooring dust joined the unsold tokens and the payout vault closed.
        const after = await fetchMaybeLaunchRecord(
          rpc,
          a.launchRecord,
          atConfirmed
        );
        expect(after.exists && after.data.unpaidTickets).toBe(0);
        expect(await account(a.payoutVault)).toBeNull();
        const dust = bought - shareA - shareB;
        expect(dust < 2n).toBe(true);
        expect((await tokenAccount(a.tokenVault))?.amount).toBe(
          vaultBefore + dust
        );
        expect(await listUnpaidTickets(RPC!, mint)).toEqual([]);

        // Sent again after completion: refused, and nobody is paid twice.
        const again = await payOut(ids.owner);
        expect(again.status).toBe("failed");
        expect(
          (
            await tokenAccount(
              await associatedAccount(walletOf(ids.depositorA), mint)
            )
          )?.amount
        ).toBe(shareA);
      },
      TIMEOUT_MS
    );

    test(
      "the smallest trusted sale, 0.001 SOL, closes, launches and pays out too",
      async () => {
        const mint = mints.get(ids.small)!;
        await registerPullKey(ids.small);
        expect((await closeSale(ids.small)).status).toBe("confirmed");
        expect((await launch(ids.small)).status).toBe("confirmed");
        const a = await launchAddresses(ids.small);
        const record = await fetchMaybeLaunchRecord(
          rpc,
          a.launchRecord,
          atConfirmed
        );
        if (!record.exists) throw new Error("no launch record");
        expect(record.data.tokensBought).toBe(
          presaleTokens(TEMPLATE, MIN_DEPOSIT)
        );
        expect((await payOut(ids.small)).status).toBe("confirmed");
        // The only depositor gets everything the presale bought.
        expect(
          (
            await tokenAccount(
              await associatedAccount(walletOf(ids.depositorA), mint)
            )
          )?.amount
        ).toBe(record.data.tokensBought);
        expect(await account(a.payoutVault)).toBeNull();
      },
      TIMEOUT_MS
    );

    test(
      "every transaction was version 1, and both owners have a pull key",
      async () => {
        for (const signature of sent) {
          const transaction = await rpc
            .getTransaction(signature, {
              ...atConfirmed,
              encoding: "base64",
              maxSupportedTransactionVersion: 1,
            })
            .send();
          expect(transaction?.version).toBe(1);
        }
        for (const owner of [ids.owner, ids.small]) {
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
