import "./test-env";
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  fakeTurnkeyServer,
  fakeTurnkeyWalletDetails,
  fakeXUserId,
  registerFakeTurnkeyAccounts,
} from "./fake-turnkey.dev";
import {
  type CatchUpDependencies,
  catchUpOperations,
  formatSol,
  jobOperations,
  LAMPORTS_PER_SOL,
  MAX_CONCURRENCY,
  type OpenTokensJobDependencies,
  type OpenTokensJobOptions,
  parseOpenTokensArguments,
  parseSol,
  PREPARE_CONCURRENCY,
  runOpenTokensCatchUp,
  runOpenTokensJob,
  runPrepareTokenFiles,
} from "./open-tokens-job";
import type { PayerVerdict } from "./payer-budget";
import { PAYER_COSTS } from "./payer-kinds";
import { createFakePermanentStorage } from "./permanent-storage-fake.dev";
import {
  createFakeChain,
  createFakeSenderRpc,
  deployPrograms,
  SYSTEM_PROGRAM,
  testPayer,
} from "./test-token-chain";
import { tokenNumbersTaken } from "./token-chain";
import { FAKE_STORAGE_IMAGE } from "./token-metadata";
import type {
  CheckOutcome,
  OpeningDependencies,
  OpeningMember,
  OpenOutcome,
} from "./token-opening";
import { checkWalletWithTurnkey } from "./turnkey-wallet";

/** One creation's estimated cost in the fakes: about the plan's 0.0192 SOL. */
const COST = 19_200_000n;

type FakeMember = { id: string; check: CheckOutcome; open?: OpenOutcome };

const ready = (): FakeMember => ({
  id: randomUUID(),
  check: { status: "ready" },
});

/** The job's dependencies, all fake; `calls` records every operation in order. */
function fakeJob(
  members: FakeMember[],
  overrides: Partial<OpenTokensJobDependencies> = {}
) {
  const calls: string[] = [];
  const lines: string[] = [];
  const state = { balance: 10n * LAMPORTS_PER_SOL, spendPerToken: COST };
  const member = (id: string) => members.find((m) => m.id === id)!;
  const deps: OpenTokensJobDependencies = {
    countMembersWithoutWallet: async () => 0,
    connectedMemberIds: async () => members.map((m) => m.id),
    preflight: async () => {
      calls.push("preflight");
      return { ok: true };
    },
    check: async (id) => {
      calls.push(`check ${id}`);
      return member(id).check;
    },
    open: async (id) => {
      calls.push(`open ${id}`);
      const outcome = member(id).open ?? { status: "opened" };
      if (outcome.status === "opened") state.balance -= state.spendPerToken;
      return outcome;
    },
    costPerTokenLamports: async () => COST,
    balanceLamports: async () => state.balance,
    simulateOne: async () => {
      calls.push("simulate");
      return { ok: true, unitsConsumed: 84_452n };
    },
    print: (line) => lines.push(line),
    ...overrides,
  };
  const run = (options: OpenTokensJobOptions) =>
    runOpenTokensJob(options, deps);
  return { deps, calls, lines, state, run };
}

const opens = (calls: string[]) => calls.filter((c) => c.startsWith("open "));
const checks = (calls: string[]) => calls.filter((c) => c.startsWith("check "));
const RUN = { mode: "run", maxLamports: LAMPORTS_PER_SOL } as const;

/** Wallets, mints and signatures are base58 runs of 32+ characters; member ids are uuids. */
function expectCountsOnly(lines: string[]) {
  for (const line of lines) {
    expect(line).toStartWith("[open-tokens] ");
    expect(line).not.toMatch(/[1-9A-HJ-NP-Za-km-z]{32,}/);
    expect(line).not.toMatch(/arweave|https?:/i);
  }
}

describe("the go-live job: dry run", () => {
  test("checks every connected member in token-number order, simulates one creation, and sends and uploads nothing", async () => {
    const members = [ready(), ready(), ready()];
    members.push({ id: randomUUID(), check: { status: "already-open" } });
    const job = fakeJob(members);
    const report = await job.run({ mode: "dry-run" });
    expect(job.calls).toEqual([
      "preflight",
      ...members.map((m) => `check ${m.id}`),
      "simulate",
    ]);
    expect(opens(job.calls)).toEqual([]);
    expect(report).toMatchObject({
      mode: "dry-run",
      ok: true,
      connected: 4,
      ready: 3,
      alreadyOpen: 1,
      opened: 0,
      failures: [],
      costPerTokenLamports: COST,
      simulation: { ok: true, unitsConsumed: 84_452n },
    });
    expect(job.lines).toContain(
      "[open-tokens] connected members: 4 (ready 3, already open 1, failed 0)"
    );
    expect(job.lines).toContain(
      "[open-tokens] cost: about 0.0576 SOL for 3 tokens (0.0192 each); bench_payer holds 10 SOL"
    );
    expectCountsOnly(job.lines);
  });

  test("reports failed checks by member id and kind, and a balance short of the cost, still sending nothing", async () => {
    const failing: FakeMember = {
      id: randomUUID(),
      check: { status: "failed", kind: "turnkey-mismatch" },
    };
    const job = fakeJob([ready(), failing, ready()]);
    job.state.balance = COST; // covers one token, not two
    const report = await job.run({ mode: "dry-run" });
    expect(report.ok).toBe(false);
    expect(report.failures).toEqual([
      { memberId: failing.id, kind: "turnkey-mismatch" },
    ]);
    expect(job.lines).toContain(
      `[open-tokens] check failed: member ${failing.id}: turnkey-mismatch`
    );
    expect(job.lines).toContain(
      "[open-tokens] bench_payer's balance doesn't cover the cost"
    );
    expect(opens(job.calls)).toEqual([]);
    expect(job.calls.filter((c) => c === "simulate")).toHaveLength(1);
    expectCountsOnly(job.lines);
  });

  test("a check that throws counts as a failure; the others are still checked", async () => {
    const members = [ready(), ready(), ready()];
    const job = fakeJob(members, {
      check: async (id) => {
        job.calls.push(`check ${id}`);
        if (id === members[1].id)
          throw new Error(
            "wallet 4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T"
          );
        return { status: "ready" };
      },
    });
    const report = await job.run({ mode: "dry-run" });
    expect(checks(job.calls)).toHaveLength(3);
    expect(report.failures).toEqual([
      { memberId: members[1].id, kind: "unexpected-error" },
    ]);
    expectCountsOnly(job.lines);
  });
});

describe("the go-live job: what stops it", () => {
  for (const options of [{ mode: "dry-run" } as const, RUN]) {
    test(`a member without a wallet stops the ${options.mode} before anything else (docs §3.3)`, async () => {
      const job = fakeJob([ready()], {
        countMembersWithoutWallet: async () => 2,
      });
      const report = await job.run(options);
      expect(job.calls).toEqual([]);
      expect(report).toMatchObject({
        ok: false,
        membersWithoutWallet: 2,
        stopped: "every member needs a wallet before any token is opened",
      });
      expect(job.lines).toContain("[open-tokens] members without a wallet: 2");
    });

    test(`a failed preflight stops the ${options.mode} before any member is checked`, async () => {
      const job = fakeJob([ready()], {
        preflight: async () => ({
          ok: false,
          problem: "Global names another bench_payer",
        }),
      });
      const report = await job.run(options);
      expect(checks(job.calls)).toEqual([]);
      expect(report.stopped).toBe(
        "preflight: Global names another bench_payer"
      );
    });
  }

  test("errors that name no member stop the job, and their messages are never printed", async () => {
    const job = fakeJob([ready()], {
      connectedMemberIds: async () => {
        throw new Error(
          "fetch failed: https://rpc.example.com/?api-key=secret-test-key"
        );
      },
    });
    const report = await job.run(RUN);
    expect(report.stopped).toBe("listing connected members failed");
    expect(job.lines.join("\n")).not.toContain("secret");
    expectCountsOnly(job.lines);
  });
});

describe("the go-live job: run", () => {
  test("checks everyone first; any failure stops it before anything is sent", async () => {
    const members = [ready(), ready(), ready(), ready()];
    members[2] = {
      id: members[2].id,
      check: { status: "failed", kind: "number-taken" },
    };
    const job = fakeJob(members);
    const report = await job.run(RUN);
    expect(checks(job.calls)).toEqual(members.map((m) => `check ${m.id}`));
    expect(opens(job.calls)).toEqual([]);
    expect(report).toMatchObject({
      ok: false,
      ready: 3,
      opened: 0,
      stopped: "a check failed, so nothing was sent",
      failures: [{ memberId: members[2].id, kind: "number-taken" }],
    });
  });

  test("opens the ready tokens in token-number order, after every check, skipping open ones", async () => {
    const members = [
      ready(),
      { id: randomUUID(), check: { status: "already-open" } } as FakeMember,
      ready(),
      ready(),
    ];
    const job = fakeJob(members);
    const report = await job.run(RUN);
    const ids = members.map((m) => m.id);
    expect(job.calls).toEqual([
      "preflight",
      ...ids.map((id) => `check ${id}`),
      `open ${ids[0]}`,
      `open ${ids[2]}`,
      `open ${ids[3]}`,
    ]);
    expect(report).toMatchObject({
      ok: true,
      opened: 3,
      alreadyOpen: 1,
      failures: [],
      spentLamports: 3n * COST,
    });
    expect(job.lines).toContain(
      "[open-tokens] opened 3, already open 1, failed 0; spent 0.0576 SOL"
    );
    expectCountsOnly(job.lines);
  });

  test("a token opened meanwhile (by the hook) counts as already open", async () => {
    const member: FakeMember = {
      id: randomUUID(),
      check: { status: "ready" },
      open: { status: "already-open" },
    };
    const report = await fakeJob([member]).run(RUN);
    expect(report).toMatchObject({ ok: true, opened: 0, alreadyOpen: 1 });
  });

  test("a failed creation starts nothing new", async () => {
    const members = [ready(), ready(), ready()];
    members[1].open = { status: "failed", kind: "send-failed" };
    const job = fakeJob(members);
    const report = await job.run(RUN);
    expect(opens(job.calls)).toEqual([
      `open ${members[0].id}`,
      `open ${members[1].id}`,
    ]);
    expect(report).toMatchObject({
      ok: false,
      opened: 1,
      stopped: "a creation failed",
      failures: [{ memberId: members[1].id, kind: "send-failed" }],
    });
    expect(job.lines).toContain(
      `[open-tokens] creation failed: member ${members[1].id}: send-failed`
    );
  });

  test("--max-sol: a cost above the cap stops the run before anything is sent", async () => {
    const job = fakeJob([ready(), ready()]);
    const report = await job.run({ mode: "run", maxLamports: 2n * COST - 1n });
    expect(opens(job.calls)).toEqual([]);
    expect(report.stopped).toBe(
      "the cost (about 0.0384 SOL) is more than --max-sol allows"
    );
  });

  test("--max-sol: the cap holds during the run when creations cost more than estimated", async () => {
    const job = fakeJob([ready(), ready(), ready()]);
    job.state.spendPerToken = 3n * COST;
    const report = await job.run({ mode: "run", maxLamports: 3n * COST });
    expect(opens(job.calls)).toHaveLength(1);
    expect(report).toMatchObject({
      ok: false,
      opened: 1,
      stopped: "--max-sol reached",
      spentLamports: 3n * COST,
    });
  });

  test("a balance short of the cost stops the run before anything is sent", async () => {
    const job = fakeJob([ready(), ready()]);
    job.state.balance = COST;
    const report = await job.run(RUN);
    expect(opens(job.calls)).toEqual([]);
    expect(report.stopped).toBe("bench_payer's balance doesn't cover the cost");
  });

  test("--concurrency: creations start in token-number order, at most n at a time", async () => {
    const members = Array.from({ length: 7 }, ready);
    let running = 0;
    let most = 0;
    const started: string[] = [];
    const job = fakeJob(members, {
      open: async (id) => {
        started.push(id);
        running++;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        return { status: "opened" };
      },
    });
    const report = await job.run({ ...RUN, concurrency: 3 });
    expect(started).toEqual(members.map((m) => m.id));
    expect(most).toBe(3);
    expect(report).toMatchObject({ ok: true, opened: 7 });
  });
});

describe("the job through the real opener (jobOperations), on an in-memory chain", () => {
  /** `count` fake-Turnkey members with numbers 100, 101, …, the programs and Global naming our bench_payer. */
  async function onChain(count: number, globalPayer?: Address) {
    const chain = createFakeChain();
    const payer = await testPayer();
    await deployPrograms(chain, { benchPayer: globalPayer ?? payer.address });
    chain.set({
      address: payer.address,
      owner: SYSTEM_PROGRAM,
      lamports: 10n * LAMPORTS_PER_SOL,
      executable: false,
      data: new Uint8Array(),
    });
    const rpc = createFakeSenderRpc(chain);
    const storage = createFakePermanentStorage();
    const members = new Map<string, OpeningMember>();
    const run = randomUUID().slice(0, 8);
    for (let i = 0; i < count; i++) {
      const id = randomUUID();
      const xUserId = fakeXUserId(`job_${run}_${i}`);
      registerFakeTurnkeyAccounts([xUserId]);
      members.set(id, {
        id,
        xUserId,
        tokenNumber: 100 + i,
        wallet: await fakeTurnkeyWalletDetails(xUserId),
      });
    }
    const noWait = async () => {};
    const opening: OpeningDependencies = {
      loadMember: async (id) => {
        const found = members.get(id);
        return found
          ? { kind: "member", member: found }
          : { kind: "not-found" };
      },
      hasConnection: async (id) => members.has(id),
      checkWithTurnkey: (m) =>
        checkWalletWithTurnkey(fakeTurnkeyServer().api, m),
      storage,
      image: FAKE_STORAGE_IMAGE,
      accounts: chain.reader,
      sender: { rpc, benchPayer: payer },
      send: { sleep: noWait },
      uploadVerify: { sleep: noWait },
    };
    const lines: string[] = [];
    const deps: OpenTokensJobDependencies = {
      ...jobOperations(opening),
      connectedMemberIds: async () => [...members.keys()],
      countMembersWithoutWallet: async () => 0,
      print: (line) => lines.push(line),
    };
    return { rpc, storage, members, deps, lines, opening, chain };
  }

  test("dry run: the checks, the real estimate and one simulation; nothing uploaded or sent", async () => {
    const t = await onChain(3);
    const report = await runOpenTokensJob({ mode: "dry-run" }, t.deps);
    expect(report).toMatchObject({
      ok: true,
      connected: 3,
      ready: 3,
      // 0.01 SOL to Metaplex, two signatures and six accounts' rent at 5,080 lamports a byte.
      costPerTokenLamports: 19_230_200n,
      simulation: { ok: true, unitsConsumed: 84_452n },
    });
    expect(t.storage.uploads).toEqual([]);
    expect(t.rpc.sends).toEqual([]);
    expect(t.rpc.simulations).toHaveLength(1);
    expectCountsOnly(t.lines);
  });

  test("run: every token in token-number order, then a second run finds them all open", async () => {
    const t = await onChain(4);
    const run = { mode: "run", maxLamports: LAMPORTS_PER_SOL } as const;
    expect(await runOpenTokensJob(run, t.deps)).toMatchObject({
      ok: true,
      opened: 4,
      failures: [],
    });
    expect(t.rpc.landed.map((token) => token.number)).toEqual([
      100, 101, 102, 103,
    ]);
    expect(t.storage.uploads).toHaveLength(4);

    expect(await runOpenTokensJob(run, t.deps)).toMatchObject({
      ok: true,
      opened: 0,
      alreadyOpen: 4,
    });
    expect(t.rpc.landed).toHaveLength(4);
    expect(t.storage.uploads).toHaveLength(4);
    expectCountsOnly(t.lines);
  });

  test("run: one member's wallet that Turnkey doesn't confirm stops everyone, before any upload or send", async () => {
    const t = await onChain(3);
    const [, second] = [...t.members.values()];
    second.wallet = await fakeTurnkeyWalletDetails(
      fakeXUserId("job_someone_else")
    );
    const report = await runOpenTokensJob(
      { mode: "run", maxLamports: LAMPORTS_PER_SOL },
      t.deps
    );
    expect(report).toMatchObject({
      ok: false,
      stopped: "a check failed, so nothing was sent",
      failures: [{ memberId: second.id, kind: "turnkey-mismatch" }],
    });
    expect(t.storage.uploads).toEqual([]);
    expect(t.rpc.sends).toEqual([]);
  });

  test("catch-up: every opening is taken from the day's allowance first; the member's own amount passes one over, the day's total ends the run", async () => {
    const t = await onChain(4);
    const ids = [...t.members.keys()];
    const asked: [string, string, bigint][] = [];
    // The first is paid for, the second has used up their own amount, the third meets the day's total.
    const verdicts: PayerVerdict[] = ["ok", "over_member", "over_day"];
    const operations = catchUpOperations(t.opening, {
      reserve: async (kind, memberId, lamports) => {
        asked.push([kind, memberId, lamports]);
        return verdicts[asked.length - 1] ?? "ok";
      },
    });
    const run = () =>
      runOpenTokensCatchUp(
        { mode: "catch-up", maxLamports: LAMPORTS_PER_SOL },
        {
          ...operations,
          connectedMembers: async () =>
            [...t.members.values()].map(({ id, tokenNumber }) => ({
              id,
              tokenNumber,
            })),
          numbersWithToken: (numbers) =>
            tokenNumbersTaken(t.chain.reader, numbers),
          print: (line) => t.lines.push(line),
        }
      );
    expect(operations.dayUsedUp()).toBe(false);
    const first = await run();
    expect(first).toMatchObject({
      ok: true,
      withoutToken: 4,
      opened: 1,
      heldBack: 1,
      ended: "day-used-up",
      failures: [],
    });
    expect(operations.dayUsedUp()).toBe(true);
    // Asked for each opening's measured cost, by member, until the day said no.
    expect(asked).toEqual([
      ["token_opening", ids[0], PAYER_COSTS.tokenOpening],
      ["token_opening", ids[1], PAYER_COSTS.tokenOpening],
      ["token_opening", ids[2], PAYER_COSTS.tokenOpening],
    ]);
    // One token on the chain, one file uploaded: nothing for the refused ones.
    expect(t.storage.uploads).toHaveLength(1);
    expect(t.rpc.landed.map((token) => token.number)).toEqual([100]);

    // The next run, with room in the budget: the open token isn't looked at
    // again, and the three that waited are opened.
    const second = await run();
    expect(second).toMatchObject({
      ok: true,
      connected: 4,
      withoutToken: 3,
      opened: 3,
      heldBack: 0,
    });
    expect(asked.slice(3).map(([, memberId]) => memberId)).toEqual(
      ids.slice(1)
    );
    expect(t.rpc.landed.map((token) => token.number)).toEqual([
      100, 101, 102, 103,
    ]);
    expectCountsOnly(t.lines);
  });

  test("preflight: Global naming another bench_payer stops the job before any check", async () => {
    const other = await testPayer();
    const t = await onChain(2, other.address);
    const report = await runOpenTokensJob({ mode: "dry-run" }, t.deps);
    expect(report.ok).toBe(false);
    expect(report.stopped).toStartWith("preflight: ");
    expect(report.connected).toBe(0);
    expect(t.rpc.simulations).toEqual([]);
  });
});

describe("the scheduled catch-up (--catch-up)", () => {
  type Waiting = {
    id: string;
    tokenNumber: number;
    open?: OpenOutcome | Error;
  };
  const member = (tokenNumber: number, open?: Waiting["open"]): Waiting => ({
    id: randomUUID(),
    tokenNumber,
    ...(open ? { open } : {}),
  });

  /** The catch-up's dependencies, all fake; `calls` records every operation in order. */
  function fakeCatchUp(
    members: Waiting[],
    options: {
      /** Numbers whose token is open already. */
      open?: number[];
      overrides?: Partial<CatchUpDependencies>;
    } = {}
  ) {
    const calls: string[] = [];
    const lines: string[] = [];
    const state = {
      balance: 10n * LAMPORTS_PER_SOL,
      spendPerToken: COST,
      dayUsedUp: false,
    };
    const deps: CatchUpDependencies = {
      connectedMembers: async () => {
        calls.push("list");
        return members.map(({ id, tokenNumber }) => ({ id, tokenNumber }));
      },
      numbersWithToken: async (numbers) => {
        calls.push(`numbers ${numbers.join(",")}`);
        return new Set(options.open ?? []);
      },
      preflight: async () => {
        calls.push("preflight");
        return { ok: true };
      },
      check: async () => {
        throw new Error("the catch-up runs no check of its own");
      },
      open: async (id) => {
        calls.push(`open ${id}`);
        const outcome = members.find((m) => m.id === id)!.open ?? {
          status: "opened" as const,
        };
        if (outcome instanceof Error) throw outcome;
        if (outcome.status === "opened") state.balance -= state.spendPerToken;
        return outcome;
      },
      costPerTokenLamports: async () => COST,
      balanceLamports: async () => state.balance,
      simulateOne: async () => {
        throw new Error("the catch-up simulates nothing");
      },
      dayUsedUp: () => state.dayUsedUp,
      print: (line) => lines.push(line),
      ...options.overrides,
    };
    const run = (maxLamports = LAMPORTS_PER_SOL / 2n, concurrency?: number) =>
      runOpenTokensCatchUp(
        { mode: "catch-up", maxLamports, concurrency },
        deps
      );
    return { deps, calls, lines, state, run };
  }

  test("everyone has their token: two reads, and nothing else is asked, not even the preflight", async () => {
    const members = [member(7), member(12), member(31)];
    const t = fakeCatchUp(members, { open: [7, 12, 31] });
    expect(await t.run()).toEqual({
      ok: true,
      connected: 3,
      withoutToken: 0,
      opened: 0,
      alreadyOpen: 0,
      heldBack: 0,
      failures: [],
    });
    expect(t.calls).toEqual(["list", "numbers 7,12,31"]);
    expect(t.lines).toEqual([
      "[open-tokens] catch-up: spending at most 0.5 SOL, inside the day's allowance for token openings",
      "[open-tokens] connected members: 3 (token open 3, without a token 0)",
    ]);
  });

  test("opens the tokens of the members without one, in token-number order, and looks at nobody else", async () => {
    const members = [member(7), member(12), member(31), member(40)];
    const t = fakeCatchUp(members, { open: [7, 31] });
    const report = await t.run();
    expect(report).toMatchObject({
      ok: true,
      connected: 4,
      withoutToken: 2,
      opened: 2,
      failures: [],
    });
    expect(report.ended).toBeUndefined();
    expect(t.calls).toEqual([
      "list",
      "numbers 7,12,31,40",
      "preflight",
      `open ${members[1].id}`,
      `open ${members[3].id}`,
    ]);
    expect(t.lines.at(-1)).toBe(
      "[open-tokens] opened 2, already open 0, held back by their own day's amount 0, failed 0"
    );
    // No member's id in a run without a failure.
    for (const { id } of members) expect(t.lines.join("\n")).not.toContain(id);
  });

  test("a member whose opening fails is passed over and named, and the others are opened: the run isn't ok", async () => {
    const members = [
      member(7, { status: "failed", kind: "turnkey-mismatch" }),
      member(12),
      member(31, { status: "failed", kind: "upload-failed" }),
      member(40),
      member(41, { status: "already-open" }),
    ];
    const t = fakeCatchUp(members);
    const report = await t.run();
    expect(report).toMatchObject({
      ok: false,
      opened: 2,
      alreadyOpen: 1,
      failures: [
        { memberId: members[0].id, kind: "turnkey-mismatch" },
        { memberId: members[2].id, kind: "upload-failed" },
      ],
    });
    expect(report.stopped).toBeUndefined();
    expect(t.calls.filter((call) => call.startsWith("open"))).toHaveLength(5);
    expect(t.lines).toContain(
      `[open-tokens] opening failed: member ${members[0].id}: turnkey-mismatch`
    );
    expect(t.lines.at(-1)).toBe(
      "[open-tokens] opened 2, already open 1, held back by their own day's amount 0, failed 2"
    );
  });

  test("an opening that throws stops the run: nothing new is begun, and its message is never printed", async () => {
    const members = [
      member(7),
      member(
        12,
        new Error("fetch failed: https://rpc.example/?api-key=secret")
      ),
      member(31),
    ];
    const t = fakeCatchUp(members);
    const report = await t.run();
    expect(report).toMatchObject({
      ok: false,
      stopped: "an opening failed unexpectedly",
      opened: 1,
      failures: [{ memberId: members[1].id, kind: "unexpected-error" }],
    });
    expect(t.calls).not.toContain(`open ${members[2].id}`);
    expect(t.lines.join("\n")).not.toContain("secret");
  });

  test("--max-sol: the run opens what fits and ends there, without failure; the rest waits for the next run", async () => {
    const members = [member(1), member(2), member(3), member(4)];
    // 0.05 SOL carries two openings of 0.0192 SOL, not three.
    const t = fakeCatchUp(members);
    const report = await t.run(50_000_000n);
    expect(report).toMatchObject({ ok: true, opened: 2, ended: "max-sol" });
    expect(t.calls.filter((call) => call.startsWith("open"))).toEqual([
      `open ${members[0].id}`,
      `open ${members[1].id}`,
    ]);
    expect(t.lines.at(-1)).toBe(
      "[open-tokens] --max-sol reached: the rest waits for the next run"
    );
    // Less than one opening: none is begun.
    const none = fakeCatchUp(members);
    expect(await none.run(COST - 1n)).toMatchObject({
      ok: true,
      opened: 0,
      ended: "max-sol",
    });
    expect(none.calls.filter((call) => call.startsWith("open"))).toEqual([]);
  });

  test("--max-sol holds by count where the balance read doesn't move, and by the balance where openings cost more than estimated", async () => {
    const members = Array.from({ length: 6 }, (_, i) => member(i + 1));
    // A node that keeps reporting the old balance.
    const lagging = fakeCatchUp(members, {
      overrides: { balanceLamports: async () => 10n * LAMPORTS_PER_SOL },
    });
    expect(await lagging.run(50_000_000n)).toMatchObject({
      opened: 2,
      ended: "max-sol",
    });
    // Each opening takes 0.03 SOL: after one, 0.03 + 0.0192 still fits 0.05; after two, nothing does.
    const dearer = fakeCatchUp(members);
    dearer.state.spendPerToken = 30_000_000n;
    expect(await dearer.run(50_000_000n)).toMatchObject({
      opened: 2,
      ended: "max-sol",
    });
    // And 0.1 SOL: five by count, but three by the balance (0.09 + 0.0192 > 0.1).
    const three = fakeCatchUp(members);
    three.state.spendPerToken = 30_000_000n;
    expect(await three.run(100_000_000n)).toMatchObject({
      opened: 3,
      ended: "max-sol",
    });
  });

  test("the day's allowance used up ends the run without failure; a member's own amount used up only passes that member over", async () => {
    const overBudget: OpenOutcome = { status: "failed", kind: "over-budget" };
    const members = [
      member(1),
      member(2, overBudget),
      member(3),
      member(4, overBudget),
      member(5),
    ];
    const t = fakeCatchUp(members, {
      overrides: {
        // The budget's own answer: the day's total was reached at member 4.
        dayUsedUp: () => t.calls.includes(`open ${members[3].id}`),
      },
    });
    const report = await t.run();
    expect(report).toMatchObject({
      ok: true,
      opened: 2,
      heldBack: 1,
      ended: "day-used-up",
      failures: [],
    });
    expect(t.calls).not.toContain(`open ${members[4].id}`);
    expect(t.lines.slice(-2)).toEqual([
      "[open-tokens] opened 2, already open 0, held back by their own day's amount 1, failed 0",
      "[open-tokens] the day's allowance for token openings is used up: the rest waits for tomorrow (UTC)",
    ]);
  });

  test("an opening the budget refused doesn't count against --max-sol", async () => {
    const overBudget: OpenOutcome = { status: "failed", kind: "over-budget" };
    const members = [
      member(1, overBudget),
      member(2, overBudget),
      member(3),
      member(4),
      member(5),
    ];
    const t = fakeCatchUp(members);
    // Two openings fit: the two that were paid for, after the two that weren't.
    expect(await t.run(50_000_000n)).toMatchObject({
      opened: 2,
      heldBack: 2,
      ended: "max-sol",
    });
  });

  test("what stops it before anything is opened: a preflight that fails, a payer without one token's cost, a read that fails", async () => {
    const members = [member(1), member(2)];
    const preflight = fakeCatchUp(members, {
      overrides: {
        preflight: async () => ({
          ok: false,
          problem: "Global names another bench_payer",
        }),
      },
    });
    expect(await preflight.run()).toMatchObject({
      ok: false,
      stopped: "preflight: Global names another bench_payer",
      opened: 0,
    });
    const poor = fakeCatchUp(members);
    poor.state.balance = COST - 1n;
    expect(await poor.run()).toMatchObject({
      ok: false,
      stopped: "bench_payer's balance doesn't cover one token",
    });
    for (const [failing, stopped] of [
      ["connectedMembers", "listing connected members failed"],
      ["numbersWithToken", "reading which tokens are open failed"],
      ["preflight", "the preflight failed"],
      ["costPerTokenLamports", "estimating the cost failed"],
      ["balanceLamports", "reading bench_payer's balance failed"],
    ] as const) {
      const t = fakeCatchUp(members, {
        overrides: {
          [failing]: async () => {
            throw new Error("https://rpc.example/?api-key=secret");
          },
        },
      });
      const report = await t.run();
      expect([failing, report.ok, report.stopped]).toEqual([
        failing,
        false,
        stopped,
      ]);
      expect(t.calls.filter((call) => call.startsWith("open"))).toEqual([]);
      expect(t.lines.join("\n")).not.toContain("secret");
    }
  });

  test("--concurrency: openings start in token-number order, at most n at a time", async () => {
    const members = Array.from({ length: 7 }, (_, i) => member(i + 1));
    let running = 0;
    let most = 0;
    const started: string[] = [];
    const t = fakeCatchUp(members, {
      overrides: {
        open: async (id) => {
          started.push(id);
          running++;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 5));
          running--;
          return { status: "opened" };
        },
      },
    });
    expect(await t.run(LAMPORTS_PER_SOL, 3)).toMatchObject({ opened: 7 });
    expect(most).toBe(3);
    expect(started).toEqual(members.map((m) => m.id));
    // More than the job's limit is the limit.
    most = 0;
    started.length = 0;
    await t.run(LAMPORTS_PER_SOL, 50);
    expect(most).toBeLessThanOrEqual(MAX_CONCURRENCY);
  });
});

describe("the command line", () => {
  test("--dry-run, or --run with --max-sol and an optional --concurrency", () => {
    expect(parseOpenTokensArguments(["--dry-run"])).toEqual({
      help: false,
      options: { mode: "dry-run" },
    });
    expect(
      parseOpenTokensArguments([
        "--run",
        "--max-sol",
        "0.25",
        "--concurrency=2",
      ])
    ).toEqual({
      help: false,
      options: { mode: "run", maxLamports: 250_000_000n, concurrency: 2 },
    });
    expect(parseOpenTokensArguments(["--max-sol=1", "--run"])).toEqual({
      help: false,
      options: { mode: "run", maxLamports: LAMPORTS_PER_SOL, concurrency: 1 },
    });
    expect(parseOpenTokensArguments(["--help"])).toEqual({ help: true });
    expect(parseOpenTokensArguments(["--run", "-h"])).toEqual({ help: true });
  });

  test("--catch-up with --max-sol and an optional --concurrency, the scheduled run", () => {
    expect(
      parseOpenTokensArguments(["--catch-up", "--max-sol", "0.5"])
    ).toEqual({
      help: false,
      options: {
        mode: "catch-up",
        maxLamports: LAMPORTS_PER_SOL / 2n,
        concurrency: 1,
      },
    });
    expect(
      parseOpenTokensArguments(["--max-sol=2", "--concurrency=4", "--catch-up"])
    ).toEqual({
      help: false,
      options: {
        mode: "catch-up",
        maxLamports: 2n * LAMPORTS_PER_SOL,
        concurrency: 4,
      },
    });
    for (const args of [
      ["--catch-up"],
      ["--catch-up", "--run", "--max-sol", "1"],
      ["--catch-up", "--dry-run"],
      ["--catch-up", "--prepare-files"],
      ["--catch-up", "--max-sol", "0"],
    ])
      expect(() => parseOpenTokensArguments(args)).toThrow();
    expect(() => parseOpenTokensArguments(["--catch-up"])).toThrow(
      "--catch-up needs --max-sol"
    );
  });

  test("--prepare-files, with an optional --concurrency (default 4)", () => {
    expect(parseOpenTokensArguments(["--prepare-files"])).toEqual({
      help: false,
      options: { mode: "prepare-files", concurrency: PREPARE_CONCURRENCY },
    });
    expect(PREPARE_CONCURRENCY).toBe(4);
    expect(
      parseOpenTokensArguments(["--prepare-files", "--concurrency", "8"])
    ).toEqual({
      help: false,
      options: { mode: "prepare-files", concurrency: 8 },
    });
  });

  test("refuses anything else", () => {
    for (const args of [
      [],
      ["--run"],
      ["--dry-run", "--run"],
      ["--dry-run", "--max-sol", "1"],
      ["--run", "--max-sol"],
      ["--run", "--max-sol", "--concurrency", "2"],
      ["--run", "--max-sol", "0"],
      ["--run", "--max-sol", "-1"],
      ["--run", "--max-sol", "1.0000000001"],
      ["--run", "--max-sol", "1e3"],
      ["--run", "--max-sol", "1", "--concurrency", "0"],
      ["--run", "--max-sol", "1", "--concurrency", String(MAX_CONCURRENCY + 1)],
      ["--run", "--max-sol", "1", "--concurrency", "2.5"],
      ["--run", "--max-sol", "1", "--yes"],
      ["--prepare-files", "--run", "--max-sol", "1"],
      ["--prepare-files", "--dry-run"],
      // Preparing files sends nothing, so it has no budget to take.
      ["--prepare-files", "--max-sol", "1"],
      ["--prepare-files", "--concurrency", "0"],
      ["--prepare-files", "--concurrency", String(MAX_CONCURRENCY + 1)],
    ]) {
      expect(() => parseOpenTokensArguments(args)).toThrow();
    }
  });

  test("SOL amounts are exact, both ways", () => {
    expect(parseSol("0.0192")).toBe(19_200_000n);
    expect(parseSol("2")).toBe(2n * LAMPORTS_PER_SOL);
    expect(parseSol("0.000000001")).toBe(1n);
    expect(formatSol(19_200_000n)).toBe("0.0192");
    expect(formatSol(2n * LAMPORTS_PER_SOL)).toBe("2");
    expect(formatSol(1n)).toBe("0.000000001");
    expect(formatSol(0n)).toBe("0");
    expect(formatSol(-5_000n)).toBe("-0.000005");
  });
});

describe("--prepare-files", () => {
  /** The job's parts, as numbers only: who finished, whose token is open, what each upload does. */
  function parts(
    finished: number[],
    open: number[],
    outcomes: Record<number, "uploaded" | "already-stored" | Error> = {}
  ) {
    const printed: string[] = [];
    const prepared: number[] = [];
    let running = 0;
    let most = 0;
    return {
      printed,
      prepared,
      most: () => most,
      deps: {
        finishedMemberNumbers: async () => finished,
        numbersWithToken: async (numbers: readonly number[]) =>
          new Set(numbers.filter((number) => open.includes(number))),
        prepare: async (number: number) => {
          running++;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 5));
          running--;
          prepared.push(number);
          const outcome = outcomes[number] ?? "uploaded";
          if (outcome instanceof Error) throw outcome;
          return outcome;
        },
        print: (line: string) => printed.push(line),
      },
    };
  }

  test("uploads the file of every finished member without a token, and counts", async () => {
    const p = parts([3, 5, 8, 13, 21], [5, 21], { 8: "already-stored" });
    const report = await runPrepareTokenFiles(
      { mode: "prepare-files", concurrency: 2 },
      p.deps
    );
    expect(p.prepared.sort((a, b) => a - b)).toEqual([3, 8, 13]);
    expect(report).toEqual({
      ok: true,
      finished: 5,
      withToken: 2,
      uploaded: 2,
      alreadyStored: 1,
      failed: 0,
    });
    expect(p.printed).toEqual([
      "[open-tokens] members who finished signing up: 5 (token open 2, without a token 3)",
      "[open-tokens] files: uploaded 2, already kept 1, failed 0",
    ]);
  });

  test("a failed upload is counted and named nowhere; the others go on", async () => {
    const p = parts([1, 2, 3], [], {
      2: new Error("Turbo refused 2: https://arweave.net/x"),
    });
    const report = await runPrepareTokenFiles(
      { mode: "prepare-files", concurrency: 1 },
      p.deps
    );
    expect(report).toMatchObject({ ok: false, uploaded: 2, failed: 1 });
    expect(p.prepared).toEqual([1, 2, 3]);
    for (const line of p.printed) {
      expect(line).not.toContain("arweave");
      expect(line).not.toMatch(/\b2\b.*refused/);
    }
  });

  test("runs at most `concurrency` uploads at a time, and at most the job's limit", async () => {
    const numbers = Array.from({ length: 20 }, (_, i) => i + 1);
    const two = parts(numbers, []);
    await runPrepareTokenFiles(
      { mode: "prepare-files", concurrency: 2 },
      two.deps
    );
    expect(two.most()).toBe(2);
    const many = parts(numbers, []);
    await runPrepareTokenFiles(
      { mode: "prepare-files", concurrency: 99 },
      many.deps
    );
    expect(many.most()).toBe(MAX_CONCURRENCY);
  });

  test("nobody without a token: nothing uploaded", async () => {
    const p = parts([4, 9], [4, 9]);
    const report = await runPrepareTokenFiles(
      { mode: "prepare-files", concurrency: 4 },
      p.deps
    );
    expect(p.prepared).toEqual([]);
    expect(report).toMatchObject({ ok: true, withToken: 2, uploaded: 0 });
  });
});
