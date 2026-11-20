/**
 * 21-sim-data
 *
 * Turns the record of script 21's run on the local copy of mainnet
 * (`results/21-dlmm-pro-program.mainnet-fork.json`, scenario M) into the
 * data files of its chart page: the market simulation's points and the pulls
 * between its cycles. Each file is `{rows, meta}`; `meta` carries this
 * script's own text and its input.
 *
 * Run: cd spike && npx ts-node scripts/21-sim-data.ts <out dir> [record]
 */
import fs from "fs";
import path from "path";

const outDir = process.argv[2];
if (!outDir) throw new Error("Usage: 21-sim-data.ts <out dir> [record]");
const INPUT =
  process.argv[3] ??
  path.resolve(
    __dirname,
    "..",
    "results",
    "21-dlmm-pro-program.mainnet-fork.json"
  );

interface Point {
  step: string;
  paidSol: number;
  marketCapSol: number;
  timesFloor: number;
  curveSol: number;
  pullSol: number;
  tokensInPoolShare: number;
  feePercent: number | null;
  oneSolImpactPercent: number;
}
interface Cycle {
  cycle: number;
  points: Point[];
  pull: {
    afterPaidSol: number;
    ownerSol: number;
    benchSol: number;
    marketCapBeforeSol: number;
  } | null;
}
interface Story {
  label: string;
  cycles: Cycle[];
}

const record = JSON.parse(fs.readFileSync(INPUT, "utf8"));
const sim = record.marketSim as { supplyTokens: number; stories: Story[] };

if (!sim) throw new Error(`${INPUT} has no scenario M`);

const round = (v: number, digits: number) =>
  Math.round(v * 10 ** digits) / 10 ** digits;
const significant = (v: number, digits: number) =>
  Number(v.toPrecision(digits));

// The curves the page draws: a token's first cycle (the same for every token
// of the template, shown on the token that ran to 10,000 SOL), and the cycles
// after each pull.
const story = (label: string) => sim.stories.find((s) => s.label === label)!;
const paths: { key: string; label: string; cycle: Cycle }[] = [
  { key: "first", label: "First cycle", cycle: story("M2").cycles[0] },
  {
    key: "after1k",
    label: "After a pull at 1,000 SOL",
    cycle: story("M1").cycles[1],
  },
  {
    key: "after1k2",
    label: "After a second pull at 1,000 SOL",
    cycle: story("M1").cycles[2],
  },
  {
    key: "after10k",
    label: "After a pull at 10,000 SOL",
    cycle: story("M2").cycles[1],
  },
];
const market = paths.flatMap((p) =>
  p.cycle.points.map((point, index) => ({
    path: p.label,
    path_key: p.key,
    step: index,
    paid_sol: round(point.paidSol, 6),
    market_cap_sol: round(point.marketCapSol, 3),
    // One token's price in SOL: the market cap over the whole supply.
    price_sol: significant(point.marketCapSol / sim.supplyTokens, 8),
    times_floor: round(point.timesFloor, 6),
    pool_sol: round(point.pullSol, 6),
    // The pool's whole value as price trackers count it: its SOL and its
    // tokens at the pool's price.
    pool_value_sol: round(
      point.pullSol + point.tokensInPoolShare * point.marketCapSol,
      6
    ),
    // Six significant digits: after two pulls the share is a few millionths.
    tokens_in_pool_pct: Number((point.tokensInPoolShare * 100).toPrecision(6)),
    fee_pct: point.feePercent === null ? null : round(point.feePercent, 5),
    impact_1sol_pct: round(point.oneSolImpactPercent, 5),
  }))
);

const pulls = sim.stories.flatMap((s) =>
  s.cycles
    .filter((c) => c.pull)
    .map((c) => ({
      token:
        s.label === "M1" ? "Pulled at every 1,000 SOL" : "Pulled at 10,000 SOL",
      pull: c.cycle,
      // Rounded as the page shows them.
      paid_in_sol: round(c.pull!.afterPaidSol, 0),
      market_cap_before_sol: round(c.pull!.marketCapBeforeSol, 0),
      owner_sol: round(c.pull!.ownerSol, 2),
      bench_sol: round(c.pull!.benchSol, 2),
      tokens_left_in_pool_pct: round(
        s.cycles[c.cycle].points[0].tokensInPoolShare * 100,
        2
      ),
    }))
);

const meta = (what: string) => [
  { label: "What", value: what },
  {
    label: "Input",
    value:
      "spike/results/21-dlmm-pro-program.mainnet-fork.json, written by spike/scripts/21-dlmm-pro-program.ts on a local Surfpool copy of mainnet (DLMM Pro's mainnet build, Bench's 100 SOL template)",
  },
  {
    label: "21-sim-data.ts",
    value: fs.readFileSync(__filename, "utf8"),
    type: "code",
    lang: "typescript",
  },
];

fs.mkdirSync(outDir, { recursive: true });
const write = (name: string, rows: unknown[], what: string) => {
  fs.writeFileSync(
    path.join(outDir, name),
    JSON.stringify({ rows, meta: meta(what) })
  );
  console.log(`${name}: ${rows.length} rows`);
};
write(
  "market.json",
  market,
  "The pool after each buy of the market simulation (scenario M): the market cap, the SOL in the pool and the depth, cycle by cycle"
);
write(
  "pulls.json",
  pulls,
  "The pulls between the simulation's cycles: what the owner and Bench got, and the tokens left in the pool"
);
