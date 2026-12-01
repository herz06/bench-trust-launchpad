/**
 * Members' Turnkey wallets (turnkey-wallet.ts): phase 1's wallet tests, ported,
 * plus the cross-check at every sign-in (Turnkey's record must be exactly the
 * saved wallet) and the check without a sign-in, before a token is opened.
 */
import { describe, expect, test } from "bun:test";
import "./test-env";
import { serverEnv } from "./env";
import { driftSweepRules } from "./turnkey-drift-sweep";
import {
  assertOnlyBenchCredentials,
  checkTurnkeyWallet,
  checkWalletWithTurnkey,
  ensureTurnkeyWallet,
  TurnkeyDriftError,
  WalletMismatchError,
  type WalletCheckClient,
  type WalletClient,
} from "./turnkey-wallet";

const oidcToken = "header.payload.signature";
const DAY = 24 * 60 * 60 * 1000;
const solana = {
  addressFormat: "ADDRESS_FORMAT_SOLANA",
  address: "So1Address",
};

function fakeClient(state: {
  organizations?: string[];
  wallets?: { walletId: string }[];
  accounts?: { addressFormat: string; address: string }[];
  apiKeys?: Record<string, unknown>[];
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
    // The member's one user, with the X login and nothing else (assertOnlyBenchCredentials).
    getUsers: async () => ({
      users: [
        {
          authenticators: [],
          oauthProviders: [{ providerName: "X", subject: "x:1" }],
          apiKeys: state.apiKeys ?? [],
          mfaPolicies: [],
        },
      ],
    }),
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

  test("before a sign-in, the last sign-in's session may be live, and no more: a second means a session wasn't ended", async () => {
    const now = Date.UTC(2026, 10, 28);
    const sessionKey = (startedDaysAgo: number) => ({
      apiKeyName: `Login Session - ${startedDaysAgo}`,
      expirationSeconds: "2592000",
      createdAt: {
        seconds: String((now - startedDaysAgo * DAY) / 1000),
        nanos: "0",
      },
      credential: {
        type: "CREDENTIAL_TYPE_LOGIN",
        sessionProfileId: serverEnv.TURNKEY_SESSION_PROFILE_ID,
      },
    });
    // One live, and others long expired, which Turnkey still lists.
    await checkTurnkeyWallet(
      fakeClient({
        organizations: ["org-1"],
        apiKeys: [sessionKey(2), sessionKey(40), sessionKey(31)],
      }).client,
      oidcToken,
      saved,
      now
    );
    for (const apiKeys of [
      [sessionKey(2), sessionKey(1)],
      // A key of an hour, made by a read-write session beside the member's own.
      [sessionKey(2), { ...sessionKey(0), expirationSeconds: "3600" }],
    ]) {
      const refused = checkTurnkeyWallet(
        fakeClient({ organizations: ["org-1"], apiKeys }).client,
        oidcToken,
        saved,
        now
      );
      await expect(refused).rejects.toBeInstanceOf(TurnkeyDriftError);
      await expect(
        checkTurnkeyWallet(
          fakeClient({ organizations: ["org-1"], apiKeys }).client,
          oidcToken,
          saved,
          now
        )
      ).rejects.toThrow("more than one live session");
    }
  });

  test("before a sign-in, the one live key must be Bench's session: a login under Bench's profile, nothing else (the verification round's N-18)", async () => {
    const now = Date.UTC(2026, 10, 28);
    const live = (credential: Record<string, unknown>) => ({
      apiKeyName: "a key",
      expirationSeconds: "3600",
      createdAt: { seconds: String(now / 1000 - 60), nanos: "0" },
      credential,
    });
    const profile = serverEnv.TURNKEY_SESSION_PROFILE_ID;
    expect(profile).toBeTruthy();
    await checkTurnkeyWallet(
      fakeClient({
        organizations: ["org-1"],
        apiKeys: [
          live({ type: "CREDENTIAL_TYPE_LOGIN", sessionProfileId: profile }),
        ],
      }).client,
      oidcToken,
      saved,
      now
    );
    for (const credential of [
      // A login without Bench's profile: read-write.
      { type: "CREDENTIAL_TYPE_LOGIN" },
      { type: "CREDENTIAL_TYPE_LOGIN", sessionProfileId: "another-profile" },
      { type: "CREDENTIAL_TYPE_LOGIN", sessionProfileId: "" },
      // A plain API key, as CREATE_API_KEYS makes one: root's power.
      { type: "CREDENTIAL_TYPE_API_KEY_P256" },
      { type: "CREDENTIAL_TYPE_API_KEY_ED25519" },
      { type: "CREDENTIAL_TYPE_READ_WRITE_SESSION_KEY_P256" },
      { type: "CREDENTIAL_TYPE_OAUTH_KEY_P256", sessionProfileId: profile },
      {},
    ])
      await expect(
        checkTurnkeyWallet(
          fakeClient({ organizations: ["org-1"], apiKeys: [live(credential)] })
            .client,
          oidcToken,
          saved,
          now
        )
      ).rejects.toThrow("a live key that isn't one of Bench's sessions");
    // An expired one of any kind counts for nothing.
    await checkTurnkeyWallet(
      fakeClient({
        organizations: ["org-1"],
        apiKeys: [
          {
            ...live({ type: "CREDENTIAL_TYPE_API_KEY_P256" }),
            createdAt: { seconds: String(now / 1000 - 7200), nanos: "0" },
          },
        ],
      }).client,
      oidcToken,
      saved,
      now
    );
  });
});

describe("checkWalletWithTurnkey: Turnkey's record, without a sign-in", () => {
  const xUserId = "1234567890";
  const saved = {
    turnkeySubOrganizationId: "org-lena",
    turnkeyWalletId: "wallet-lena",
    walletAddress: "LenaWa11etAddress111111111111111111111111111",
  };
  // As Turnkey records it: the X account's id by itself (read 2026-12-01).
  const xLogin = (subject = xUserId, providerName = "X") => ({
    providerId: "provider-1",
    providerName,
    issuer: "https://turnkey.example",
    audience: "bench-x-app",
    subject,
  });
  const solanaAccount = (overrides: Record<string, string> = {}) => ({
    walletAccountId: "account-1",
    organizationId: saved.turnkeySubOrganizationId,
    walletId: saved.turnkeyWalletId,
    addressFormat: "ADDRESS_FORMAT_SOLANA",
    address: saved.walletAddress,
    ...overrides,
  });

  type Fields = Record<string, unknown>;
  function checkClient(state: {
    organizations?: string[] | ((page: number) => string[]);
    users?: { oauthProviders: Fields[] }[];
    accounts?: Fields[] | ((page: number) => Fields[]);
  }) {
    const calls: { name: string; input: Fields }[] = [];
    let subOrgPage = 0;
    let accountPage = 0;
    const client = {
      getSubOrgIds: async (input: Fields) => {
        calls.push({ name: "getSubOrgIds", input });
        const { organizations = [saved.turnkeySubOrganizationId] } = state;
        return {
          organizationIds:
            typeof organizations === "function"
              ? organizations(subOrgPage++)
              : organizations,
        };
      },
      getUsers: async (input: Fields) => {
        calls.push({ name: "getUsers", input });
        return { users: state.users ?? [{ oauthProviders: [xLogin()] }] };
      },
      getWalletAccounts: async (input: Fields) => {
        calls.push({ name: "getWalletAccounts", input });
        const { accounts = [solanaAccount()] } = state;
        return {
          accounts:
            typeof accounts === "function" ? accounts(accountPage++) : accounts,
        };
      },
    } as unknown as WalletCheckClient;
    return { client, calls };
  }

  const check = (client: WalletCheckClient, details = saved, id = xUserId) =>
    checkWalletWithTurnkey(client, { xUserId: id, wallet: details });

  test("an opening's check takes the session keys' basic rules; the go-live sweep's are sign-in's (the verification round's N-18)", async () => {
    const now = Date.now();
    const key = (credential: Fields, minutesAgo = 1) => ({
      apiKeyName: "a key",
      expirationSeconds: "2592000",
      createdAt: { seconds: String(Math.floor(now / 1000) - minutesAgo * 60) },
      credential,
    });
    const profile = "bench-profile";
    const bench = key({
      type: "CREDENTIAL_TYPE_LOGIN",
      sessionProfileId: profile,
    });
    // A phase-1 kind of session, short enough to pass the basic rules.
    const phaseOne = key({ type: "CREDENTIAL_TYPE_OAUTH_KEY_P256" });
    const withKeys = (...apiKeys: Fields[]) =>
      checkClient({
        users: [
          { oauthProviders: [xLogin()], apiKeys } as {
            oauthProviders: Fields[];
          },
        ],
      }).client;
    const sweep = (client: WalletCheckClient) =>
      checkWalletWithTurnkey(
        client,
        { xUserId, wallet: saved },
        { now, ...driftSweepRules(profile) }
      );
    // An opening: a phase-1 session doesn't stop it, nor do two keys.
    await check(withKeys(phaseOne));
    await check(withKeys(bench, phaseOne));
    // The sweep names both, as sign-in would refuse them.
    await sweep(withKeys(bench));
    await expect(sweep(withKeys(phaseOne))).rejects.toThrow(
      "a live key that isn't one of Bench's sessions"
    );
    await expect(sweep(withKeys(bench, bench))).rejects.toThrow(
      "more than one live session"
    );
    await expect(sweep(withKeys(bench, phaseOne))).rejects.toBeInstanceOf(
      TurnkeyDriftError
    );
  });

  test("passes when Turnkey places exactly the saved wallet with this X login, reading only", async () => {
    const { client, calls } = checkClient({});
    await check(client);
    expect(calls.map((call) => call.name)).toEqual([
      "getSubOrgIds",
      "getUsers",
      "getWalletAccounts",
    ]);
    // Found from the address, with the parent organization's key.
    expect(calls[0].input).toMatchObject({
      organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
      filterType: "WALLET_ACCOUNT_ADDRESS",
      filterValue: saved.walletAddress,
    });
    // Then read inside the saved sub-organization, every account of it.
    expect(calls[1].input).toEqual({
      organizationId: saved.turnkeySubOrganizationId,
    });
    expect(calls[2].input).toMatchObject({
      organizationId: saved.turnkeySubOrganizationId,
    });
    expect(calls[2].input.walletId).toBeUndefined();
  });

  test("other chains' accounts don't count", async () => {
    const { client } = checkClient({
      accounts: [
        solanaAccount(),
        solanaAccount({
          walletAccountId: "account-2",
          addressFormat: "ADDRESS_FORMAT_ETHEREUM",
          address: "0x1234",
        }),
      ],
    });
    await check(client);
  });

  test("another OAuth login is a way in Bench didn't make: refused (changed 2026-11-25)", async () => {
    // A second login (Google, say) could open a session without Bench's
    // passkey check, so it is drift now, not something that doesn't count.
    const { client } = checkClient({
      users: [
        {
          oauthProviders: [
            xLogin(),
            {
              ...xLogin("google-sub-1", "Google"),
              issuer: "https://accounts.google.com",
            },
          ],
        },
      ],
    });
    await expect(check(client)).rejects.toBeInstanceOf(TurnkeyDriftError);
  });

  test("follows Turnkey's pages for sub-organizations and accounts", async () => {
    const others = Array.from({ length: 100 }, (_, i) => `org-other-${i}`);
    const { client: twoPagesOfOrgs, calls } = checkClient({
      organizations: (page) =>
        page === 0 ? others : [saved.turnkeySubOrganizationId],
    });
    // 101 sub-organizations hold the address: refused, but only after both pages.
    await expect(check(twoPagesOfOrgs)).rejects.toBeInstanceOf(
      WalletMismatchError
    );
    const subOrgCalls = calls.filter((call) => call.name === "getSubOrgIds");
    expect(subOrgCalls).toHaveLength(2);
    expect(subOrgCalls[1].input.paginationOptions).toEqual({
      limit: "100",
      after: "org-other-99",
    });

    const hundredOtherAccounts = Array.from({ length: 100 }, (_, i) =>
      solanaAccount({
        walletAccountId: `account-eth-${i}`,
        addressFormat: "ADDRESS_FORMAT_ETHEREUM",
        address: `0x${i}`,
      })
    );
    const { client: twoPagesOfAccounts } = checkClient({
      accounts: (page) =>
        page === 0 ? hundredOtherAccounts : [solanaAccount()],
    });
    await check(twoPagesOfAccounts);
  });

  test("takes the X login's subject as Turnkey records it, the id by itself, and as its docs write it, x:<id>", async () => {
    // Read on 2026-12-01 from a sub-organization that a real X sign-in had
    // made: 19 digits and no prefix. Until then only `x:<id>` passed here,
    // and so no real member did.
    const { client: asRecorded } = checkClient({
      users: [{ oauthProviders: [xLogin(xUserId)] }],
    });
    await check(asRecorded);
    const { client: asDocumented } = checkClient({
      users: [{ oauthProviders: [xLogin(`x:${xUserId}`)] }],
    });
    await check(asDocumented);
  });

  const mismatches: [string, ReturnType<typeof checkClient>][] = [
    [
      "no sub-organization holds the address",
      checkClient({ organizations: [] }),
    ],
    [
      "another member's sub-organization holds it (the database pairs this member with another's wallet)",
      checkClient({ organizations: ["org-mira"] }),
    ],
    [
      "two sub-organizations hold it",
      checkClient({
        organizations: [saved.turnkeySubOrganizationId, "org-mira"],
      }),
    ],
    [
      "the X login is another X account's",
      checkClient({ users: [{ oauthProviders: [xLogin("999")] }] }),
    ],
    [
      "the X login is another X account's, in the x: form",
      checkClient({ users: [{ oauthProviders: [xLogin("x:999")] }] }),
    ],
    [
      "the X login's subject only starts with the member's id",
      checkClient({ users: [{ oauthProviders: [xLogin(`${xUserId}0`)] }] }),
    ],
    [
      "the X login's subject is the member's id in another namespace",
      checkClient({ users: [{ oauthProviders: [xLogin(`y:${xUserId}`)] }] }),
    ],
    [
      "the X login has no subject",
      checkClient({ users: [{ oauthProviders: [xLogin("")] }] }),
    ],
    [
      "no X login",
      checkClient({
        users: [{ oauthProviders: [xLogin("google-sub-1", "Google")] }],
      }),
    ],
    ["no user at all", checkClient({ users: [] })],
    [
      "two X logins on one user",
      checkClient({
        users: [{ oauthProviders: [xLogin(), xLogin("x:999")] }],
      }),
    ],
    [
      "two X logins on two users",
      checkClient({
        users: [{ oauthProviders: [xLogin()] }, { oauthProviders: [xLogin()] }],
      }),
    ],
    [
      "a second X login under another provider name",
      checkClient({
        users: [{ oauthProviders: [xLogin(), xLogin("x:999", "Twitter")] }],
      }),
    ],
    ["no Solana account", checkClient({ accounts: [] })],
    [
      "two Solana accounts",
      checkClient({
        accounts: [
          solanaAccount(),
          solanaAccount({
            walletAccountId: "account-2",
            address: "Other1Address",
          }),
        ],
      }),
    ],
    [
      "the Solana account has another address",
      checkClient({ accounts: [solanaAccount({ address: "Other1Address" })] }),
    ],
    [
      "the Solana account is in another wallet",
      checkClient({ accounts: [solanaAccount({ walletId: "wallet-other" })] }),
    ],
    [
      "the account belongs to another organization",
      checkClient({
        accounts: [solanaAccount({ organizationId: "org-mira" })],
      }),
    ],
  ];

  for (const [name, { client }] of mismatches) {
    test(`refuses when ${name}, without naming wallets or accounts`, async () => {
      const error = await check(client).then(
        () => undefined,
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(WalletMismatchError);
      const { message } = error as Error;
      for (const secret of [
        saved.walletAddress,
        saved.turnkeySubOrganizationId,
        saved.turnkeyWalletId,
        xUserId,
        "org-mira",
        "Other1Address",
        "999",
      ]) {
        expect(message).not.toContain(secret);
      }
    });
  }

  test("refuses an incomplete saved wallet before asking Turnkey", async () => {
    for (const [details, id] of [
      [{ ...saved, walletAddress: "" }, xUserId],
      [{ ...saved, turnkeySubOrganizationId: "" }, xUserId],
      [{ ...saved, turnkeyWalletId: "" }, xUserId],
      [saved, ""],
    ] as const) {
      const { client, calls } = checkClient({});
      await expect(check(client, details, id)).rejects.toBeInstanceOf(
        WalletMismatchError
      );
      expect(calls).toEqual([]);
    }
  });
});

describe("nothing in the member's Turnkey organization but what Bench puts there", () => {
  const user = {
    authenticators: [],
    oauthProviders: [{ providerName: "X", subject: "x:1" }],
    apiKeys: [{ expirationSeconds: "2592000" }],
    mfaPolicies: [],
  };

  test("one user, one X login, no authenticator or MFA policy, only expiring keys: fine", () => {
    assertOnlyBenchCredentials([user]);
    assertOnlyBenchCredentials([{ ...user, apiKeys: [] }]);
  });

  test("anything more is a way in Bench didn't make, refused as a wallet mismatch", () => {
    for (const users of [
      [],
      [user, user],
      [{ ...user, authenticators: [{}] }],
      [
        {
          ...user,
          oauthProviders: [...user.oauthProviders, { providerName: "Google" }],
        },
      ],
      [{ ...user, mfaPolicies: [{}] }],
      [{ ...user, apiKeys: [{ expirationSeconds: null }] }],
      [{ ...user, apiKeys: [{}] }],
      [{ ...user, walletAuthenticators: [{}] }],
    ]) {
      expect(() => assertOnlyBenchCredentials(users)).toThrow(
        TurnkeyDriftError
      );
      expect(() => assertOnlyBenchCredentials(users)).toThrow(
        WalletMismatchError
      );
    }
  });

  test("a login with an outside wallet is a way in, named as one", () => {
    expect(() =>
      assertOnlyBenchCredentials([
        { ...user, walletAuthenticators: [{ walletAuthenticatorId: "w" }] },
      ])
    ).toThrow("a login with an outside wallet");
  });

  test("a list the check doesn't know is refused once it holds anything, by its name", () => {
    expect(() =>
      assertOnlyBenchCredentials([{ ...user, passkeyLogins: [{}] }])
    ).toThrow("something Bench doesn't know: passkeyLogins");
    // Empty, it is no way in.
    assertOnlyBenchCredentials([{ ...user, passkeyLogins: [] }]);
  });

  const NOW = Date.UTC(2026, 10, 28);
  /** An API key Turnkey lists, made `daysAgo` days before NOW, lasting `seconds`. */
  const keyOf = (
    seconds: string | null | undefined,
    daysAgo = 1,
    type = "CREDENTIAL_TYPE_LOGIN"
  ) => ({
    apiKeyName: "Login Session",
    expirationSeconds: seconds,
    createdAt: { seconds: String((NOW - daysAgo * DAY) / 1000), nanos: "0" },
    credential: { type },
  });
  const withKeys = (...apiKeys: Record<string, unknown>[]) => [
    { ...user, apiKeys },
  ];

  test("a live key that never expires, or lasts longer than a session can, is a way in (the second review's H-10)", () => {
    assertOnlyBenchCredentials(withKeys(keyOf("2592000")), { now: NOW });
    assertOnlyBenchCredentials(withKeys(keyOf("3600", 0)), { now: NOW });
    for (const [seconds, said] of [
      [null, "never expires"],
      [undefined, "never expires"],
      ["", "never expires"],
      ["0", "never expires"],
      ["-5", "never expires"],
      ["soon", "never expires"],
      ["2592001", "lasts longer than a session"],
      // Ten years, as a read-write session of phase 1 can make one.
      ["315360000", "lasts longer than a session"],
    ] as const)
      expect(() =>
        assertOnlyBenchCredentials(withKeys(keyOf(seconds)), { now: NOW })
      ).toThrow(said);
  });

  test("an expired key is no way in: Turnkey still lists it, and refuses it", () => {
    // Ended a day ago, and one of ten years that ended long ago.
    assertOnlyBenchCredentials(withKeys(keyOf("2592000", 31)), { now: NOW });
    assertOnlyBenchCredentials(
      withKeys(keyOf("315360000", 3660), keyOf("2592000", 31)),
      { now: NOW, maxLiveKeys: 0 }
    );
    // Its last second still counts.
    expect(() =>
      assertOnlyBenchCredentials(
        withKeys({
          ...keyOf("2592000"),
          createdAt: { seconds: String(NOW / 1000 - 2592000 + 1) },
        }),
        { now: NOW, maxLiveKeys: 0 }
      )
    ).toThrow("more than one live session");
    // A listing that doesn't say when a key began counts it as live.
    expect(() =>
      assertOnlyBenchCredentials(withKeys({ expirationSeconds: "315360000" }), {
        now: NOW,
      })
    ).toThrow("lasts longer than a session");
  });

  test("an email or a phone on the user, or a key one of them logs in with, is a way in", () => {
    for (const users of [
      [{ ...user, userEmail: "lena@example.com" }],
      [{ ...user, userPhoneNumber: "+15555550100" }],
      withKeys(keyOf("900", 0, "CREDENTIAL_TYPE_EMAIL_AUTH_KEY_P256")),
      withKeys(keyOf("900", 0, "CREDENTIAL_TYPE_OTP_AUTH_KEY_P256")),
      withKeys(keyOf("900", 0, "CREDENTIAL_TYPE_RECOVER_USER_KEY_P256")),
    ])
      expect(() => assertOnlyBenchCredentials(users, { now: NOW })).toThrow(
        "an email or phone login"
      );
    // Empty, they are none.
    assertOnlyBenchCredentials(
      [{ ...user, userEmail: "", userPhoneNumber: "" }],
      {
        now: NOW,
      }
    );
  });

  test("the record as a real organization's getUsers returns it (2026-11-26) is fine", () => {
    assertOnlyBenchCredentials([
      {
        userId: "u",
        userName: "the member",
        userTags: [],
        authenticators: [],
        oauthProviders: [
          {
            providerName: "X",
            issuer: "http://oidc.turnkey.com/",
            subject: "x:1",
          },
        ],
        apiKeys: [
          {
            apiKeyName: "Login Session - 1795687193",
            expirationSeconds: "2592000",
          },
        ],
        mfaPolicies: [],
        walletAuthenticators: [],
        createdAt: { seconds: "1795687193", nanos: "0" },
        updatedAt: { seconds: "1795687193", nanos: "0" },
      },
    ]);
  });
});
