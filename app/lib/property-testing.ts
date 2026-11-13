import fc from "fast-check";

/**
 * Settings for the property tests (step 10). In the suite every property runs
 * with a fixed seed and a modest number of runs, so a run is reproducible and
 * CI never fails by chance. For a longer local run, set `PROPERTY_RUNS` (a
 * number) and `PROPERTY_SEED` (a number, or `random`), and give Bun a longer
 * limit per test (`bun test --timeout 3600000`); a test with a limit of its
 * own takes it from `propertyTimeout`. A failure prints its seed and the
 * counterexample shrunk to its smallest form.
 *
 * Test-only: no module of the app imports this.
 */
export const PROPERTY_SEED = 20261113;

/** `PROPERTY_RUNS` as a number of runs; null where it isn't set to one. */
function runsFromEnv(): number | null {
  const runs = Number(process.env.PROPERTY_RUNS);
  return Number.isSafeInteger(runs) && runs > 0 ? runs : null;
}

/**
 * A property test's own time limit for Bun, in milliseconds: `ms` in the
 * suite, and none to speak of (a day) once `PROPERTY_RUNS` asks for a longer
 * run, which would otherwise end at that limit.
 */
export function propertyTimeout(ms: number): number {
  return runsFromEnv() === null ? ms : 24 * 60 * 60 * 1000;
}

export function propertyOptions<Ts>(runs = 200): fc.Parameters<Ts> {
  const seedText = process.env.PROPERTY_SEED;
  const seed =
    seedText === "random"
      ? undefined
      : seedText !== undefined &&
          seedText !== "" &&
          Number.isSafeInteger(Number(seedText))
        ? Number(seedText)
        : PROPERTY_SEED;
  return {
    numRuns: runsFromEnv() ?? runs,
    ...(seed === undefined ? {} : { seed }),
  };
}
