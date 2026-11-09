/**
 * Members' Turnkey wallets (turnkey-wallet.ts): phase 1's wallet tests, ported,
 * plus the cross-check at every sign-in (Turnkey's record must be exactly the
 * saved wallet).
 */
import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  checkTurnkeyWallet,
  ensureTurnkeyWallet,
  WalletMismatchError,
  type WalletClient,
} from "./turnkey-wallet";

const oidcToken = "header.payload.signature";
const solana = {
  addressFormat: "ADDRESS_FORMAT_SOLANA",
  address: "So1Address",
};

function fakeClient(state: {
  organizations?: string[];
  wallets?: { walletId: string }[];
  accounts?: { addressFormat: string; address: string }[];
}) {
  const calls: Record<string, unknown[]> = {};
  const record = (name: string, args: unknown) =>
    (calls[name] ??= []).push(args);
  const client = {
    getSubOrgIds: async () => ({ organizationIds: state.organizations ?? [] }),
    createSubOrganization: async (args: unknown) => {
      record("createSubOrganization", args);
      return { subOrganizationId: "new-org" };
    },
    getWallets: async () => ({
      wallets: state.wallets ?? [{ walletId: "wallet-1" }],
    }),
    createWallet: async (args: unknown) => {
      record("createWallet", args);
      return { walletId: "new-wallet" };
    },
    getWalletAccounts: async () => ({ accounts: state.accounts ?? [solana] }),
    createWalletAccounts: async (args: unknown) => {
      record("createWalletAccounts", args);
      return { addresses: ["New1Address"] };
    },
  } as unknown as WalletClient;
  return { client, calls };
}

describe("ensureTurnkeyWallet (phase 1's)", () => {
  test("a new X account gets a sub-organization it controls, with a Solana wallet", async () => {
    const { client, calls } = fakeClient({});
    const wallet = await ensureTurnkeyWallet(client, oidcToken);

    expect(wallet).toEqual({
      turnkeySubOrganizationId: "new-org",
      turnkeyWalletId: "wallet-1",
      walletAddress: "So1Address",
    });
    expect(calls.createSubOrganization).toHaveLength(1);
    expect(calls.createSubOrganization[0]).toMatchObject({
      rootQuorumThreshold: 1,
      rootUsers: [
        {
          userName: "Bench member",
          oauthProviders: [{ providerName: "X", oidcToken }],
        },
      ],
      wallet: { walletName: "Bench Wallet" },
    });
    // Nothing that identifies the person goes into Turnkey's names.
    const { subOrganizationName } = calls.createSubOrganization[0] as {
      subOrganizationName: string;
    };
    expect(subOrganizationName).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("retrying reuses the existing wallet instead of creating a second one", async () => {
    const { client, calls } = fakeClient({ organizations: ["org-1"] });
    const wallet = await ensureTurnkeyWallet(client, oidcToken);

    expect(wallet.turnkeySubOrganizationId).toBe("org-1");
    expect(wallet.walletAddress).toBe("So1Address");
    expect(calls.createSubOrganization).toBeUndefined();
    expect(calls.createWallet).toBeUndefined();
  });

  test("fills in a sub-organization that has no wallet or Solana account yet", async () => {
    const { client } = fakeClient({
      organizations: ["org-1"],
      wallets: [],
      accounts: [],
    });
    expect(await ensureTurnkeyWallet(client, oidcToken)).toEqual({
      turnkeySubOrganizationId: "org-1",
      turnkeyWalletId: "new-wallet",
      walletAddress: "New1Address",
    });
  });

  test("refuses ambiguous states rather than picking one", async () => {
    const twoOrgs = fakeClient({ organizations: ["org-1", "org-2"] });
    await expect(
      ensureTurnkeyWallet(twoOrgs.client, oidcToken)
    ).rejects.toThrow("multiple Turnkey organizations");
    const twoWallets = fakeClient({
      organizations: ["org-1"],
      wallets: [{ walletId: "a" }, { walletId: "b" }],
    });
    await expect(
      ensureTurnkeyWallet(twoWallets.client, oidcToken)
    ).rejects.toThrow("multiple Turnkey wallets");
    const twoAccounts = fakeClient({
      organizations: ["org-1"],
      accounts: [solana, solana],
    });
    await expect(
      ensureTurnkeyWallet(twoAccounts.client, oidcToken)
    ).rejects.toThrow("multiple Solana accounts");
  });
});

describe("checkTurnkeyWallet: Turnkey's record against the saved wallet", () => {
  const saved = {
    turnkeySubOrganizationId: "org-1",
    turnkeyWalletId: "wallet-1",
    walletAddress: "So1Address",
  };

  test("passes when Turnkey holds exactly the saved wallet, and never creates anything", async () => {
    const { client, calls } = fakeClient({ organizations: ["org-1"] });
    await checkTurnkeyWallet(client, oidcToken, saved);
    expect(calls).toEqual({});
  });

  test("any difference stops the sign-in", async () => {
    const cases = [
      fakeClient({ organizations: [] }),
      fakeClient({ organizations: ["org-2"] }),
      fakeClient({ organizations: ["org-1", "org-2"] }),
      fakeClient({
        organizations: ["org-1"],
        wallets: [{ walletId: "wallet-2" }],
      }),
      fakeClient({
        organizations: ["org-1"],
        wallets: [{ walletId: "wallet-1" }, { walletId: "b" }],
      }),
      fakeClient({ organizations: ["org-1"], accounts: [] }),
      fakeClient({
        organizations: ["org-1"],
        accounts: [
          { addressFormat: "ADDRESS_FORMAT_SOLANA", address: "Other1Address" },
        ],
      }),
      fakeClient({ organizations: ["org-1"], accounts: [solana, solana] }),
    ];
    for (const { client } of cases) {
      await expect(
        checkTurnkeyWallet(client, oidcToken, saved)
      ).rejects.toBeInstanceOf(WalletMismatchError);
    }
  });
});
