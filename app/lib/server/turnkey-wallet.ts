import "server-only";
import { randomUUID } from "node:crypto";
import { DEFAULT_SOLANA_ACCOUNTS } from "@turnkey/sdk-server";
import { serverEnv } from "./env";
import type { TurnkeyApi } from "./turnkey-server";
import {
  sealWallet,
  type SealedWallet,
  type WalletDetails,
} from "./wallet-crypto";
import type { XIdentity } from "./x-oauth";

/**
 * Each member's Solana wallet, in their own Turnkey sub-organization (phase
 * 1's wallet.ts). The X account is the sub-organization's root user, so the
 * member signs for the wallet by signing in with X. Names in Turnkey are
 * generic, so its dashboard doesn't show who owns a wallet, and Bench's copy
 * is encrypted.
 */

const PAGE_SIZE = 100;
const WALLET_NAME = "Bench Wallet";

export type WalletClient = Pick<
  TurnkeyApi,
  | "getSubOrgIds"
  | "createSubOrganization"
  | "getWallets"
  | "createWallet"
  | "getWalletAccounts"
  | "createWalletAccounts"
>;

/** Thrown when Turnkey's record and Bench's database disagree about a member's wallet. */
export class WalletMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletMismatchError";
  }
}

async function findSubOrganizations(client: WalletClient, oidcToken: string) {
  const ids: string[] = [];
  let after: string | undefined;
  do {
    const page = await client.getSubOrgIds({
      organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
      filterType: "OIDC_TOKEN",
      filterValue: oidcToken,
      paginationOptions: {
        limit: String(PAGE_SIZE),
        ...(after ? { after } : {}),
      },
    });
    ids.push(...page.organizationIds);
    after =
      page.organizationIds.length === PAGE_SIZE
        ? page.organizationIds.at(-1)
        : undefined;
  } while (after);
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
  const organizations = await findSubOrganizations(client, oidcToken);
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
  saved: WalletDetails
): Promise<void> {
  const organizations = await findSubOrganizations(client, oidcToken);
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
}
