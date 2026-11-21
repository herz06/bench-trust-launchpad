/**
 * Fee claims and the pull of a token on Meteora DLMM Pro, end to end on the
 * DLMM Pro surfnet (helpers.ts), through Bench's own code as the owner's
 * browser and Bench's routes run it: the page's read of the chain, the
 * passkey, the wallet's signature, Bench's relays.
 *
 * - The pull after a buy pays exactly what "trusted with" said, the owner's
 *   half of the fees and what waited; Bench's payer ends with what it had;
 *   the price is on the floor. A second pull at once finds the floor.
 * - Lamports anyone sent beforehand to the four addresses whose rent Bench's
 *   payer lends: the payer ends higher by exactly what they spared it, and
 *   the relay takes the pull (the rule run 3 measured in LiteSVM, here on a
 *   validator, through the relay's own check).
 * - Dust: a position holding less than the pull's order needs stays.
 * - A claim pays exactly what the owner's page showed.
 * - A pool DLMM Pro opened (its mark written with a surfnet cheat code)
 *   after Bench collected: the owner's half waits, and their claim through
 *   the page and the relay pays exactly that without touching the pool;
 *   then claims have ended, and the pull stays ended.
 * - A pool Meteora paused, with DLMM Pro's own `set_pool_status` signed by a
 *   stand-in operator, in each state (swaps off, adding off, both): trades
 *   stop while swaps are off, the pull in every state ("trusted with" 0, and
 *   the owner's page says the pool is paused); the owner's claim and Bench's
 *   collection go on; switched on again, the page offers the pull, and it
 *   lands on the floor.
 * - Run 4's second half: whether the surfnet cuts a pull's log.
 *
 *   DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *     bun test --conditions=react-server tests/dlmm-e2e/pull.e2e.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { getBase58Encoder, type Address, type Signature } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchGlobal,
  findGlobalPda,
} from "@/app/generated/bench";
import {
  createFeeChainReader,
  loadClaimable,
  type Claimable,
} from "@/app/lib/claim-fees/chain";
import { claimFees, type AskedClaim } from "@/app/lib/claim-fees/client";
import {
  toWatchTransaction,
  type RpcTransaction,
} from "@/app/lib/chain/transactions";
import { decodeDlmmPool, DLMM_POOL_HEADER_SIZE } from "@/app/lib/dlmm/accounts";
import {
  dlmmPoolAccountsOf,
  findDlmmOrderAddresses,
} from "@/app/lib/dlmm/bench-addresses";
import {
  claimBoxOf,
  claimRefusalText,
  myTokenOf,
  pullBoxOf,
} from "@/app/lib/my-token/screen";
import {
  createPullChainReader,
  loadPullInput,
  type PullReadiness,
} from "@/app/lib/pull/chain";
import {
  pullLiquidity,
  PullRequestError,
  type PullOutcome,
  type PullPageConfig,
} from "@/app/lib/pull/client";
import { PULL_FEE_LAMPORTS } from "@/app/lib/pull/transactions";
import type { FetchLike } from "@/app/lib/trusted-sale/client";
import {
  handleClaimFeesPrepare,
  handleClaimFeesRelay,
  type ClaimFeesHandlerDependencies,
} from "@/app/lib/server/claim-fees-handlers";
import { prepareClaimFees } from "@/app/lib/server/claim-fees-relay";
import { createClaimFeesRpc } from "@/app/lib/server/claim-fees-runtime";
import { readMarketSnapshot } from "@/app/lib/server/market-chain";
import { readBenchActions } from "@/app/lib/server/program-actions";
import { handlePullRelay } from "@/app/lib/server/pull-handler";
import {
  createPullRpc,
  createPullSubmitter,
} from "@/app/lib/server/pull-runtime";
import { createAccountReader } from "@/app/lib/server/token-chain";
import { findTokenStatePda } from "@/app/generated/bench";
import { findPullAccounts } from "@/app/lib/pull/accounts";
import { tradeErrorMessageOn } from "@/app/lib/amm/trade-errors";
import { getTradeInstructionsFor } from "@/app/lib/amm/trade-instructions";
import { maxSellTokensOn, quoteSellOn } from "@/app/lib/amm/trade";
import {
  DLMM_INVALID_ACTIVATION_ACCESS,
  DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
} from "@/app/lib/dlmm/program";
import { getDlmmSwapInstruction } from "@/app/lib/dlmm/swap";
import { benchPoolOf, type DlmmBenchPool } from "@/app/lib/dlmm/pool";
import { createTradeChainReader, loadTradeState } from "@/app/lib/trade/chain";
import {
  findTraderAccounts,
  wrapTradeSwap,
} from "@/app/lib/trade/instructions";
import { checkTrade } from "@/app/lib/trade/plan";
import { DEFAULT_SLIPPAGE_BPS, minimumOut } from "@/app/lib/trade/quote";
import { TradeSendError } from "@/app/lib/trade/send";
import {
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { mkdirSync, writeFileSync } from "node:fs";
import { createChainHistory } from "@/app/lib/server/chain-history";
import { settleSales } from "@/app/lib/server/launcher";
import { collectFees, readCollectableFees } from "@/app/lib/server/pull-upkeep";
import { createSettleDependencies } from "@/app/lib/server/launcher-runtime";
import { syncTokenEvents } from "@/app/lib/server/token-events";
import { readFinalizedLaunch } from "@/app/lib/server/token-events-runtime";
import { createMemoryTokenEventStore } from "@/app/lib/server/token-events-store";
import {
  DLMM_OPERATOR_SETS_POOL_STATUS,
  setDlmmPoolStatus,
  writeAccount,
  writeDlmmStandInOperator,
} from "../../scripts/lib/surfnet";
import {
  createDlmmWorld,
  RPC,
  SOL,
  TIMEOUT_MS,
  type DlmmWorld,
} from "./helpers";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
/** Where DLMM Pro marks that the pool's access rule reached its target (app/lib/dlmm/pool.ts: dlmmPoolOpened). */
const OPENED_AT = DLMM_POOL_HEADER_SIZE + 96 + 17;
/** The pool's status, what Meteora's operators switched off (app/lib/dlmm/accounts.ts: `poolStatus`, a u16). */
const POOL_STATUS_AT = 566;
/**
 * The least a transfer can leave at a new address (an empty account's rent)
 * and an SPL Token account's rent (what Bench's payer lends for the pull's
 * wrapped-SOL account), as this chain charges them: read in `beforeAll`.
 * The surfnet charges what devnet and mainnet do, 5,080 lamports a byte;
 * LiteSVM, where run 3 measured the rule, the older 6,960.
 */
let LEAST = 0n;
let WSOL_RENT = 0n;
/** Anchor's tag in front of an event a program writes by calling itself. */
const EVENT_TAG = Uint8Array.from([
  0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d,
]);

const world: DlmmWorld = RPC
  ? await createDlmmWorld("pull")
  : (null as unknown as DlmmWorld);

describe.skipIf(!RPC)("a token on DLMM Pro: fee claims and the pull", () => {
  let origin = "";
  const passkeys = new Map<
    string,
    { assert: (challenge: Uint8Array) => Promise<unknown> }
  >();

  beforeAll(async () => {
    await world.prepare();
    LEAST = await world.rpc.getMinimumBalanceForRentExemption(0n).send();
    WSOL_RENT = await world.rpc.getMinimumBalanceForRentExemption(165n).send();
    const settings = (
      await fetchGlobal(
        world.rpc,
        (await findGlobalPda())[0],
        world.atConfirmed
      )
    ).data;
    origin = new TextDecoder().decode(
      Uint8Array.from(settings.passkeyOrigin).subarray(
        0,
        settings.passkeyOriginLen
      )
    );
  }, TIMEOUT_MS);

  /** An owner's launched token, its passkey kept for their pulls. */
  async function launchedToken(label: string, deposits: readonly bigint[]) {
    const token = await world.launched(label, deposits);
    passkeys.set(token.owner, token.passkey as never);
    return token;
  }

  /** What every page loads: public values only. No Jito on a surfnet, so no tip. */
  const pageConfig = (): PullPageConfig => ({
    programId: BENCH_PROGRAM_ADDRESS,
    benchPayer: world.payer.address,
    rpId: new URL(origin).hostname,
    origin,
    tip: null,
  });

  /** What the owner's page has loaded from the chain. */
  const page = (ownerId: string) =>
    loadPullInput(
      createPullChainReader(RPC!),
      pageConfig(),
      world.walletOf(ownerId)
    );

  /** Bench, as the owner's browser reaches it: `POST /api/pull/relay`, wired as for a cluster without Jito. */
  const benchPulls =
    (ownerId: string): FetchLike =>
    async (path, init) => {
      const pullRpc = createPullRpc(RPC!);
      return handlePullRelay(new Request(new URL(path, origin), init), {
        sameOrigin: () => true,
        sessionUser: async () => ({ id: ownerId, xUserId: "x" }),
        isNetworkMember: async () => true,
        dependencies: async () => ({
          accounts: createAccountReader(RPC!),
          memberWallet: async (id) => world.walletOf(id),
          allow: () => true,
          benchPayer: world.payer,
          rpc: pullRpc,
          submitter: createPullSubmitter("plain", pullRpc),
          tip: false,
        }),
      });
    };

  /**
   * The owner's page as it read the chain just before their pool was
   * paused: the pool's status as it was then, nothing switched off, and
   * everything else as it is now. The page reads every 20 seconds, so a pull
   * from such a read can reach Bench while the pool is paused.
   */
  const pageBeforePause =
    (pool: Address) =>
    (ownerId: string): Promise<PullReadiness> => {
      const reader = createPullChainReader(RPC!);
      return loadPullInput(
        {
          ...reader,
          async account(at) {
            const found = await reader.account(at);
            if (at !== pool || !found) return found;
            const data = Uint8Array.from(found.data);
            data.fill(0, POOL_STATUS_AT, POOL_STATUS_AT + 2);
            return { ...found, data };
          },
        },
        pageConfig(),
        world.walletOf(ownerId)
      );
    };

  /** What the owner's page shows in its pull box, from a read of it ("trusted with" as the market has it). */
  async function pullBox(
    ownerId: string,
    mint: Address,
    loaded: PullReadiness
  ) {
    const at = Date.now();
    return pullBoxOf({
      view: myTokenOf(loaded, Number(world.clock)),
      readiness: loaded,
      loadedAt: at,
      nowMs: at,
      trustedLamports: await trustedWith(ownerId, mint),
      prepared: true,
    });
  }

  /** The owner pulls from what their page loaded (or `read` says it loaded): passkey, wallet, then Bench. */
  async function pullFrom(
    ownerId: string,
    read: (ownerId: string) => Promise<PullReadiness> = page
  ): Promise<PullOutcome> {
    const loaded = await read(ownerId);
    if (loaded.status !== "ready")
      throw new Error(`the page has no pull ready: ${loaded.status}`);
    await world.tick();
    return await pullLiquidity(loaded.input, {
      approve: ({ challenge }) =>
        passkeys.get(ownerId)!.assert(challenge) as never,
      signTransaction: (wire) => world.signAsMember(ownerId, wire),
      fetch: benchPulls(ownerId),
    });
  }

  /** A pull that must land: its signature. */
  async function pull(ownerId: string): Promise<Signature> {
    const outcome = await pullFrom(ownerId);
    if (outcome.status !== "landed")
      throw new Error(`the pull didn't land: ${JSON.stringify(outcome)}`);
    world.sent.push(outcome.signature as Signature);
    return outcome.signature as Signature;
  }

  /** The owner's wallet holding exactly what a pull needs it to: its rent minimum and the fee. */
  async function fundForPull(ownerId: string) {
    await writeAccount(RPC!, world.walletOf(ownerId), {
      owner: SYSTEM_PROGRAM,
      data: new Uint8Array(0),
      lamports: LEAST + PULL_FEE_LAMPORTS,
    });
  }

  /** A landed transaction as the surfnet keeps it. */
  async function transactionOf(signature: Signature) {
    const found = await world.rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 1,
      } as never)
      .send();
    if (!found?.meta) throw new Error("the transaction isn't served");
    return found;
  }

  /** "Trusted with" as the market's snapshot has it (app/lib/server/market-chain.ts). */
  async function trustedWith(ownerId: string, mint: Address): Promise<bigint> {
    const { number } = await world.tokenState(ownerId);
    const snapshot = await readMarketSnapshot({
      reader: createAccountReader(RPC!),
      listLiveTokens: async () => [{ number, mint }],
    });
    expect(snapshot.leftOut).toBe(0);
    return snapshot.tokens[0].trustedWithLamports;
  }

  /** The pool's accounts as the owner's page read them with the rest (its readiness carries them on DLMM Pro). */
  async function pageDlmm(ownerId: string) {
    const loaded = await page(ownerId);
    return loaded.status === "ready"
      ? loaded.input.dlmm
      : loaded.status === "no-pull-keys" ||
          loaded.status === "pool-opened" ||
          loaded.status === "pool-paused"
        ? loaded.dlmm
        : undefined;
  }

  /** What a claim would pay, as the owner's page reads it. */
  async function claimable(ownerId: string, mint: Address): Promise<Claimable> {
    const { record } = await world.dlmmPool(mint);
    const found = await loadClaimable(
      createFeeChainReader(RPC!),
      BENCH_PROGRAM_ADDRESS,
      {
        owner: world.walletOf(ownerId),
        mint,
        pool: record.pool,
        dlmm: await pageDlmm(ownerId),
      }
    );
    if (!found) throw new Error("the claim can't be read");
    return found;
  }

  /** Bench's claim routes as the owner's browser reaches them. */
  const benchClaims =
    (memberId: string): FetchLike =>
    async (path, init) => {
      const deps: ClaimFeesHandlerDependencies = {
        sameOrigin: () => true,
        sessionUser: async () => ({ id: memberId, xUserId: "x" }),
        isNetworkMember: async () => true,
        dependencies: async () => ({
          accounts: createAccountReader(RPC!),
          memberWallet: async (id) => world.walletOf(id),
          allow: () => true,
          benchPayer: world.payer,
          rpc: createClaimFeesRpc(RPC!),
        }),
      };
      const request = new Request(new URL(path, origin), init);
      if (path === "/api/claim-fees/prepare")
        return handleClaimFeesPrepare(request, deps);
      if (path === "/api/claim-fees/relay")
        return handleClaimFeesRelay(request, deps);
      throw new Error(`Bench has no such route: ${path}`);
    };

  /** What the owner's page asks for: its own read of the token, the pool's accounts with it. */
  async function askedClaim(
    ownerId: string,
    mint: Address
  ): Promise<AskedClaim> {
    const { record } = await world.dlmmPool(mint);
    const dlmm = await pageDlmm(ownerId);
    return {
      wallet: world.walletOf(ownerId),
      mint,
      pool: record.pool,
      ...(dlmm ? { dlmm } : {}),
    };
  }

  test(
    "a pull after a buy pays exactly what \"trusted with\" said, the owner's half of the fees and what waited; Bench's payer ends with what it had; the price is on the floor",
    async () => {
      const { owner, mint } = await launchedToken("pull", [SOL]);
      await world.buy(await world.trader(), mint, 2n * SOL);
      await fundForPull(owner);

      const trusted = await trustedWith(owner, mint);
      expect(trusted).toBeGreaterThan(0n);
      const waiting = await claimable(owner, mint);
      const walletBefore = await world.balance(world.walletOf(owner));
      const payerBefore = await world.balance(world.payer.address);

      const signature = await pull(owner);
      const landed = await transactionOf(signature);
      expect(landed.version).toBe(1);
      const fee = BigInt(landed.meta!.fee);
      expect(await world.balance(world.walletOf(owner))).toBe(
        walletBefore + trusted + waiting.owner - fee
      );
      expect(await world.balance(world.payer.address)).toBe(payerBefore);

      const { record, pool } = await world.dlmmPool(mint);
      expect(pool).not.toBeNull();
      expect(pool!.sqrtPrice).toBe(record.floorSqrtPrice);
      expect(await trustedWith(owner, mint)).toBe(0n);

      // Run 4, its second half: the program's events among the inner
      // instructions, and the pull's log as the surfnet keeps it.
      const keys = (
        landed.transaction.message as unknown as { accountKeys: Address[] }
      ).accountKeys;
      const inners = (landed.meta!.innerInstructions ?? []) as unknown as {
        instructions: { programIdIndex: number; data: string }[];
      }[];
      const events = inners.flatMap((inner) =>
        inner.instructions.filter(
          (instruction) =>
            keys[instruction.programIdIndex] === BENCH_PROGRAM_ADDRESS &&
            getBase58Encoder()
              .encode(instruction.data)
              .slice(0, 8)
              .every((byte, i) => byte === EVENT_TAG[i])
        )
      );
      const log = landed.meta!.logMessages ?? [];
      console.log(
        `[dlmm-e2e] run 4: the pull's events among its inner instructions: ${events.length}; its log: ${log.length} lines, ${log.join("\n").length} characters, cut: ${log.some((line) => /truncated/i.test(line))}; compute units ${landed.meta!.computeUnitsConsumed}`
      );
      expect(events.length).toBe(1);

      // A second pull at once finds the floor and pays only what is due.
      const again = await page(owner);
      expect(again.status).toBe("ready");
      await fundForPull(owner);
      const before = await world.balance(world.walletOf(owner));
      const second = await pull(owner);
      const secondFee = BigInt((await transactionOf(second)).meta!.fee);
      expect(await world.balance(world.walletOf(owner))).toBe(
        before - secondFee
      );
      expect(await world.balance(world.payer.address)).toBe(payerBefore);
    },
    TIMEOUT_MS
  );

  test(
    "lamports sent beforehand to the four addresses whose rent Bench's payer lends: the relay takes the pull, and the payer ends higher by exactly what they spared it",
    async () => {
      const { owner, mint } = await launchedToken("gifts", [SOL]);
      await world.buy(await world.trader(), mint, SOL);
      await fundForPull(owner);
      const [tokenState] = await findTokenStatePda({
        owner: world.walletOf(owner),
      });
      const order = await findDlmmOrderAddresses({ mint, tokenState });
      const { record } = await world.dlmmPool(mint);
      const { pullWsol } = await findPullAccounts({
        owner: world.walletOf(owner),
        mint,
        pool: record.pool,
      });
      const giver = await world.trader(5n);
      const gifts: [Address, bigint][] = [
        [pullWsol, LEAST],
        [order.orderNftMint, LEAST],
        [order.orderNftAccount, LEAST + 1_000n],
        [order.limitOrder, SOL / 5n],
      ];
      for (const [at, amount] of gifts)
        await world.send(giver, world.transfer(giver, at, amount));

      // With an order: the wrapped-SOL account's gift (below its rent) and
      // the order's three accounts' whole.
      const payerBefore = await world.balance(world.payer.address);
      await pull(owner);
      const spared = LEAST + LEAST + (LEAST + 1_000n) + SOL / 5n;
      expect(await world.balance(world.payer.address)).toBe(
        payerBefore + spared
      );
      for (const [at] of gifts) expect(await world.balance(at)).toBe(0n);

      // On the floor no order is made: the order's gifts stay where they
      // were sent, and the wrapped-SOL account's above its rent goes to the
      // owner, its rent's worth to the payer.
      await fundForPull(owner);
      const more: [Address, bigint][] = [
        [pullWsol, WSOL_RENT + 5_000n],
        [order.orderNftMint, LEAST],
        [order.limitOrder, LEAST],
      ];
      for (const [at, amount] of more)
        await world.send(giver, world.transfer(giver, at, amount));
      const payerOnFloor = await world.balance(world.payer.address);
      await pull(owner);
      expect(await world.balance(world.payer.address)).toBe(
        payerOnFloor + WSOL_RENT
      );
      expect(await world.balance(order.orderNftMint)).toBe(LEAST);
      expect(await world.balance(order.limitOrder)).toBe(LEAST);
    },
    TIMEOUT_MS
  );

  test(
    "dust: after a pull, a buy smaller than twice the pull's order stays in the position for the next pull",
    async () => {
      const { owner, mint } = await launchedToken("dust", [SOL / 2n]);
      await world.buy(await world.trader(), mint, SOL / 2n);
      await fundForPull(owner);
      await pull(owner);
      // 0.0015 SOL: less than twice the order of 0.001 SOL.
      await world.buy(await world.trader(5n), mint, 1_500_000n);
      const { pool: before } = await world.dlmmPool(mint);
      expect(await trustedWith(owner, mint)).toBe(0n);
      await fundForPull(owner);
      await pull(owner);
      const { pool: after } = await world.dlmmPool(mint);
      // The position as it was: the price where the buy left it.
      expect(after!.sqrtPrice).toBe(before!.sqrtPrice);
      expect(after!.liquidity).toBe(before!.liquidity);
    },
    TIMEOUT_MS
  );

  test(
    "a claim pays exactly what the owner's page showed; then there is nothing to claim",
    async () => {
      const { owner, mint } = await launchedToken("claim", [SOL]);
      await world.buy(await world.trader(), mint, 3n * SOL);
      const shown = await claimable(owner, mint);
      expect(shown.payable).toBe(true);
      const before = await world.balance(world.walletOf(owner));
      const outcome = await claimFees(await askedClaim(owner, mint), {
        fetch: benchClaims(owner),
        signTransaction: (wire) => world.signAsMember(owner, wire),
      });
      world.sent.push(outcome.signature as Signature);
      expect(outcome.payout.owner).toBe(shown.owner);
      // Bench pays the claim's fee: the owner gets the payout whole.
      expect(await world.balance(world.walletOf(owner))).toBe(
        before + shown.owner
      );
      const after = await claimable(owner, mint);
      expect(after.refusal).toBe("nothing_to_claim");
    },
    TIMEOUT_MS
  );

  /** The trade box's state for `trader` on the token of `ownerId`, as the page reads it. */
  async function tradeState(trader: Address, ownerId: string, mint: Address) {
    const { number } = await world.tokenState(ownerId);
    const { record } = await world.dlmmPool(mint);
    const state = await loadTradeState(createTradeChainReader(RPC!), {
      programId: BENCH_PROGRAM_ADDRESS,
      number,
      mint,
      pool: record.pool,
      member: { wallet: trader, ...(await findTraderAccounts(trader, mint)) },
      treasury: null,
    });
    if (!state || state.venue.amm !== "dlmm")
      throw new Error("the trade box reads no state");
    return state as typeof state & { pool: DlmmBenchPool };
  }

  /** `instructions` in a version 1 transaction of `signer`'s with fixed limits, sent without the node's simulation: how it ended. */
  async function sendUnchecked(
    signer: KeyPairSigner,
    instructions: readonly Instruction[]
  ): Promise<{ signature: Signature; err: unknown }> {
    const { value: lifetime } = await world.rpc
      .getLatestBlockhash({ commitment: "confirmed" })
      .send();
    const transaction = await signTransactionMessageWithSigners(
      setTransactionMessageConfig(
        {
          computeUnitLimit: 400_000,
          loadedAccountsDataSizeLimit: 8 * 1024 * 1024,
        },
        pipe(
          createTransactionMessage({ version: 1 }),
          (m) => setTransactionMessageFeePayerSigner(signer, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
          (m) => appendTransactionMessageInstructions([...instructions], m)
        )
      )
    );
    const signature = getSignatureFromTransaction(transaction);
    await world.rpc
      .sendTransaction(getBase64EncodedWireTransaction(transaction), {
        encoding: "base64",
        skipPreflight: true,
      })
      .send();
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const {
        value: [status],
      } = await world.rpc.getSignatureStatuses([signature]).send();
      if (
        status?.confirmationStatus === "confirmed" ||
        status?.confirmationStatus === "finalized"
      )
        return { signature, err: status.err };
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${signature} wasn't confirmed`);
  }

  test(
    "after a pull, a holder with spare tokens sells exactly the largest sale back onto the floor; there the box refuses any sale, and one sent anyway is refused by DLMM Pro in the box's words",
    async () => {
      const { owner, mint } = await launchedToken("floor", [SOL]);
      const early = await world.trader(10n);
      await world.buy(early, mint, 2n * SOL);
      await fundForPull(owner);
      await pull(owner);
      const late = await world.trader(5n);
      await world.buy(late, mint, SOL / 2n);

      // The early buyer holds more than the pool can take back now.
      const state = await tradeState(early.address, owner, mint);
      const largest = maxSellTokensOn(state.pool);
      const { tokens } = await findTraderAccounts(early.address, mint);
      const held = (await world.tokenAccount(tokens))!.amount;
      expect(largest).toBeGreaterThan(0n);
      expect(held).toBeGreaterThan(largest);
      const quote = quoteSellOn(state.pool, largest)!;
      const sold = await world.send(
        early,
        await getTradeInstructionsFor(state.venue, state.pool, {
          trader: early,
          side: "sell",
          amountIn: largest,
          minimumOut: minimumOut(quote.amountOut, DEFAULT_SLIPPAGE_BPS),
          referralAccount: null,
        })
      );
      expect(sold).toBeDefined();
      const { record } = await world.dlmmPool(mint);
      const after = await tradeState(early.address, owner, mint);
      expect(after.pool.sqrtPrice).toBe(record.floorSqrtPrice);
      expect(maxSellTokensOn(after.pool)).toBe(0n);

      // On the floor the box offers no sale.
      const left = held - largest;
      const { refusal } = checkTrade({
        side: "sell",
        amountIn: left,
        pool: after.pool,
        member: after.member!,
        ownToken: false,
        rents: { tokenAccount: WSOL_RENT, wallet: LEAST },
        words: { atLeast: String, atMost: String } as never,
        protection: null,
      } as never);
      expect(refusal?.code).toBe("nobody_can_sell");

      // A sale sent anyway, built by hand: DLMM Pro refuses it whole.
      const input = {
        trader: early,
        side: "sell" as const,
        amountIn: left,
        minimumOut: 1n,
        referralAccount: null,
      };
      const refused = await sendUnchecked(
        early,
        await wrapTradeSwap(
          mint,
          input,
          await getDlmmSwapInstruction(after.pool, input)
        )
      );
      const code = Number(
        (
          (refused.err as { InstructionError?: [unknown, { Custom?: number }] })
            ?.InstructionError?.[1] ?? {}
        ).Custom
      );
      expect(code).toBe(DLMM_NOT_CONSUMING_FULL_AMOUNT_IN);
      expect(
        tradeErrorMessageOn(
          new TradeSendError("failed", code, refused.signature),
          "dlmm"
        )
      ).toBe(
        "The pool can't fill a trade of this size right now. Try a smaller amount. Only the network fee was paid."
      );
    },
    TIMEOUT_MS
  );

  /** Waits until the surfnet has finalized the slot of `signature`: the history reader reads finalized slots only. */
  async function finalized(signature: Signature) {
    const found = await world.rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
      })
      .send();
    if (!found) throw new Error("the transaction isn't served");
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const slot = await world.rpc.getSlot({ commitment: "finalized" }).send();
      if (slot >= found.slot) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error("the surfnet didn't finalize the slot");
  }

  /** A JSON value of what kit returns: its bigints as numbers, as the node sent them. */
  const asJson = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (_, inner) =>
        typeof inner === "bigint" ? Number(inner) : inner
      )
    );

  test(
    "the settle job collects Bench's half; what Bench's program did is read from the chain's finalized history with the amounts of its own events, although the pull's log is cut",
    async () => {
      const { owner, mint } = await launchedToken("records", [SOL]);
      const trader = await world.trader(20n);
      await world.buy(trader, mint, 4n * SOL);

      // The settle job, as `npm run settle-sales -- --run` runs it: Bench's
      // half of the fees is over its minimum, so it collects. What it takes
      // from this token is Bench's half as read just before.
      const due = await readCollectableFees(
        { owner: world.walletOf(owner), mint },
        { accounts: createAccountReader(RPC!) }
      );
      expect(due).toBeGreaterThan(10_000_000n);
      const lines: string[] = [];
      await world.tick();
      const report = await settleSales(
        {
          ...(await createSettleDependencies({
            benchPayer: world.payer,
            rpcUrl: RPC!,
            print: (line) => lines.push(line),
          })),
          sender: world.sender(),
          now: () => world.clock,
        },
        { mode: "run", maxLamports: SOL }
      );
      console.log(lines.map((line) => `[dlmm-e2e] ${line}`).join("\n"));
      expect(report.stopped).toBeUndefined();
      expect(report.feeReadFailures).toBe(0);
      expect(report.feesCollectedLamports ?? 0n).toBeGreaterThan(0n);

      // The owner's claim pays their half and what the collection left them.
      const shown = await claimable(owner, mint);
      expect(shown.waiting).toBeGreaterThan(0n);
      const claimed = await claimFees(await askedClaim(owner, mint), {
        fetch: benchClaims(owner),
        signTransaction: (wire) => world.signAsMember(owner, wire),
      });
      expect(claimed.payout.owner).toBe(shown.owner);

      // A buy, then the pull, whose log is cut.
      await world.buy(trader, mint, SOL);
      await fundForPull(owner);
      const walletBefore = await world.balance(world.walletOf(owner));
      const pulled = await pull(owner);
      const fee = BigInt((await transactionOf(pulled)).meta!.fee);
      const paid =
        (await world.balance(world.walletOf(owner))) - walletBefore + fee;
      await finalized(pulled);

      const history = createChainHistory(RPC!);
      const launch = await readFinalizedLaunch(history, mint);
      expect(launch).not.toBeNull();
      const store = createMemoryTokenEventStore();
      const deps = {
        rpc: history,
        store,
        launchCounts: async () => launch,
      };
      const token = { mint, launchRecord: launch!.address };
      const sync = await syncTokenEvents(deps, token);
      expect(sync).toMatchObject({
        unreadable: 0,
        more: false,
        waiting: false,
        incomplete: false,
        pullsUnstored: 0,
        gaps: [],
      });
      const events = await store.events(mint);
      expect(events.map((event) => event.kind)).toEqual([
        "fees_collected",
        "fees_claimed",
        "pulled",
      ]);
      const [collection, claim, pullEvent] = events;
      expect(collection.benchFeesLamports).toBe(due);
      expect(claim.paidLamports).toBe(shown.owner);
      expect(pullEvent.paidLamports).toBe(paid);
      expect(pullEvent.signature).toBe(pulled);
      expect(await store.flagged()).toEqual([]);

      // The three as the node keeps them, for the event reader's unit test
      // (app/lib/server/program-actions.dlmm.fixture.test.ts).
      const record = process.env.DLMM_E2E_RECORD;
      if (record) {
        const transactions: Record<string, unknown> = {};
        for (const event of events)
          transactions[event.signature] = asJson(
            await world.rpc
              .getTransaction(event.signature, {
                commitment: "confirmed",
                encoding: "json",
                maxSupportedTransactionVersion: 1,
              } as never)
              .send()
          );
        mkdirSync(record.replace(/\/[^/]*$/, ""), { recursive: true });
        writeFileSync(
          record,
          `${JSON.stringify(
            {
              note: "Bench's DLMM Pro collection (sent by the settle job), the owner's claim and a pull of one token, on the DLMM Pro surfnet of tests/dlmm-e2e (offline, mainnet's DLMM Pro build), each transaction by its signature as getTransaction gives it (encoding json, version 1 supported), and the events Bench's reader stored for them. The pull's log is cut by the node.",
              mint,
              events: asJson(events),
              transactions,
            },
            null,
            2
          )}\n`
        );
      }
    },
    TIMEOUT_MS
  );

  test(
    "a pool DLMM Pro opened after Bench collected: the owner's page says pulls have ended and offers what waits; the claim through the page and the relay pays exactly that, without touching the pool; then claims have ended, and both stay so",
    async () => {
      const { owner, mint } = await launchedToken("opened", [SOL]);
      await world.buy(await world.trader(), mint, SOL);
      const { record } = await world.dlmmPool(mint);

      // Bench collects its half while the pool is closed: the owner's half
      // then waits in the token's SOL vault.
      const upkeep = {
        accounts: createAccountReader(RPC!),
        sender: world.sender(),
      };
      const due = await claimable(owner, mint);
      expect(due.bench).toBeGreaterThan(0n);
      expect(await collectFees(mint, upkeep, { minLamports: 1n })).toEqual({
        status: "collected",
        lamports: due.bench,
      });
      const waiting = (await claimable(owner, mint)).waiting;
      expect(waiting).toBe(due.owner);

      // DLMM Pro's mark that the target was reached, written by hand: the
      // real way there is buying the whole range.
      const found = (await world.account(record.pool))!;
      const data = Uint8Array.from(found.data);
      data[OPENED_AT] = 1;
      await writeAccount(RPC!, record.pool, {
        owner: found.owner,
        lamports: found.lamports,
        data,
      });

      // The owner's page: pulls have ended, and what waits is offered.
      const loaded = await page(owner);
      expect(loaded.status).toBe("pool-opened");
      const shown = await loadClaimable(
        createFeeChainReader(RPC!),
        BENCH_PROGRAM_ADDRESS,
        {
          owner: world.walletOf(owner),
          mint,
          pool: record.pool,
          dlmm: loaded.status === "pool-opened" ? loaded.dlmm : null,
        }
      );
      expect(shown).toMatchObject({
        fees: 0n,
        bench: 0n,
        waiting,
        owner: waiting,
        refusal: null,
        payable: true,
        opened: true,
      });
      const view = myTokenOf(loaded, Number(world.clock));
      expect(claimBoxOf(view, shown, String)).toEqual({
        kind: "offer",
        payout: waiting,
        opened: true,
      });
      expect(await pullBox(owner, mint, loaded)).toEqual({ kind: "ended" });
      expect(await trustedWith(owner, mint)).toBe(0n);
      // Bench's collection stays refused: nothing is read to collect.
      expect(
        await readCollectableFees(
          { owner: world.walletOf(owner), mint },
          upkeep
        )
      ).toBe(0n);

      // The claim, as the page sends it through Bench's routes: it pays
      // exactly what waited, and the pool and the position are as they were.
      const before = {
        wallet: await world.balance(world.walletOf(owner)),
        pool: (await world.account(record.pool))!.data,
        position: (await world.account(record.position))!.data,
      };
      const claimed = await claimFees(await askedClaim(owner, mint), {
        fetch: benchClaims(owner),
        signTransaction: (wire) => world.signAsMember(owner, wire),
      });
      world.sent.push(claimed.signature as Signature);
      expect(claimed.payout).toEqual({ owner: waiting, bench: 0n });
      expect(await world.balance(world.walletOf(owner))).toBe(
        before.wallet + waiting
      );
      expect((await world.account(record.pool))!.data).toEqual(before.pool);
      expect((await world.account(record.position))!.data).toEqual(
        before.position
      );
      // Its event, read as Bench's records read it: no fees, none for Bench,
      // and what waited paid.
      const signature = claimed.signature as Signature;
      const { actions, unreadable } = readBenchActions(
        toWatchTransaction(
          signature,
          (await transactionOf(signature)) as unknown as RpcTransaction
        ),
        { mint }
      );
      expect(unreadable).toBe(false);
      expect(actions).toEqual([
        {
          kind: "fees_claimed",
          event: {
            kind: "fees_claimed",
            mint,
            feesClaimed: 0n,
            benchFees: 0n,
            paid: waiting,
          },
        },
      ]);

      // Nothing waits now: the next claim box says claims have ended, Bench
      // refuses a claim, and the pull stays ended.
      const again = await page(owner);
      expect(again.status).toBe("pool-opened");
      const after = await claimable(owner, mint);
      expect(after).toMatchObject({
        fees: 0n,
        owner: 0n,
        refusal: "claims_ended",
        payable: false,
        opened: true,
      });
      expect(
        claimBoxOf(myTokenOf(again, Number(world.clock)), after, String)
      ).toEqual({
        kind: "refused",
        why: claimRefusalText("claims_ended", String, after),
      });
      await expect(
        prepareClaimFees(
          { id: owner },
          {
            accounts: createAccountReader(RPC!),
            memberWallet: async (id) => world.walletOf(id),
            allow: () => true,
            benchPayer: world.payer,
            rpc: createClaimFeesRpc(RPC!),
          }
        )
      ).rejects.toMatchObject({ code: "claims_ended" });
      expect(await pullBox(owner, mint, again)).toEqual({ kind: "ended" });
      expect(await trustedWith(owner, mint)).toBe(0n);
    },
    TIMEOUT_MS
  );

  /** The token's pool as Bench reads it whatever its status (app/lib/dlmm/pool.ts: anyStatus), and that status. */
  async function poolAnyStatus(mint: Address) {
    const { record } = await world.dlmmPool(mint);
    const [pool, floorTickArray, topTickArray, position] =
      await createAccountReader(RPC!).getAccounts([
        record.pool,
        record.tickArrayLower,
        record.tickArrayUpper,
        record.position,
      ]);
    return {
      record,
      status: decodeDlmmPool(pool!.data).poolStatus,
      pool: benchPoolOf(
        {
          address: record.pool,
          mint,
          pool,
          floorTickArray,
          topTickArray,
          position,
        },
        { anyStatus: true }
      ),
    };
  }

  /**
   * A trade of `trader`'s on the token's pool, built as the trade box builds
   * one from the pool read whatever its status, sent without the node's
   * simulation: DLMM Pro's error code, null where the trade landed.
   */
  async function tradeCode(
    trader: KeyPairSigner,
    mint: Address,
    side: "buy" | "sell",
    amountIn: bigint
  ): Promise<number | null> {
    const { pool } = await poolAnyStatus(mint);
    const input = {
      trader,
      side,
      amountIn,
      minimumOut: 1n,
      referralAccount: null,
    };
    const { err } = await sendUnchecked(
      trader,
      await wrapTradeSwap(
        mint,
        input,
        await getDlmmSwapInstruction(pool!, input)
      )
    );
    if (err === null) return null;
    return Number(
      (
        (err as { InstructionError?: [unknown, { Custom?: number }] })
          ?.InstructionError?.[1] ?? {}
      ).Custom
    );
  }

  test(
    "a pool Meteora paused (its swaps, its adding or both switched off): trades stop while swaps are off and the pull in every state, so \"trusted with\" says 0; the owner's claim and Bench's collection go on, each paying what the pages read; switched on again, a buy and a pull land",
    async () => {
      const { owner, mint } = await launchedToken("paused", [SOL]);
      const trader = await world.trader(50n);
      // Meteora's operator, as a stand-in that may set a pool's status.
      const operator = await writeDlmmStandInOperator(
        RPC!,
        DLMM_OPERATOR_SETS_POOL_STATUS
      );
      const upkeep = {
        accounts: createAccountReader(RPC!),
        sender: world.sender(),
      };
      const { record } = await world.dlmmPool(mint);
      for (const status of [1, 2, 3]) {
        const swapsOff = (status & 1) !== 0;
        await world.buy(trader, mint, 2n * SOL);
        await setDlmmPoolStatus(RPC!, record.pool, status, operator);
        expect((await poolAnyStatus(mint)).status).toBe(status);

        // Trades: DLMM Pro refuses them while swaps are off, and the trade
        // box reads no pool to trade on then.
        const { tokens } = await findTraderAccounts(trader.address, mint);
        const held = (await world.tokenAccount(tokens))!.amount;
        const refusedWhileOff = swapsOff
          ? DLMM_INVALID_ACTIVATION_ACCESS
          : null;
        expect(await tradeCode(trader, mint, "buy", SOL / 10n)).toBe(
          refusedWhileOff
        );
        expect(await tradeCode(trader, mint, "sell", held / 10n)).toBe(
          refusedWhileOff
        );
        const box = await loadTradeState(createTradeChainReader(RPC!), {
          programId: BENCH_PROGRAM_ADDRESS,
          number: (await world.tokenState(owner)).number,
          mint,
          pool: record.pool,
          member: {
            wallet: trader.address,
            ...(await findTraderAccounts(trader.address, mint)),
          },
          treasury: null,
        });
        expect(box === null).toBe(swapsOff);

        // The owner's page: no pull while anything is switched off, and it
        // says so, where it used to say there was nothing to pull.
        const loaded = await page(owner);
        expect(loaded).toEqual({
          status: "pool-paused",
          mint,
          pool: record.pool,
          pulls: 0,
          dlmm: await dlmmPoolAccountsOf(record),
        });
        expect(await pullBox(owner, mint, loaded)).toEqual({ kind: "paused" });

        // The fees: the owner's page reads them, Bench's collection takes
        // its half, the owner's claim pays theirs, each to the lamport.
        const shown = await claimable(owner, mint);
        expect(shown.fees).toBeGreaterThan(0n);
        expect(shown.payable).toBe(true);
        expect(
          claimBoxOf(myTokenOf(loaded, Number(world.clock)), shown, String)
        ).toEqual({ kind: "offer", payout: shown.owner });
        expect(
          await readCollectableFees(
            { owner: world.walletOf(owner), mint },
            upkeep
          )
        ).toBe(shown.bench);
        expect(await collectFees(mint, upkeep, { minLamports: 1n })).toEqual({
          status: "collected",
          lamports: shown.bench,
        });
        expect((await claimable(owner, mint)).owner).toBe(shown.owner);
        const before = await world.balance(world.walletOf(owner));
        const claimed = await claimFees(await askedClaim(owner, mint), {
          fetch: benchClaims(owner),
          signTransaction: (wire) => world.signAsMember(owner, wire),
        });
        world.sent.push(claimed.signature as Signature);
        expect(claimed.payout.owner).toBe(shown.owner);
        expect(await world.balance(world.walletOf(owner))).toBe(
          before + shown.owner
        );

        // The pull: DLMM Pro refuses it in every such state, so "trusted
        // with" says 0, and the owner's page offers none (my-token/screen.ts).
        // One built from a read just before the pause, sent anyway, is
        // refused in simulation.
        expect(await trustedWith(owner, mint)).toBe(0n);
        await fundForPull(owner);
        expect(await pullBox(owner, mint, await page(owner))).toEqual({
          kind: "paused",
        });
        const refused = await pullFrom(
          owner,
          pageBeforePause(record.pool)
        ).then(
          () => null,
          (error: unknown) => error
        );
        expect(refused).toBeInstanceOf(PullRequestError);
        expect((refused as PullRequestError).code).toBe("simulation_failed");
        expect(
          (refused as PullRequestError).logs?.some((line) =>
            line.includes(`Error Number: ${DLMM_INVALID_ACTIVATION_ACCESS}.`)
          )
        ).toBe(true);

        await setDlmmPoolStatus(RPC!, record.pool, 0, operator);
      }

      // Switched on again: a buy, the page offers the pull, and it lands on
      // the floor.
      await world.buy(trader, mint, SOL);
      expect(await trustedWith(owner, mint)).toBeGreaterThan(0n);
      await fundForPull(owner);
      const reopened = await page(owner);
      expect(reopened.status).toBe("ready");
      expect(await pullBox(owner, mint, reopened)).toEqual({ kind: "offer" });
      await pull(owner);
      const { pool } = await world.dlmmPool(mint);
      expect(pool!.sqrtPrice).toBe(record.floorSqrtPrice);
    },
    TIMEOUT_MS
  );
});
