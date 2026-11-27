/**
 * account-warnings.ts: what the trade box and My Portfolio say of the
 * permissions others hold on a member's accounts, and what Revoke takes
 * back (the second review's H-04). No network:
 *   bun test --conditions=react-server app/lib/portfolio/account-warnings.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { CLEAR_STANDING } from "../chain/token-account";
import type { TradeMember } from "../trade/chain";
import { REVOKE_MOST_ACCOUNTS } from "../trade/revoke";
import {
  NEW_ACCOUNT_TEXT,
  NO_WARNINGS,
  portfolioWarnings,
  tradeBoxWarnings,
  WSOL_CLOSE_AUTHORITY_TEXT,
} from "./account-warnings";
import type { HeldPermission } from "./holdings";
import { addressOf } from "./test-history";

const SOMEONE = addressOf(3, 9);
const TOKENS = addressOf(4, 1);
const WSOL = addressOf(4, 8);

const member = (more: Partial<TradeMember> = {}): TradeMember => ({
  walletLamports: 1n,
  walletPlain: true,
  holding: 0n,
  hasTokenAccount: true,
  sellFrom: TOKENS,
  sellFromClosable: true,
  tokenAccount: CLEAR_STANDING,
  wsolAccount: CLEAR_STANDING,
  delegated: [],
  ownsToken: false,
  ...more,
});

describe("the trade box", () => {
  test("nothing for a visitor, or where nothing stands", () => {
    expect(tradeBoxWarnings(null)).toEqual(NO_WARNINGS);
    expect(tradeBoxWarnings(member())).toEqual(NO_WARNINGS);
  });

  test("a delegate: said, with Revoke for the accounts it stands on", () => {
    expect(
      tradeBoxWarnings(
        member({
          tokenAccount: { ...CLEAR_STANDING, delegate: SOMEONE },
          delegated: [TOKENS],
        })
      )
    ).toEqual({
      lines: [
        "Someone else may move tokens out of your account of this token. Revoke takes that back, for the network fee.",
      ],
      revoke: [TOKENS],
      more: 0,
    });
    expect(
      tradeBoxWarnings(
        member({
          tokenAccount: { ...CLEAR_STANDING, delegate: SOMEONE },
          wsolAccount: { ...CLEAR_STANDING, delegate: SOMEONE },
          delegated: [TOKENS, WSOL],
        })
      )
    ).toEqual({
      lines: [
        "Someone else may move tokens out of your account of this token and your wrapped-SOL account. Revoke takes that back, for the network fee.",
      ],
      revoke: [TOKENS, WSOL],
      more: 0,
    });
  });

  test("a close authority, or an account another wallet holds: said with the new account they lead to, and nothing to revoke", () => {
    const closable = tradeBoxWarnings(
      member({ tokenAccount: { ...CLEAR_STANDING, closeAuthority: SOMEONE } })
    );
    expect(closable).toEqual({
      lines: [
        "Someone else can close your account of this token once it is empty, and only they can take that back. Your tokens will go to a new account of yours.",
      ],
      revoke: [],
      more: 0,
    });
    const away = tradeBoxWarnings(
      member({ tokenAccount: { ...CLEAR_STANDING, handedAway: true } })
    );
    expect(away.lines).toEqual([
      "Your account of this token was handed to another wallet: Bench can't pay into it. Your tokens will go to a new account of yours.",
    ]);
    expect(away.revoke).toEqual([]);
    expect(NEW_ACCOUNT_TEXT).toBe(
      "Your tokens will go to a new account of yours."
    );
  });

  test("a close authority on the wrapped-SOL account: a short note, nothing to do", () => {
    expect(
      tradeBoxWarnings(
        member({
          wsolAccount: { ...CLEAR_STANDING, closeAuthority: SOMEONE },
        })
      )
    ).toEqual({ lines: [WSOL_CLOSE_AUTHORITY_TEXT], revoke: [], more: 0 });
    expect(WSOL_CLOSE_AUTHORITY_TEXT).toBe(
      "Someone else can close your wrapped-SOL account. Bench's trades don't use it."
    );
  });
});

describe("My Portfolio", () => {
  const MINT_A = addressOf(1, 1);
  const MINT_B = addressOf(1, 2);
  const NOT_BENCH = addressOf(1, 3);
  const labels = new Map([
    [MINT_A, "TT 5"],
    [MINT_B, "TT 9"],
  ]);
  const labelOf = (mint: Address) => labels.get(mint) ?? null;
  const held = (
    account: Address,
    mint: Address,
    more: Partial<HeldPermission> = {}
  ): HeldPermission => ({
    account,
    mint,
    delegate: null,
    closeAuthority: null,
    ...more,
  });

  test("delegates on Bench's tokens' accounts and the wrapped-SOL account, in one Revoke; other mints' accounts left out", () => {
    const warnings = portfolioWarnings({
      permissions: [
        held(addressOf(4, 1), MINT_A, { delegate: SOMEONE }),
        held(addressOf(4, 2), MINT_B, { delegate: SOMEONE }),
        held(addressOf(4, 3), MINT_A, { delegate: SOMEONE }),
        held(WSOL, addressOf(1, 9), { delegate: SOMEONE }),
        held(addressOf(4, 4), NOT_BENCH, { delegate: SOMEONE }),
      ],
      labelOf,
      wsol: WSOL,
    });
    expect(warnings).toEqual({
      lines: [
        "Someone else may move tokens out of your accounts of TT 5 and TT 9, and your wrapped-SOL account. Revoke takes that back, for the network fee.",
      ],
      revoke: [addressOf(4, 1), addressOf(4, 2), addressOf(4, 3), WSOL],
      more: 0,
    });
    expect(
      portfolioWarnings({
        permissions: [held(addressOf(4, 1), MINT_A, { delegate: SOMEONE })],
        labelOf,
        wsol: WSOL,
      }).lines
    ).toEqual([
      "Someone else may move tokens out of your account of TT 5. Revoke takes that back, for the network fee.",
    ]);
  });

  test("more accounts than one Revoke takes: the first ones, and how many are left", () => {
    const many = Array.from({ length: REVOKE_MOST_ACCOUNTS + 3 }, (_, n) =>
      held(addressOf(5, n), MINT_A, { delegate: SOMEONE })
    );
    const warnings = portfolioWarnings({
      permissions: many,
      labelOf,
      wsol: WSOL,
    });
    expect(warnings.revoke).toEqual(
      many.slice(0, REVOKE_MOST_ACCOUNTS).map(({ account }) => account)
    );
    expect(warnings.more).toBe(3);
    expect(warnings.lines[0]).toBe(
      `Someone else may move tokens out of your accounts of TT 5. Revoke takes that back, for the network fee. It takes back ${REVOKE_MOST_ACCOUNTS} accounts at a time.`
    );
    // The wrapped-SOL account's alone.
    expect(
      portfolioWarnings({
        permissions: [held(WSOL, addressOf(1, 9), { delegate: SOMEONE })],
        labelOf,
        wsol: WSOL,
      }).lines
    ).toEqual([
      "Someone else may move tokens out of your wrapped-SOL account. Revoke takes that back, for the network fee.",
    ]);
  });

  test("close authorities: said for Bench's tokens with the new account they lead to; on the wrapped-SOL account a short note; nothing to revoke", () => {
    expect(
      portfolioWarnings({
        permissions: [
          held(addressOf(4, 1), MINT_A, { closeAuthority: SOMEONE }),
          held(addressOf(4, 2), MINT_B, { closeAuthority: SOMEONE }),
          held(WSOL, addressOf(1, 9), { closeAuthority: SOMEONE }),
          held(addressOf(4, 4), NOT_BENCH, { closeAuthority: SOMEONE }),
        ],
        labelOf,
        wsol: WSOL,
      })
    ).toEqual({
      lines: [
        "Someone else can close your accounts of TT 5 and TT 9 once they are empty, and only they can take that back. Your tokens will go to a new account of yours.",
        WSOL_CLOSE_AUTHORITY_TEXT,
      ],
      revoke: [],
      more: 0,
    });
    expect(portfolioWarnings({ permissions: [], labelOf, wsol: WSOL })).toEqual(
      NO_WARNINGS
    );
  });
});
