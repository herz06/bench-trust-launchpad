import { spyOn } from "bun:test";

/**
 * For the tests that move the clock with Bun's `setSystemTime`: the
 * limiters run on the monotonic clock (rate-limit.ts: monotonicNow; the
 * verification round's N-09), which `setSystemTime` doesn't move. While
 * this holds, `performance.now()` reads the wall clock, so a window ends
 * when the test's clock says it does. Returns the undo.
 */
export function limitersFollowSystemTime(): () => void {
  const spy = spyOn(performance, "now").mockImplementation(() => Date.now());
  return () => spy.mockRestore();
}
