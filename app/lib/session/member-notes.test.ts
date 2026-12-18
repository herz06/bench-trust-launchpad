import { describe, expect, test } from "bun:test";
import { forgetMemberNotes, type NoteStorage } from "./member-notes";

/** A localStorage stand-in. */
function storageWith(entries: Record<string, string>): NoteStorage & {
  names(): string[];
} {
  const items = new Map(Object.entries(entries));
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (name) => void items.delete(name),
    names: () => [...items.keys()].sort(),
  };
}

describe("forgetMemberNotes (the verification round's N-28)", () => {
  test("what names a wallet or passkeys goes, and the skipped buy and deposit warnings; the slippage and others' items stay", () => {
    const wallet = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
    const storage = storageWith({
      [`bench-passkeys:${wallet}`]: "[]",
      "bench-sign-in-passkeys": "[]",
      "bench-buy-warning-hidden": "1",
      "bench-deposit-warning-hidden": "1",
      [`bench:portfolio-costs:v2:devnet:Prog:${wallet}`]: "{}",
      [`bench:portfolio-costs:v2:mainnet:Prog:${wallet}`]: "{}",
      "bench-slippage-bps": "250",
      // Which theme's chart the browser keeps (app/lib/market/chart-memory.ts):
      // GeckoTerminal's own memory of the chart stays too, so the note must.
      "bench-chart-memory": "light",
      theme: "dark",
    });
    forgetMemberNotes(storage);
    expect(storage.names()).toEqual([
      "bench-chart-memory",
      "bench-slippage-bps",
      "theme",
    ]);
  });

  test("no storage, or storage that throws, is no failure", () => {
    expect(() => forgetMemberNotes(null)).not.toThrow();
    const blocked: NoteStorage = {
      get length(): number {
        throw new Error("blocked");
      },
      key: () => null,
      removeItem: () => {},
    };
    expect(() => forgetMemberNotes(blocked)).not.toThrow();
  });
});
