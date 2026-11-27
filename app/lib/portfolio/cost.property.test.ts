/**
 * Property tests of what the tokens a member holds cost them (cost.ts),
 * over random histories of buys, sales, payouts, tokens sent in and out,
 * accounts handed over and transactions that can't be told, landed on the
 * made-up chain with the real bytes (test-ledger.ts), against a reference
 * worked out from the actions alone. What must hold (docs/docs-index.md,
 * step 9, part 8, "Invested"):
 * - the replay of the wallet's whole history is the reference's figure,
 *   and "can't be told" exactly where the reference can't tell;
 * - 0 <= cost <= what was paid; a sale keeps floor(cost * left / held);
 *   selling everything leaves 0; the accounts add up to what is held;
 * - a transaction missing from what was read, that moved any of the
 *   wallet's tokens, is never taken for a figure: "can't be told", or the
 *   figure it would have been anyway.
 * No network:
 *   bun test --conditions=react-server app/lib/portfolio/cost.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import fc from "fast-check";
import { propertyOptions, propertyTimeout } from "../property-testing";
import {
  applyEffect,
  costOf,
  effectOf,
  NOTHING_HELD,
  replayCost,
  UNTOLD,
  type CostState,
  type CostStep,
} from "./cost";
import { addressOf, WALLET } from "./test-history";
import { ledgerOf, plansArb } from "./test-ledger";

/** Generated ledgers and transactions take a while on a busy machine: each test gets this long. */
const SLOW = propertyTimeout(30_000);

describe("the replay of a wallet's history (replayCost)", () => {
  test(
    "is the reference's figure, and nothing exactly where the reference can't tell",
    () => {
      fc.assert(
        fc.property(plansArb(20), (plans) => {
          const ledger = ledgerOf(plans);
          const history = ledger.chain.history(...ledger.ever);
          const result = replayCost(
            history,
            ledger.subject(),
            ledger.now().amount
          );
          expect(result).toEqual(ledger.expected());
          if (result.invested !== null) {
            expect(result.invested >= 0n).toBe(true);
            expect(result.invested <= ledger.reference.paid).toBe(true);
          }
        }),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "after every transaction it stands where the reference stands, its accounts adding up to what is held",
    () => {
      fc.assert(
        fc.property(plansArb(16), (plans) => {
          const ledger = ledgerOf(plans);
          const subject = ledger.subject();
          const after = new Map(
            ledger.landed.map(({ signature, reference }) => [
              signature,
              reference,
            ])
          );
          let state: CostState = NOTHING_HELD;
          for (const transaction of ledger.chain.history(...ledger.ever)) {
            const effect = effectOf(transaction, subject);
            const next = effect && applyEffect(state, effect);
            const reference = after.get(transaction.signature);
            if (!next) {
              // Only where the reference can't tell either.
              expect(reference?.untold).toBe(true);
              return;
            }
            state = next;
            let held = 0n;
            for (const amount of state.held.values()) held += amount;
            expect(held).toBe(state.quantity);
            if (state.quantity === 0n)
              expect([state.cost, state.received]).toEqual([0n, false]);
            if (reference && !reference.untold)
              expect([state.quantity, state.cost, state.received]).toEqual([
                reference.quantity,
                reference.cost,
                reference.received,
              ]);
          }
        }),
        propertyOptions(150)
      );
    },
    SLOW
  );

  test(
    "a transaction missing from what was read, that moved any of the wallet's tokens, is never taken for another figure",
    () => {
      fc.assert(
        fc.property(plansArb(16), fc.nat(), (plans, pick) => {
          const ledger = ledgerOf(plans);
          if (ledger.reference.untold) return;
          const history = ledger.chain.history(...ledger.ever);
          if (history.length === 0) return;
          const missing = history[pick % history.length];
          // What it did to the wallet's accounts, as the node recorded it.
          const amounts = (side: typeof missing.preTokenBalances) => {
            const out = new Map<Address, bigint>();
            for (const { accountIndex, owner, amount } of side ?? [])
              if (owner === WALLET)
                out.set(missing.accountKeys[accountIndex], amount);
            return out;
          };
          const before = amounts(missing.preTokenBalances);
          const after = amounts(missing.postTokenBalances);
          const moved = [...new Set([...before.keys(), ...after.keys()])].some(
            (account) =>
              (before.get(account) ?? 0n) !== (after.get(account) ?? 0n)
          );
          if (missing.failed || !moved) return;
          const result = replayCost(
            history.filter((one) => one !== missing),
            ledger.subject(),
            ledger.now().amount
          );
          expect([UNTOLD, ledger.expected()]).toContainEqual(result);
        }),
        propertyOptions(200)
      );
    },
    SLOW
  );
});

describe("one step of the replay (applyEffect)", () => {
  const A = addressOf(4, 1);
  const B = addressOf(4, 2);
  const amountArb = fc.oneof(
    fc.bigInt({ min: 0n, max: 1_000n }),
    fc.bigInt({ min: 0n, max: 1n << 64n })
  );

  /** A replay's state: what each of two accounts holds, and what it cost. */
  const stateArb = fc
    .record({
      a: amountArb,
      b: amountArb,
      cost: amountArb,
      received: fc.boolean(),
    })
    .map(({ a, b, cost, received }): CostState => {
      const quantity = a + b;
      return {
        quantity,
        cost: quantity === 0n ? 0n : cost,
        received: quantity === 0n ? false : received,
        held: new Map([
          ...(a > 0n ? [[A, a] as const] : []),
          ...(b > 0n ? [[B, b] as const] : []),
        ]),
      };
    });

  test(
    "a sale or tokens out keep floor(cost * left / held); all of it leaves nothing; buys and payouts add what they cost; tokens in cost nothing",
    () => {
      fc.assert(
        fc.property(
          stateArb,
          // The steps that move what is held (a payout that waits and its
          // claim are cost.test.ts's).
          fc.constantFrom<Exclude<CostStep["kind"], "waits" | "claim">>(
            "buy",
            "payout",
            "sale",
            "in",
            "out"
          ),
          amountArb,
          amountArb,
          (state, kind, tokens, lamports) => {
            const a = state.held.get(A) ?? 0n;
            const leaving = kind === "sale" || kind === "out";
            // The tokens move in or out of account A, which held what the state says.
            if (leaving && tokens > a) return;
            // effectOf makes "in" only of tokens that came in: never of none.
            if (kind === "in" && tokens === 0n) return;
            const step: CostStep =
              kind === "buy" || kind === "payout"
                ? { kind, tokens, lamports }
                : { kind, tokens };
            const next = applyEffect(state, {
              steps: [step],
              accounts: [
                {
                  address: A,
                  before: a,
                  after: leaving ? a - tokens : a + tokens,
                },
              ],
            });
            expect(next).not.toBeNull();
            const { quantity, cost } = state;
            if (leaving) {
              const left = quantity - tokens;
              expect(next!.quantity).toBe(left);
              expect(next!.cost).toBe(
                left === 0n ? 0n : (cost * left) / quantity
              );
              expect(next!.cost <= cost).toBe(true);
              if (left === 0n) expect(next!.received).toBe(false);
              else expect(next!.received).toBe(state.received);
            } else {
              expect(next!.quantity).toBe(quantity + tokens);
              const added = kind === "in" ? 0n : lamports;
              const nothing = quantity + tokens === 0n;
              expect(next!.cost).toBe(nothing ? 0n : cost + added);
              expect(next!.received).toBe(
                nothing
                  ? false
                  : state.received || (kind === "in" && tokens > 0n)
              );
            }
          }
        ),
        propertyOptions(400)
      );
    },
    SLOW
  );

  test(
    "an account that didn't hold what the replay says, or more leaving than is held: can't be told",
    () => {
      fc.assert(
        fc.property(
          stateArb,
          amountArb,
          fc.bigInt({ min: 1n, max: 1n << 20n }),
          (state, tokens, off) => {
            const a = state.held.get(A) ?? 0n;
            // A transaction is missing: the account held another amount before this one.
            expect(
              applyEffect(state, {
                steps: [{ kind: "in", tokens }],
                accounts: [
                  { address: A, before: a + off, after: a + off + tokens },
                ],
              })
            ).toBeNull();
            // More leaves than is held.
            expect(
              applyEffect(state, {
                steps: [{ kind: "out", tokens: state.quantity + off }],
                accounts: [{ address: A, before: a, after: 0n }],
              })
            ).toBeNull();
            // Steps that don't move what the balances moved.
            expect(
              applyEffect(state, {
                steps: [{ kind: "in", tokens: tokens + off }],
                accounts: [{ address: A, before: a, after: a + tokens }],
              })
            ).toBeNull();
            // Two accounts that held other amounts before, though together
            // they held what the replay says (a move between them is missing).
            const b = state.held.get(B) ?? 0n;
            if (a >= off)
              expect(
                applyEffect(state, {
                  steps: [],
                  accounts: [
                    { address: A, before: a - off, after: a - off },
                    { address: B, before: b + off, after: b + off },
                  ],
                })
              ).toBeNull();
            // More leaving than is held, though the balances moved as much.
            expect(
              applyEffect(state, {
                steps: [{ kind: "out", tokens: state.quantity + off }],
                accounts: [
                  { address: A, before: a, after: a - state.quantity - off },
                ],
              })
            ).toBeNull();
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );
});

describe("what a replay is said to be at its end (costOf)", () => {
  const A = addressOf(4, 1);
  const B = addressOf(4, 2);
  test(
    "every token held must lie in one of the accounts read now, and add up to what they hold: otherwise nothing",
    () => {
      fc.assert(
        fc.property(
          fc.bigInt({ min: 1n, max: 1n << 64n }),
          fc.bigInt({ min: 1n, max: 1n << 64n }),
          fc.bigInt({ min: 0n, max: 1n << 64n }),
          fc.boolean(),
          (a, b, cost, received) => {
            const state: CostState = {
              quantity: a + b,
              cost,
              received,
              held: new Map([
                [A, a],
                [B, b],
              ]),
            };
            expect(costOf(state, { accounts: [A, B], amount: a + b })).toEqual({
              invested: cost,
              received,
            });
            // B wasn't read now, though the amount read is the same.
            expect(costOf(state, { accounts: [A], amount: a + b })).toEqual(
              UNTOLD
            );
            // The accounts read hold another amount.
            expect(
              costOf(state, { accounts: [A, B], amount: a + b - 1n })
            ).toEqual(UNTOLD);
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );
});

describe("one transaction (effectOf)", () => {
  test(
    "in its order: what came in otherwise first, then the swaps and payouts as they ran, then what left otherwise",
    () => {
      fc.assert(
        fc.property(plansArb(16), (plans) => {
          const ledger = ledgerOf(plans);
          const subject = ledger.subject();
          for (const transaction of ledger.chain.history(...ledger.ever)) {
            const effect = effectOf(transaction, subject);
            if (!effect) continue;
            const kinds = effect.steps.map((step) => step.kind);
            const ins = kinds.filter((kind) => kind === "in").length;
            const outs = kinds.filter((kind) => kind === "out").length;
            // The rest is one amount: in, or out, or none.
            expect(ins + outs <= 1).toBe(true);
            if (ins === 1) expect(kinds[0]).toBe("in");
            if (outs === 1) expect(kinds.at(-1)).toBe("out");
          }
        }),
        propertyOptions(150)
      );
    },
    SLOW
  );

  test(
    "token balances that list one account twice can't be told",
    () => {
      fc.assert(
        fc.property(
          plansArb(10),
          fc.nat(),
          fc.boolean(),
          (plans, pick, pre) => {
            const ledger = ledgerOf(plans);
            const recorded = ledger.chain
              .history(...ledger.ever)
              .filter(
                (one) =>
                  !one.failed &&
                  (one.preTokenBalances?.length ?? 0) > 0 &&
                  (one.postTokenBalances?.length ?? 0) > 0
              );
            if (recorded.length === 0) return;
            const transaction = recorded[pick % recorded.length];
            const side = pre
              ? transaction.preTokenBalances!
              : transaction.postTokenBalances!;
            const twice = [...side, side[pick % side.length]];
            const changed = pre
              ? { ...transaction, preTokenBalances: twice }
              : { ...transaction, postTokenBalances: twice };
            expect(effectOf(changed, ledger.subject())).toBeNull();
          }
        ),
        propertyOptions(150)
      );
    },
    SLOW
  );
});
