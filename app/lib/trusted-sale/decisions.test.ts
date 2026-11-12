import "../server/test-env";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { KnownPerson, Relation } from "../identity/types";
import { MIN_DEPOSIT_LAMPORTS as SERVER_MINIMUM } from "../server/trusted-sale-access";
import {
  DEPOSIT_DISCLOSURE,
  depositPlan,
  depositRefusal,
  mayTakeBack,
  MIN_DEPOSIT_LAMPORTS,
  notOpenedOf,
  saleViewerOf,
  shareLabel,
} from "./decisions";

const person = (tokenNumber: number, relation: Relation): KnownPerson => ({
  tokenNumber,
  xHandle: "lena",
  benchHandle: "lena",
  name: "Lena",
  avatarUrl: null,
  relation,
});

/** Amounts as a test reads them: lamports with thin words. */
const money = (lamports: bigint) => `${lamports} lamports`;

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
    expect(
      saleViewerOf({
        myTokenNumber: 9,
        number: 12,
        owner: person(12, "invited_you"),
      })
    ).toEqual({ kind: "invited" });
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
    for (const relation of ["invited_you", "published", "pulled"] as const)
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

describe("why a deposit can't be made", () => {
  const wallet = {
    phase: "open" as const,
    typed: true,
    walletLamports: 2_000_000_000n,
    walletMinimum: 890_880n,
    money,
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

  test("a wallet too small to keep its minimum beside a deposit is told to deposit everything, or less", () => {
    // 1,500,000 lamports: 1,000,000 can go only if 500,000 may stay, which is under the minimum.
    const small = { ...wallet, walletLamports: 1_500_000n };
    const refused = depositRefusal({ ...small, lamports: 1_000_000n });
    expect(refused?.code).toBe("leaves_too_little");
    expect(refused?.message).toBe(
      "That would leave 500000 lamports in your wallet, less than the 890880 lamports the network asks a wallet to hold. Deposit everything, or less."
    );
    expect(depositRefusal({ ...small, lamports: 1_500_000n })).toBeNull();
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
      money,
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
