import { describe, expect, test } from "bun:test";
import { deleteSessionKeyAtTurnkey } from "./client";

const KEY = `02${"ab".repeat(32)}`;

function fakeClient(options: { fail?: "session" | "list" | "delete" } = {}) {
  const deleted: unknown[] = [];
  const client = {
    getSession: async () => {
      if (options.fail === "session") throw new Error("no session");
      return { publicKey: KEY, userId: "user-1", organizationId: "org-1" };
    },
    httpClient: {
      getApiKeys: async () => {
        if (options.fail === "list") throw new Error("refused");
        return {
          apiKeys: [
            {
              apiKeyId: "other",
              credential: { publicKey: `03${"cd".repeat(32)}` },
            },
            { apiKeyId: "own", credential: { publicKey: KEY } },
          ],
        };
      },
      deleteApiKeys: async (input: unknown) => {
        if (options.fail === "delete") throw new Error("refused");
        deleted.push(input);
        return {};
      },
    },
  };
  return {
    client: client as unknown as Parameters<
      typeof deleteSessionKeyAtTurnkey
    >[0],
    deleted,
  };
}

describe("sign-out deletes the session's own key at Turnkey", () => {
  test("its own key, and no other", async () => {
    const { client, deleted } = fakeClient();
    await deleteSessionKeyAtTurnkey(client);
    expect(deleted).toEqual([
      { userId: "user-1", apiKeyIds: ["own"], organizationId: "org-1" },
    ]);
  });

  test("whatever Turnkey answers, sign-out goes on", async () => {
    for (const fail of ["session", "list", "delete"] as const) {
      const { client } = fakeClient({ fail });
      await deleteSessionKeyAtTurnkey(client);
    }
  });
});
