import { describe, expect, test } from "bun:test";

import {
  REFUND_WAITING_SEAL,
  isDepositSeal,
  refundWaits,
  tokensWaitingIn,
  tokensWaitingSeal,
} from "./ticket-seal";

describe("ticket seals after the payout", () => {
  test("REFUND_WAITING is 32 bytes of 0xFF", () => {
    expect(refundWaits(REFUND_WAITING_SEAL)).toBe(true);
    const almost = new Uint8Array(32).fill(0xff);
    almost[31] = 0xfe;
    expect(refundWaits(almost)).toBe(false);
  });

  test("tokens waiting: 24 bytes of 0xFE, then the tokens little-endian", () => {
    for (const tokens of [1n, 255n, 256n, 2_687_000_000n, (1n << 64n) - 1n]) {
      const seal = tokensWaitingSeal(tokens);
      expect(Array.from(seal.subarray(0, 24))).toEqual(
        new Array(24).fill(0xfe)
      );
      expect(tokensWaitingIn(seal)).toBe(tokens);
    }
    const seal = tokensWaitingSeal(0x0102030405060708n);
    expect(Array.from(seal.subarray(24))).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    expect(() => tokensWaitingSeal(1n << 64n)).toThrow();
    expect(() => tokensWaitingSeal(-1n)).toThrow();
  });

  test("other seals carry no waiting tokens", () => {
    expect(tokensWaitingIn(REFUND_WAITING_SEAL)).toBeNull();
    expect(tokensWaitingIn(new Uint8Array(32))).toBeNull();
    const near = tokensWaitingSeal(5n);
    near[23] = 0xff;
    expect(tokensWaitingIn(near)).toBeNull();
    expect(tokensWaitingIn(new Uint8Array(31).fill(0xfe))).toBeNull();
  });

  test("a deposit's seal is neither zero nor a payout state", () => {
    const real = new Uint8Array(32);
    real[0] = 7;
    expect(isDepositSeal(real)).toBe(true);
    expect(isDepositSeal(new Uint8Array(32))).toBe(false);
    expect(isDepositSeal(REFUND_WAITING_SEAL)).toBe(false);
    expect(isDepositSeal(tokensWaitingSeal(9n))).toBe(false);
  });
});
