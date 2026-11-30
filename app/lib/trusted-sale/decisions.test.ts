import "../server/test-env";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { KnownPerson, Relation } from "../identity/types";
import { MIN_DEPOSIT_LAMPORTS as SERVER_MINIMUM } from "../server/trusted-sale-access";
import { lamportsMostTypeable, lamportsRounded } from "../money";
import {
  DEPOSIT_DISCLOSURE,
  depositBoxOf,
  depositPlan,
  depositRefusal,
  depositWords,
  figuresTooOld,
  levelLabel,
  levelPhrase,
  levelPlan,
  mayTakeBack,
  MIN_DEPOSIT_LAMPORTS,
  notOpenedOf,
  orderPlan,
  orderSentence,
  SALE_FIGURES_ACT_ON_SECONDS,
  saleViewerOf,
  shareLabel,
  tokenAccountNote,
  tokenAccountRentDue,
  typedLevelLabel,
  type AmountWords,
  type LevelForm,
  type OrderAction,
  type SaleViewer,
} from "./decisions";
import type { OwnLevelState } from "./own-level";
import { MIN_LEVEL_LAMPORTS, NO_LIMIT } from "./seal";

const person = (tokenNumber: number, relation: Relation): KnownPerson => ({
  tokenNumber,
  xHandle: "lena",
  benchHandle: "lena",
  name: "Lena",
  avatarUrl: null,
  relation,
});

describe("who looks at a sale", () => {
  test("nobody signed in is a visitor, whoever the owner is", () => {
    for (const owner of [undefined, person(12, "published")])
      expect(saleViewerOf({ myTokenNumber: null, number: 12, owner })).toEqual({
        kind: "visitor",
      });
  });

  test("the member's own sale, by their own number or by the list's word", () => {
    expect(
      saleViewerOf({ myTokenNumber: 12, number: 12, owner: undefined })
    ).toEqual({ kind: "owner" });
    expect(
      saleViewerOf({ myTokenNumber: 12, number: 12, owner: person(12, "self") })
    ).toEqual({ kind: "owner" });
    // The own number counts even where a list says something else of it.
    expect(
      saleViewerOf({
        myTokenNumber: 12,
        number: 12,
        owner: person(12, "connection"),
      })
    ).toEqual({ kind: "owner" });
  });

  test("a connection may deposit; someone the owner invited hasn't accepted yet", () => {
    expect(
      saleViewerOf({
        myTokenNumber: 9,
        number: 12,
        owner: person(12, "connection"),
      })
    ).toEqual({ kind: "connection" });
    // Someone the owner only invited can't see whose token it is (decided
    // 2026-11-27): the lists don't name the owner to them, and they are a
    // stranger here like anyone else.
    expect(
      saleViewerOf({ myTokenNumber: 9, number: 12, owner: undefined })
    ).toEqual({ kind: "stranger", ownerKnown: false });
  });

  test("anyone else is a stranger: with a public owner the page may say who it is, otherwise not", () => {
    for (const relation of ["published", "pulled"] as const)
      expect(
        saleViewerOf({
          myTokenNumber: 9,
          number: 12,
          owner: person(12, relation),
        })
      ).toEqual({ kind: "stranger", ownerKnown: true });
    expect(
      saleViewerOf({ myTokenNumber: 9, number: 12, owner: undefined })
    ).toEqual({ kind: "stranger", ownerKnown: false });
  });
});

describe("a number Bench knows no token of", () => {
  const at = (input: Partial<Parameters<typeof notOpenedOf>[0]>) =>
    notOpenedOf({
      myTokenNumber: 9,
      number: 12,
      person: undefined,
      haveConnection: true,
      ...input,
    });

  test("the viewer's own: being opened once they have a connection, not open before their first", () => {
    expect(at({ number: 9 })).toBe("opening");
    expect(at({ number: 9, haveConnection: false })).toBe("own_unopened");
    // Whatever a list says of their own number.
    expect(at({ number: 9, person: person(9, "self") })).toBe("opening");
    expect(
      at({ number: 9, person: person(9, "published"), haveConnection: false })
    ).toBe("own_unopened");
  });

  test("a connection's: being opened, since they have a connection", () => {
    expect(at({ person: person(12, "connection") })).toBe("opening");
    // The viewer's own connections don't matter for someone else's token.
    expect(
      at({ person: person(12, "connection"), haveConnection: false })
    ).toBe("opening");
  });

  test("anyone else's: nothing says a token is on its way", () => {
    for (const relation of ["published", "pulled"] as const)
      expect(at({ person: person(12, relation) })).toBe("none");
    expect(at({})).toBe("none");
  });

  test("nobody signed in knows of nobody's token", () => {
    for (const number of [9, 12])
      for (const relation of ["published", "connection", "self"] as const)
        expect(
          at({
            myTokenNumber: null,
            number,
            // Whatever a list that is still on the page from before says.
            person: person(number, relation),
          })
        ).toBe("none");
  });
});

/** Amounts as a test reads them, to the lamport. */
const exact: AmountWords = {
  atLeast: (lamports) => `${lamports} lamports`,
  atMost: (lamports) => `${lamports} lamports`,
  mostTypeable: (lamports) => ({ text: `${lamports} lamports`, lamports }),
};

describe("why a deposit can't be made", () => {
  const wallet = {
    phase: "open" as const,
    typed: true,
    walletLamports: 2_000_000_000n,
    walletMinimum: 890_880n,
    words: exact,
  };
  const code = (input: Partial<Parameters<typeof depositRefusal>[0]>) =>
    depositRefusal({ ...wallet, lamports: 10_000_000n, ...input })?.code ??
    null;

  test("an amount the wallet holds, of at least the minimum, can", () => {
    expect(code({})).toBeNull();
    expect(code({ lamports: MIN_DEPOSIT_LAMPORTS })).toBeNull();
    // A sale whose close lapsed is open again.
    expect(code({ phase: "lapsed" })).toBeNull();
  });

  test("a sale that is closed for its launch takes nothing, whatever was typed", () => {
    expect(code({ phase: "closed" })).toBe("sale_closed");
    expect(code({ phase: "closed", typed: false, lamports: null })).toBe(
      "sale_closed"
    );
  });

  test("nothing typed, and text that is no amount", () => {
    expect(code({ typed: false, lamports: null })).toBe("no_amount");
    expect(code({ typed: true, lamports: null })).toBe("not_an_amount");
  });

  test("less than 0.001 SOL is below the minimum, which is the server's own", () => {
    expect(code({ lamports: MIN_DEPOSIT_LAMPORTS - 1n })).toBe("below_minimum");
    expect(code({ lamports: 0n })).toBe("below_minimum");
    expect(MIN_DEPOSIT_LAMPORTS).toBe(1_000_000n);
    expect(MIN_DEPOSIT_LAMPORTS).toBe(SERVER_MINIMUM);
  });

  test("more than the wallet holds", () => {
    const refused = depositRefusal({ ...wallet, lamports: 2_000_000_001n });
    expect(refused).toEqual({
      code: "more_than_wallet",
      message: "Not enough SOL. You have 2000000000 lamports in your wallet.",
    });
  });

  test("the whole wallet can go, and so can any amount that leaves the wallet its minimum; in between the network refuses", () => {
    // Everything: nothing is left, which the network allows. Bench pays the fee.
    expect(code({ lamports: 2_000_000_000n })).toBeNull();
    // Exactly the minimum left.
    expect(code({ lamports: 2_000_000_000n - 890_880n })).toBeNull();
    // One lamport less than the minimum left, and one lamport left.
    const refused = depositRefusal({
      ...wallet,
      lamports: 2_000_000_000n - 890_879n,
    });
    expect(refused?.code).toBe("leaves_too_little");
    expect(refused?.message).toBe(
      "That would leave 890879 lamports in your wallet, less than the 890880 lamports the network asks a wallet to hold. Deposit up to 1999109120 lamports, or everything."
    );
    expect(code({ lamports: 1_999_999_999n })).toBe("leaves_too_little");
  });

  test("a wallet too small to keep its minimum beside any deposit can only deposit all of it", () => {
    // 1,500,000 lamports: 1,000,000 can go only if 500,000 may stay, which is
    // under the minimum; and anything from the minimum deposit up leaves less.
    const small = { ...wallet, walletLamports: 1_500_000n };
    const refused = depositRefusal({ ...small, lamports: 1_000_000n });
    expect(refused?.code).toBe("leaves_too_little");
    expect(refused?.message).toBe(
      "That would leave 500000 lamports in your wallet, less than the 890880 lamports the network asks a wallet to hold. Only all of it can go: press Max."
    );
    expect(depositRefusal({ ...small, lamports: 1_500_000n })).toBeNull();
    // Nothing between the minimum and everything passes.
    for (const lamports of [1_000_000n, 1_200_000n, 1_499_999n])
      expect(depositRefusal({ ...small, lamports })?.code).toBe(
        "leaves_too_little"
      );
  });
});

describe("refusals in dollars, at a rate that isn't round", () => {
  // $83.96 a SOL: a cent is about 119,105 lamports.
  const RATE = 83.96;
  const words: AmountWords = {
    atLeast: (lamports) => lamportsRounded(lamports, RATE, "up"),
    atMost: (lamports) => lamportsRounded(lamports, RATE, "down"),
    mostTypeable: (lamports) => lamportsMostTypeable(lamports, RATE),
  };
  const plan = (text: string, walletLamports = 2_000_000_000n) =>
    depositPlan({
      phase: "open",
      form: { text, unit: "usd", all: false },
      solUsd: RATE,
      walletLamports,
      walletMinimum: 890_880n,
      tokenAccountRent: 0n,
      words,
    });
  /** The dollar amount a sentence names, as a member would type it. */
  const named = (message: string, after: string) => {
    const found = new RegExp(`${after} \\$([0-9,]+\\.[0-9]{2})`).exec(message);
    if (!found) throw new Error(`no amount after "${after}" in: ${message}`);
    return found[1].replaceAll(",", "");
  };

  test("the least deposit is said rounded up, and typing it is enough", () => {
    const refused = plan("0.08").refusal;
    expect(refused).toEqual({
      code: "below_minimum",
      message: "A deposit is at least $0.09.",
    });
    expect(plan(named(refused!.message, "at least")).refusal).toBeNull();
  });

  test("what the wallet holds is said rounded down, and typing it is not too much", () => {
    // 0.0119 SOL: $0.99914 at the rate, less than the $1.00 typed.
    const walletLamports = 11_900_000n;
    const refused = plan("1.00", walletLamports).refusal;
    expect(refused?.code).toBe("more_than_wallet");
    expect(refused?.message).toBe(
      "Not enough SOL. You have $0.99 in your wallet."
    );
    expect(
      plan(named(refused!.message, "You have"), walletLamports).refusal?.code
    ).not.toBe("more_than_wallet");
  });

  test("the most that leaves the wallet its minimum is said rounded down, and typing it passes", () => {
    // 2 SOL is $167.92; the most that leaves 890,880 lamports is a little less.
    const refused = plan("167.91").refusal;
    expect(refused?.code).toBe("leaves_too_little");
    const most = named(refused!.message, "Deposit up to");
    expect(most).toBe("167.84");
    expect(plan(most).refusal).toBeNull();
  });

  test("'up to' is said only where the figure, typed back, is a deposit; otherwise that no amount in whole cents fits (step 10)", () => {
    // The most that leaves 890,880 lamports of 1,940,880 is 1,050,000
    // lamports: $0.0882 at the rate. $0.08 types back as 952,834 lamports,
    // less than a deposit's 0.001 SOL, and $0.09 as 1,071,939, more than
    // the most: no amount in whole cents fits, though one in fractions of
    // a cent does ($0.088 is 1,048,118 lamports).
    const walletLamports = 1_940_880n;
    const refused = plan("0.09", walletLamports).refusal;
    expect(refused).toEqual({
      code: "leaves_too_little",
      message:
        "That would leave $0.07 in your wallet, less than the $0.08 the network asks a wallet to hold. No amount in whole cents fits: press Max to deposit all of it.",
    });
    expect(plan("0.08", walletLamports).refusal?.code).toBe("below_minimum");
    expect(plan("0.088", walletLamports).refusal).toBeNull();
  });

  test("'up to' names the cent above the rounded-down one where that still fits (step 10)", () => {
    // The most is 1,071,939 lamports: $0.08999… at the rate, rounded down
    // $0.08. But $0.09 types back to exactly 1,071,939: it fits, and is the
    // most that does.
    const walletLamports = 1_962_819n;
    const refused = plan("0.10", walletLamports).refusal;
    expect(refused?.code).toBe("leaves_too_little");
    const most = named(refused!.message, "Deposit up to");
    expect(most).toBe("0.09");
    expect(plan(most, walletLamports).refusal).toBeNull();
    expect(plan("0.10", walletLamports).refusal?.code).toBe(
      "leaves_too_little"
    );
  });

  test("a leftover below a cent is less than $0.01, never $0.00 (step 10)", () => {
    // $167.92 is exactly 2 SOL at the rate: of 2,000,000,123 lamports it
    // leaves 123, worth $0.0000010.
    const refused = plan("167.92", 2_000_000_123n).refusal;
    expect(refused).toEqual({
      code: "leaves_too_little",
      message:
        "That would leave less than $0.01 in your wallet, less than the $0.08 the network asks a wallet to hold. Deposit up to $167.84, or everything.",
    });
  });

  test("a wallet worth less than a cent is said to hold less than $0.01, not $0.00", () => {
    // 100,000 lamports is $0.0084 at the rate.
    expect(plan("1.00", 100_000n).refusal).toEqual({
      code: "more_than_wallet",
      message: "Not enough SOL. You have less than $0.01 in your wallet.",
    });
    expect(plan("1.00", 0n).refusal?.message).toBe(
      "Not enough SOL. You have $0.00 in your wallet."
    );
  });

  test("the network's minimum for a wallet is said rounded up: never less than it is", () => {
    const refused = plan("167.91").refusal;
    // 890,880 lamports is $0.0748: said as $0.08, not $0.07.
    expect(refused?.message).toContain("less than the $0.08 the network asks");
  });
});

describe("a comma in the amount (step 10)", () => {
  const plan = (text: string, unit: "usd" | "sol") =>
    depositPlan({
      phase: "open",
      form: { text, unit, all: false },
      solUsd: 100,
      walletLamports: 2_000_000_000n,
      walletMinimum: 890_880n,
      tokenAccountRent: 0n,
      words: exact,
    });

  test("is refused with the reason, and other text as before", () => {
    expect(plan("1,679.20", "usd").refusal).toEqual({
      code: "not_an_amount",
      message:
        "Type the amount without commas, with a dot before the cents, like 1679.20.",
    });
    expect(plan("0,25", "sol").refusal).toEqual({
      code: "not_an_amount",
      message:
        "Type the amount without commas, with a dot before the decimals, like 0.25.",
    });
    expect(plan("abc", "usd").refusal).toEqual({
      code: "not_an_amount",
      message: "That isn't an amount.",
    });
  });
});

describe("what the deposit box works out from its form", () => {
  const plan = (
    form: Partial<Parameters<typeof depositPlan>[0]["form"]>,
    more: Partial<Parameters<typeof depositPlan>[0]> = {}
  ) =>
    depositPlan({
      phase: "open",
      form: { text: "", unit: "usd", all: false, ...form },
      solUsd: 100,
      walletLamports: 2_000_000_000n,
      walletMinimum: 890_880n,
      tokenAccountRent: 0n,
      words: exact,
      ...more,
    });

  test("dollars at the rate, and SOL as typed, to the lamport", () => {
    // $10 at $100 a SOL is 0.1 SOL.
    expect(plan({ text: "10" })).toEqual({
      lamports: 100_000_000n,
      refusal: null,
    });
    expect(plan({ text: "0.25", unit: "sol" }, { solUsd: null })).toEqual({
      lamports: 250_000_000n,
      refusal: null,
    });
  });

  test("nothing typed, and what is no amount, are said as such", () => {
    expect(plan({ text: "  " })).toMatchObject({
      lamports: null,
      refusal: { code: "no_amount" },
    });
    expect(plan({ text: "ten" })).toMatchObject({
      lamports: null,
      refusal: { code: "not_an_amount" },
    });
    // Dollars can't be turned into SOL without a rate.
    expect(plan({ text: "10" }, { solUsd: null })).toMatchObject({
      lamports: null,
      refusal: { code: "not_an_amount" },
    });
  });

  test("an amount is held against the wallet and the minimum", () => {
    expect(plan({ text: "0.05" })).toMatchObject({
      lamports: 500_000n,
      refusal: { code: "below_minimum" },
    });
    expect(plan({ text: "201" })).toMatchObject({
      refusal: { code: "more_than_wallet" },
    });
    // $199.99999 leaves 100 lamports: less than a wallet may hold.
    expect(plan({ text: "199.99999" })).toMatchObject({
      lamports: 1_999_999_900n,
      refusal: { code: "leaves_too_little" },
    });
  });

  test("everything is the wallet to the lamport, whatever stands in the field", () => {
    expect(plan({ all: true })).toEqual({
      lamports: 2_000_000_000n,
      refusal: null,
    });
    expect(plan({ all: true, text: "ten" })).toEqual({
      lamports: 2_000_000_000n,
      refusal: null,
    });
    // An odd number of lamports, which no typed amount of dollars hits.
    expect(plan({ all: true }, { walletLamports: 1_234_567_891n })).toEqual({
      lamports: 1_234_567_891n,
      refusal: null,
    });
    // An empty wallet has nothing to deposit.
    expect(plan({ all: true }, { walletLamports: 0n })).toMatchObject({
      lamports: 0n,
      refusal: { code: "below_minimum" },
    });
  });

  test("a closed sale takes nothing, whatever the form holds", () => {
    for (const form of [{ text: "10" }, { all: true }, {}])
      expect(plan(form, { phase: "closed" })).toMatchObject({
        refusal: { code: "sale_closed" },
      });
  });
});

/** What the cluster asks a token account to hold today (165 bytes): what a deposit takes to open the member's. */
const TOKEN_ACCOUNT_RENT = 1_488_440n;

describe("a deposit that opens the member's token account (the second review's H-11)", () => {
  test("what it takes: nothing where the account is open, the rent where it isn't, less what lamports wait at its address", () => {
    expect(tokenAccountRentDue({ open: true }, TOKEN_ACCOUNT_RENT)).toBe(0n);
    expect(
      tokenAccountRentDue({ open: false, lamports: 0n }, TOKEN_ACCOUNT_RENT)
    ).toBe(TOKEN_ACCOUNT_RENT);
    // Someone sent SOL to the address: the account's creation counts it.
    expect(
      tokenAccountRentDue(
        { open: false, lamports: 488_440n },
        TOKEN_ACCOUNT_RENT
      )
    ).toBe(1_000_000n);
    expect(
      tokenAccountRentDue(
        { open: false, lamports: 2n * TOKEN_ACCOUNT_RENT },
        TOKEN_ACCOUNT_RENT
      )
    ).toBe(0n);
  });

  test("the box says so plainly, with what it takes and that it comes back; nothing where nothing is opened", () => {
    expect(tokenAccountNote(TOKEN_ACCOUNT_RENT, 140)).toBe(
      "This deposit also opens your token account for this token, which will hold your tokens. That takes $0.21 (0.001488 SOL) from your wallet, and you get it back if you close the account."
    );
    expect(tokenAccountNote(TOKEN_ACCOUNT_RENT, null)).toBe(
      "This deposit also opens your token account for this token, which will hold your tokens. That takes 0.001488 SOL from your wallet, and you get it back if you close the account."
    );
    expect(tokenAccountNote(0n, 140)).toBeNull();
  });

  const plan = (
    form: Partial<Parameters<typeof depositPlan>[0]["form"]>,
    more: Partial<Parameters<typeof depositPlan>[0]> = {}
  ) =>
    depositPlan({
      phase: "open",
      form: { text: "", unit: "sol", all: false, ...form },
      solUsd: null,
      walletLamports: 2_000_000_000n,
      walletMinimum: 890_880n,
      tokenAccountRent: TOKEN_ACCOUNT_RENT,
      words: exact,
      ...more,
    });

  test("Max is the whole wallet less the rent, and it passes", () => {
    expect(plan({ all: true })).toEqual({
      lamports: 2_000_000_000n - TOKEN_ACCOUNT_RENT,
      refusal: null,
    });
    // Without a token account to open, the whole wallet, as before.
    expect(plan({ all: true }, { tokenAccountRent: 0n })).toEqual({
      lamports: 2_000_000_000n,
      refusal: null,
    });
    // A wallet that holds no more than the rent has nothing to deposit.
    expect(
      plan({ all: true }, { walletLamports: TOKEN_ACCOUNT_RENT })
    ).toMatchObject({ lamports: 0n, refusal: { code: "below_minimum" } });
  });

  test("the whole wallet can't go beside the rent: not enough SOL, the rent said", () => {
    expect(plan({ text: "2" })).toEqual({
      lamports: 2_000_000_000n,
      refusal: {
        code: "more_than_wallet",
        message: `Not enough SOL. You have 2000000000 lamports in your wallet, and opening your token account takes ${TOKEN_ACCOUNT_RENT} lamports as well.`,
      },
    });
    // A lamport more than the wallet less the rent.
    expect(plan({ text: "1.998511561" }).refusal?.code).toBe(
      "more_than_wallet"
    );
    expect(plan({ text: "1.99851156" }).refusal).toBeNull();
  });

  test("what is left counts the rent: the wallet's minimum stays, or nothing does", () => {
    // Leaves exactly the minimum beside the rent.
    const most = 2_000_000_000n - TOKEN_ACCOUNT_RENT - 890_880n;
    expect(plan({ text: (Number(most) / 1e9).toFixed(9) }).refusal).toBeNull();
    const refused = plan({
      text: (Number(most + 1n) / 1e9).toFixed(9),
    }).refusal;
    expect(refused).toEqual({
      code: "leaves_too_little",
      message: `That would leave 890879 lamports in your wallet, less than the 890880 lamports the network asks a wallet to hold. Deposit up to ${most} lamports, or press Max.`,
    });
    // A wallet that can keep its minimum beside the rent and no deposit.
    const small = TOKEN_ACCOUNT_RENT + 1_500_000n;
    const only = plan({ text: "0.001" }, { walletLamports: small }).refusal;
    expect(only).toEqual({
      code: "leaves_too_little",
      message:
        "That would leave 500000 lamports in your wallet, less than the 890880 lamports the network asks a wallet to hold. Only all that is left once your token account is open can go: press Max.",
    });
    expect(plan({ all: true }, { walletLamports: small })).toEqual({
      lamports: 1_500_000n,
      refusal: null,
    });
  });

  test("a level change opens it too: the wallet must pay the rent and keep its minimum", () => {
    const SEAL = new Uint8Array(32).fill(7);
    const change = (walletLamports: bigint, rent = TOKEN_ACCOUNT_RENT) =>
      orderPlan({
        amount: {
          lamports: null,
          refusal: { code: "no_amount", message: "Enter an amount." },
        },
        deposit: 2_000_000_000n,
        seal: SEAL,
        own: {
          kind: "known",
          level: { level: 5_000_000_000n, typed: null },
          sealed: true,
        },
        form: { kind: "typed", text: "60", unit: "sol" },
        solUsd: null,
        words: exact,
        opening: { rent, walletLamports, walletMinimum: 890_880n },
      });
    expect(change(1_000_000_000n).action?.kind).toBe("level");
    // Exactly the rent: nothing is left, which the network allows.
    expect(change(TOKEN_ACCOUNT_RENT).action?.kind).toBe("level");
    expect(change(TOKEN_ACCOUNT_RENT - 1n).refusal).toEqual({
      code: "more_than_wallet",
      message: `Not enough SOL. Changing your level also opens your token account, which takes ${TOKEN_ACCOUNT_RENT} lamports, and you have ${TOKEN_ACCOUNT_RENT - 1n} lamports in your wallet.`,
    });
    expect(change(TOKEN_ACCOUNT_RENT + 1n).refusal).toEqual({
      code: "leaves_too_little",
      message:
        "Opening your token account would leave 1 lamports in your wallet, less than the 890880 lamports the network asks a wallet to hold.",
    });
    // With the account open, no SOL is needed for a level change.
    expect(change(0n, 0n).action?.kind).toBe("level");
  });

  test("the button's sentence: a level change that opens the account moves SOL, only not into the sale", () => {
    const order = { level: NO_LIMIT, typed: null };
    expect(orderSentence({ kind: "level", order }, String, true)).toBe(
      "Your order gets no limit. No SOL goes into the sale."
    );
    expect(orderSentence({ kind: "level", order }, String)).toBe(
      "Your order gets no limit. No SOL moves."
    );
    expect(
      orderSentence(
        { kind: "deposit", lamports: 5n, order, level: "new" },
        (lamports) => `${lamports} lamports`,
        true
      )
    ).toBe("You deposit 5 lamports without a limit.");
  });
});

describe("what the deposit box shows, in its order", () => {
  const box = (input: Partial<Parameters<typeof depositBoxOf>[0]> = {}) =>
    depositBoxOf({
      phase: "open",
      launched: false,
      viewer: { kind: "connection" },
      peopleLoaded: true,
      hasWallet: true,
      position: { deposit: 0n, mintConfirmed: true },
      positionFailed: false,
      stale: false,
      ...input,
    });
  const viewers: SaleViewer[] = [
    { kind: "visitor" },
    { kind: "owner" },
    { kind: "connection" },
    { kind: "stranger", ownerKnown: true },
    { kind: "stranger", ownerKnown: false },
  ];

  test("a connection with everything read gets the form; a lapsed sale says so", () => {
    expect(box()).toEqual({ kind: "form", lapsed: false });
    expect(box({ phase: "lapsed" })).toEqual({ kind: "form", lapsed: true });
  });

  test("a launch that has happened comes before everything else, for everyone", () => {
    for (const viewer of viewers)
      for (const phase of ["open", "closed", "lapsed"] as const)
        expect(box({ viewer, phase, launched: true })).toEqual({
          kind: "launched",
        });
  });

  test("a closed sale comes before who is looking: nobody is offered anything", () => {
    for (const viewer of viewers)
      expect(box({ viewer, phase: "closed" }).kind).toBe("closed");
    // A connection's own deposit is said where it was read.
    expect(
      box({
        phase: "closed",
        position: { deposit: 12_000_000n, mintConfirmed: true },
      })
    ).toEqual({ kind: "closed", deposit: 12_000_000n });
    expect(box({ phase: "closed", positionFailed: true })).toEqual({
      kind: "closed",
      deposit: null,
    });
    expect(box({ phase: "closed", viewer: { kind: "owner" } })).toEqual({
      kind: "closed",
      deposit: null,
    });
  });

  test("until a signed-in viewer's own lists have come, nobody is told they aren't connected", () => {
    for (const viewer of viewers.filter((v) => v.kind !== "visitor"))
      expect(box({ viewer, peopleLoaded: false })).toEqual({ kind: "loading" });
    // Someone signed out has no lists to wait for.
    expect(box({ viewer: { kind: "visitor" }, peopleLoaded: false })).toEqual({
      kind: "visitor",
    });
  });

  test("anyone but a connection reads why they can't deposit", () => {
    expect(box({ viewer: { kind: "visitor" } })).toEqual({ kind: "visitor" });
    expect(box({ viewer: { kind: "owner" } })).toEqual({ kind: "owner" });
    expect(box({ viewer: { kind: "stranger", ownerKnown: true } })).toEqual({
      kind: "stranger",
      ownerKnown: true,
    });
  });

  test("a connection is offered nothing without a wallet, a position read, a mint the chain confirms, and figures fresh enough", () => {
    expect(box({ hasWallet: false })).toEqual({ kind: "no_wallet" });
    expect(box({ position: null })).toEqual({ kind: "reading" });
    expect(box({ positionFailed: true })).toEqual({ kind: "reading" });
    expect(box({ position: { deposit: 0n, mintConfirmed: false } })).toEqual({
      kind: "unconfirmed",
    });
    expect(box({ stale: true })).toEqual({ kind: "stale" });
  });
});

describe("figures too old to act on", () => {
  test("older than a minute", () => {
    expect(SALE_FIGURES_ACT_ON_SECONDS).toBe(60);
    expect(figuresTooOld({ readAt: 1_000, nowSeconds: 1_060 })).toBe(false);
    expect(figuresTooOld({ readAt: 1_000, nowSeconds: 1_061 })).toBe(true);
    // A clock behind Bench's is no reason to wait.
    expect(figuresTooOld({ readAt: 1_000, nowSeconds: 900 })).toBe(false);
  });
});

describe("taking a deposit back", () => {
  test("while there is one and the sale isn't closed for its launch", () => {
    expect(mayTakeBack({ phase: "open", deposit: 1n })).toBe(true);
    expect(mayTakeBack({ phase: "lapsed", deposit: 10_000_000n })).toBe(true);
    expect(mayTakeBack({ phase: "closed", deposit: 10_000_000n })).toBe(false);
    expect(mayTakeBack({ phase: "open", deposit: 0n })).toBe(false);
  });
});

describe("what a depositor reads before every deposit", () => {
  test("the spec's own wording, word for word", () => {
    // docs/creator-withdrawal-model.md, Presale and launch 6: "use this wording".
    const spec = readFileSync(
      path.resolve(
        import.meta.dir,
        "../../../docs/creator-withdrawal-model.md"
      ),
      "utf8"
    );
    expect(spec).toContain(
      `**Disclosure at deposit time** (use this wording): "${DEPOSIT_DISCLOSURE}"`
    );
  });
});

describe("a participant's share of what is committed", () => {
  test("to one decimal, cut off; something small is said to be small, and nothing is nothing", () => {
    expect(shareLabel(50n, 100n)).toBe("50.0%");
    expect(shareLabel(1n, 3n)).toBe("33.3%");
    expect(shareLabel(2n, 3n)).toBe("66.6%");
    expect(shareLabel(100n, 100n)).toBe("100%");
    expect(shareLabel(1n, 1_000n)).toBe("0.1%");
    expect(shareLabel(1n, 1_001n)).toBe("<0.1%");
    expect(shareLabel(0n, 100n)).toBe("0%");
    expect(shareLabel(5n, 0n)).toBe("0%");
    // More than everything can't be: read late, a list's total can trail a row.
    expect(shareLabel(101n, 100n)).toBe("100%");
  });
});

describe("the trust level the box works out (step 15)", () => {
  const plan = (form: LevelForm, solUsd: number | null = 100) =>
    levelPlan({ form, solUsd, words: exact });

  test("no limit is the largest u64, with nothing typed", () => {
    expect(plan({ kind: "none" })).toEqual({
      level: NO_LIMIT,
      typed: null,
      refusal: null,
    });
  });

  test("dollars at the rate, as the amount is: fixed in lamports now, and kept as typed", () => {
    // $5,000 at $100 a SOL is 50 SOL.
    expect(plan({ kind: "typed", text: " 5000 ", unit: "usd" })).toEqual({
      level: 50_000_000_000n,
      typed: { text: "5000", unit: "usd" },
      refusal: null,
    });
    // At another rate, the same dollars are another level.
    expect(plan({ kind: "typed", text: "5000", unit: "usd" }, 125).level).toBe(
      40_000_000_000n
    );
    expect(plan({ kind: "typed", text: "32.1", unit: "sol" }, null)).toEqual({
      level: 32_100_000_000n,
      typed: { text: "32.1", unit: "sol" },
      refusal: null,
    });
  });

  test("nothing typed, what is no amount, dollars without a rate, a level below 0.001 SOL and one past any sale: refused, each said", () => {
    const code = (form: LevelForm, solUsd: number | null = 100) =>
      plan(form, solUsd).refusal;
    expect(code({ kind: "typed", text: " ", unit: "usd" })).toEqual({
      code: "no_level",
      message: "Enter a trust level, or choose No limit.",
    });
    expect(code({ kind: "typed", text: "lots", unit: "usd" })).toEqual({
      code: "not_a_level",
      message: "That isn't an amount.",
    });
    expect(code({ kind: "typed", text: "1,000", unit: "usd" })).toEqual({
      code: "not_a_level",
      message:
        "Type the amount without commas, with a dot before the cents, like 1679.20.",
    });
    expect(code({ kind: "typed", text: "10", unit: "usd" }, null)?.code).toBe(
      "not_a_level"
    );
    // $0.09 at $100 a SOL is 0.0009 SOL.
    expect(code({ kind: "typed", text: "0.09", unit: "usd" })).toEqual({
      code: "level_below_minimum",
      message: `A trust level is at least ${MIN_LEVEL_LAMPORTS} lamports.`,
    });
    expect(
      code({ kind: "typed", text: "18446744073.709551615", unit: "sol" }, null)
    ).toEqual({
      code: "level_too_high",
      message: "That is more than any sale can hold: choose No limit.",
    });
    expect(
      code({ kind: "typed", text: `1.${"0".repeat(31)}1`, unit: "sol" }, null)
        ?.code
    ).toBe("not_a_level");
    // The least level, as the page says it, typed back, is a level.
    const words = depositWords(163.42);
    const least = words.atLeast(MIN_LEVEL_LAMPORTS).replace("$", "");
    expect(
      levelPlan({
        form: { kind: "typed", text: least, unit: "usd" },
        solUsd: 163.42,
        words,
      }).refusal
    ).toBeNull();
  });
});

describe("a member's own level, as their view writes it", () => {
  test("as typed, with the SOL it is fixed at beside dollars; in SOL as typed; the SOL alone without what was typed; No limit", () => {
    expect(
      levelLabel({
        level: 32_100_000_000n,
        typed: { text: "5000", unit: "usd" },
      })
    ).toBe("$5,000 (32.1 SOL)");
    expect(
      levelLabel({
        level: 32_103_000_000n,
        typed: { text: "5000.5", unit: "usd" },
      })
    ).toBe("$5,000.50 (32.103 SOL)");
    expect(
      levelLabel({
        level: 1_000_000n,
        typed: { text: ".15", unit: "usd" },
      })
    ).toBe("$0.15 (0.001 SOL)");
    expect(
      levelLabel({
        level: 1_234_500_000_000n,
        typed: { text: "1234.5", unit: "sol" },
      })
    ).toBe("1,234.5 SOL");
    expect(levelLabel({ level: 32_100_000_000n, typed: null })).toBe(
      "32.1 SOL"
    );
    expect(levelLabel({ level: NO_LIMIT, typed: null })).toBe("No limit");
    expect(levelPhrase({ level: NO_LIMIT, typed: null })).toBe("no limit");
    expect(levelPhrase({ level: 32_100_000_000n, typed: null })).toBe(
      "a trust level of 32.1 SOL"
    );
  });

  test("as the member sets it: as typed, with no SOL beside dollars", () => {
    expect(
      typedLevelLabel({
        level: 32_103_000_000n,
        typed: { text: "5000.5", unit: "usd" },
      })
    ).toBe("$5,000.50");
    expect(
      typedLevelLabel({
        level: 1_234_500_000_000n,
        typed: { text: "1234.5", unit: "sol" },
      })
    ).toBe("1,234.5 SOL");
    expect(typedLevelLabel({ level: 32_100_000_000n, typed: null })).toBe(
      "32.1 SOL"
    );
    expect(typedLevelLabel({ level: NO_LIMIT, typed: null })).toBe("No limit");
  });
});

describe("what the deposit box's button does (step 15)", () => {
  const SEAL = new Uint8Array(32).fill(7);
  const known = (level: bigint, sealed = true): OwnLevelState => ({
    kind: "known",
    level: { level, typed: null },
    sealed,
  });
  const amount = (lamports: bigint | null) =>
    lamports === null
      ? {
          lamports: null,
          refusal: { code: "no_amount" as const, message: "Enter an amount." },
        }
      : { lamports, refusal: null };
  const plan = (input: Partial<Parameters<typeof orderPlan>[0]>) =>
    orderPlan({
      amount: amount(1_000_000_000n),
      deposit: 0n,
      seal: null,
      own: { kind: "none" },
      form: null,
      solUsd: 100,
      words: exact,
      ...input,
    });

  test("a new order deposits with the level part's level: no limit to start with", () => {
    expect(plan({})).toEqual({
      action: {
        kind: "deposit",
        lamports: 1_000_000_000n,
        order: { level: NO_LIMIT, typed: null },
        level: "new",
      },
      refusal: null,
      note: null,
    });
    expect(
      plan({ form: { kind: "typed", text: "5000", unit: "usd" } }).action
    ).toEqual({
      kind: "deposit",
      lamports: 1_000_000_000n,
      order: { level: 50_000_000_000n, typed: { text: "5000", unit: "usd" } },
      level: "new",
    });
  });

  test("an order that holds SOL keeps its level and its seal while the level isn't edited", () => {
    expect(
      plan({ deposit: 2_000_000_000n, seal: SEAL, own: known(5_000_000_000n) })
        .action
    ).toEqual({
      kind: "deposit",
      lamports: 1_000_000_000n,
      order: { level: 5_000_000_000n, typed: null, keeps: SEAL },
      level: "kept",
    });
    // A ticket from before levels existed: no limit, and no seal to keep.
    expect(
      plan({
        deposit: 2_000_000_000n,
        seal: new Uint8Array(32),
        own: known(NO_LIMIT, false),
      }).action
    ).toEqual({
      kind: "deposit",
      lamports: 1_000_000_000n,
      order: { level: NO_LIMIT, typed: null },
      level: "kept",
    });
  });

  test("until its level is read, adding to an order waits; one Bench can't find is set again", () => {
    const order = { deposit: 2_000_000_000n, seal: SEAL };
    expect(plan({ ...order, own: { kind: "reading" } }).refusal?.code).toBe(
      "level_reading"
    );
    expect(plan({ ...order, own: { kind: "failed" } }).refusal?.code).toBe(
      "level_unreadable"
    );
    expect(plan({ ...order, own: { kind: "missing" } }).refusal).toEqual({
      code: "level_missing",
      message:
        "Bench can't find your trust level. Set it again with Change level to add to your order.",
    });
    for (const own of [
      { kind: "reading" },
      { kind: "failed" },
      { kind: "missing" },
    ] as const)
      expect(plan({ ...order, own }).action).toBeNull();
    // Edited, it needs no level read: it gets a new one.
    expect(
      plan({ ...order, own: { kind: "missing" }, form: { kind: "none" } })
        .action
    ).toMatchObject({ kind: "deposit", level: "changed" });
  });

  test("the level edited: a deposit gets the new level, converted now; with no amount, a level change of 0 SOL", () => {
    const order = {
      deposit: 2_000_000_000n,
      seal: SEAL,
      own: known(5_000_000_000n),
    };
    const form: LevelForm = { kind: "typed", text: "6000", unit: "usd" };
    expect(plan({ ...order, form }).action).toEqual({
      kind: "deposit",
      lamports: 1_000_000_000n,
      order: { level: 60_000_000_000n, typed: { text: "6000", unit: "usd" } },
      level: "changed",
    });
    expect(plan({ ...order, form, amount: amount(null) })).toEqual({
      action: {
        kind: "level",
        order: {
          level: 60_000_000_000n,
          typed: { text: "6000", unit: "usd" },
        },
      },
      refusal: null,
      note: null,
    });
    // The same level again changes nothing.
    expect(
      plan({
        ...order,
        form: { kind: "typed", text: "500", unit: "usd" },
        amount: amount(null),
      }).refusal
    ).toEqual({
      code: "same_level",
      message: "That is your trust level already.",
    });
    // A level that is none: said, and nothing is done.
    expect(
      plan({
        ...order,
        form: { kind: "typed", text: "", unit: "usd" },
        amount: amount(null),
      })
    ).toMatchObject({ action: null, refusal: { code: "no_level" } });
  });

  test("without an amount and without an edited level there is nothing to do; the amount's refusal comes first", () => {
    expect(plan({ amount: amount(null) })).toMatchObject({
      action: null,
      refusal: { code: "no_amount" },
    });
    expect(
      plan({
        amount: amount(null),
        deposit: 2_000_000_000n,
        seal: SEAL,
        own: known(5_000_000_000n),
      })
    ).toMatchObject({ action: null, refusal: { code: "no_amount" } });
    const tooMuch = {
      lamports: 9_000_000_000n,
      refusal: {
        code: "more_than_wallet" as const,
        message: "Not enough SOL.",
      },
    };
    expect(
      plan({
        amount: tooMuch,
        form: { kind: "typed", text: "0.01", unit: "usd" },
      }).refusal?.code
    ).toBe("more_than_wallet");
    expect(
      plan({ form: { kind: "typed", text: "0.01", unit: "usd" } }).refusal?.code
    ).toBe("level_below_minimum");
    // A closed sale refuses before anything else.
    const closed = {
      lamports: null,
      refusal: { code: "sale_closed" as const, message: "Closed." },
    };
    expect(
      plan({
        amount: closed,
        deposit: 2_000_000_000n,
        seal: SEAL,
        own: known(5_000_000_000n),
        form: { kind: "none" },
      }).refusal?.code
    ).toBe("sale_closed");
  });

  test("a level below the whole order is said: not all of it can buy", () => {
    const below = plan({
      deposit: 2_000_000_000n,
      seal: SEAL,
      own: known(2_500_000_000n),
    });
    expect(below.note).toBe(
      "Your trust level is below your order: at most 2500000000 lamports of it can buy, as your order stops once the sale reaches your level."
    );
    expect(
      plan({ deposit: 2_000_000_000n, seal: SEAL, own: known(3_000_000_000n) })
        .note
    ).toBeNull();
    expect(
      plan({
        deposit: 2_000_000_000n,
        seal: SEAL,
        own: known(5_000_000_000n),
        form: { kind: "typed", text: "100", unit: "usd" },
        amount: amount(null),
      }).note
    ).toContain("at most 1000000000 lamports");
  });

  test("what the box says the button does", () => {
    const moved = (lamports: bigint) => `${lamports} lamports`;
    const order = { level: 32_100_000_000n, typed: null };
    const deposit = (level: "new" | "kept" | "changed"): OrderAction => ({
      kind: "deposit",
      lamports: 5n,
      order,
      level,
    });
    // One sentence whether the order's level is new, kept or changed (the
    // user's words, 2026-11-30, UI round 10).
    for (const level of ["new", "kept", "changed"] as const)
      expect(orderSentence(deposit(level), moved)).toBe(
        "You deposit 5 lamports with a max trust level of 32.1 SOL."
      );
    expect(
      orderSentence(
        { ...deposit("kept"), order: { level: NO_LIMIT, typed: null } },
        moved
      )
    ).toBe("You deposit 5 lamports without a limit.");
    expect(
      orderSentence(
        { kind: "level", order: { level: NO_LIMIT, typed: null } },
        moved
      )
    ).toBe("Your order gets no limit. No SOL moves.");
  });

  test("a level typed in dollars is said as typed, with no SOL beside it", () => {
    // The box's own way of writing what moves: dollars, then the SOL.
    const moved = (lamports: bigint) =>
      lamports === 698_000_000n ? "$50.00 (0.698 SOL)" : `${lamports}`;
    const order = {
      level: 279_365_000_000n,
      typed: { text: "20000", unit: "usd" as const },
    };
    expect(
      orderSentence(
        { kind: "deposit", lamports: 698_000_000n, order, level: "changed" },
        moved
      )
    ).toBe("You deposit $50.00 (0.698 SOL) with a max trust level of $20,000.");
    expect(orderSentence({ kind: "level", order }, moved)).toBe(
      "Your order gets a max trust level of $20,000. No SOL moves."
    );
    expect(orderSentence({ kind: "level", order }, moved, true)).toBe(
      "Your order gets a max trust level of $20,000. No SOL goes into the sale."
    );
  });
});
