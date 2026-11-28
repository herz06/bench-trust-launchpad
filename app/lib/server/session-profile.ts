import {
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  type ReadonlyUint8Array,
} from "@solana/kit";

/**
 * Bench's signing-only session profile in Turnkey (decided 2026-11-25;
 * docs/connections-and-approvals.md, Wallet authority). Every member's
 * signing session is made under it (turnkey-session.ts): such a session may
 * sign transactions, nothing else. So one that is stolen can't mint new
 * sessions, add keys or passkeys, or export the wallet's key. scripts/turnkey-session-profile.ts makes it once
 * per organization; Turnkey can't change a profile afterwards, so a new
 * scope is a new profile, with a new TURNKEY_SESSION_PROFILE_ID, and a new
 * name, since Turnkey wants an organization's profile names unique. Bench's
 * server checks a session's profile id, and its name and scope as the
 * session's token carries them (turnkey-session.ts; the second review's
 * H-12).
 *
 * Checked on a real Turnkey organization (a test one, 2026-11-26): the first
 * scope refused STAMP_LOGIN, CREATE_API_KEYS, CREATE_AUTHENTICATORS and the
 * exports, and the browser's reads (its wallets, its key) still worked.
 *
 * No durable nonce (decided 2026-11-26; the audit's finding S001): a session
 * signs no transaction whose first instruction is the System Program's
 * `AdvanceNonceAccount`. Such a transaction can be kept and sent at any time
 * later, so a session someone copied could sign transfers out of the wallet
 * that land long after the member's next sign-in ended it, such as right
 * after an owner's pull pays into the wallet. Nothing Bench builds uses a
 * durable nonce (none since 2026-11-15), and the program refuses one in the
 * close and the key steps itself.
 *
 * Signing alone, since then: Turnkey's policy language evaluates every
 * clause of `&&` and `||` (no short-circuiting), and a clause that reads a
 * field an activity doesn't have fails the whole scope. So no scope can
 * allow deleting the session's own key (which has no transaction) and read
 * the transaction being signed. The deletion went, by the user's choice
 * (2026-11-27): sign-out no longer deletes the session at Turnkey, and the
 * member's next sign-in anywhere, or the session's expiry, ends it. And the
 * first instruction's data is read only when it is the System Program's
 * (`filter`, then `all`), so a first instruction with under 4 bytes of data,
 * such as a token account's creation, is still signed.
 *
 * Checked on a real Turnkey organization (the test one, 2026-11-27): it signs
 * Bench's kinds of transactions in version 1, version 0 and legacy form,
 * also with a memo without data or a token account's creation first; it
 * refuses AdvanceNonceAccount first, also with bytes after its tag; and a
 * session under it can neither make an API key nor delete its own.
 *
 * The profile's name: "bench-signing" until 2026-11-26 (signing and deleting
 * keys), "bench-signing-v3" for this scope. "bench-signing-v2", tried on the
 * test organization only, joined the two with `||` and refused both the
 * deletion and any transaction whose first instruction held under 4 bytes.
 */
export const SESSION_PROFILE_NAME = "bench-signing-v3";

/** The System Program, whose `AdvanceNonceAccount` makes a durable-nonce transaction. */
export const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111";
/**
 * `AdvanceNonceAccount`'s tag: 4, a little-endian u32. The runtime reads a
 * transaction as a durable-nonce one when its first instruction's data
 * starts with it, whatever follows.
 */
export const ADVANCE_NONCE_TAG: ReadonlyUint8Array = Uint8Array.of(4, 0, 0, 0);

/**
 * Turnkey's policy language: activity kinds match every version of an
 * activity; `solana.tx` is the transaction being signed, read for legacy, v0
 * and v1 transactions alike. `instructions[0..1]` is the first instruction
 * alone; `filter` keeps it only when it is the System Program's, and only
 * then does `all` read its data, whose first 8 hex characters are its first
 * 4 bytes (a System Program instruction always has them).
 */
export const SESSION_PROFILE_SCOPE =
  "activity.kind == 'SIGN_TRANSACTION' && solana.tx.instructions[0..1]" +
  `.filter(i, i.program_key == '${SYSTEM_PROGRAM_ADDRESS}')` +
  ".all(i, i.instruction_data_hex[0..8] != '04000000')";

/** A ceiling: a signing session lasts 30 days at most (session.ts: SESSION_DAYS). */
export const SESSION_PROFILE_SECONDS = 30 * 24 * 60 * 60;

/** A session profile as Turnkey's `getSessionProfiles` lists it. */
export type ListedSessionProfile = {
  sessionProfileId: string;
  sessionProfileName: string;
  scope: string;
  expirationSeconds?: string | null;
};

/**
 * What differs between the profile an organization holds under `id` and
 * Bench's (its name, scope and 30 days): empty when it is Bench's. Run at
 * go-live against the production organization's TURNKEY_SESSION_PROFILE_ID
 * (scripts/turnkey-session-profile.ts --check; the second review's H-12):
 * an id that names a profile made from an older checkout, or by hand, would
 * give every session less protection than Bench's server believes.
 */
export function profileDifferences(
  profiles: readonly ListedSessionProfile[],
  id: string
): string[] {
  const found = profiles.find((profile) => profile.sessionProfileId === id);
  if (!found) return ["no profile with that id in the organization"];
  const differences: string[] = [];
  if (found.sessionProfileName !== SESSION_PROFILE_NAME)
    differences.push(
      `its name is "${found.sessionProfileName}", Bench's "${SESSION_PROFILE_NAME}"`
    );
  if (found.scope !== SESSION_PROFILE_SCOPE)
    differences.push(
      `its scope is ${JSON.stringify(found.scope)}, Bench's ${JSON.stringify(SESSION_PROFILE_SCOPE)}`
    );
  if (String(found.expirationSeconds ?? "") !== String(SESSION_PROFILE_SECONDS))
    differences.push(
      found.expirationSeconds
        ? `its sessions last ${found.expirationSeconds} seconds, Bench's ${SESSION_PROFILE_SECONDS}`
        : `its sessions have no limit, Bench's last ${SESSION_PROFILE_SECONDS} seconds`
    );
  return differences;
}

/**
 * Whether the scope refuses to sign a transaction, as the fake organization
 * applies it: when its first instruction is the System Program's
 * `AdvanceNonceAccount`, or a System Program instruction too short to tell
 * (Turnkey's slice of its data fails, and with it the scope).
 */
export function sessionScopeRefuses(messageBytes: ReadonlyUint8Array): boolean {
  const message = decompileTransactionMessage(
    getCompiledTransactionMessageDecoder().decode(messageBytes)
  );
  const first = message.instructions[0];
  if (!first || first.programAddress !== SYSTEM_PROGRAM_ADDRESS) return false;
  const data = first.data ?? new Uint8Array();
  return (
    data.length < ADVANCE_NONCE_TAG.length ||
    ADVANCE_NONCE_TAG.every((byte, i) => data[i] === byte)
  );
}
