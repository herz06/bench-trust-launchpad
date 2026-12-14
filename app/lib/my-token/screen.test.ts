import { describe, expect, test } from "bun:test";
import { address, type Blockhash } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS, SalePhase } from "../../generated/bench";
import type { Claimable } from "../claim-fees/chain";
import type { DlmmPoolAccounts } from "../dlmm/bench-addresses";
import type { OwnSale, PullReadiness } from "../pull/chain";
import type { PullInput } from "../pull/client";
import { DEFAULT_TIP_LAMPORTS } from "../pull/jito";
import {
  CLAIM_OPENED_TEXT,
  CLAIMS_PAUSED_TEXT,
  claimRefusalText,
  claimBoxText,
  pullBoxText,
  claimBoxOf,
  closeBoxOf,
  myTokenOf,
  profileIsPublic,
  PULL_INPUT_MAX_AGE_MS,
  PULL_PAUSED_ONLY_TEXT,
  PULL_PAUSED_TEXT,
  pullDeadline,
  pullMayStart,
  publishBoxOf,
  pullBoxOf,
  pullWalletShortText,
  RETIRED_TOKEN_TEXT,
  WALLET_NOT_PLAIN_CLAIM_TEXT,
  WALLET_NOT_PLAIN_PULL_TEXT,
  type MyTokenView,
} from "./screen";

const MINT = address("So11111111111111111111111111111111111111112");
const POOL = address("SysvarRent111111111111111111111111111111111");
const OWNER = address("7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a");
const NOW = 1_794_500_000;
const DAY = 86_400;

const sale = (over: Partial<OwnSale> = {}): OwnSale => ({
  number: 9,
  phase: SalePhase.Open,
  closedAt: 0n,
  reopenedAt: 0n,
  presaleTotal: 30_000_000n,
  depositors: 2,
  ...over,
});
const notLive = (s: OwnSale | null): PullReadiness => ({
  status: "not-live",
  mint: MINT,
  sale: s,
});
/** A token's pool accounts, as its DLMM Pro record names them: only carried, never read here. */
const DLMM: DlmmPoolAccounts = {
  pool: POOL,
  oracle: address("SysvarC1ock11111111111111111111111111111111"),
  reserveX: address("SysvarEpochSchedu1e111111111111111111111111"),
  reserveY: address("SysvarRecentB1ockHashes11111111111111111111"),
  position: address("SysvarS1otHashes111111111111111111111111111"),
  positionNftAccount: address("SysvarStakeHistory1111111111111111111111111"),
  tickArrayLower: address("Sysvar1nstructions1111111111111111111111111"),
  tickArrayUpper: address("SysvarFees111111111111111111111111111111111"),
  bitmapExtension: address("SysvarRewards111111111111111111111111111111"),
};
const CONFIG: PullInput["config"] = {
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer: OWNER,
  rpId: "localhost",
  origin: "http://localhost:3002",
  tip: null,
};
const INPUT: PullInput = {
  config: CONFIG,
  owner: OWNER,
  mint: MINT,
  pool: POOL,
  pullKeys: {
    keys: [new Uint8Array(33)],
    counter: 1n,
    recoveryKey: new Uint8Array(33),
    recoveryStartedAt: 0n,
  },
  lifetime: { blockhash: "x" as Blockhash, lastValidBlockHeight: 1n },
  chainTime: BigInt(NOW),
  // Enough for the pull's fee and the wallet's minimum.
  walletLamports: 1_000_000_000n,
  walletPlain: true,
  walletMinimum: 650_240n,
  dlmm: DLMM,
};
/** A live token ready to pull, from `INPUT` with `over` changed. */
const readyWith = (over: Partial<PullInput>): PullReadiness => ({
  status: "ready",
  pulls: 1,
  input: { ...INPUT, ...over },
});
const ready = readyWith({});
const money = (lamports: bigint) => `${lamports} lamports`;
/** A token on DLMM Pro whose pool Meteora's operators paused. */
const PAUSED: PullReadiness = {
  status: "pool-paused",
  mint: MINT,
  pool: POOL,
  pulls: 1,
  dlmm: DLMM,
};

describe("the owner's token as the page shows it", () => {
  test("none yet, its sale in each phase, a launch landing, and live", () => {
    expect(myTokenOf({ status: "no-token" }, NOW)).toEqual({ kind: "none" });
    expect(myTokenOf(notLive(sale()), NOW)).toMatchObject({
      kind: "sale",
      phase: "open",
    });
    const closedAt = BigInt(NOW - DAY);
    expect(
      myTokenOf(notLive(sale({ phase: SalePhase.Closed, closedAt })), NOW)
    ).toMatchObject({ kind: "sale", phase: "closed" });
    // A close 7 days old without a launch: open again, as the program has it.
    const lapsedAt = BigInt(NOW - 7 * DAY);
    expect(
      myTokenOf(
        notLive(sale({ phase: SalePhase.Closed, closedAt: lapsedAt })),
        NOW
      )
    ).toMatchObject({ kind: "sale", phase: "lapsed" });
    // The state says live, the launch record isn't readable yet.
    expect(myTokenOf(notLive(null), NOW)).toEqual({
      kind: "launching",
      mint: MINT,
    });
    expect(myTokenOf(ready, NOW)).toEqual({
      kind: "live",
      mint: MINT,
      pool: POOL,
      pulls: 1,
      dlmm: DLMM,
    });
    expect(
      myTokenOf(
        {
          status: "no-pull-keys",
          mint: MINT,
          pool: POOL,
          pulls: 0,
          dlmm: DLMM,
        },
        NOW
      )
    ).toMatchObject({ kind: "live", pulls: 0 });
  });

  test("a retired token: its own view, with its pulls, and nothing of a live token's", () => {
    expect(myTokenOf({ status: "retired", mint: MINT, pulls: 2 }, NOW)).toEqual(
      { kind: "retired", mint: MINT, pulls: 2 }
    );
    expect(RETIRED_TOKEN_TEXT).toBe(
      "This test token was retired when Bench moved to DLMM Pro. It can't be traded, claimed or pulled here any more."
    );
    // No control is offered for it: not the close's, the claim's or the pull's.
    const view = myTokenOf({ status: "retired", mint: MINT, pulls: 2 }, NOW);
    expect(
      closeBoxOf({
        view,
        launchesOpen: true,
        hasPasskey: true,
        allClosesPaused: false,
        nowSeconds: NOW,
      })
    ).toBeNull();
    expect(
      pullBoxOf({
        view,
        readiness: { status: "retired", mint: MINT, pulls: 2 },
        loadedAt: NOW * 1000,
        nowMs: NOW * 1000,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: true,
      })
    ).toBeNull();
  });

  test("a pool DLMM Pro opened: live, with no restart owed, and marked so", () => {
    expect(
      myTokenOf(
        {
          status: "pool-opened",
          mint: MINT,
          pool: POOL,
          pulls: 1,
          dlmm: DLMM,
        },
        NOW
      )
    ).toEqual({
      kind: "live",
      mint: MINT,
      pool: POOL,
      pulls: 1,
      opened: true,
      dlmm: DLMM,
    });
    // Nowhere else.
    expect("opened" in myTokenOf(ready, NOW)).toBe(false);
  });

  test("a pool Meteora paused: live as any other, with no restart owed, its pool's accounts carried for the claim, and not marked as opened", () => {
    expect(myTokenOf(PAUSED, NOW)).toEqual({
      kind: "live",
      mint: MINT,
      pool: POOL,
      pulls: 1,
      dlmm: DLMM,
    });
  });

  test("a token on DLMM Pro carries its pool's accounts, which its claim names, whether or not it can be pulled", () => {
    expect(myTokenOf(readyWith({ dlmm: DLMM }), NOW)).toEqual({
      kind: "live",
      mint: MINT,
      pool: POOL,
      pulls: 1,
      dlmm: DLMM,
    });
    expect(
      myTokenOf(
        {
          status: "no-pull-keys",
          mint: MINT,
          pool: POOL,
          pulls: 0,
          dlmm: DLMM,
        },
        NOW
      )
    ).toEqual({
      kind: "live",
      mint: MINT,
      pool: POOL,
      pulls: 0,
      dlmm: DLMM,
    });
  });
});

describe("the close's control", () => {
  const view = (over: Partial<OwnSale> = {}, now = NOW) =>
    myTokenOf(notLive(sale(over)), now);
  const box = (
    v: MyTokenView,
    over: Partial<Parameters<typeof closeBoxOf>[0]> = {}
  ) =>
    closeBoxOf({
      view: v,
      launchesOpen: true,
      hasPasskey: true,
      allClosesPaused: false,
      nowSeconds: NOW,
      ...over,
    });

  test("offered for an open sale that holds SOL, with launches open and a passkey set up", () => {
    expect(box(view())).toEqual({ kind: "offer", committed: 30_000_000n });
    // And for a sale whose close lapsed: open again.
    expect(
      box(view({ phase: SalePhase.Closed, closedAt: BigInt(NOW - 8 * DAY) }))
    ).toEqual({ kind: "offer", committed: 30_000_000n });
  });

  test("after a lapse reopened the sale, not for a day: depositors get that day first", () => {
    // The lapse is now: a day to wait, whatever else holds.
    expect(
      box(view({ phase: SalePhase.Closed, closedAt: BigInt(NOW - 7 * DAY) }), {
        launchesOpen: false,
        hasPasskey: false,
      })
    ).toEqual({ kind: "reopened", from: BigInt(NOW + DAY) });
    // Reopened half a day ago by a withdrawal, which stored the lapse's time.
    expect(box(view({ reopenedAt: BigInt(NOW - DAY / 2) }))).toEqual({
      kind: "reopened",
      from: BigInt(NOW + DAY / 2),
    });
    // A day after the lapse: offered again.
    expect(box(view({ reopenedAt: BigInt(NOW - DAY) }))).toEqual({
      kind: "offer",
      committed: 30_000_000n,
    });
  });

  test("without a passkey the owner is sent to Settings: the program refuses a close without one", () => {
    expect(box(view(), { hasPasskey: false })).toEqual({ kind: "no_passkey" });
  });

  test("nothing committed, launches closed, a sale already closed", () => {
    expect(box(view({ presaleTotal: 0n, depositors: 0 }))).toEqual({
      kind: "empty",
    });
    expect(box(view(), { launchesOpen: false })).toEqual({
      kind: "launches_closed",
    });
    expect(
      box(view({ phase: SalePhase.Closed, closedAt: BigInt(NOW - DAY) }), {
        launchesOpen: false,
        hasPasskey: false,
      })
    ).toEqual({ kind: "closed" });
  });

  test("in that order: a closed sale says so first; nothing committed comes before the passkey", () => {
    expect(
      box(view({ presaleTotal: 0n }), {
        hasPasskey: false,
        launchesOpen: false,
      })
    ).toEqual({ kind: "launches_closed" });
    expect(box(view({ presaleTotal: 0n }), { hasPasskey: false })).toEqual({
      kind: "empty",
    });
    // What isn't known yet doesn't stop the offer: Bench's prepare checks again.
    expect(
      box(view(), {
        hasPasskey: null,
        launchesOpen: null,
        allClosesPaused: null,
      })
    ).toEqual({
      kind: "offer",
      committed: 30_000_000n,
    });
  });

  test("while Bench has paused closing for everyone: said in place of the offer, and only there", () => {
    const paused = { allClosesPaused: true };
    expect(box(view(), paused)).toEqual({ kind: "paused" });
    // A sale whose close lapsed is open again, and paused like any other.
    expect(
      box(
        view({ phase: SalePhase.Closed, closedAt: BigInt(NOW - 8 * DAY) }),
        paused
      )
    ).toEqual({ kind: "paused" });
    // A sale that couldn't close anyway keeps its own reason.
    expect(
      box(
        view({ phase: SalePhase.Closed, closedAt: BigInt(NOW - DAY) }),
        paused
      )
    ).toEqual({ kind: "closed" });
    expect(box(view({ reopenedAt: BigInt(NOW - DAY / 2) }), paused)).toEqual({
      kind: "reopened",
      from: BigInt(NOW + DAY / 2),
    });
    expect(box(view(), { ...paused, launchesOpen: false })).toEqual({
      kind: "launches_closed",
    });
    expect(box(view({ presaleTotal: 0n, depositors: 0 }), paused)).toEqual({
      kind: "empty",
    });
    expect(box(view(), { ...paused, hasPasskey: false })).toEqual({
      kind: "no_passkey",
    });
    // None where there is no close to offer at all.
    expect(box(myTokenOf(ready, NOW), paused)).toBeNull();
  });

  test("none for a live token, a launch landing, or no token", () => {
    expect(box(myTokenOf(ready, NOW))).toBeNull();
    expect(box(myTokenOf(notLive(null), NOW))).toBeNull();
    expect(box({ kind: "none" })).toBeNull();
  });
});

describe("the claim's control", () => {
  const claimable = (over: Partial<Claimable> = {}): Claimable => ({
    fees: 20_000_000n,
    bench: 10_000_000n,
    waiting: 0n,
    owner: 10_000_000n,
    walletLamports: 2_000_000n,
    rentMinimum: 890_880n,
    refusal: null,
    payable: true,
    ...over,
  });
  const live = myTokenOf(ready, NOW);

  test("offered with what it pays, or the backend's own reason in plain words", () => {
    expect(claimBoxOf(live, claimable(), money)).toEqual({
      kind: "offer",
      payout: 10_000_000n,
    });
    expect(
      claimBoxOf(
        live,
        claimable({ payable: false, refusal: "nothing_to_claim", owner: 0n }),
        money
      )
    ).toEqual({ kind: "refused", why: "No fees to claim right now." });
    expect(
      claimBoxOf(
        live,
        claimable({ payable: false, refusal: "owner_below_rent" }),
        money
      )
    ).toEqual({
      kind: "refused",
      why: "A claim of 10000000 lamports would leave your wallet below the minimum the network asks a wallet to hold. Add some SOL to your wallet first, or wait until more fees have come in.",
    });
    expect(
      claimBoxOf(
        live,
        claimable({ payable: false, refusal: "below_minimum", owner: 9_000n }),
        money
      )
    ).toEqual({
      kind: "refused",
      why: "9000 lamports is waiting: a claim is made from 0.00001 SOL on.",
    });
  });

  test("a wallet that isn't a plain wallet any more: the backend's reason in plain words, whatever is owed", () => {
    for (const owner of [0n, 9_000n, 10_000_000n])
      expect(
        claimBoxOf(
          live,
          claimable({ payable: false, refusal: "owner_not_wallet", owner }),
          money
        )
      ).toEqual({ kind: "refused", why: WALLET_NOT_PLAIN_CLAIM_TEXT });
  });

  test("a pool DLMM Pro opened: claims have ended, in plain words", () => {
    expect(
      claimBoxOf(
        live,
        claimable({ payable: false, refusal: "claims_ended", fees: 0n }),
        money
      )
    ).toEqual({
      kind: "refused",
      why: "Holders bought every token in your pool, which opened it to everyone. Fees can no longer be claimed.",
    });
  });

  test("a pool opened to everyone with something waiting: offered, marked as such; refused only for the usual reasons; nowhere else marked", () => {
    const opened = claimable({
      fees: 0n,
      bench: 0n,
      waiting: 5_000_000n,
      owner: 5_000_000n,
      opened: true,
    });
    expect(claimBoxOf(live, opened, money)).toEqual({
      kind: "offer",
      payout: 5_000_000n,
      opened: true,
    });
    // From the claim's own read, whatever the pull's read said.
    const openedView = myTokenOf(
      { status: "pool-opened", mint: MINT, pool: POOL, pulls: 1, dlmm: DLMM },
      NOW
    );
    expect(claimBoxOf(openedView, opened, money)).toEqual({
      kind: "offer",
      payout: 5_000_000n,
      opened: true,
    });
    expect(claimBoxOf(openedView, claimable(), money)).toEqual({
      kind: "offer",
      payout: 10_000_000n,
    });
    expect(
      claimBoxOf(
        openedView,
        claimable({
          ...opened,
          owner: 9_000n,
          waiting: 9_000n,
          payable: false,
          refusal: "below_minimum",
        }),
        money
      )
    ).toEqual({
      kind: "refused",
      why: "9000 lamports is waiting: a claim is made from 0.00001 SOL on.",
    });
    // Paused: offered as usual.
    expect(claimBoxOf(myTokenOf(PAUSED, NOW), claimable(), money)).toEqual({
      kind: "offer",
      payout: 10_000_000n,
    });
  });

  test("loading until read, and none before the launch", () => {
    expect(claimBoxOf(live, undefined, money)).toEqual({ kind: "loading" });
    expect(claimBoxOf(live, null, money)).toEqual({ kind: "loading" });
    expect(
      claimBoxOf(myTokenOf(notLive(sale()), NOW), claimable(), money)
    ).toBeNull();
  });
});

describe("the pull's control", () => {
  const live = myTokenOf(ready, NOW);
  const at = 1_000_000;

  test("not offered before the code a pull needs is loaded; it may start only from a read at most 45 seconds old", () => {
    expect(
      pullBoxOf({
        view: live,
        readiness: ready,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: false,
      })
    ).toEqual({ kind: "loading" });
    expect(
      pullMayStart({ loadedAt: at, nowMs: at + PULL_INPUT_MAX_AGE_MS })
    ).toBe(true);
    expect(
      pullMayStart({ loadedAt: at, nowMs: at + PULL_INPUT_MAX_AGE_MS + 1 })
    ).toBe(false);
    // A read "from the future" (a clock set back) is of no known age.
    expect(pullMayStart({ loadedAt: at, nowMs: at - 1 })).toBe(false);
    expect(pullDeadline(at)).toBe(at + PULL_INPUT_MAX_AGE_MS);
  });

  test("a read newer than the page's clock, which moves every 5 seconds, is as fresh as can be: the pull stays offered", () => {
    const box = (nowMs: number) =>
      pullBoxOf({
        view: live,
        readiness: ready,
        loadedAt: at,
        nowMs,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: true,
      });
    expect(box(at - 4_999)).toEqual({ kind: "offer" });
    expect(box(at + PULL_INPUT_MAX_AGE_MS)).toEqual({ kind: "offer" });
    expect(box(at + PULL_INPUT_MAX_AGE_MS + 1)).toEqual({ kind: "loading" });
  });

  test("nothing to pull where no SOL is behind the token; what isn't known yet doesn't stop the offer", () => {
    expect(
      pullBoxOf({
        view: live,
        readiness: ready,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 0n,
        marketPulls: null,
        prepared: true,
      })
    ).toEqual({ kind: "nothing" });
    expect(
      pullBoxOf({
        view: live,
        readiness: ready,
        loadedAt: at,
        nowMs: at,
        trustedLamports: null,
        marketPulls: null,
        prepared: true,
      })
    ).toEqual({ kind: "offer" });
  });

  test("right after the owner's own pull, a market answer from before it counts what the pull took: nothing to pull", () => {
    // The chain counts 2 pulls; the market's answer was read after 1.
    const afterPull = { ...ready, pulls: 2 } as PullReadiness;
    const box = (marketPulls: number | null, trustedLamports: bigint | null) =>
      pullBoxOf({
        view: live,
        readiness: afterPull,
        loadedAt: at,
        nowMs: at,
        trustedLamports,
        marketPulls,
        prepared: true,
      });
    expect(box(1, 5_000_000_000n)).toEqual({ kind: "nothing" });
    // Once the market has read the chain since, its figure counts again.
    expect(box(2, 0n)).toEqual({ kind: "nothing" });
    expect(box(2, 3_000_000n)).toEqual({ kind: "offer" });
    // A market ahead of this page's chain read counts too.
    expect(box(3, 3_000_000n)).toEqual({ kind: "offer" });
    // No market answer at all never stops a pull.
    expect(box(null, null)).toEqual({ kind: "offer" });
  });

  test("offered with what was loaded less than 45 seconds ago; older, it is loaded again first", () => {
    expect(
      pullBoxOf({
        view: live,
        readiness: ready,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: true,
      })
    ).toEqual({ kind: "offer" });
    expect(
      pullBoxOf({
        view: live,
        readiness: ready,
        loadedAt: at,
        nowMs: at + PULL_INPUT_MAX_AGE_MS,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: true,
      })
    ).toEqual({ kind: "offer" });
    expect(
      pullBoxOf({
        view: live,
        readiness: ready,
        loadedAt: at,
        nowMs: at + PULL_INPUT_MAX_AGE_MS + 1,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: true,
      })
    ).toEqual({ kind: "loading" });
  });

  test("not while the owner's wallet holds less than its minimum, the fee and the tip: the owner pays them", () => {
    const box = (over: Partial<PullInput>) =>
      pullBoxOf({
        view: live,
        readiness: readyWith(over),
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: true,
      });
    // Without Jito: the minimum and three signatures at 5,000 lamports.
    const plain = 650_240n + 15_000n;
    expect(box({ walletLamports: plain })).toEqual({ kind: "offer" });
    expect(box({ walletLamports: plain - 1n })).toEqual({
      kind: "wallet_short",
      needs: plain,
      tip: false,
    });
    expect(box({ walletLamports: 0n })).toMatchObject({
      kind: "wallet_short",
    });
    // The minimum is the cluster's, as the page read it.
    expect(
      box({ walletLamports: plain, walletMinimum: 890_880n })
    ).toMatchObject({ kind: "wallet_short", needs: 890_880n + 15_000n });

    // Where pulls go through Jito, the tip comes on top.
    const tipped = {
      config: { ...CONFIG, tip: { lamports: DEFAULT_TIP_LAMPORTS.toString() } },
    };
    const withTip = plain + DEFAULT_TIP_LAMPORTS;
    expect(box({ ...tipped, walletLamports: withTip })).toEqual({
      kind: "offer",
    });
    expect(box({ ...tipped, walletLamports: withTip - 1n })).toEqual({
      kind: "wallet_short",
      needs: withTip,
      tip: true,
    });

    // Nothing to pull says so first; a short wallet is said before the
    // page is ready, so the owner learns it at once.
    expect(
      pullBoxOf({
        view: live,
        readiness: readyWith({ walletLamports: 0n }),
        loadedAt: at,
        nowMs: at,
        trustedLamports: 0n,
        marketPulls: null,
        prepared: true,
      })
    ).toEqual({ kind: "nothing" });
    expect(
      pullBoxOf({
        view: live,
        readiness: readyWith({ walletLamports: 0n }),
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: false,
      })
    ).toMatchObject({ kind: "wallet_short" });
  });

  test("not while the owner's wallet isn't a plain wallet any more: whatever it holds, said before a short wallet; nothing to pull is still said first", () => {
    const box = (over: Partial<PullInput>, trustedLamports = 1n) =>
      pullBoxOf({
        view: live,
        readiness: readyWith(over),
        loadedAt: at,
        nowMs: at,
        trustedLamports,
        marketPulls: null,
        prepared: true,
      });
    expect(box({ walletPlain: true })).toEqual({ kind: "offer" });
    for (const walletLamports of [1_000_000_000n, 0n])
      expect(box({ walletPlain: false, walletLamports })).toEqual({
        kind: "wallet_not_plain",
      });
    // Said before the page is ready too, so the owner learns it at once.
    expect(
      pullBoxOf({
        view: live,
        readiness: readyWith({ walletPlain: false }),
        loadedAt: at,
        nowMs: at + PULL_INPUT_MAX_AGE_MS + 1,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: false,
      })
    ).toEqual({ kind: "wallet_not_plain" });
    expect(box({ walletPlain: false }, 0n)).toEqual({ kind: "nothing" });
  });

  test('a pool Meteora paused: its own state, whatever "trusted with", the wallet or the page\'s readiness say; switched on again, the usual boxes', () => {
    for (const trustedLamports of [0n, 1n, null])
      for (const prepared of [true, false])
        for (const nowMs of [at, at + PULL_INPUT_MAX_AGE_MS + 1])
          expect(
            pullBoxOf({
              view: myTokenOf(PAUSED, NOW),
              readiness: PAUSED,
              loadedAt: at,
              nowMs,
              trustedLamports,
              marketPulls: null,
              prepared,
            })
          ).toEqual({ kind: "paused" });
    // Switched on again, the same token is ready: nothing while no SOL is
    // behind it, the offer once there is.
    const reopened = readyWith({ dlmm: DLMM });
    const box = (trustedLamports: bigint) =>
      pullBoxOf({
        view: myTokenOf(reopened, NOW),
        readiness: reopened,
        loadedAt: at,
        nowMs: at,
        trustedLamports,
        marketPulls: null,
        prepared: true,
      });
    expect(box(0n)).toEqual({ kind: "nothing" });
    expect(box(1n)).toEqual({ kind: "offer" });
  });

  test("a short wallet in plain words: what it needs at least, and what it pays", () => {
    const least = (lamports: bigint) => `${lamports} at least`;
    expect(pullWalletShortText({ needs: 765_240n, tip: true }, least)).toBe(
      "Your wallet needs at least 765240 at least to pull: the network fee and Jito's tip are paid from it. Deposit some SOL first."
    );
    expect(pullWalletShortText({ needs: 665_240n, tip: false }, least)).toBe(
      "Your wallet needs at least 665240 at least to pull: the network fee is paid from it. Deposit some SOL first."
    );
  });

  test("not without a passkey, not once pulls have ended, none before the launch", () => {
    const box = (readiness: PullReadiness) =>
      pullBoxOf({
        view: myTokenOf(readiness, NOW),
        readiness,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
        marketPulls: null,
        prepared: true,
      });
    // A token on DLMM Pro without a passkey: its pool's accounts come along,
    // and there is nothing to approve a pull with.
    expect(
      box({
        status: "no-pull-keys",
        mint: MINT,
        pool: POOL,
        pulls: 0,
        dlmm: DLMM,
      })
    ).toEqual({ kind: "no_passkey" });
    // A pool DLMM Pro opened: pulls have ended, whatever else holds.
    expect(
      box({
        status: "pool-opened",
        mint: MINT,
        pool: POOL,
        pulls: 1,
        dlmm: DLMM,
      })
    ).toEqual({ kind: "ended" });
    expect(box(notLive(sale()))).toBeNull();
    expect(box(notLive(null))).toBeNull();
    // Ready, with the pool's accounts: offered.
    expect(box(readyWith({ dlmm: DLMM }))).toEqual({ kind: "offer" });
  });
});

describe("what the page says in the approved words", () => {
  test("the opened pool's claim and the paused pool's pull, word for word; neither names the AMM or Meteora", () => {
    expect(CLAIM_OPENED_TEXT).toBe(
      "Your pool was opened to everyone, so it earns you no more fees. What was already waiting for you can still be claimed."
    );
    expect(PULL_PAUSED_TEXT).toBe(
      "Your token's pool is paused right now, so you can't pull until it reopens. You can still claim your fees."
    );
    for (const text of [CLAIM_OPENED_TEXT, PULL_PAUSED_TEXT])
      expect(text).not.toMatch(/meteora|dlmm|damm|amm\b/i);
  });

  test("Meteora's switch over the whole of DLMM Pro: the claim's paused sentence, and the pull's without its promise of claims while they are off too, word for word; switched on again, the usual boxes", () => {
    expect(CLAIMS_PAUSED_TEXT).toBe(
      "Fee claims are paused at Meteora right now. Your fees keep adding up and can be claimed once it reopens."
    );
    expect(PULL_PAUSED_ONLY_TEXT).toBe(
      "Your token's pool is paused right now, so you can't pull until it reopens."
    );
    expect(PULL_PAUSED_TEXT).toStartWith(PULL_PAUSED_ONLY_TEXT);
    expect(
      claimRefusalText("claims_paused", money, {
        owner: 5_000n,
        walletLamports: 0n,
        rentMinimum: 890_880n,
      })
    ).toBe(CLAIMS_PAUSED_TEXT);
    const words = {
      trustedWith: "1 SOL",
      least: (lamports: bigint) => `${lamports} lamports`,
    };
    expect(pullBoxText({ kind: "paused", claimsPaused: true }, words)).toBe(
      PULL_PAUSED_ONLY_TEXT
    );
    expect(pullBoxText({ kind: "paused" }, words)).toBe(PULL_PAUSED_TEXT);
    // The page's readiness says whether claims are off with the pull.
    const at = 1_000_000;
    const both: PullReadiness = { ...PAUSED, claimsPaused: true };
    for (const [readiness, box] of [
      [PAUSED, { kind: "paused" }],
      [both, { kind: "paused", claimsPaused: true }],
    ] as const)
      expect(
        pullBoxOf({
          view: myTokenOf(readiness, NOW),
          readiness,
          loadedAt: at,
          nowMs: at,
          trustedLamports: 1n,
          marketPulls: null,
          prepared: true,
        })
      ).toEqual(box);
  });

  test("the claim's control says the opened pool's sentence for its offer only, and the ordinary offer its amount", () => {
    const money = (lamports: bigint) => `${lamports} lamports`;
    expect(
      claimBoxText({ kind: "offer", payout: 5_000n, opened: true }, money)
    ).toBe(CLAIM_OPENED_TEXT);
    expect(claimBoxText({ kind: "offer", payout: 5_000n }, money)).toBe(
      "5000 lamports ready to claim. All of it goes to your wallet in one go."
    );
    expect(claimBoxText({ kind: "loading" }, money)).toBe(
      "Reading what you can claim…"
    );
    expect(claimBoxText({ kind: "refused", why: "No fees." }, money)).toBe(
      "No fees."
    );
  });

  test("the pull's control says the paused pool's sentence for a paused pool, and each other state its own", () => {
    const words = {
      trustedWith: "1 SOL",
      least: (lamports: bigint) => `${lamports} lamports`,
    };
    expect(pullBoxText({ kind: "paused" }, words)).toBe(PULL_PAUSED_TEXT);
    const others = [
      pullBoxText({ kind: "offer" }, words),
      pullBoxText({ kind: "ended" }, words),
      pullBoxText({ kind: "no_passkey" }, words),
      pullBoxText({ kind: "nothing" }, words),
      pullBoxText({ kind: "loading" }, words),
      pullBoxText({ kind: "wallet_short", needs: 7n, tip: false }, words),
      pullBoxText({ kind: "wallet_not_plain" }, words),
    ];
    expect(others).not.toContain(PULL_PAUSED_TEXT);
    expect(new Set(others).size).toBe(others.length);
    expect(others[0]).toContain("Take all 1 SOL.");
    expect(others[1]).toBe(
      "Holders bought every token in your pool, which opened it to everyone. Pulls have ended for good."
    );
    // An owner without a pull key sets up the passkey they sign in with.
    expect(others[2]).toBe(
      "Pulling liquidity requires you to fully set up your passkey first."
    );
    expect(others[5]).toContain("7 lamports");
    expect(others[6]).toBe(WALLET_NOT_PLAIN_PULL_TEXT);
  });

  test("a wallet that isn't a plain wallet any more, word for word: where the SOL stays, and that it can't go to another wallet for now; nothing that alarms", () => {
    expect(WALLET_NOT_PLAIN_CLAIM_TEXT).toBe(
      "Your wallet can't receive SOL from Bench any more: it was changed into another kind of account. Your fees stay where they are, and Bench has no way yet to pay them to another wallet."
    );
    expect(WALLET_NOT_PLAIN_PULL_TEXT).toBe(
      "Your wallet can't receive SOL from Bench any more: it was changed into another kind of account. A pull would leave its SOL in your token's vault, and Bench has no way yet to pay it to another wallet."
    );
    for (const text of [
      WALLET_NOT_PLAIN_CLAIM_TEXT,
      WALLET_NOT_PLAIN_PULL_TEXT,
    ])
      expect(text).not.toMatch(/attack|stolen|hack|compromis|danger|!/i);
  });
});

describe("publishing, and whether the profile is public", () => {
  test("published for good; public by a pull without publishing; otherwise offered", () => {
    expect(publishBoxOf(true, 0)).toEqual({ kind: "published" });
    expect(publishBoxOf(true, 2)).toEqual({ kind: "published" });
    expect(publishBoxOf(false, 1)).toEqual({ kind: "public_by_pull" });
    expect(publishBoxOf(false, 0)).toEqual({ kind: "offer" });
    expect(profileIsPublic(false, 0)).toBe(false);
    expect(profileIsPublic(true, 0)).toBe(true);
    expect(profileIsPublic(false, 3)).toBe(true);
  });
});
