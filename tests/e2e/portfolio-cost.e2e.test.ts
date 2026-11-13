/**
 * What a member's tokens cost, end to end on a surfnet (build step 9, part
 * 8), with the real Bench program and the real Meteora DAMM v2: a token goes
 * live with a member's deposit in its trusted sale, the launch buys with it
 * and the payout pays the member their share; the member then buys more
 * and sells a part, as their browser does (app/lib/trade/instructions.ts),
 * and someone else sends them a few tokens. `loadTokenCosts` then reads the
 * member's history through the surfnet's RPC with the browser's own reader
 * (app/lib/portfolio/history.ts) and says what the tokens held cost, to the
 * lamport:
 *
 * - after the payout: the deposit;
 * - after a buy: the deposit and what the buy paid, the fee included;
 * - after a part sold: that cost's share for what is left, rounded down;
 * - after tokens sent in: the same cost, and the position marked;
 * - a second load with what the first kept reads only what is newer, and
 *   says the same.
 *
 * Bench's backend only brings the token to life here, as in the trade's
 * test (tests/e2e/trade.e2e.test.ts), whose helpers this one follows: the
 * owner's token is opened, the member deposits, the owner registers a pull
 * key and closes, and the launcher launches and pays out. No database: the
 * two members are held in memory.
 *
 * Runs against the surfnet in PORTFOLIO_E2E_RPC and skips without it. It
 * uses Surfpool's cheatcodes, so a surfnet only, never devnet itself: on a
 * fresh one, set PORTFOLIO_E2E_PROGRAM_SO to the built program, which the
 * test loads with Metaplex's and Meteora's mainnet programs and Bench's
 * devnet DAMM v2 config from the fixtures; a surfnet that has them already
 * works too. The global settings are created if missing; if they exist, the
 * test makes its own key their admin, then sets its own bench_payer and
 * approval key. It never moves the surfnet's clock.
 *
 *   PORTFOLIO_E2E_RPC=http://127.0.0.1:8971 \
 *   PORTFOLIO_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *   bun test --conditions=react-server tests/e2e/portfolio-cost.e2e.test.ts
 */
import "@/app/lib/server/test-env";
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "bun:test";
import { getTransferInstruction } from "@solana-program/token";
import {
  appendTransactionMessageInstructions,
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
  fetchGlobal,
  fetchMaybeLaunchRecord,
  fetchMaybeTokenState,
  findGlobalPda,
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
import { decodeDammPool } from "@/app/lib/damm-pool";
import { findLaunchAddresses } from "@/app/lib/launch-addresses";
import { launchTemplate } from "@/app/lib/launch-template";
import { createCostStore } from "@/app/lib/portfolio/cost-store";
import {
  createTokenHistoryReader,
  type TokenHistoryReader,
} from "@/app/lib/portfolio/history";
import { loadTokenCosts } from "@/app/lib/portfolio/load-costs";
import { approvalExpiry, pullKeyChallenge } from "@/app/lib/pull-keys/encoding";
import { createSoftwarePasskey } from "@/app/lib/pull-keys/software-passkey.dev";
import { buildRegisterPullKeyTransaction } from "@/app/lib/pull-keys/transactions";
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
import { buildCloseSaleInstruction } from "@/app/lib/server/launch-chain";
import {
  launchToken,
  payOutToken,
  type LauncherDependencies,
  type TokenRef,
} from "@/app/lib/server/launcher";
import { createLauncherDependencies } from "@/app/lib/server/launcher-runtime";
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
  findTraderAccounts,
  getTradeInstructions,
  type PoolRef,
} from "@/app/lib/trade/instructions";
import { minimumOut, quoteBuy, quoteSell } from "@/app/lib/trade/quote";
import {
  BENCH_DEVNET_DAMM_CONFIG,
  writeAccount,
  writeDammFixtures,
  writeProgram,
} from "../../scripts/lib/surfnet";

const RPC = process.env.PORTFOLIO_E2E_RPC;
const PROGRAM_SO = process.env.PORTFOLIO_E2E_PROGRAM_SO;
const METAPLEX_SO =
  process.env.PORTFOLIO_E2E_METAPLEX_SO ??
  "anchor/programs/bench/tests/fixtures/mpl_token_metadata.so";
/** The origin the test's global settings name on a fresh surfnet (as the other e2e tests). */
const FRESH_ORIGIN = "http://localhost:3002";
const TIMEOUT_MS = 240_000;
const SOL = 1_000_000_000n;
/** The template every token launches with: a starting market cap of 50 SOL. */
const TEMPLATE = launchTemplate(50n * SOL);
/** The member's deposit into the owner's trusted sale: what the launch buys with. */
const DEPOSIT = 25_000_000n;
/** The member's buy after the launch, and the share of their tokens they sell then. */
const BUY = 300_000_000n;
const CLOSE_COMPUTE_UNIT_LIMIT = 30_000;
const SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
/** The Clock sysvar: unix_timestamp is the i64 at bytes 32..40. */
const CLOCK_SYSVAR = "SysvarC1ock11111111111111111111111111111111" as Address;

const suite = RPC ? describe : describe.skip;

suite(
  "what a member's tokens cost, read from the surfnet by the browser's own reader: a payout, a buy, a part sold, tokens sent in",
  () => {
    const rpc = createSolanaRpc(RPC ?? "http://127.0.0.1:8971");
    const atConfirmed = { commitment: "confirmed" } as const;
    let payer: MessageSigner;
    let approvalKey: MessageSigner;
    let admin: KeyPairSigner;
    const storage = createFakePermanentStorage();
    const run = randomUUID().slice(0, 8);
    /** Numbers from a random range, so runs on one surfnet don't collide. */
    let nextNumber = randomInt(10_000_000, 90_000_000);
    const members = new Map<string, OpeningMember>();
    const signers = new Map<string, KeyPairSigner>();
    const ids = { owner: "", member: "" };
    let mint: Address;
    let ref: PoolRef;
    /** The member's token account of the mint: their associated one. */
    let account: Address;
    let clock = 0n;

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

    /** Instructions in one version 1 transaction paid by `signer`, its limits measured by a simulation. */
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
      return signature;
    }

    const balance = async (address: Address): Promise<bigint> =>
      BigInt((await rpc.getBalance(address, atConfirmed).send()).value);

    async function accountOf(address: Address) {
      const { value } = await rpc
        .getAccountInfo(address, { ...atConfirmed, encoding: "base64" })
        .send();
      if (!value) return null;
      return {
        owner: value.owner,
        data: new Uint8Array(getBase64Encoder().encode(value.data[0])),
      };
    }

    /** What a token account holds: 0 where there is none. */
    async function tokens(address: Address): Promise<bigint> {
      const found = await accountOf(address);
      if (!found || found.data.length < 72) return 0n;
      return getU64Decoder().decode(found.data, 64);
    }

    async function chainNow(): Promise<bigint> {
      const found = await accountOf(CLOCK_SYSVAR);
      return Buffer.from(found!.data).readBigInt64LE(32);
    }

    async function ensureProgram(
      programId: Address,
      path: string | undefined,
      authority: KeyPairSigner
    ): Promise<boolean> {
      if (await accountOf(programId)) return false;
      if (!path)
        throw new Error(
          `${programId} isn't on this surfnet: on a fresh one, set PORTFOLIO_E2E_PROGRAM_SO`
        );
      await writeProgram(
        RPC!,
        programId,
        readFileSync(path),
        authority.address
      );
      return true;
    }

    // ------------------------------------------- bringing the token to life

    async function addMember(name: string) {
      const id = randomUUID();
      const xUserId = fakeXUserId(`portfolio_${run}_${name}`);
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
    const requester = (id: string): DepositRequester => ({
      id,
      onboardedAt: new Date(),
      walletCiphertext: "sealed",
    });
    const sender = () => ({ rpc: createSenderRpc(RPC!), benchPayer: payer });
    const tokenRef = (): TokenRef => ({ owner: walletOf(ids.owner), mint });

    const launcher = async (): Promise<LauncherDependencies> => ({
      ...(await createLauncherDependencies({
        benchPayer: payer,
        rpcUrl: RPC!,
      })),
      sender: sender(),
      now: () => clock,
    });

    const opening = (): OpeningDependencies => ({
      loadMember: async (id) => {
        const found = members.get(id);
        return found
          ? { kind: "member", member: found }
          : { kind: "not-found" };
      },
      hasConnection: async () => true,
      checkWithTurnkey: (m) =>
        checkWalletWithTurnkey(fakeTurnkeyServer().api, m),
      storage,
      image: FAKE_STORAGE_IMAGE,
      accounts: createAccountReader(RPC!),
      sender: sender(),
    });

    const sale = (): TrustedSaleDependencies => ({
      accounts: createAccountReader(RPC!),
      memberIdForWallet: async (wallet) =>
        [...members.values()].find((m) => m.wallet.walletAddress === wallet)
          ?.id ?? null,
      areConnected: async () => true,
      acceptedTerms: async () => true,
      memberWallet: async (id) =>
        (members.get(id)?.wallet.walletAddress as Address | undefined) ?? null,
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

    async function tokenState(ownerId: string) {
      const [address] = await findTokenStatePda({ owner: walletOf(ownerId) });
      const state = await fetchMaybeTokenState(rpc, address, atConfirmed);
      if (!state.exists) throw new Error("no token state");
      return { address, ...state.data };
    }

    /** The owner's pull key, as Settings registers it: a close needs one. */
    async function registerPullKey(ownerId: string, origin: string) {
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
      await relayPullKeyTransaction(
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
    }

    // ------------------------------------------- trading, as a browser does

    /** A buy of `lamportsIn`, or a sale of `tokensIn`, by `trader`, quoted from the pool just before. */
    async function trade(
      trader: KeyPairSigner,
      side: "buy" | "sell",
      amountIn: bigint
    ): Promise<{ amountOut: bigint; signature: Signature }> {
      const pool = await accountOf(ref.pool);
      const state = decodeDammPool(pool!.data);
      const quote =
        side === "buy" ? quoteBuy(state, amountIn) : quoteSell(state, amountIn);
      if (!quote) throw new Error("no quote: the pool wouldn't fill it");
      const instructions = await getTradeInstructions(ref, {
        trader,
        side,
        amountIn,
        minimumOut: minimumOut(quote.amountOut),
        referralAccount: null,
      });
      const signature = await send(trader, ...instructions);
      return { amountOut: quote.amountOut, signature };
    }

    /** What `loadTokenCosts` says of the member's tokens now, read through the surfnet with the browser's reader. */
    async function costNow(
      reader: TokenHistoryReader = createTokenHistoryReader(RPC!),
      store: ReturnType<typeof createCostStore> | null = null
    ) {
      const { costs, stopped } = await loadTokenCosts(
        { reader, store, paused: () => false },
        {
          wallet: walletOf(ids.member),
          programId: BENCH_PROGRAM_ADDRESS,
          tokens: [
            {
              mint,
              pool: ref.pool,
              accounts: [account],
              amount: await tokens(account),
            },
          ],
        }
      );
      expect(stopped).toBe(false);
      return costs.get(mint);
    }

    /** A reader that writes down what it is asked. */
    function counting(): TokenHistoryReader & { asked: string[] } {
      const inner = createTokenHistoryReader(RPC!);
      const asked: string[] = [];
      return {
        asked,
        signatures: (address, page) => {
          asked.push(`list until=${page.until ? "set" : "-"}`);
          return inner.signatures(address, page);
        },
        transaction: (signature) => {
          asked.push("tx");
          return inner.transaction(signature);
        },
      };
    }

    /** What the member's account held when each step was read. */
    const steps = { paidOut: 0n, bought: 0n, sold: 0n };

    beforeAll(async () => {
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
      const existing = await accountOf(global);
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
      // Launches open only with a treasury set: this run's own.
      await send(
        admin,
        await getSetTreasuryInstructionAsync({
          admin,
          treasury: (await generateKeyPairSigner()).address,
        })
      );
      if (!settings.launchesOpen)
        await send(admin, await getOpenLaunchesInstructionAsync({ admin }));
      settings = (await fetchGlobal(rpc, global, atConfirmed)).data;
      const origin = new TextDecoder().decode(
        Uint8Array.from(settings.passkeyOrigin).subarray(
          0,
          settings.passkeyOriginLen
        )
      );

      // The owner and the member, connected; the owner's token opened.
      ids.owner = await addMember("owner");
      ids.member = await addMember("member");
      await airdrop(walletOf(ids.member));
      const opened = await openToken(ids.owner, opening());
      if (opened.status !== "opened")
        throw new Error(`the owner's token didn't open: ${opened.status}`);
      mint = (await tokenState(ids.owner)).mint;

      // The member's deposit, the owner's close, the launch and the payout.
      clock = await chainNow();
      const { transaction } = await prepareTrustedSaleTransaction(
        requester(ids.member),
        { action: "deposit", mint, lamports: DEPOSIT },
        sale()
      );
      await relayTrustedSaleTransaction(
        requester(ids.member),
        await signAsMember(ids.member, transaction),
        sale()
      );
      await registerPullKey(ids.owner, origin);
      const closed = await sendBenchTransaction(
        {
          instructions: [await buildCloseSaleInstruction(walletOf(ids.owner))],
          signers: [signerOf(ids.owner)],
          computeUnitLimit: CLOSE_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: SMALL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          landed: async () => false,
        },
        sender()
      );
      if (closed.status !== "confirmed")
        throw new Error(`the sale didn't close: ${closed.status}`);
      clock = await chainNow();
      expect(await launchToken(tokenRef(), await launcher())).toEqual({
        status: "launched",
      });
      expect(await payOutToken(tokenRef(), await launcher())).toEqual({
        status: "complete",
        paid: 1,
      });
      expect((await tokenState(ids.owner)).phase).toBe(SalePhase.Live);
      const addresses = await findLaunchAddresses({
        mint,
        dammConfig: BENCH_DEVNET_DAMM_CONFIG,
      });
      const record = await fetchMaybeLaunchRecord(
        rpc,
        addresses.launchRecord,
        atConfirmed
      );
      if (!record.exists) throw new Error("no launch record");
      ref = { mint: record.data.mint, pool: record.data.pool };
      account = (await findTraderAccounts(walletOf(ids.member), mint)).tokens;
    }, TIMEOUT_MS);

    test(
      "after the payout: the tokens cost the deposit",
      async () => {
        steps.paidOut = await tokens(account);
        expect(steps.paidOut).toBeGreaterThan(0n);
        expect(await costNow()).toEqual({ invested: DEPOSIT, received: false });
      },
      TIMEOUT_MS
    );

    test(
      "after a buy: the deposit and what the buy paid, the fee included",
      async () => {
        const { amountOut } = await trade(signerOf(ids.member), "buy", BUY);
        steps.bought = await tokens(account);
        expect(steps.bought - steps.paidOut).toBe(amountOut);
        expect(await costNow()).toEqual({
          invested: DEPOSIT + BUY,
          received: false,
        });
      },
      TIMEOUT_MS
    );

    test(
      "after a part sold: that cost's share for what is left, rounded down",
      async () => {
        const sold = steps.bought / 3n;
        await trade(signerOf(ids.member), "sell", sold);
        steps.sold = await tokens(account);
        expect(steps.sold).toBe(steps.bought - sold);
        expect(await costNow()).toEqual({
          invested: ((DEPOSIT + BUY) * steps.sold) / steps.bought,
          received: false,
        });
      },
      TIMEOUT_MS
    );

    test(
      "after tokens someone else sent in: the same cost, and the position marked",
      async () => {
        // Someone outside Bench buys, and sends the member a part.
        const outsider = await generateKeyPairSigner();
        await writeAccount(RPC!, outsider.address, {
          owner: SYSTEM_PROGRAM,
          data: new Uint8Array(0),
          lamports: 2n * SOL,
        });
        await trade(outsider, "buy", SOL / 10n);
        const theirs = (await findTraderAccounts(outsider.address, mint))
          .tokens;
        const sent = (await tokens(theirs)) / 2n;
        await send(
          outsider,
          getTransferInstruction({
            source: theirs,
            destination: account,
            authority: outsider,
            amount: sent,
          })
        );
        expect(await tokens(account)).toBe(steps.sold + sent);
        expect(await costNow()).toEqual({
          invested: ((DEPOSIT + BUY) * steps.sold) / steps.bought,
          received: true,
        });
      },
      TIMEOUT_MS
    );

    test(
      "a second load with what the first kept reads only what is newer, and says the same",
      async () => {
        const memory = new Map<string, string>();
        const store = createCostStore(
          {
            getItem: (key) => memory.get(key) ?? null,
            setItem: (key, value) => void memory.set(key, value),
          },
          "costs"
        );
        const first = counting();
        const said = await costNow(first, store);
        const fetchedFirst = first.asked.filter((a) => a === "tx").length;
        expect(fetchedFirst).toBeGreaterThanOrEqual(4);
        const kept = store.get(mint);
        const second = counting();
        expect(await costNow(second, store)).toEqual(said);
        const fetchedSecond = second.asked.filter((a) => a === "tx").length;
        if (kept) {
          // The node said they were final: only what wasn't is read again.
          expect(second.asked[0]).toBe("list until=set");
          expect(fetchedSecond).toBeLessThan(fetchedFirst);
        } else {
          // A node that never says "finalized" leaves nothing to keep.
          expect(fetchedSecond).toBe(fetchedFirst);
        }
        console.log(
          `[e2e] first load: ${first.asked.length} requests (${fetchedFirst} transactions); second: ${second.asked.length} (${fetchedSecond}); kept: ${kept ? `up to slot ${kept.slot}` : "nothing"}`
        );
      },
      TIMEOUT_MS
    );
  }
);
