import { describe, expect, test } from "bun:test";
import type { MarketToken } from "../market/types";
import {
  acceptConfirm,
  CONNECTIONS_EMPTY,
  CONNECTIONS_MOST_ROWS,
  CONNECTIONS_PAGE_SIZE,
  CONNECTIONS_TABS,
  defaultTab,
  inviteConfirm,
  inviteFromLink,
  inviteHandleOf,
  inviteRefusal,
  listIsCut,
  rowAction,
  rowsLeftToLoad,
  stageOf,
} from "./screen";

const token = (number: number, pulls = 0): MarketToken => ({
  number,
  mint: "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy",
  pool: "63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu",
  price: { usd: "0.0002", sol: "0.000002380952380" },
  marketCap: { usd: "4237.00", sol: "49.999999999", lamports: "49999999999" },
  trustedWith: { usd: "84.62", sol: "1.000000000", lamports: "1000000000" },
  launchedAt: 1_800_000_600,
  ownerConfirmed: true,
  presaleTokens: "796036174716",
  connections: 3,
  pulls,
  lastPullAt: pulls > 0 ? 1_800_000_900 : null,
  restartPending: false,
  atMinimum: false,
  trend: null,
});

describe("the tab a visit starts on", () => {
  test("invites that wait come first, then the connections, then what was sent", () => {
    expect(defaultTab({ received: 2, sent: 5, connected: 9 })).toBe("received");
    expect(defaultTab({ received: 0, sent: 5, connected: 9 })).toBe(
      "connected"
    );
    expect(defaultTab({ received: 0, sent: 5, connected: 0 })).toBe("sent");
    expect(defaultTab({ received: 0, sent: 0, connected: 0 })).toBe("sent");
  });

  test("three tabs, each with its words for an empty list, ten rows at a time", () => {
    expect(CONNECTIONS_TABS.map(([key]) => key)).toEqual([
      "received",
      "sent",
      "connected",
    ]);
    for (const [key, label] of CONNECTIONS_TABS) {
      expect(label.length).toBeGreaterThan(0);
      expect(CONNECTIONS_EMPTY[key].length).toBeGreaterThan(0);
    }
    expect(CONNECTIONS_PAGE_SIZE).toBe(10);
  });
});

describe("how many rows are left to load", () => {
  test("what the list holds beyond the rows shown", () => {
    expect(rowsLeftToLoad(25, 10)).toBe(15);
    expect(rowsLeftToLoad(10, 10)).toBe(0);
    expect(rowsLeftToLoad(0, 0)).toBe(0);
    // A total that trails the rows (read a moment apart) is never negative.
    expect(rowsLeftToLoad(9, 10)).toBe(0);
  });

  test("never more than Bench answers with: at 1,000 rows the button goes, however long the list is", () => {
    expect(CONNECTIONS_MOST_ROWS).toBe(1_000);
    expect(rowsLeftToLoad(1_200, 990)).toBe(10);
    expect(rowsLeftToLoad(1_200, 1_000)).toBe(0);
    expect(rowsLeftToLoad(1_000_000, 1_000)).toBe(0);
    expect(rowsLeftToLoad(1_000, 990)).toBe(10);
  });

  test("a list longer than that says it is cut", () => {
    expect(listIsCut(1_000)).toBe(false);
    expect(listIsCut(1_001)).toBe(true);
    expect(listIsCut(0)).toBe(false);
  });
});

describe("what was typed into the invite field", () => {
  test("a handle as X writes it: without '@' and spaces around it, lowercase", () => {
    expect(inviteHandleOf("@Lena")).toBe("lena");
    expect(inviteHandleOf("  lena_01 ")).toBe("lena_01");
    expect(inviteHandleOf("LENA")).toBe("lena");
  });

  test("what can't be a handle is none", () => {
    for (const typed of [
      "",
      "   ",
      "@",
      "lena.b",
      "lena b",
      "sixteen_chars_xx",
      "@@lena",
      "lena!",
      "https://x.com/lena",
    ])
      expect(inviteHandleOf(typed)).toBeNull();
  });

  test("why it can't be sent, said before Bench is asked", () => {
    expect(inviteRefusal("", "me")).toBe("Enter an X handle");
    expect(inviteRefusal("  @ ", "me")).toBe("Enter an X handle");
    expect(inviteRefusal("lena.b", "me")).toBe(
      "X handles use 1 to 15 letters, numbers or underscores"
    );
    // Oneself, however it is typed and however X spells it.
    for (const typed of ["me_42", "@Me_42", " ME_42 "])
      expect(inviteRefusal(typed, "Me_42")).toBe("You can't invite yourself");
    expect(inviteRefusal("@Lena", "me_42")).toBeNull();
  });
});

describe("a link that names someone to invite", () => {
  test("fills the field with the handle as X writes it", () => {
    expect(inviteFromLink("lena")).toBe("lena");
    expect(inviteFromLink("@Lena_K")).toBe("lena_k");
  });

  test("anything that isn't one handle fills in nothing", () => {
    for (const value of [
      undefined,
      "",
      "not a handle",
      "sixteen_chars_xx",
      "<script>",
      ["lena", "mira"],
      ["lena"],
    ])
      expect(inviteFromLink(value)).toBe("");
  });
});

describe("what a row says about the other's token", () => {
  const live = new Map([
    [9, token(9)],
    [12, token(12, 2)],
  ]);

  test("a live token: live, with what it is trusted with, and whether its owner has pulled", () => {
    expect(stageOf(9, live, true)).toEqual({
      kind: "live",
      pulled: false,
      trustedWith: token(9).trustedWith,
    });
    expect(stageOf(12, live, false)).toEqual({
      kind: "live",
      pulled: true,
      trustedWith: token(12).trustedWith,
    });
  });

  test("a live token that isn't confirmed as the person's: nothing is said, and no button is offered", () => {
    // The chain's token with this number may be someone else's: its
    // figures, its pull and a Buy button are not put beside this person.
    const unconfirmed = new Map([
      [9, { ...token(9, 2), ownerConfirmed: false }],
    ]);
    for (const connected of [true, false]) {
      expect(stageOf(9, unconfirmed, connected)).toEqual({ kind: "unknown" });
      expect(rowAction(9, stageOf(9, unconfirmed, connected))).toBeNull();
    }
  });

  test("a connection whose token isn't live is in its trusted sale: a token opens with the first connection", () => {
    expect(stageOf(31, live, true)).toEqual({ kind: "sale" });
  });

  test("someone who only invited: nothing is said of a token that isn't live, since it may not exist", () => {
    expect(stageOf(31, live, false)).toEqual({ kind: "unknown" });
  });

  test("nothing is said while the live tokens aren't loaded", () => {
    expect(stageOf(9, null, true)).toEqual({ kind: "unknown" });
    expect(stageOf(9, null, false)).toEqual({ kind: "unknown" });
  });

  test("the row's button: Trade once the token is live, Deposit while it isn't, both to the token's page, which leads back here; none where nothing is known", () => {
    expect(rowAction(9, stageOf(9, live, true))).toEqual({
      label: "Trade",
      href: "/token/9?from=connect",
    });
    // A pulled token still trades.
    expect(rowAction(12, stageOf(12, live, true))).toEqual({
      label: "Trade",
      href: "/token/12?from=connect",
    });
    expect(rowAction(31, stageOf(31, live, true))).toEqual({
      label: "Deposit",
      href: "/token/31?from=connect",
    });
    expect(rowAction(31, stageOf(31, null, true))).toBeNull();
  });
});

describe("the pop-ups before an invite is sent or accepted", () => {
  test("an invite: what the other sees at once, and what a connection gives both", () => {
    const asked = inviteConfirm("lena");
    expect(asked.title).toBe("Invite @lena?");
    // An invite shows who sent it and nothing of their token, which only a
    // connection shows (decided 2026-11-27; docs/README__Bench.md,
    // Connections). Until then this pop-up said the token showed at once.
    expect(asked.intro).toBe(
      "@lena sees who sent the invite: your name, X handle and picture, nothing of your token. Once they accept:"
    );
    expect(asked.intro).not.toContain("trusted with");
    expect(asked.points).toEqual([
      "You and @lena can put money into each other's trusted sale while it is open.",
      "You each see whose token the other's is.",
      "You each see which tokens the other invests in.",
    ]);
    expect([asked.confirmLabel, asked.busyLabel]).toEqual([
      "Yes, invite",
      "Sending…",
    ]);
  });

  test("an accept: who asked, by name where there is one, and the same three things", () => {
    const named = acceptConfirm("lena", "Lena B");
    expect(named.title).toBe("Connect with @lena?");
    expect(named.intro).toBe(
      "Lena B asked to connect with you. Once you accept:"
    );
    expect(acceptConfirm("lena", null).intro).toBe(
      "@lena asked to connect with you. Once you accept:"
    );
    expect(named.points).toEqual(inviteConfirm("lena").points);
    expect([named.confirmLabel, named.busyLabel]).toEqual([
      "Yes, accept",
      "Accepting…",
    ]);
  });
});
