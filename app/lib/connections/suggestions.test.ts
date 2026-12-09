import { describe, expect, test } from "bun:test";
import {
  createSuggestionsKeeper,
  exactKey,
  searchKey,
  stillFits,
  SUGGESTIONS_KEEP_MS,
  SUGGESTIONS_KEEP_QUERIES,
  SUGGESTIONS_SHOWN,
  withExactFirst,
} from "./suggestions";
import type { XSuggestion } from "./types";

const account = (handle: string, name: string): XSuggestion => ({
  handle,
  name,
  avatarUrl: null,
  followers: null,
});

describe("what a search is kept under", () => {
  test("lowercase, its spaces single, as the server asks for it", () => {
    expect(searchKey("Lena")).toBe("lena");
    expect(searchKey("Lena   K")).toBe("lena k");
  });
});

describe("an earlier answer while the next is on its way", () => {
  const lena = account("lena_k", "Lena Kovač");
  const nia = account("nia", "Nia from Berlin");

  test("an account stays whose handle starts with what is typed", () => {
    expect(stillFits(lena, "len")).toBe(true);
    expect(stillFits(lena, "lena_k")).toBe(true);
    expect(stillFits(nia, "len")).toBe(false);
  });

  test("an account stays whose name holds what is typed", () => {
    expect(stillFits(lena, "kova")).toBe(true);
    expect(stillFits(nia, searchKey("from Berlin"))).toBe(true);
    expect(stillFits(nia, "munich")).toBe(false);
  });
});

describe("the account that holds the typed handle", () => {
  const lena = account("lena", "Lena");
  const others = Array.from({ length: 8 }, (_, n) =>
    account(`lena${n}`, `Lena ${n}`)
  );

  test("comes first, and isn't shown twice when the search found it too", () => {
    expect(withExactFirst(lena, [others[0], lena])).toEqual([lena, others[0]]);
  });

  test("the list stays at 8, the search's last one giving way", () => {
    const shown = withExactFirst(lena, others);
    expect(shown).toHaveLength(SUGGESTIONS_SHOWN);
    expect(shown[0]).toEqual(lena);
    expect(shown.at(-1)).toEqual(others[6]);
  });

  test("without one the search's answer is the list", () => {
    expect(withExactFirst(null, others)).toEqual(others);
  });

  test("is kept under a key no search has", () => {
    expect(exactKey("lena")).toBe("@lena");
    expect(searchKey("@lena".replace(/^@/, ""))).not.toBe(exactKey("lena"));
  });
});

describe("the page's own answers", () => {
  test("an answer is shown again for 15 minutes, and asked again after", () => {
    let time = 1_000_000;
    const kept = createSuggestionsKeeper(() => time);
    const accounts = [account("lena_k", "Lena")];
    expect(kept.get("len")).toBeNull();
    kept.keep("len", accounts);
    time += SUGGESTIONS_KEEP_MS - 1;
    expect(kept.get("len")).toEqual(accounts);
    time += 1;
    expect(kept.get("len")).toBeNull();
  });

  test("a clock set back doesn't keep an answer alive", () => {
    let time = 1_000_000;
    const kept = createSuggestionsKeeper(() => time);
    kept.keep("len", [account("lena_k", "Lena")]);
    time -= 1;
    expect(kept.get("len")).toBeNull();
  });

  test("at most 100 answers: the oldest goes first, and a new answer for a text replaces its old one", () => {
    const kept = createSuggestionsKeeper(() => 0);
    for (let n = 0; n < SUGGESTIONS_KEEP_QUERIES; n++) kept.keep(`q${n}`, []);
    // Asked again, q0 is the newest now: q1 is the oldest.
    kept.keep("q0", [account("q0", "Q")]);
    kept.keep("new", []);
    expect(kept.get("q1")).toBeNull();
    expect(kept.get("q0")).toEqual([account("q0", "Q")]);
    expect(kept.get("q2")).toEqual([]);
    expect(kept.get("new")).toEqual([]);
  });
});
