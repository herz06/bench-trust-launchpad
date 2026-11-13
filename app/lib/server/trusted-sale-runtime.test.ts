import "./test-env";
import { describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import { createApprovalMemory, usedApprovals } from "./trusted-sale-runtime";

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const NOW = 1_800_000_000n;
const WALLET = addressOf(1);
const MINT = addressOf(2);

describe("the deposits' approvals handed to the network", () => {
  test("each is taken once: by its wallet, its token and its expiry", () => {
    const approvals = createApprovalMemory();
    const approval = { wallet: WALLET, mint: MINT, expiresAt: NOW + 600n };
    expect(approvals.use(approval, NOW)).toBe(true);
    expect(approvals.use({ ...approval }, NOW)).toBe(false);
    expect(approvals.use(approval, NOW + 599n)).toBe(false);
    // Another expiry, token or wallet is another approval.
    expect(approvals.use({ ...approval, expiresAt: NOW + 601n }, NOW)).toBe(
      true
    );
    expect(approvals.use({ ...approval, mint: addressOf(3) }, NOW)).toBe(true);
    expect(approvals.use({ ...approval, wallet: addressOf(4) }, NOW)).toBe(
      true
    );
  });

  test("remembered until it has expired, 15 minutes at the most, and let go after: by then the relay refuses it itself", () => {
    const approvals = createApprovalMemory();
    const approval = { wallet: WALLET, mint: MINT, expiresAt: NOW + 900n };
    expect(approvals.use(approval, NOW)).toBe(true);
    // Up to its expiry, it is known.
    expect(approvals.use(approval, NOW + 900n)).toBe(false);
    // Once it has expired, it is let go: the relay refuses it as expired
    // before it asks here.
    expect(approvals.use(approval, NOW + 901n)).toBe(true);
  });

  test("what has expired is let go, so the memory holds about the last 15 minutes' approvals", () => {
    const approvals = createApprovalMemory();
    for (let i = 0n; i < 1_000n; i++)
      approvals.use(
        { wallet: WALLET, mint: MINT, expiresAt: NOW + i + 600n },
        NOW + i
      );
    // A quarter of an hour later, the next one lets all of those go:
    // each of them is new again.
    const later = NOW + 1_000n + 900n;
    approvals.use(
      { wallet: addressOf(9), mint: MINT, expiresAt: later },
      later
    );
    for (let i = 0n; i < 1_000n; i += 100n)
      expect(
        approvals.use(
          { wallet: WALLET, mint: MINT, expiresAt: NOW + i + 600n },
          NOW + i
        )
      ).toBe(true);
  });

  test("the server's own memory is one for the whole process", () => {
    const approval = {
      wallet: addressOf(21),
      mint: addressOf(22),
      expiresAt: NOW + 600n,
    };
    expect(usedApprovals.use(approval, NOW)).toBe(true);
    expect(usedApprovals.use(approval, NOW)).toBe(false);
  });
});
