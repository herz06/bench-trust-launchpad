import { describe, expect, test } from "bun:test";
import "./test-env";
import { currentTurnkeyMember } from "./turnkey-alerts";
import {
  driftSweepRules,
  sweepTurnkeyDrift,
  type SweptMember,
} from "./turnkey-drift-sweep";
import { TurnkeyDriftError, WalletMismatchError } from "./turnkey-wallet";

const wallet = {
  turnkeySubOrganizationId: "org",
  turnkeyWalletId: "wallet",
  walletAddress: "So1Address",
};
const member = (id: string): SweptMember => ({
  id,
  xUserId: `x-${id}`,
  wallet: { ...wallet, turnkeySubOrganizationId: `org-${id}` },
});

describe("the go-live drift sweep", () => {
  test("every member is checked; each outcome is counted under the member's internal id only", async () => {
    const checked: string[] = [];
    const failures: string[] = [];
    const reasons: string[] = [];
    const result = await sweepTurnkeyDrift({
      members: async () => ["a", "b", "c", "d"].map(member),
      check: async ({ xUserId }) => {
        checked.push(xUserId);
        if (xUserId === "x-b") throw new TurnkeyDriftError("an authenticator");
        if (xUserId === "x-c")
          throw new WalletMismatchError("not the saved wallet");
        if (xUserId === "x-d") throw new Error("Turnkey timed out");
      },
      onFailure: (id) => failures.push(id),
      onDrift: (id, reason) => reasons.push(`${id}: ${reason}`),
    });
    expect(checked).toEqual(["x-a", "x-b", "x-c", "x-d"]);
    expect(result).toEqual({
      checked: 1,
      drifted: ["b"],
      mismatched: ["c"],
      failed: ["d"],
    });
    expect(failures).toEqual(["d"]);
    // Why, in the drift check's words, which name nothing of the member's.
    expect(reasons).toEqual(["b: an authenticator"]);
    expect(JSON.stringify(result)).not.toContain("So1Address");
  });

  test("its rules are sign-in's: one live key at most, and that one Bench's session (the verification round's N-18)", () => {
    expect(driftSweepRules("profile-id")).toEqual({
      maxLiveKeys: 1,
      sessionProfileId: "profile-id",
    });
  });

  test("Turnkey's refusals during a member's check name that member and their sub-organization (N-01)", async () => {
    const seen: unknown[] = [];
    await sweepTurnkeyDrift({
      members: async () => ["a", "b"].map(member),
      check: async ({ memberId }) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        seen.push({ checked: memberId, ...currentTurnkeyMember() });
      },
    });
    expect(seen).toEqual([
      { checked: "a", memberId: "a", subOrganizationId: "org-a" },
      { checked: "b", memberId: "b", subOrganizationId: "org-b" },
    ]);
    expect(currentTurnkeyMember().memberId).toBeNull();
  });
});
