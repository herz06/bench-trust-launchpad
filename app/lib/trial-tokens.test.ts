import { describe, expect, test } from "bun:test";
import { MAX_TOKEN_NUMBER } from "./server/token-metadata";
import {
  isTrialTokenNumber,
  TRIAL_TOKEN_NUMBER_MAX,
  TRIAL_TOKEN_NUMBER_MIN,
} from "./trial-tokens";

describe("Bench's trial tokens, told apart by their numbers", () => {
  test("the range runs from 99,000,001 to the program's highest number", () => {
    // Numbers of their own: a change of the constants has to change these too.
    expect(TRIAL_TOKEN_NUMBER_MIN).toBe(99_000_001);
    expect(TRIAL_TOKEN_NUMBER_MAX).toBe(99_999_999);
    expect(TRIAL_TOKEN_NUMBER_MAX).toBe(MAX_TOKEN_NUMBER);
  });

  test("its two ends are trial numbers; the numbers beside them and anything that is no token number aren't", () => {
    expect(isTrialTokenNumber(99_000_001)).toBe(true);
    expect(isTrialTokenNumber(99_500_000)).toBe(true);
    expect(isTrialTokenNumber(99_999_999)).toBe(true);
    for (const number of [
      1,
      31,
      98_999_999,
      99_000_000,
      100_000_000,
      0,
      -99_000_001,
      99_000_001.5,
      NaN,
      Infinity,
    ])
      expect(isTrialTokenNumber(number)).toBe(false);
  });
});
