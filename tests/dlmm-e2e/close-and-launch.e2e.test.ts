/**
 * The close and the launch of a token on Meteora DLMM Pro, end to end on a
 * local surfnet with mainnet's DLMM Pro build and Bench's config made the
 * way Meteora makes one (helpers.ts), through Bench's own code: the owner's
 * close through prepare and the relay, then the launcher and the settle job
 * as the server runs them (app/lib/server/launcher.ts,
 * dlmm-launch-chain.ts), then the payouts.
 *
 * - The settings: new launches can go to DLMM Pro only while its template is
 *   for today's starting market cap.
 * - One transaction where both steps fit, read back check by check.
 * - Every future address funded below its rent beforehand: the two steps no
 *   longer fit 64 calls together, and the launcher sends them one after the
 *   other.
 * - A stranger's first step, then a stranger's index account for the pool,
 *   and the settle job finishing with the second step alone.
 * - A close that lapsed between the steps, then the second step alone after
 *   the next close.
 * - The switch moved back to DAMM v2 between the steps: the token launches
 *   on DAMM v2, and the empty pool on DLMM Pro stays as it was.
 * - Payouts; every transaction version 1.
 * - Run 4 of the plan: whether the surfnet returns the program's calls to
 *   itself (its events) among a transaction's instructions.
 *
 *   DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *     bun test --conditions=react-server tests/dlmm-e2e/close-and-launch.e2e.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import {
  AccountRole,
  generateKeyPairSigner,
  getBase58Encoder,
  getU32Encoder,
  getU64Encoder,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import {
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  getSetTemplateInstructionAsync,
  getTokenStateDecoder,
  getTokenStateEncoder,
  REOPEN_WAIT,
  SalePhase,
} from "@/app/generated/bench";
import { decodeDlmmPool } from "@/app/lib/dlmm/accounts";
import {
  findDlmmLaunchAddresses,
  findDlmmPoolRecordAddress,
  type DlmmLaunchAddresses,
} from "@/app/lib/dlmm/bench-addresses";
import {
  dlmmLaunchTemplate,
  dlmmPresaleTokens,
} from "@/app/lib/dlmm/launch-template";
import { DLMM_PRO_PROGRAM_ADDRESS } from "@/app/lib/dlmm/program";
import { launchTemplate, presaleTokens } from "@/app/lib/launch-template";
import { buildDlmmCreatePoolInstruction } from "@/app/lib/server/dlmm-launch-chain";
import {
  listUnpaidTickets,
  readDlmmPoolRecord,
  readDlmmSettings,
  readLaunchRecord,
} from "@/app/lib/server/launch-chain";
import {
  launchToken,
  payOutToken,
  settleSales,
  simulateLaunch,
  verifyLaunch,
} from "@/app/lib/server/launcher";
import { createSettleDependencies } from "@/app/lib/server/launcher-runtime";
import dlmmInterface from "../../anchor/idls/dlmm_pro.json";
import { writeAccount } from "../../scripts/lib/surfnet";
import {
  createDlmmWorld,
  type DlmmWorld,
  RPC,
  SOL,
  STARTING_MARKET_CAP,
  TICK_SPACING,
  TIMEOUT_MS,
} from "./helpers";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const TEMPLATE = dlmmLaunchTemplate(STARTING_MARKET_CAP, TICK_SPACING);
/** The least a transfer can leave at a new address: an empty account's rent. */
const LEAST = 890_880n;
/** DLMM Pro's interface file: for an instruction of DLMM Pro's that the app never builds. */
const DLMM_INTERFACE = dlmmInterface as unknown as {
  instructions: {
    name: string;
    discriminator: number[];
    accounts: { name: string; writable?: boolean; signer?: boolean }[];
  }[];
};
/** Anchor's tag in front of an event a program writes by calling itself (`emit_cpi!`). */
const EVENT_TAG = Uint8Array.from([
  0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d,
]);

/** This file's world on the surfnet (helpers.ts); none without one. */
const world: DlmmWorld = RPC
  ? await createDlmmWorld("launch")
  : (null as unknown as DlmmWorld);

describe.skipIf(!RPC)("a token on DLMM Pro: the close and the launch", () => {
  beforeAll(async () => {
    await world.prepare();
  }, TIMEOUT_MS);

  /** A plain SOL transfer, as anyone can send one. */
  const transfer = (
    from: KeyPairSigner,
    to: Address,
    lamports: bigint
  ): Instruction => ({
    programAddress: SYSTEM_PROGRAM,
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
      ...getU64Encoder().encode(lamports),
    ]),
  });

  /** `instruction` with `signer` as the signer of its accounts at `signer`'s address (the builders name a stand-in). */
  const signedBy = (
    instruction: Instruction,
    signer: KeyPairSigner
  ): Instruction => ({
    ...instruction,
    accounts: (instruction.accounts ?? []).map((meta) =>
      meta.address === signer.address
        ? ({ ...meta, signer } as AccountSignerMeta)
        : meta
    ),
  });

  /** Every address of `ownerId`'s DLMM Pro launch, from today's settings. */
  async function launchAddresses(
    ownerId: string
  ): Promise<DlmmLaunchAddresses> {
    const settings = await readDlmmSettings(world.reader());
    if (!settings) throw new Error("no DLMM Pro settings");
    return await findDlmmLaunchAddresses({
      mint: world.mints.get(ownerId)!,
      owner: world.walletOf(ownerId),
      config: settings.config,
      floorArrayIndex: settings.floorArrayIndex,
      topArrayIndex: settings.topArrayIndex,
    });
  }

  /** The 15 addresses a DLMM Pro launch creates (the program's tests' list). */
  const futureAddresses = (a: DlmmLaunchAddresses): Address[] => [
    ...new Set([
      a.dlmmPoolRecord,
      a.launchPayer,
      a.positionNftMint,
      a.positionNftAccount,
      a.position,
      a.pool,
      a.oracle,
      a.reserveX,
      a.reserveY,
      a.tickArrayLower,
      a.tickArrayUpper,
      a.launchRecord,
      a.payoutVault,
      a.launchWsol,
      a.bitmapExtension,
    ]),
  ];

  /** A stranger with SOL: anyone may send either launch step. */
  async function stranger(): Promise<KeyPairSigner> {
    const someone = await generateKeyPairSigner();
    await world.airdrop(someone.address, 5n);
    return someone;
  }

  /** The pool's creation alone, sent by `someone`. */
  async function strangersFirstStep(ownerId: string, someone: KeyPairSigner) {
    const settings = (await readDlmmSettings(world.reader()))!;
    const create = await buildDlmmCreatePoolInstruction({
      payer: someone.address,
      owner: world.walletOf(ownerId),
      mint: world.mints.get(ownerId)!,
      settings,
    });
    return await world.send(someone, signedBy(create, someone));
  }

  /** What the launcher sent from here on: the signatures it handed the node. */
  const sentSince = (before: ReadonlySet<Signature>) =>
    [...world.seen].filter((signature) => !before.has(signature));

  /** A transaction as the surfnet returns it at "confirmed", version 1 included. */
  async function transactionOf(signature: Signature) {
    return await world.rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 1,
      } as never)
      .send();
  }

  /** The launch's read-back and its numbers against the template, for a launch on DLMM Pro. */
  async function expectLaunchedOnDlmm(ownerId: string, presale: bigint) {
    const ref = world.tokenRef(ownerId);
    expect(await verifyLaunch(world.reader(), ref)).toEqual({ ok: true });
    const record = (await readLaunchRecord(world.reader(), ref.mint))!;
    expect(record.amm).toBe(AMM_DLMM_PRO);
    // Exactly what DLMM Pro's curve gives for the presale.
    expect(record.tokensBought).toBe(dlmmPresaleTokens(TEMPLATE, presale));
    const dlmm = (await readDlmmPoolRecord(world.reader(), ref.mint))!;
    expect(record.pool).toBe(dlmm.pool);
    expect(dlmm.floorTick).toBe(TEMPLATE.floorTick);
    expect(dlmm.floorSqrtPrice).toBe(TEMPLATE.floorSqrtPrice);
    const pool = decodeDlmmPool((await world.account(dlmm.pool))!.data);
    expect(pool.initSqrtPrice).toBe(TEMPLATE.floorSqrtPrice);
    expect(pool.tickSpacing).toBe(TICK_SPACING);
    return { record, dlmm, pool };
  }

  test(
    "the switch: DLMM Pro only while its template is for today's starting market cap",
    async () => {
      await world.switchTo(AMM_DAMM_V2);
      // Another starting market cap: the DLMM Pro template is stale.
      const other = launchTemplate(2n * STARTING_MARKET_CAP);
      await world.send(
        world.admin,
        await getSetTemplateInstructionAsync({
          admin: world.admin,
          startingMarketCap: other.startingMarketCap,
          sqrtMinPrice: other.sqrtMinPrice,
          feeSqrtPriceStepBps: other.feeSqrtPriceStepBps,
        })
      );
      const refused = await world.switchTo(AMM_DLMM_PRO).then(
        () => null,
        (error: unknown) => String(error)
      );
      expect(refused).not.toBeNull();
      // Today's again: the switch takes it.
      const today = launchTemplate(STARTING_MARKET_CAP);
      await world.send(
        world.admin,
        await getSetTemplateInstructionAsync({
          admin: world.admin,
          startingMarketCap: today.startingMarketCap,
          sqrtMinPrice: today.sqrtMinPrice,
          feeSqrtPriceStepBps: today.feeSqrtPriceStepBps,
        })
      );
      await world.switchTo(AMM_DLMM_PRO);
    },
    TIMEOUT_MS
  );

  test(
    "one transaction where both steps fit: the launcher sends it once, reads it back, and the depositors are paid their floored shares",
    async () => {
      const deposits = [SOL / 2n, SOL / 4n];
      const presale = deposits[0] + deposits[1];
      const { owner, depositors } = await world.ownerWithSale("one", deposits);
      await world.close(owner);
      const before = new Set(world.seen);
      const payerBefore = await world.balance(world.payer.address);

      // The dry run's simulation first: one transaction.
      const simulated = await simulateLaunch(
        world.tokenRef(owner),
        await world.launcher()
      );
      expect(simulated.ok).toBe(true);
      expect(simulated.transactions).toBeUndefined();

      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      const launches = sentSince(before);
      expect(launches).toHaveLength(1);
      const { record } = await expectLaunchedOnDlmm(owner, presale);
      console.log(
        `[dlmm-e2e] one-transaction launch: Bench's payer spent ${payerBefore - (await world.balance(world.payer.address))} lamports`
      );

      // Run 4: the program's events, written as calls of the program to
      // itself, come back among the transaction's instructions.
      const launch = await transactionOf(launches[0]);
      expect(launch?.version).toBe(1);
      const keys = (
        launch!.transaction.message as unknown as { accountKeys: Address[] }
      ).accountKeys;
      // In the "json" encoding: each call's program by its index, its data in base58.
      const inners = (launch!.meta?.innerInstructions ?? []) as unknown as {
        instructions: { programIdIndex: number; data: string }[];
      }[];
      const selfCalls = inners.flatMap((inner) =>
        inner.instructions.filter(
          (instruction) =>
            keys[instruction.programIdIndex] === BENCH_PROGRAM_ADDRESS &&
            getBase58Encoder()
              .encode(instruction.data)
              .slice(0, 8)
              .every((byte, i) => byte === EVENT_TAG[i])
        )
      );
      console.log(
        `[dlmm-e2e] run 4: the launch's self-call events among its inner instructions: ${selfCalls.length}; its log: ${(launch!.meta?.logMessages ?? []).join("\n").length} characters; compute units ${launch!.meta?.computeUnitsConsumed}`
      );
      // `dlmm_create_pool` and `dlmm_launch` each write one.
      expect(selfCalls.length).toBe(2);

      // The payouts: each depositor's floored share.
      expect(
        await payOutToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "complete", paid: 2 });
      const mint = world.mints.get(owner)!;
      for (const [index, depositor] of depositors.entries()) {
        const held = await world.tokenAccount(
          await world.associatedAccount(world.walletOf(depositor), mint)
        );
        expect(held?.amount).toBe(
          (deposits[index] * record.tokensBought) / presale
        );
      }
      expect(await listUnpaidTickets(RPC!, mint)).toEqual([]);

      // Live already: nothing more is sent.
      const after = new Set(world.seen);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "already-live" });
      expect(sentSince(after)).toHaveLength(0);
    },
    TIMEOUT_MS
  );

  test(
    "every future address funded below its rent beforehand: both steps don't fit 64 calls, so the launcher sends the pool's creation, then the launch",
    async () => {
      const presale = SOL;
      const { owner } = await world.ownerWithSale("funded", [presale]);
      await world.close(owner);
      const a = await launchAddresses(owner);
      const futures = futureAddresses(a);
      expect(futures).toHaveLength(15);
      const someone = await stranger();
      for (const address of futures)
        await world.send(someone, transfer(someone, address, LEAST));

      // The dry run sees it: two transactions.
      const simulated = await simulateLaunch(
        world.tokenRef(owner),
        await world.launcher()
      );
      expect(simulated).toMatchObject({ ok: true, transactions: 2 });

      const before = new Set(world.seen);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      const launches = sentSince(before);
      expect(launches).toHaveLength(2);
      for (const signature of launches) {
        const sent = await transactionOf(signature);
        expect(sent?.version).toBe(1);
        console.log(
          `[dlmm-e2e] a step alone, every address funded below its rent: compute units ${sent?.meta?.computeUnitsConsumed}`
        );
      }
      await expectLaunchedOnDlmm(owner, presale);
      // The launch's own helper accounts gave what they held to the fee payer.
      expect(await world.balance(a.launchPayer)).toBe(0n);
    },
    TIMEOUT_MS
  );

  test(
    "a stranger's first step and a stranger's index account for the pool: the settle job finishes with the second step alone",
    async () => {
      const presale = SOL / 2n;
      const { owner } = await world.ownerWithSale("stranger", [presale]);
      await world.close(owner);
      const someone = await stranger();
      await strangersFirstStep(owner, someone);
      const mint = world.mints.get(owner)!;
      const dlmm = await readDlmmPoolRecord(world.reader(), mint);
      expect(dlmm).not.toBeNull();
      expect((await world.tokenState(owner)).phase).toBe(SalePhase.Closed);

      // DLMM Pro's index account for the pool, which anyone may create.
      const [bitmap] = await (async () => {
        const a = await launchAddresses(owner);
        return [a.bitmapExtension];
      })();
      // Its accounts and their roles as the interface file names them.
      const initialize = DLMM_INTERFACE.instructions.find(
        ({ name }) => name === "initialize_tick_bitmap_extension"
      )!;
      const named: Record<string, Address> = {
        pool: dlmm!.pool,
        tick_array_bitmap_extension: bitmap,
        funder: someone.address,
        system_program: SYSTEM_PROGRAM,
      };
      await world.send(someone, {
        programAddress: DLMM_PRO_PROGRAM_ADDRESS,
        accounts: initialize.accounts.map((meta) => {
          const address = named[meta.name];
          if (!address) throw new Error(`unknown account ${meta.name}`);
          if (meta.signer)
            return {
              address,
              role: AccountRole.WRITABLE_SIGNER,
              signer: someone,
            } as AccountSignerMeta;
          return {
            address,
            role: meta.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
          };
        }),
        data: Uint8Array.from(initialize.discriminator),
      });
      expect((await world.account(bitmap))?.owner).toBe(
        DLMM_PRO_PROGRAM_ADDRESS
      );

      // The settle job, as `npm run settle-sales -- --run` runs it.
      const lines: string[] = [];
      const before = new Set(world.seen);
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
      expect(report.launched).toBeGreaterThanOrEqual(1);
      // The second step alone, and the payout.
      expect(sentSince(before).length).toBeGreaterThanOrEqual(2);
      await expectLaunchedOnDlmm(owner, presale);
      expect(await listUnpaidTickets(RPC!, mint)).toEqual([]);
    },
    TIMEOUT_MS
  );

  test(
    "a close that lapsed after the first step: the launcher refuses it; after the owner's next close the second step goes alone",
    async () => {
      const presale = SOL / 4n;
      const { owner } = await world.ownerWithSale("lapse", [presale]);
      await world.close(owner);
      await strangersFirstStep(owner, await stranger());

      // The close as old as a lapse and the day after it: the sale is open
      // again, and closable again from now.
      const state = await world.tokenState(owner);
      const now = await world.tick();
      const at = state.address;
      const found = (await world.account(at))!;
      const decoded = getTokenStateDecoder().decode(found.data);
      await writeAccount(RPC!, at, {
        owner: found.owner,
        lamports: found.lamports,
        data: Uint8Array.from(
          getTokenStateEncoder().encode({
            ...decoded,
            closedAt: now - CLOSE_LAPSE - REOPEN_WAIT - 120n,
          })
        ),
      });
      await world.tick();
      const before = new Set(world.seen);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toMatchObject({ status: "failed", kind: "close-lapsed" });
      expect(sentSince(before)).toHaveLength(0);

      // The owner closes again; the pool was created already.
      await world.close(owner);
      const again = new Set(world.seen);
      expect(
        await launchToken(world.tokenRef(owner), await world.launcher())
      ).toEqual({ status: "launched" });
      expect(sentSince(again)).toHaveLength(1);
      await expectLaunchedOnDlmm(owner, presale);
    },
    TIMEOUT_MS
  );

  test(
    "the switch moved back to DAMM v2 between the steps: the token launches on DAMM v2, and its empty pool on DLMM Pro stays as it was",
    async () => {
      const presale = SOL / 4n;
      const { owner } = await world.ownerWithSale("back", [presale]);
      await world.close(owner);
      await strangersFirstStep(owner, await stranger());
      const mint = world.mints.get(owner)!;
      const dlmm = (await readDlmmPoolRecord(world.reader(), mint))!;
      const poolBefore = (await world.account(dlmm.pool))!;

      await world.switchTo(AMM_DAMM_V2);
      try {
        expect(
          await launchToken(world.tokenRef(owner), await world.launcher())
        ).toEqual({ status: "launched" });
        const record = (await readLaunchRecord(world.reader(), mint))!;
        expect(record.amm).toBe(AMM_DAMM_V2);
        expect(record.pool).not.toBe(dlmm.pool);
        // DAMM v2's curve, within the 2 base units its read-back allows.
        const expected = presaleTokens(
          launchTemplate(STARTING_MARKET_CAP),
          presale
        );
        const off =
          record.tokensBought > expected
            ? record.tokensBought - expected
            : expected - record.tokensBought;
        expect(off <= 2n).toBe(true);
        expect(
          await verifyLaunch(world.reader(), world.tokenRef(owner))
        ).toEqual({ ok: true });
        // The pool on DLMM Pro: as the first step left it.
        expect((await world.account(dlmm.pool))?.data).toEqual(poolBefore.data);
        expect(
          await findDlmmPoolRecordAddress(mint).then((at) => world.account(at))
        ).not.toBeNull();
      } finally {
        await world.switchTo(AMM_DLMM_PRO);
      }
    },
    TIMEOUT_MS
  );

  test(
    "every transaction was version 1",
    async () => {
      for (const signature of world.sent)
        expect((await transactionOf(signature))?.version).toBe(1);
      let landed = 0;
      for (const signature of world.seen) {
        const found = await transactionOf(signature);
        if (!found) continue;
        expect(found.version).toBe(1);
        landed += 1;
      }
      // At least the closes, the launches and the payouts above.
      expect(landed).toBeGreaterThanOrEqual(8);
    },
    TIMEOUT_MS
  );
});
