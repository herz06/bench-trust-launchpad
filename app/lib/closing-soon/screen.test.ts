import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import type { MarketAmount } from "../market/types";
import type { MyTokenView } from "../my-token/screen";
import type { OwnSale } from "../pull/chain";
import {
  alreadyAnnouncedText,
  announcedText,
  CLOSING_SOON_BUTTON,
  CLOSING_SOON_CONFIRM_TEXT,
  CLOSING_SOON_CONFIRM_TITLE,
  CLOSING_SOON_DONE,
  CLOSING_SOON_LABEL,
  CLOSING_SOON_TITLE,
  closingSoonBoxOf,
  closingSoonBoxText,
  closingSoonShown,
} from "./screen";

const MINT = address("So11111111111111111111111111111111111111112");
const NOW = 1_794_500_000;

const sale = (over: Partial<OwnSale> = {}): OwnSale => ({
  number: 9,
  phase: SalePhase.Open,
  closedAt: 0n,
  reopenedAt: 0n,
  presaleTotal: 30_000_000n,
  depositors: 2,
  ...over,
});
const saleView = (
  phase: "open" | "closed" | "lapsed",
  over: Partial<OwnSale> = {}
): MyTokenView => ({ kind: "sale", mint: MINT, sale: sale(over), phase });
const when = (seconds: number) => `at ${seconds}`;

describe("My Token's box", () => {
  const box = (
    view: MyTokenView,
    over: {
      launchesOpen?: boolean | null;
      until?: number | null;
      allClosesPaused?: boolean | null;
    } = {}
  ) =>
    closingSoonBoxOf({
      view,
      launchesOpen: "launchesOpen" in over ? over.launchesOpen! : true,
      until: "until" in over ? over.until : null,
      allClosesPaused:
        "allClosesPaused" in over ? over.allClosesPaused! : false,
      nowSeconds: NOW,
    });

  test("offered while the sale is open, or open again after a lapse", () => {
    expect(box(saleView("open"))).toEqual({ kind: "offer" });
    expect(box(saleView("lapsed"))).toEqual({ kind: "offer" });
  });

  test("offered on an empty sale too: an owner who wants deposits", () => {
    expect(box(saleView("open", { presaleTotal: 0n, depositors: 0 }))).toEqual({
      kind: "offer",
    });
  });

  test("none once the sale is closed, while the launch lands, on a live or retired token, and before there is one", () => {
    expect(box(saleView("closed"))).toBeNull();
    expect(box({ kind: "launching", mint: MINT })).toBeNull();
    expect(box({ kind: "retired", mint: MINT, pulls: 0 })).toBeNull();
    expect(box({ kind: "none" })).toBeNull();
    expect(
      box({
        kind: "live",
        mint: MINT,
        pool: MINT,
        pulls: 0,
        dlmm: {} as Extract<MyTokenView, { kind: "live" }>["dlmm"],
      })
    ).toBeNull();
  });

  test("a signal that shows greys the button until it ends, to the second", () => {
    expect(box(saleView("open"), { until: NOW + 1 })).toEqual({
      kind: "active",
      until: NOW + 1,
    });
    expect(box(saleView("open"), { until: NOW })).toEqual({ kind: "offer" });
    expect(box(saleView("open"), { until: NOW - 3600 })).toEqual({
      kind: "offer",
    });
  });

  test("before Bench opens launches: nothing offered, whatever the signal", () => {
    expect(box(saleView("open"), { launchesOpen: false })).toEqual({
      kind: "launches_closed",
    });
    expect(
      box(saleView("open"), { launchesOpen: false, until: NOW + 60 })
    ).toEqual({ kind: "launches_closed" });
  });

  test("while Bench has paused closing for everyone: nothing offered, and a signal that shows runs on", () => {
    const paused = { allClosesPaused: true };
    expect(box(saleView("open"), paused)).toEqual({ kind: "closes_paused" });
    expect(box(saleView("lapsed"), paused)).toEqual({ kind: "closes_paused" });
    // Announced before the pause: it shows until it ends, then nothing is offered.
    expect(box(saleView("open"), { ...paused, until: NOW + 60 })).toEqual({
      kind: "active",
      until: NOW + 60,
    });
    expect(box(saleView("open"), { ...paused, until: NOW })).toEqual({
      kind: "closes_paused",
    });
    // Before launches open, that is the reason; and no box where there is none.
    expect(box(saleView("open"), { ...paused, launchesOpen: false })).toEqual({
      kind: "launches_closed",
    });
    expect(box(saleView("closed"), paused)).toBeNull();
    // Not read yet (it comes with the signal): the button waits, as without it.
    expect(
      box(saleView("open"), { until: undefined, allClosesPaused: null })
    ).toEqual({ kind: "loading" });
  });

  test("while the signal or the launch switch isn't read: the button waits", () => {
    expect(box(saleView("open"), { until: undefined })).toEqual({
      kind: "loading",
    });
    expect(box(saleView("open"), { launchesOpen: null })).toEqual({
      kind: "loading",
    });
  });

  test("its words: the heading, the button and what each state says", () => {
    expect(CLOSING_SOON_TITLE).toBe("Closing soon");
    expect(CLOSING_SOON_BUTTON).toBe("Announce Close");
    expect(CLOSING_SOON_DONE).toBe("Announced");
    const offer =
      "Let your connections know you want to close your Trusted Sale soon. They see a green circle around your profile for the next three days.";
    expect(closingSoonBoxText({ kind: "offer" }, when)).toBe(offer);
    expect(closingSoonBoxText({ kind: "loading" }, when)).toBe(offer);
    expect(closingSoonBoxText({ kind: "active", until: 42 }, when)).toBe(
      "Your connections see a green circle around your profile until at 42."
    );
    expect(closingSoonBoxText({ kind: "launches_closed" }, when)).toBe(
      "Bench hasn't opened launches yet."
    );
    expect(closingSoonBoxText({ kind: "closes_paused" }, when)).toBe(
      "Closing is paused right now, so a close can't be announced."
    );
  });

  test("the confirmation, in the user's words (2026-12-02)", () => {
    expect(CLOSING_SOON_CONFIRM_TITLE).toBe(
      "Announce that you're closing soon?"
    );
    expect(CLOSING_SOON_CONFIRM_TEXT).toBe(
      "Share that you intend to close the sale soon. Your connections will see a green circle around your profile."
    );
  });

  test("after a press: how many emails go out, in words", () => {
    expect(announcedText(14)).toBe(
      "Your connections are being told: 14 emails are on their way."
    );
    expect(announcedText(1)).toBe(
      "Your connections are being told: 1 email is on its way."
    );
    expect(announcedText(1_250)).toBe(
      "Your connections are being told: 1,250 emails are on their way."
    );
    expect(announcedText(0)).toBe(
      "Your connections see your green circle. None of them has an email address to tell."
    );
    expect(alreadyAnnouncedText(42, when)).toBe(
      "Your connections were told already: you can announce it again from at 42."
    );
  });
});

describe("a connection's green circle", () => {
  const TRUSTED: MarketAmount = {
    lamports: "1",
    sol: "0.000000001",
    usd: null,
  };

  test("while their signal shows and their token's sale runs", () => {
    expect(closingSoonShown(NOW + 1, { kind: "sale" }, NOW)).toBe(true);
    expect(CLOSING_SOON_LABEL).toBe("Closing their Trusted Sale soon");
  });

  test("not once the signal has ended, nor without one", () => {
    expect(closingSoonShown(NOW, { kind: "sale" }, NOW)).toBe(false);
    expect(closingSoonShown(null, { kind: "sale" }, NOW)).toBe(false);
  });

  test("the close ends it: never on a live token, and not while the page doesn't know where it stands", () => {
    expect(
      closingSoonShown(
        NOW + 60,
        { kind: "live", pulled: false, trustedWith: TRUSTED },
        NOW
      )
    ).toBe(false);
    expect(closingSoonShown(NOW + 60, { kind: "unknown" }, NOW)).toBe(false);
  });
});
