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
  claimBoxText,
  pullBoxText,
  claimBoxOf,
  closeBoxOf,
  myTokenOf,
  profileIsPublic,
  PULL_INPUT_MAX_AGE_MS,
  PULL_PAUSED_TEXT,
  pullDeadline,
  pullMayStart,
  publishBoxOf,
  pullBoxOf,
  pullWalletShortText,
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
  walletMinimum: 650_240n,
};
/** A live token ready to pull, from `INPUT` with `over` changed. */
const readyWith = (over: Partial<PullInput>): PullReadiness => ({
  status: "ready",
  pulls: 1,
  input: { ...INPUT, ...over },
});
const ready = readyWith({});
const money = (lamports: bigint) => `${lamports} lamports`;
/** A token on DLMM Pro's pool accounts, as its DLMM Pro record names them: only carried, never read here. */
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
      restartPending: false,
    });
    expect(
      myTokenOf(
        { status: "restart-pending", mint: MINT, pool: POOL, pulls: 2 },
        NOW
      )
    ).toMatchObject({ kind: "live", restartPending: true, pulls: 2 });
    expect(
      myTokenOf(
        { status: "no-pull-keys", mint: MINT, pool: POOL, pulls: 0 },
        NOW
      )
    ).toMatchObject({ kind: "live", restartPending: false, pulls: 0 });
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
      restartPending: false,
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
      restartPending: false,
      dlmm: DLMM,
    });
  });

  test("a token on DLMM Pro carries its pool's accounts, which its claim names, whether or not it can be pulled; a token on DAMM v2 none", () => {
    expect(myTokenOf(readyWith({ dlmm: DLMM }), NOW)).toMatchObject({
      kind: "live",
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
    ).toMatchObject({ kind: "live", dlmm: DLMM });
    expect("dlmm" in myTokenOf(ready, NOW)).toBe(false);
    expect(
      "dlmm" in
        myTokenOf(
          { status: "no-pull-keys", mint: MINT, pool: POOL, pulls: 0 },
          NOW
        )
    ).toBe(false);
  });

  test("a token on DLMM Pro carries its pool's accounts, which its claim names, whether or not it can be pulled", () => {
    expect(myTokenOf(readyWith({ dlmm: DLMM }), NOW)).toEqual({
      kind: "live",
      mint: MINT,
      pool: POOL,
      pulls: 1,
      restartPending: false,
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
      restartPending: false,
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
    expect(box(view(), { hasPasskey: null, launchesOpen: null })).toEqual({
      kind: "offer",
      committed: 30_000_000n,
    });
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
        prepared: true,
      })
    ).toEqual({ kind: "offer" });
  });

  test("offered with what was loaded less than 45 seconds ago; older, it is loaded again first", () => {
    expect(
      pullBoxOf({
        view: live,
        readiness: ready,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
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
        prepared: false,
      })
    ).toMatchObject({ kind: "wallet_short" });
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

  test("not while a restart is owed, not without a passkey, none before the launch", () => {
    const owed: PullReadiness = {
      status: "restart-pending",
      mint: MINT,
      pool: POOL,
      pulls: 1,
    };
    expect(
      pullBoxOf({
        view: myTokenOf(owed, NOW),
        readiness: owed,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
        prepared: true,
      })
    ).toEqual({ kind: "restart_owed" });
    const keyless: PullReadiness = {
      status: "no-pull-keys",
      mint: MINT,
      pool: POOL,
      pulls: 0,
    };
    expect(
      pullBoxOf({
        view: myTokenOf(keyless, NOW),
        readiness: keyless,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
        prepared: true,
      })
    ).toEqual({ kind: "no_passkey" });
    // A pool DLMM Pro opened: pulls have ended, whatever else holds.
    const opened: PullReadiness = {
      status: "pool-opened",
      mint: MINT,
      pool: POOL,
      pulls: 1,
      dlmm: DLMM,
    };
    expect(
      pullBoxOf({
        view: myTokenOf(opened, NOW),
        readiness: opened,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
        prepared: true,
      })
    ).toEqual({ kind: "ended" });
    const before = notLive(sale());
    expect(
      pullBoxOf({
        view: myTokenOf(before, NOW),
        readiness: before,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
        prepared: true,
      })
    ).toBeNull();
  });

  test("not without a passkey, not once pulls have ended, none before the launch", () => {
    const box = (readiness: PullReadiness) =>
      pullBoxOf({
        view: myTokenOf(readiness, NOW),
        readiness,
        loadedAt: at,
        nowMs: at,
        trustedLamports: 1n,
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
      pullBoxText({ kind: "restart_owed" }, words),
      pullBoxText({ kind: "ended" }, words),
      pullBoxText({ kind: "no_passkey" }, words),
      pullBoxText({ kind: "nothing" }, words),
      pullBoxText({ kind: "loading" }, words),
      pullBoxText({ kind: "wallet_short", needs: 7n, tip: false }, words),
    ];
    expect(others).not.toContain(PULL_PAUSED_TEXT);
    expect(new Set(others).size).toBe(others.length);
    expect(others[0]).toContain("Take all 1 SOL.");
    expect(others[2]).toBe(
      "Holders bought every token in your pool, which opened it to everyone. Pulls have ended for good."
    );
    expect(others[6]).toContain("7 lamports");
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
