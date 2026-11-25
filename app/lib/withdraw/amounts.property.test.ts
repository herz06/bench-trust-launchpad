/**
 * Property tests of the withdraw dialog's checks (amounts.ts) against what
 * the docs promise (docs/docs-index.md, step 9, part 8, Withdraw): a
 * withdrawal that isn't refused takes more than nothing and at most
 * everything but the fee, leaves the wallet with nothing or at least its
 * rent minimum, gives an address nothing lives at at least that minimum,
 * and goes only to a wallet or to an address nothing lives at that a key
 * can sign for. And the other way round: one that meets all of that isn't
 * refused, and every refusal is true.
 *
 * Which addresses are on the curve is known here without the code under
 * test: public keys of key pairs are, program-derived addresses aren't.
 * No network:
 *   bun test --conditions=react-server app/lib/withdraw/amounts.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import fc from "fast-check";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
} from "../launch-addresses";
import { formatSolExact } from "../money";
import { propertyOptions } from "../property-testing";
import {
  maxWithdrawal,
  parseSolAmount,
  WITHDRAWAL_FEE_LAMPORTS,
  withdrawalRefusal,
  type WithdrawalAttempt,
} from "./amounts";

const SOL = 1_000_000_000n;
const FEE = WITHDRAWAL_FEE_LAMPORTS;
const SYSTEM = address("11111111111111111111111111111111");
const LOADERS = [
  "NativeLoader1111111111111111111111111111111",
  "BPFLoader1111111111111111111111111111111111",
  "BPFLoader2111111111111111111111111111111111",
  "BPFLoaderUpgradeab1e11111111111111111111111",
  "LoaderV411111111111111111111111111111111111",
].map((text) => address(text));
const TOKEN_PROGRAMS: Address[] = [
  TOKEN_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
];
/** Other programs' accounts: the stake program's, a pool program's, the sysvars'. */
const OTHER_OWNERS = [
  "Stake11111111111111111111111111111111111111",
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG",
  "Sysvar1111111111111111111111111111111111111",
].map((text) => address(text));

/** Addresses a key can sign for: the public keys of fixed private keys. */
const ON_CURVE: Address[] = await Promise.all(
  Array.from({ length: 16 }, async (_, at) => {
    const pair = await createKeyPairFromPrivateKeyBytes(
      new Uint8Array(32).fill(at + 1)
    );
    return getAddressFromPublicKey(pair.publicKey);
  })
);
/** Addresses no key can sign for: programs' derived addresses. */
const OFF_CURVE: Address[] = await Promise.all(
  Array.from({ length: 16 }, async (_, at) => {
    const [pda] = await getProgramDerivedAddress({
      programAddress: TOKEN_PROGRAM_ADDRESS,
      seeds: [`withdraw-${at}`],
    });
    return pda;
  })
);
const WALLET = ON_CURVE[0];

/** What a wallet must hold: a wallet's rent minimum on the clusters today, or others. */
const minimumArb = fc.oneof(
  fc.constant(890_880n),
  fc.constant(650_240n),
  fc.bigInt({ min: 0n, max: 3_000_000n })
);

/** The account the chain has at the destination: unread, nothing, or one of an owner. */
const accountArb: fc.Arbitrary<WithdrawalAttempt["destinationAccount"]> =
  fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.record({
      owner: fc.oneof(
        { weight: 4, arbitrary: fc.constant(SYSTEM) },
        { weight: 1, arbitrary: fc.constantFrom(...TOKEN_PROGRAMS) },
        { weight: 1, arbitrary: fc.constantFrom(...LOADERS) },
        { weight: 1, arbitrary: fc.constantFrom(...OTHER_OWNERS, ...ON_CURVE) }
      ),
      lamports: fc.oneof(
        fc.constant(0n),
        fc.bigInt({ min: 0n, max: 10n * SOL })
      ),
    })
  );

/** What is typed as the address: another's, the wallet's own, a derived one, nothing, or no address. */
const destinationArb = fc
  .oneof(
    { weight: 6, arbitrary: fc.constantFrom(...ON_CURVE.slice(1)) },
    { weight: 2, arbitrary: fc.constantFrom(...OFF_CURVE) },
    { weight: 1, arbitrary: fc.constant(WALLET) },
    {
      weight: 1,
      // None of these is an address: too short or too long, or with a
      // character base58 doesn't have ("0", "O", "I", "l"). (An address
      // without its last character can still be another valid address.)
      arbitrary: fc.constantFrom(
        "",
        "   ",
        "abc",
        "0x1234",
        "O0Il" + "1".repeat(40),
        `${ON_CURVE[1]}x`,
        `${ON_CURVE[1].slice(0, -1)}0`,
        `${ON_CURVE[2]} ${ON_CURVE[3]}`
      ),
    }
  )
  .chain((destination) =>
    fc.constantFrom(destination, ` ${destination} `, `${destination}\n`)
  );

/** An amount by what a wallet holds: around every edge the rules have. */
const amountArb = (have: bigint, minimum: bigint) => {
  const most = maxWithdrawal(have);
  const around = (edge: bigint) =>
    fc.bigInt({ min: -3n, max: 3n }).map((off) => edge + off);
  return fc.oneof(
    around(most),
    around(most - minimum),
    around(minimum),
    around(0n),
    fc.bigInt({ min: 0n, max: have + SOL })
  );
};

const attemptArb: fc.Arbitrary<WithdrawalAttempt> = fc
  .record({
    minimum: minimumArb,
    have: fc.oneof(
      { weight: 1, arbitrary: fc.constant(0n) },
      { weight: 2, arbitrary: fc.bigInt({ min: 0n, max: 5_000_000n }) },
      { weight: 6, arbitrary: fc.bigInt({ min: 0n, max: 100n * SOL }) }
    ),
    destination: destinationArb,
    account: accountArb,
  })
  .chain(({ minimum, have, destination, account }) =>
    fc
      .tuple(
        amountArb(have, minimum),
        fc.constantFrom("bigint", "text", "text") as fc.Arbitrary<
          "bigint" | "text"
        >,
        fc.constantFrom("", " ", "1,5", "-1", "1e3", "0.0000000001", ".")
      )
      .map(([lamports, as, junk]) => ({
        wallet: WALLET,
        walletLamports: have,
        destination,
        destinationAccount: account,
        amount:
          as === "bigint"
            ? lamports
            : lamports < 0n
              ? junk
              : formatSolExact(lamports).slice(0, -" SOL".length),
        walletMinimum: minimum,
        money: (amount: bigint) => `[${amount}]`,
      }))
  );

/** The digits as lamports: digits, at most one point, at most nine decimals; null otherwise. */
function lamportsOf(amount: string | bigint): bigint | null {
  if (typeof amount === "bigint") return amount;
  const match = /^([0-9]*)(?:\.([0-9]{0,9}))?$/.exec(amount.trim());
  if (!match || (match[1] === "" && (match[2] ?? "") === "")) return null;
  return (
    BigInt(match[1] || "0") * SOL + BigInt((match[2] ?? "").padEnd(9, "0"))
  );
}

/** Every rule a withdrawal must meet (docs/docs-index.md, step 9, part 8), checked without amounts.ts. */
function meetsEveryRule(a: WithdrawalAttempt): boolean {
  const have = a.walletLamports;
  const minimum = a.walletMinimum;
  // The fee comes first, and only from a wallet that keeps its minimum.
  if (have === 0n || have < minimum + FEE) return false;
  // To a wallet's address, not the member's own.
  const typed = a.destination.trim();
  const known = [...ON_CURVE, ...OFF_CURVE].find((one) => one === typed);
  if (!known || known === a.wallet) return false;
  // Only to a wallet, or to an address nothing lives at that a key can sign for.
  const account = a.destinationAccount;
  if (account && account.owner !== SYSTEM) return false;
  if (account === null && OFF_CURVE.includes(known)) return false;
  // More than nothing, at most everything but the fee, leaving nothing or the minimum.
  const lamports = lamportsOf(a.amount);
  if (lamports === null || lamports <= 0n) return false;
  if (lamports > have - FEE) return false;
  const left = have - FEE - lamports;
  if (left > 0n && left < minimum) return false;
  // An address nothing lives at gets the minimum at least.
  const isNew = account === null || account?.lamports === 0n;
  if (isNew && lamports < minimum) return false;
  return true;
}

describe("a withdrawal (withdrawalRefusal)", () => {
  test("is let through exactly when it meets every rule", () => {
    fc.assert(
      fc.property(attemptArb, (attempt) => {
        expect(withdrawalRefusal(attempt) === null).toBe(
          meetsEveryRule(attempt)
        );
      }),
      propertyOptions(1_000)
    );
  });

  test("let through, it moves more than nothing, at most everything but the fee, and leaves the wallet at nothing or its minimum", () => {
    fc.assert(
      fc.property(attemptArb, (attempt) => {
        if (withdrawalRefusal(attempt) !== null) return;
        const lamports = lamportsOf(attempt.amount)!;
        const left = attempt.walletLamports - FEE - lamports;
        expect(lamports > 0n).toBe(true);
        expect(left >= 0n).toBe(true);
        expect(left === 0n || left >= attempt.walletMinimum).toBe(true);
        expect(attempt.walletLamports - FEE >= attempt.walletMinimum).toBe(
          true
        );
      }),
      propertyOptions(500)
    );
  });

  test("every refusal is true, and is the wallet's, the address's, what lives there or the amount's, in that order", () => {
    const stage = {
      empty_wallet: 0,
      too_little_to_send: 0,
      no_address: 1,
      not_an_address: 1,
      own_wallet: 1,
      token_account: 2,
      program: 2,
      not_a_wallet: 2,
      no_key: 2,
      not_an_amount: 3,
      no_amount: 3,
      more_than_the_most: 3,
      leaves_too_little: 3,
      new_wallet_too_small: 3,
    } as const;
    fc.assert(
      fc.property(attemptArb, (a) => {
        const refusal = withdrawalRefusal(a);
        if (!refusal) return;
        const have = a.walletLamports;
        const typed = a.destination.trim();
        const account = a.destinationAccount;
        const lamports = lamportsOf(a.amount);
        const named = [...refusal.message.matchAll(/\[(-?[0-9]+)\]/g)].map(
          (match) => BigInt(match[1])
        );
        switch (refusal.code) {
          case "empty_wallet":
            expect(have).toBe(0n);
            break;
          case "too_little_to_send":
            expect(have < a.walletMinimum + FEE).toBe(true);
            expect(named).toEqual([a.walletMinimum + FEE]);
            break;
          case "no_address":
            expect(typed).toBe("");
            break;
          case "not_an_address":
            expect([...ON_CURVE, ...OFF_CURVE]).not.toContain(typed);
            break;
          case "own_wallet":
            expect(typed).toBe(a.wallet);
            break;
          case "token_account":
            expect(TOKEN_PROGRAMS).toContain(account!.owner);
            break;
          case "program":
            expect(LOADERS).toContain(account!.owner);
            break;
          case "not_a_wallet":
            expect(account!.owner).not.toBe(SYSTEM);
            break;
          case "no_key":
            expect(account).toBeNull();
            expect(OFF_CURVE).toContain(typed as Address);
            break;
          case "not_an_amount":
            expect(lamports).toBeNull();
            break;
          case "no_amount":
            expect(lamports === null || lamports <= 0n).toBe(true);
            break;
          case "more_than_the_most":
            expect(lamports! > have - FEE).toBe(true);
            expect(named).toEqual([maxWithdrawal(have)]);
            break;
          case "leaves_too_little": {
            const left = have - FEE - lamports!;
            expect(left > 0n && left < a.walletMinimum).toBe(true);
            // "at most X, which leaves Y": X leaves exactly the minimum.
            if (named.length === 2)
              expect(named).toEqual([
                have - FEE - a.walletMinimum,
                a.walletMinimum,
              ]);
            break;
          }
          case "new_wallet_too_small":
            expect(lamports! < a.walletMinimum).toBe(true);
            expect(account === null || account?.lamports === 0n).toBe(true);
            expect(named).toEqual([a.walletMinimum]);
            break;
        }
        // Nothing of a later stage is said while an earlier one fails.
        const wallet = have > 0n && have >= a.walletMinimum + FEE;
        const where =
          typed !== "" &&
          [...ON_CURVE, ...OFF_CURVE].includes(typed as Address) &&
          typed !== a.wallet;
        const lives =
          !(account && account.owner !== SYSTEM) &&
          !(account === null && OFF_CURVE.includes(typed as Address));
        const reached = !wallet ? 0 : !where ? 1 : !lives ? 2 : 3;
        expect(stage[refusal.code]).toBe(reached);
      }),
      propertyOptions(1_000)
    );
  });

  test("what lives at the address is refused by name: a token's account, a program, another program's account", () => {
    fc.assert(
      fc.property(attemptArb, (attempt) => {
        const account = attempt.destinationAccount;
        const typed = attempt.destination.trim() as Address;
        // The wallet can send, and the address is someone else's.
        if (attempt.walletLamports < attempt.walletMinimum + FEE) return;
        if (!ON_CURVE.slice(1).includes(typed) && !OFF_CURVE.includes(typed))
          return;
        if (!account || account.owner === SYSTEM) return;
        const code = withdrawalRefusal(attempt)?.code;
        if (TOKEN_PROGRAMS.includes(account.owner))
          expect(code).toBe("token_account");
        else if (LOADERS.includes(account.owner)) expect(code).toBe("program");
        else expect(code).toBe("not_a_wallet");
      }),
      propertyOptions(400)
    );
  });

  test("an amount typed in SOL counts as its lamports, to the lamport", () => {
    fc.assert(
      fc.property(attemptArb, (attempt) => {
        if (typeof attempt.amount !== "string") return;
        const lamports = parseSolAmount(attempt.amount);
        if (lamports === null) return;
        expect(withdrawalRefusal(attempt)).toEqual(
          withdrawalRefusal({ ...attempt, amount: lamports })
        );
      }),
      propertyOptions(300)
    );
  });
});

describe("what can be typed (parseSolAmount, maxWithdrawal)", () => {
  test("digits with at most nine decimals are their lamports exactly; anything else is no amount", () => {
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.constantFrom(..."0123456789.,-+e ", "\u0663", "\uff13"),
          maxLength: 14,
        }),
        (text) => {
          const parsed = parseSolAmount(text);
          expect(parsed).toBe(lamportsOf(text));
        }
      ),
      propertyOptions(500)
    );
  });

  test("the most is everything but the fee, and nothing where that leaves nothing", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 1n << 64n }), (have) => {
        const most = maxWithdrawal(have);
        expect(most).toBe(have > FEE ? have - FEE : 0n);
      }),
      propertyOptions(200)
    );
  });
});
