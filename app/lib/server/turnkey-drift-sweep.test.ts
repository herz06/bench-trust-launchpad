import { describe, expect, test } from "bun:test";
import "./test-env";
import { sweepTurnkeyDrift, type SweptMember } from "./turnkey-drift-sweep";
import { TurnkeyDriftError, WalletMismatchError } from "./turnkey-wallet";

const wallet = {
  turnkeySubOrganizationId: "org",
  turnkeyWalletId: "wallet",
  walletAddress: "So1Address",
};
const member = (id: string): SweptMember => ({
  id,
  xUserId: `x-${id}`,
  wallet,
});

describe("the go-live drift sweep", () => {
  test("every member is checked; each outcome is counted under the member's internal id only", async () => {
    const checked: string[] = [];
    const failures: string[] = [];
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
    });
    expect(checked).toEqual(["x-a", "x-b", "x-c", "x-d"]);
    expect(result).toEqual({
      checked: 1,
      drifted: ["b"],
      mismatched: ["c"],
      failed: ["d"],
    });
    expect(failures).toEqual(["d"]);
    expect(JSON.stringify(result)).not.toContain("So1Address");
  });
});
