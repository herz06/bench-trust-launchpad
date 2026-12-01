import "server-only";
import { randomUUID } from "node:crypto";
import { DEFAULT_SOLANA_ACCOUNTS } from "@turnkey/sdk-server";
import { serverEnv } from "./env";
import { SESSION_PROFILE_SECONDS } from "./session-profile";
import type { TurnkeyApi } from "./turnkey-server";
import {
  sealWallet,
  type SealedWallet,
  type WalletDetails,
} from "./wallet-crypto";
import type { XIdentity } from "./x-oauth";

/**
 * Each member's Solana wallet, in their own Turnkey sub-organization (phase
 * 1's wallet.ts). The X account is the sub-organization's root user: Turnkey
 * opens a session for it (`oauthLogin`) when Bench's parent key brings it
 * the member's X login, and Bench's server asks only after the member's
 * passkey was checked (x-sign-in.ts). So whoever holds the parent key and a
 * member's X login could open one without Bench, read-write, past the
 * passkey (the second review's H-07): the parent key's custody is the
 * wallets'. It is a file secret, never a variable in production, and the
 * scripts and jobs use a key of their own (turnkey-api-key.ts; the
 * verification round's R-H-07). Names in Turnkey are generic, but the X
 * login on each member's user carries the X account's id, which the parent key
 * reads with the wallet (checkWalletWithTurnkey): whoever holds that key
 * can pair every wallet with its X account. Bench's own copy is encrypted.
 */

const PAGE_SIZE = 100;
/** A member's records fit in one page; this many full pages means something is wrong. */
const MAX_PAGES = 20;
const WALLET_NAME = "Bench Wallet";

export type WalletClient = Pick<
  TurnkeyApi,
  | "getSubOrgIds"
  | "createSubOrganization"
  | "getUsers"
  | "getWallets"
  | "createWallet"
  | "getWalletAccounts"
  | "createWalletAccounts"
>;

/** The read-only calls of the check without a sign-in (checkWalletWithTurnkey). */
export type WalletCheckClient = Pick<
  TurnkeyApi,
  "getSubOrgIds" | "getUsers" | "getWalletAccounts"
>;

/** Thrown when Turnkey's record and Bench's database disagree about a member's wallet. */
export class WalletMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletMismatchError";
  }
}

/**
 * Thrown when the member's Turnkey organization holds a way in that Bench
 * didn't make. Answered as a wallet mismatch: the sign-in stops, and so does
 * the go-live job for that member.
 */
export class TurnkeyDriftError extends WalletMismatchError {
  constructor(message: string) {
    super(message);
    this.name = "TurnkeyDriftError";
  }
}

/** An API key as Turnkey lists it: a login's session key, or any other. */
type ApiKeyRecord = {
  /** How long the key lasts from its creation, in seconds; none for a key that never expires. */
  expirationSeconds?: string | null;
  createdAt?: { seconds?: string | number | null } | null;
  credential?: {
    type?: string | null;
    /** The profile a login's key was made under (Turnkey: only for CREDENTIAL_TYPE_LOGIN). */
    sessionProfileId?: string | null;
  } | null;
  [field: string]: unknown;
};

/** The credential type Turnkey lists a login's session key under: `oauthLogin`'s, Bench's sessions. */
export const LOGIN_CREDENTIAL = "CREDENTIAL_TYPE_LOGIN";

/** Turnkey's user record: the fields the check reads by name, and the rest, which it looks through. */
type UserRecord = {
  userEmail?: string | null;
  userPhoneNumber?: string | null;
  authenticators?: readonly unknown[];
  oauthProviders?: readonly unknown[];
  apiKeys?: readonly ApiKeyRecord[];
  mfaPolicies?: readonly unknown[];
  walletAuthenticators?: readonly unknown[];
  [field: string]: unknown;
};

/**
 * Keys an email or a text message logs in with (an email's one-time code,
 * an OTP, an email recovery): Bench makes none, and they would reach the
 * wallet through a mailbox or a phone, past Bench's passkey.
 */
const EMAIL_OR_PHONE_KEYS: ReadonlySet<string> = new Set([
  "CREDENTIAL_TYPE_EMAIL_AUTH_KEY_P256",
  "CREDENTIAL_TYPE_OTP_AUTH_KEY_P256",
  "CREDENTIAL_TYPE_RECOVER_USER_KEY_P256",
]);

/**
 * When a key stops working, in ms: its creation plus its lifetime; null
 * where Turnkey's listing doesn't say both. Turnkey keeps listing a key
 * after it expired (and refuses it then), checked on the test organization
 * 2026-11-27 (K1d).
 */
function keyEndsAt(key: ApiKeyRecord): number | null {
  const lifetime = Number(key.expirationSeconds);
  const created = Number(key.createdAt?.seconds);
  if (!Number.isFinite(lifetime) || lifetime <= 0) return null;
  if (!key.createdAt || !Number.isFinite(created) || created <= 0) return null;
  return (created + lifetime) * 1000;
}

/**
 * The lists in Turnkey's user record that the check below knows. Any other
 * list must be empty: a kind of login Turnkey adds shows up as a new list,
 * and could act for the wallet without Bench's passkey check, as
 * `walletAuthenticators` (a login with an outside wallet) could before the
 * check knew it (found on a real organization, 2026-11-26). Tags are labels,
 * no way in.
 */
const KNOWN_USER_LISTS: ReadonlySet<string> = new Set([
  "authenticators",
  "oauthProviders",
  "apiKeys",
  "mfaPolicies",
  "walletAuthenticators",
  "userTags",
]);

/**
 * Nothing in the member's Turnkey organization but what Bench puts there
 * (docs/connections-and-approvals.md, Wallet authority): one user, one X
 * login, no email or phone to log in with, no passkey or other
 * authenticator in Turnkey, no login with an outside wallet, no MFA policy,
 * and no list the check doesn't know holding anything. Its live API keys
 * are the signing sessions: each expires, within the 30 days a session can
 * last, and none is an email's or a phone's login (the second review's
 * H-10: a read-write session of phase 1 can make keys of ten years, and
 * those outlive the sign-ins that end sessions). A key past its expiry
 * counts for nothing: Turnkey still lists it, and refuses it.
 *
 * `maxLiveKeys` (the X step, before a sign-in, and the go-live sweep): each
 * sign-in ends the member's other sessions at Turnkey (`invalidateExisting`),
 * so at most one is live then; more means that didn't happen, or a key came
 * another way, and the sign-in stops (H-09).
 *
 * `sessionProfileId` (the X step and the sweep; the verification round's
 * N-18): a live key counts as a session only as Bench makes one, a login's
 * key (CREDENTIAL_TYPE_LOGIN) made under Bench's profile. Any other live key
 * is refused, whatever its type and however short its life: a plain API key
 * made with CREATE_API_KEYS, a read-write session, a login without the
 * profile, an older kind of session key. Each could act for the wallet
 * without Bench's passkey check. Without it (an opening's check), the
 * session keys are held to the rules above alone.
 *
 * Anything else could act for the wallet without Bench's passkey check.
 * Bench's sessions are signing-only, so none can add such a thing; this
 * catches what came another way. The field names are those of a real
 * organization's `getUsers` (checked 2026-11-26 on a test organization).
 */
export function assertOnlyBenchCredentials(
  users: readonly UserRecord[] | undefined,
  {
    now = Date.now(),
    maxLiveKeys,
    sessionProfileId,
  }: { now?: number; maxLiveKeys?: number; sessionProfileId?: string } = {}
): void {
  const list = users ?? [];
  if (list.length !== 1)
    throw new TurnkeyDriftError("The sub-organization has more than one user");
  const [user] = list;
  if ((user.authenticators ?? []).length > 0)
    throw new TurnkeyDriftError(
      "The sub-organization's user has an authenticator"
    );
  if ((user.walletAuthenticators ?? []).length > 0)
    throw new TurnkeyDriftError(
      "The sub-organization's user has a login with an outside wallet"
    );
  for (const [field, value] of Object.entries(user))
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      !KNOWN_USER_LISTS.has(field)
    )
      throw new TurnkeyDriftError(
        `The sub-organization's user holds something Bench doesn't know: ${field}`
      );
  if ((user.oauthProviders ?? []).length !== 1)
    throw new TurnkeyDriftError(
      "The sub-organization's user has another login"
    );
  if ((user.mfaPolicies ?? []).length > 0)
    throw new TurnkeyDriftError(
      "The sub-organization's user has an MFA policy"
    );
  if (user.userEmail || user.userPhoneNumber)
    throw new TurnkeyDriftError(
      "The sub-organization's user has an email or phone login"
    );
  let live = 0;
  for (const key of user.apiKeys ?? []) {
    const endsAt = keyEndsAt(key);
    if (endsAt !== null && endsAt <= now) continue;
    const lifetime = Number(key.expirationSeconds);
    if (!key.expirationSeconds || !Number.isFinite(lifetime) || lifetime <= 0)
      throw new TurnkeyDriftError(
        "The sub-organization's user has an API key that never expires"
      );
    if (lifetime > SESSION_PROFILE_SECONDS)
      throw new TurnkeyDriftError(
        "The sub-organization's user has an API key that lasts longer than a session"
      );
    if (EMAIL_OR_PHONE_KEYS.has(key.credential?.type ?? ""))
      throw new TurnkeyDriftError(
        "The sub-organization's user has an email or phone login"
      );
    if (
      sessionProfileId !== undefined &&
      (key.credential?.type !== LOGIN_CREDENTIAL ||
        !sessionProfileId ||
        key.credential?.sessionProfileId !== sessionProfileId)
    )
      throw new TurnkeyDriftError(
        "The sub-organization's user has a live key that isn't one of Bench's sessions"
      );
    live++;
  }
  if (maxLiveKeys !== undefined && live > maxLiveKeys)
    throw new TurnkeyDriftError(
      "The sub-organization's user has more than one live session"
    );
}

/**
 * Every item of a paginated Turnkey list: pages of PAGE_SIZE, each continuing
 * after the previous page's last item.
 */
async function allPages<T>(
  fetchPage: (after: string | undefined) => Promise<T[]>,
  cursorOf: (item: T) => string
): Promise<T[]> {
  const items: T[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = await fetchPage(after);
    items.push(...batch);
    if (batch.length < PAGE_SIZE) return items;
    const next = cursorOf(batch[batch.length - 1]);
    // An API that ignores the cursor would repeat the same page forever.
    if (next === after) return items;
    after = next;
  }
  throw new Error("Turnkey kept returning full pages");
}

const paginationOptions = (after: string | undefined) => ({
  limit: String(PAGE_SIZE),
  ...(after ? { after } : {}),
});

/** The sub-organizations Turnkey finds for a filter, with the parent organization's key. */
async function findSubOrganizations(
  client: Pick<TurnkeyApi, "getSubOrgIds">,
  filterType: "OIDC_TOKEN" | "WALLET_ACCOUNT_ADDRESS",
  filterValue: string
) {
  const ids = await allPages(
    async (after) =>
      (
        await client.getSubOrgIds({
          organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
          filterType,
          filterValue,
          paginationOptions: paginationOptions(after),
        })
      ).organizationIds ?? [],
    (id) => id
  );
  return [...new Set(ids)];
}

async function solanaAccounts(
  client: WalletClient,
  organizationId: string,
  walletId: string
) {
  return (
    await client.getWalletAccounts({ organizationId, walletId })
  ).accounts.filter(
    (account) => account.addressFormat === "ADDRESS_FORMAT_SOLANA"
  );
}

async function ensureSingleWallet(
  client: WalletClient,
  organizationId: string
) {
  const wallets = (await client.getWallets({ organizationId })).wallets ?? [];
  if (wallets.length > 1)
    throw new Error("The X account has multiple Turnkey wallets");
  const walletId =
    wallets[0]?.walletId ??
    (
      await client.createWallet({
        organizationId,
        walletName: WALLET_NAME,
        accounts: DEFAULT_SOLANA_ACCOUNTS,
      })
    ).walletId;

  const accounts = await solanaAccounts(client, organizationId, walletId);
  if (accounts.length > 1)
    throw new Error("The Turnkey wallet has multiple Solana accounts");
  if (accounts[0]) return { walletId, walletAddress: accounts[0].address };

  const created = await client.createWalletAccounts({
    organizationId,
    walletId,
    accounts: DEFAULT_SOLANA_ACCOUNTS,
  });
  const walletAddress = created.addresses[0];
  if (!walletAddress)
    throw new Error("Turnkey did not create a Solana account");
  return { walletId, walletAddress };
}

/**
 * Finds or creates the wallet for an X identity. Looking it up first makes this
 * safe to retry: a sign-up that fails after Turnkey created the wallet gets the
 * same wallet next time, not a second one.
 */
export async function ensureTurnkeyWallet(
  client: WalletClient,
  oidcToken: string
): Promise<WalletDetails> {
  const organizations = await findSubOrganizations(
    client,
    "OIDC_TOKEN",
    oidcToken
  );
  if (organizations.length > 1)
    throw new Error("The X account maps to multiple Turnkey organizations");

  let organizationId = organizations[0];
  if (!organizationId) {
    const created = await client.createSubOrganization({
      subOrganizationName: randomUUID(),
      rootQuorumThreshold: 1,
      rootUsers: [
        {
          userName: "Bench member",
          apiKeys: [],
          authenticators: [],
          oauthProviders: [{ providerName: "X", oidcToken }],
        },
      ],
      wallet: { walletName: WALLET_NAME, accounts: DEFAULT_SOLANA_ACCOUNTS },
    });
    organizationId = created.subOrganizationId;
  }

  const wallet = await ensureSingleWallet(client, organizationId);
  return {
    turnkeySubOrganizationId: organizationId,
    turnkeyWalletId: wallet.walletId,
    walletAddress: wallet.walletAddress,
  };
}

/** The sealed wallet for someone signing up (phase 1's, without its dev path). */
export async function provisionWallet(
  client: WalletClient,
  identity: XIdentity
): Promise<SealedWallet> {
  return sealWallet(
    identity.xUserId,
    await ensureTurnkeyWallet(client, identity.oidcToken)
  );
}

/**
 * The independent check at every sign-in, as bench-network does it: Turnkey's
 * own record of this X login must be exactly the member's saved wallet, in
 * exactly the saved sub-organization. Read-only, so a mismatch changes nothing
 * and stops the sign-in (docs/connections-and-approvals.md, Opening tokens
 * safely, rule 2).
 */
export async function checkTurnkeyWallet(
  client: WalletClient,
  oidcToken: string,
  saved: WalletDetails,
  now = Date.now(),
  sessionProfileId: string = serverEnv.TURNKEY_SESSION_PROFILE_ID
): Promise<void> {
  const organizations = await findSubOrganizations(
    client,
    "OIDC_TOKEN",
    oidcToken
  );
  if (
    organizations.length !== 1 ||
    organizations[0] !== saved.turnkeySubOrganizationId
  ) {
    throw new WalletMismatchError(
      "The X login's Turnkey organization isn't the member's"
    );
  }
  const organizationId = saved.turnkeySubOrganizationId;
  const wallets = (await client.getWallets({ organizationId })).wallets ?? [];
  if (wallets.length !== 1 || wallets[0].walletId !== saved.turnkeyWalletId) {
    throw new WalletMismatchError(
      "The Turnkey wallet isn't the member's saved wallet"
    );
  }
  const accounts = await solanaAccounts(
    client,
    organizationId,
    saved.turnkeyWalletId
  );
  if (accounts.length !== 1 || accounts[0].address !== saved.walletAddress) {
    throw new WalletMismatchError(
      "The Turnkey wallet's Solana account isn't the member's"
    );
  }
  // Before a sign-in: at most the one session the last sign-in left, and
  // that one Bench's own.
  assertOnlyBenchCredentials(
    (await client.getUsers({ organizationId })).users as
      UserRecord[] | undefined,
    { now, maxLiveKeys: 1, sessionProfileId }
  );
}

/** The drift check's rules for a check without a sign-in (`checkWalletWithTurnkey`). */
export type WalletCheckOptions = {
  now?: number;
  /** At most this many live keys (the go-live sweep: 1, as at sign-in). */
  maxLiveKeys?: number;
  /** Live keys only as Bench's sessions are, under this profile (the sweep). */
  sessionProfileId?: string;
};

/**
 * How Turnkey records an X login's subject: the X account's numeric id, by
 * itself (§4.2). Read on 2026-12-01 from a sub-organization that a real X
 * sign-in had made: 19 digits and no prefix, under the provider name "X".
 * Until that day this check asked for `x:<id>`, from Turnkey's docs, and so
 * refused every real member: at go-live the sweep named all 19 of phase 1's.
 * The prefixed form is still taken, for a record that has it.
 */
const X_SUBJECT_PREFIX = "x:";

/** Whether an X login's recorded subject is this X account: its id, or `x:<id>`. */
function isSubjectOf(subject: string | undefined, xUserId: string) {
  return subject === xUserId || subject === `${X_SUBJECT_PREFIX}${xUserId}`;
}

type OauthProviderRecord = { providerName?: string; subject?: string };

/**
 * Whether an OAuth provider is an X login: named "X" (as Bench and phase 1
 * create it) or with a subject in X's `x:` namespace. Either is enough, so a
 * second X login can't hide under another name.
 */
function isXLogin(provider: OauthProviderRecord) {
  return (
    provider.providerName?.toLowerCase() === "x" ||
    (provider.subject ?? "").toLowerCase().startsWith(X_SUBJECT_PREFIX)
  );
}

/**
 * The independent check before Bench opens a member's token, when the member
 * isn't signing in (docs/connections-and-approvals.md, Opening tokens safely,
 * rule 2). Without an OIDC token, it starts from the wallet:
 *
 * 1. Turnkey finds the wallet's address in exactly one sub-organization, the
 *    member's saved one.
 * 2. That sub-organization has exactly one X login, and it's this member's:
 *    its subject is their X account's id (`isSubjectOf`).
 * 3. It holds exactly one Solana account: the saved address, in the saved
 *    wallet.
 *
 * Turnkey's record is independent of Bench's database, so a wallet paired
 * with the wrong member there fails here. Read-only. Messages never name a
 * wallet, sub-organization or X account, since callers report them next to
 * a member id.
 *
 * The drift check's rules are `options`'. An opening's check takes the
 * defaults: no count of live keys and no profile, so a token still opens
 * for a member whose phase-1 session hasn't run out. The go-live sweep asks
 * for sign-in's rules (`driftSweepRules`), so it names every member whom
 * sign-in would refuse (the verification round's N-18).
 */
export async function checkWalletWithTurnkey(
  client: WalletCheckClient,
  { xUserId, wallet }: { xUserId: string; wallet: WalletDetails },
  options: WalletCheckOptions = {}
): Promise<void> {
  if (
    !xUserId ||
    !wallet.walletAddress ||
    !wallet.turnkeySubOrganizationId ||
    !wallet.turnkeyWalletId
  ) {
    throw new WalletMismatchError("The member's saved wallet is incomplete");
  }
  const organizationId = wallet.turnkeySubOrganizationId;

  const organizations = await findSubOrganizations(
    client,
    "WALLET_ACCOUNT_ADDRESS",
    wallet.walletAddress
  );
  if (organizations.length !== 1 || organizations[0] !== organizationId) {
    throw new WalletMismatchError(
      "Turnkey doesn't hold the wallet in the member's sub-organization"
    );
  }

  const { users } = await client.getUsers({ organizationId });
  const xLogins = (users ?? [])
    .flatMap((user) => (user.oauthProviders ?? []) as OauthProviderRecord[])
    .filter(isXLogin);
  if (xLogins.length !== 1 || !isSubjectOf(xLogins[0].subject, xUserId)) {
    throw new WalletMismatchError(
      "The sub-organization's X login isn't the member's"
    );
  }
  assertOnlyBenchCredentials(users as UserRecord[] | undefined, options);

  const accounts = await allPages(
    async (after) =>
      (
        await client.getWalletAccounts({
          organizationId,
          paginationOptions: paginationOptions(after),
        })
      ).accounts ?? [],
    (account) => account.walletAccountId
  );
  const solana = accounts.filter(
    (account) => account.addressFormat === "ADDRESS_FORMAT_SOLANA"
  );
  const [account] = solana;
  if (
    solana.length !== 1 ||
    account.address !== wallet.walletAddress ||
    account.walletId !== wallet.turnkeyWalletId ||
    (account.organizationId && account.organizationId !== organizationId)
  ) {
    throw new WalletMismatchError(
      "The sub-organization's Solana account isn't the member's saved wallet"
    );
  }
}
