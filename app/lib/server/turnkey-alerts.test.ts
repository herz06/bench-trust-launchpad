import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  currentTurnkeyMember,
  refusalAlertLine,
  TURNKEY_ALERT_PREFIX,
  withTurnkeyMember,
} from "./turnkey-alerts";

describe("Turnkey's alert lines (the verification round's N-01)", () => {
  test("one prefix for all; the refusal, the call, where it came from and whose it was", () => {
    expect(TURNKEY_ALERT_PREFIX).toBe("[turnkey-alert]");
    expect(
      refusalAlertLine({
        refusal: "rate",
        call: "getUsers",
        source: "server",
        lane: "sign-in",
        then: "retry 1 of 2",
        member: { memberId: "m-1", subOrganizationId: "s-1" },
      })
    ).toBe(
      "[turnkey-alert] rate limited: getUsers (server, sign-in), retry 1 of 2; member m-1, sub-organization s-1"
    );
    expect(
      refusalAlertLine({
        refusal: "quota",
        call: "signTransaction",
        source: "browser",
        member: { memberId: "m-2", subOrganizationId: null },
      })
    ).toBe(
      "[turnkey-alert] over the signing quota: signTransaction (browser); member m-2, sub-organization unknown"
    );
  });

  test("whose work it is lasts across awaits and timers, an inner one keeps what it doesn't say, and nothing leaks out", async () => {
    expect(currentTurnkeyMember()).toEqual({
      memberId: null,
      subOrganizationId: null,
    });
    const seen = await withTurnkeyMember({ memberId: "m-1" }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const outer = currentTurnkeyMember();
      const inner = await withTurnkeyMember(
        { subOrganizationId: "s-1" },
        async () => {
          await Promise.resolve();
          return currentTurnkeyMember();
        }
      );
      return { outer, inner, after: currentTurnkeyMember() };
    });
    expect(seen).toEqual({
      outer: { memberId: "m-1", subOrganizationId: null },
      inner: { memberId: "m-1", subOrganizationId: "s-1" },
      after: { memberId: "m-1", subOrganizationId: null },
    });
    expect(currentTurnkeyMember().memberId).toBeNull();
    // Two at once keep their own.
    const both = await Promise.all(
      ["a", "b"].map((id) =>
        withTurnkeyMember({ memberId: id }, async () => {
          await new Promise((resolve) =>
            setTimeout(resolve, id === "a" ? 5 : 1)
          );
          return currentTurnkeyMember().memberId;
        })
      )
    );
    expect(both).toEqual(["a", "b"]);
  });
});
