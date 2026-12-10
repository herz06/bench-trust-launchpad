import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  FEE_SPLIT,
  FEE_STEP_BPS,
  START_FEE_BPS,
  STEPS,
  feeLabel,
} from "../docs/fee-model";
import { CLOSE_LAPSE } from "../../generated/bench";
import {
  MAX_BASIS_POINT,
  MM_LAUNCH_POOL_PROTOCOL_FEE_BPS,
  MM_PROTOCOL_FEE_BPS,
} from "../dlmm/program";
import { TOTAL_SUPPLY } from "../launch-template";
import { SECURITY_CONTACT } from "../security-contact";
import {
  TERMS,
  TERMS_ARE_A_DRAFT,
  TERMS_INTRO,
  TERMS_UPDATED,
  TERMS_VERSION,
  type TermsBlock,
} from "./terms";

/** A section's sentences, its lists' points among them. */
const wordsOf = (blocks: readonly TermsBlock[]) =>
  blocks.flatMap((block) => (typeof block === "string" ? [block] : block.list));

/** Everything the terms say, as one text. */
const ALL = [TERMS_INTRO, ...TERMS.flatMap(({ blocks }) => wordsOf(blocks))];

/** The one section under `heading`, as one text. */
function sectionText(heading: string): string {
  const found = TERMS.filter((section) => section.heading === heading);
  expect(found).toHaveLength(1);
  return wordsOf(found[0].blocks).join(" ");
}

describe("Bench's terms, as a member accepts them", () => {
  test("are Bench's own terms, with the company named, and no draft", () => {
    expect(TERMS_ARE_A_DRAFT).toBe(false);
    expect(TERMS_VERSION).toBe("terms-2026-12-10");
    // Compared to the letter: its upper-case form is another version, which
    // the route's own test relies on (onboarding-handlers.test.ts).
    expect(TERMS_VERSION.toUpperCase()).not.toBe(TERMS_VERSION);
    expect(TERMS_UPDATED).toBe("10 December 2026");
    expect(TERMS_INTRO).toContain(
      "an agreement between you and Opportunity Markets Inc."
    );
    // Where the company is incorporated, by name (the user, 2026-12-01:
    // "that Delaware").
    expect(sectionText("Governing law and disputes")).toContain(
      "governed by the laws of the State of Delaware, where Opportunity Markets Inc. is incorporated"
    );
  });

  test("say that a member's trusted sale opens at their first connection", () => {
    // docs/creator-withdrawal-model.md, Token creation and trusted sale
    // opening, rule 3: Bench's terms MUST say this.
    const paragraphs = ALL.filter((text) =>
      text.includes("Your trusted sale opens at your first connection.")
    );
    expect(paragraphs).toHaveLength(1);
    // And that signing up is the consent to it.
    expect(paragraphs[0]).toContain("Signing up is your consent to that");
    // And that it launches nothing: the close stays the member's own.
    expect(sectionText("Your token and your trusted sale")).toContain(
      "only if you close your trusted sale yourself"
    );
  });

  test("say that neither Bench nor Opportunity Markets Inc. answers for lost funds", () => {
    // The user, 2026-12-01: "add that Bench or Opportunity Markets Inc.
    // doesnt take any responsibility in funds lost by users".
    const text = sectionText("We are not responsible for lost funds");
    expect(text).toContain(
      "neither Bench nor Opportunity Markets Inc. takes any responsibility for funds or other assets that you lose"
    );
    expect(text).toContain("neither is liable for such a loss");
    // What it covers is named: a pull, the price, the sale, the member's own
    // mistakes, a lost account, and failures of the Service or of others.
    for (const cause of [
      "a pull",
      "a fall in a token's price",
      "a trusted sale",
      "your own mistakes",
      "a lost, stolen or compromised",
      "errors, delays, outages or attacks",
    ])
      expect(text).toContain(cause);
    // It holds as far as the law lets it: a clause that claimed more could
    // fall as a whole.
    expect(text).toContain("To the fullest extent the law allows");
    expect(text).toContain(
      "Nothing in this section limits liability that can't be limited by law."
    );
  });

  test("say what members trust Bench with", () => {
    // docs/connections-and-approvals.md, section 6: "Members trust Bench not
    // to, and Bench's terms say so."
    const text = sectionText("What you trust us and others with");
    for (const held of [
      "every order's hidden trust level",
      "we approve each deposit",
      "we relay deposits",
      "the fill, the launch and the payouts",
      "can update the program",
      "We can bar an account",
    ])
      expect(text).toContain(held);
    expect(text).toContain(
      "Nothing on the blockchain keeps us from misusing that, so you trust us not to"
    );
  });

  test("say that a token's owner can take all the money, without warning", () => {
    const pull = sectionText(
      "The pull: a token's owner can take all the money"
    );
    expect(pull).toContain(
      "can take all the SOL in their token's pool at once, at any time after its launch and without warning"
    );
    expect(pull).toContain("can lose almost everything they paid");
    // The same stands among the risks, first.
    const found = TERMS.filter(({ heading }) => heading === "Risks");
    const risks = found[0].blocks.flatMap((block) =>
      typeof block === "string" ? [] : block.list
    );
    expect(risks[0]).toStartWith("The owner can take all the money.");
  });

  test("state the build's own figures", () => {
    // The supply, as the launch template mints it (6 decimals).
    expect(TOTAL_SUPPLY / 1_000_000n).toBe(21_000_000n);
    expect(sectionText("Your token and your trusted sale")).toContain(
      "A token's supply is 21,000,000, created once"
    );
    // The fee's start, its floor and its split, as the fee model has them.
    const start = feeLabel(START_FEE_BPS).replace(/0%$/, "%");
    const floor = feeLabel(START_FEE_BPS - STEPS * FEE_STEP_BPS);
    expect([start, floor]).toEqual(["1.5%", "0.36%"]);
    const fees = sectionText("Trading and fees");
    expect(fees).toContain(`It starts at ${start} of the trade`);
    expect(fees).toContain(`falls in steps to ${floor}`);
    const share = (key: (typeof FEE_SPLIT)[number]["key"]) =>
      `${FEE_SPLIT.find((part) => part.key === key)!.share * 100}%`;
    expect(fees).toContain(
      `${share("owner")} goes to the token's owner, ${share("bench")} to us and ${share("meteora")} to Meteora`
    );
    // The first tokens launched in DLMM Pro's launch pools, which keep
    // Meteora's part there, a fifth, and the rest in halves (the user,
    // 2026-12-10: "update the terms"); a pool through Bench's config has
    // the split above (app/lib/dlmm/program.ts).
    const meteorasPart = (bps: bigint) =>
      Number((bps * 100n) / MAX_BASIS_POINT);
    expect(`${meteorasPart(MM_PROTOCOL_FEE_BPS)}%`).toBe(share("meteora"));
    const before = meteorasPart(MM_LAUNCH_POOL_PROTOCOL_FEE_BPS);
    const half = (100 - before) / 2;
    expect([half, before]).toEqual([40, 20]);
    expect(fees).toContain(
      `The first tokens are the exception: launched before this split applied, they keep the one they launched with, ${half}% to the owner, ${half}% to us and ${before}% to Meteora.`
    );
    // A close that isn't launched reopens after the program's lapse.
    expect(CLOSE_LAPSE / 86_400n).toBe(7n);
    expect(sectionText("Depositing into a trusted sale")).toContain(
      "held up for 7 days after a close"
    );
  });

  test("are well formed: headings once each, whole sentences, nothing a page would have to clean up", () => {
    const headings = TERMS.map(({ heading }) => heading);
    expect(new Set(headings).size).toBe(headings.length);
    for (const section of TERMS) {
      expect(Object.keys(section).sort()).toEqual(["blocks", "heading"]);
      expect(section.heading.length).toBeLessThanOrEqual(60);
      expect(section.blocks.length).toBeGreaterThan(0);
      // A section opens with a paragraph, and a list follows one.
      expect(typeof section.blocks[0]).toBe("string");
      section.blocks.forEach((block, index) => {
        if (typeof block === "string") return;
        expect(Object.keys(block)).toEqual(["list"]);
        expect(block.list.length).toBeGreaterThan(1);
        expect(typeof section.blocks[index - 1]).toBe("string");
        expect(new Set(block.list).size).toBe(block.list.length);
      });
      for (const part of [section.heading, ...wordsOf(section.blocks)]) {
        expect(part.trim().length).toBeGreaterThan(0);
        expect(part).toBe(part.trim());
        expect(part).not.toMatch(/\s{2,}|[\n\t]/);
      }
      for (const text of wordsOf(section.blocks))
        expect(text).toMatch(/[.:;]$/);
    }
    expect(TERMS_INTRO).toBe(TERMS_INTRO.trim());
    expect(TERMS_INTRO).not.toMatch(/\s{2,}|[\n\t]/);
  });

  test("point to the privacy policy, to Bench's contact and to the security address by the words the page links", () => {
    // app/components/site/terms-view.tsx turns exactly these words into links.
    const all = ALL.join(" ");
    expect(all).toContain("Privacy Policy");
    expect(sectionText("Contact")).toContain("@benchdotmarkets on X");
    expect(sectionText("Acceptable use")).toContain(SECURITY_CONTACT);
  });

  test("have a new version whenever their text changes", () => {
    // A member accepts a version, and that record is never changed
    // (terms_acceptances). If this fails, the text was changed: give
    // TERMS_VERSION a new value in terms.ts, so that everyone is asked
    // again, and then put the new text's hash and version here.
    const text = createHash("sha256")
      .update(JSON.stringify([TERMS_INTRO, TERMS]))
      .digest("hex");
    expect({ version: TERMS_VERSION, text }).toEqual({
      version: "terms-2026-12-10",
      text: "157837b9da0f377b518e7e37f62225302cc8a0da18829043c7e2f608aa3d957b",
    });
  });
});
