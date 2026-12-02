import { describe, expect, test } from "bun:test";
import {
  badgeLabel,
  badgeWords,
  depositorsMarkLowered,
  invitesSeenMark,
  newDepositors,
  newInvites,
  seenKey,
  seenMarkOf,
} from "./seen";

const invites = (...at: number[]) => at.map((one) => ({ at: one }));

describe("the header's badges: what counts as new", () => {
  test("a mark is kept per member and kind, and only a whole number reads as one", () => {
    expect(seenKey("invites", 12)).toBe("bench.seen.invites.12");
    expect(seenKey("depositors", 12)).toBe("bench.seen.depositors.12");
    expect(seenMarkOf("1794500000")).toBe(1_794_500_000);
    expect(seenMarkOf("0")).toBe(0);
    for (const raw of [null, "", "-1", "1.5", "abc", "1e9", "9".repeat(16)])
      expect(seenMarkOf(raw)).toBeNull();
  });

  test("invitations: those after the newest one seen; all of them where none was seen in this browser", () => {
    expect(newInvites(invites(300, 200, 100), 3, 200)).toEqual({
      count: 1,
      more: false,
    });
    expect(newInvites(invites(300, 200, 100), 3, 300)).toEqual({
      count: 0,
      more: false,
    });
    expect(newInvites(invites(300, 200, 100), 3, null)).toEqual({
      count: 3,
      more: false,
    });
    expect(newInvites([], 0, null)).toEqual({ count: 0, more: false });
    // Every one listed is new and more wait: there may be more new ones.
    expect(newInvites(invites(300, 200), 5, 100)).toEqual({
      count: 2,
      more: true,
    });
    // One listed isn't new: the ones beyond the list are older still.
    expect(newInvites(invites(300, 200), 5, 250)).toEqual({
      count: 1,
      more: false,
    });
  });

  test("the Connections page keeps the newest invitation it showed, never a lower mark", () => {
    expect(invitesSeenMark(invites(300, 200), null)).toBe(300);
    expect(invitesSeenMark(invites(300, 200), 250)).toBe(300);
    expect(invitesSeenMark(invites(200), 400)).toBe(400);
    // Nothing shown: the kept mark stands, and none is made up.
    expect(invitesSeenMark([], 400)).toBe(400);
    expect(invitesSeenMark([], null)).toBeNull();
  });

  test("depositors: how many more hold a deposit than when the profile was last opened", () => {
    expect(newDepositors(5, 3)).toEqual({ count: 2, more: false });
    expect(newDepositors(3, 3)).toEqual({ count: 0, more: false });
    expect(newDepositors(2, 3)).toEqual({ count: 0, more: false });
    expect(newDepositors(4, null)).toEqual({ count: 4, more: false });
    // Someone took their deposit back: the mark comes down to what is
    // there, so whoever deposits next counts.
    expect(depositorsMarkLowered(2, 3)).toBe(2);
    expect(depositorsMarkLowered(3, 3)).toBeNull();
    expect(depositorsMarkLowered(4, 3)).toBeNull();
    expect(depositorsMarkLowered(0, null)).toBeNull();
  });

  test("what a badge says: nothing for none, the figure, 9+ past nine, a + where there may be more", () => {
    expect(badgeLabel(null)).toBeNull();
    expect(badgeLabel({ count: 0, more: true })).toBeNull();
    expect(badgeLabel({ count: 1, more: false })).toBe("1");
    expect(badgeLabel({ count: 9, more: false })).toBe("9");
    expect(badgeLabel({ count: 10, more: false })).toBe("9+");
    expect(badgeLabel({ count: 3, more: true })).toBe("3+");
    expect(badgeWords("invites", { count: 1, more: false })).toBe(
      "1 new invitation"
    );
    expect(badgeWords("invites", { count: 12, more: false })).toBe(
      "9+ new invitations"
    );
    expect(badgeWords("depositors", { count: 2, more: false })).toBe(
      "2 new depositors"
    );
    expect(badgeWords("depositors", null)).toBe("");
  });
});
