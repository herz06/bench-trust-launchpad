/**
 * The relay route's logic: the member comes from the session, must be in the
 * network and must sign in their own browser; dev members only in dev builds.
 * The transactions are real version 1 pull-key transactions.
 */
import { describe, expect, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64Decoder,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
  type Address,
} from "@solana/kit";
import "./test-env";
import { pullKeyTransaction } from "../turnkey/test-transactions";
import {
  handleRelayRequest,
  type RelayHandlerDependencies,
} from "./relay-handler";

const ORIGIN = "http://localhost:3002";
const member = await generateKeyPair();
const memberAddress = await getAddressFromPublicKey(member.publicKey);
const payer = await generateKeyPair();
const payerAddress = await getAddressFromPublicKey(payer.publicKey);

const base64 = (bytes: Uint8Array) => getBase64Decoder().decode(bytes);
const unsigned = await pullKeyTransaction(
  "register",
  memberAddress,
  payerAddress
);
async function signedByMember(bytes: Uint8Array) {
  const transaction = getTransactionDecoder().decode(bytes);
  return new Uint8Array(
    getTransactionEncoder().encode({
      ...transaction,
      signatures: {
        ...transaction.signatures,
        [memberAddress]: await signBytes(
          member.privateKey,
          transaction.messageBytes
        ),
      },
    })
  );
}

function post(body: unknown, origin = ORIGIN) {
  return new Request(`${ORIGIN}/api/pull-keys/relay`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const replacing = await pullKeyTransaction(
  "replace",
  memberAddress,
  payerAddress
);

function deps(overrides: Partial<RelayHandlerDependencies> = {}) {
  const sent: string[] = [];
  const devSigned: string[] = [];
  const told: string[] = [];
  const value: RelayHandlerDependencies = {
    replacementStarted: (memberId) => void told.push(memberId),
    sameOrigin: (request) => request.headers.get("origin") === ORIGIN,
    sessionUser: async () => ({ id: "member-1", xUserId: "x-member-1" }),
    isNetworkMember: async () => true,
    devMembers: async () => ({
      isDevMember: async (id) => id === "00000000-0000-4000-8000-000000000001",
      signAsDevMember: async (_id, _wallet, message) => {
        devSigned.push(_id);
        return signBytes(member.privateKey, message);
      },
    }),
    relay: async () => ({
      memberWallet: async () => memberAddress as Address,
      benchPayer: {
        address: payerAddress,
        sign: (message) => signBytes(payer.privateKey, message),
      },
      rpc: {
        simulate: async () => ({ err: null, logs: [] }),
        send: async (wire) => {
          sent.push(wire);
        },
        confirm: async () => ({ err: null }),
      },
      allow: () => true,
    }),
    ...overrides,
  };
  return { value, sent, devSigned, told };
}

async function errorCode(response: Response) {
  return ((await response.json()) as { error?: { code?: string } }).error?.code;
}

describe("POST /api/pull-keys/relay", () => {
  test("a network member's own signed transaction is relayed", async () => {
    const { value, sent } = deps();
    const response = await handleRelayRequest(
      post({ transaction: base64(await signedByMember(unsigned)) }),
      value
    );
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { signature: string }).signature
    ).toBeTruthy();
    expect(sent).toHaveLength(1);
  });

  test("a replacement that landed is told to the member; no other change is", async () => {
    const replaced = deps();
    const response = await handleRelayRequest(
      post({ transaction: base64(await signedByMember(replacing)) }),
      replaced.value
    );
    expect(response.status).toBe(200);
    expect(replaced.sent).toHaveLength(1);
    expect(replaced.told).toEqual(["member-1"]);

    // Setting up a first passkey is no replacement.
    const registered = deps();
    await handleRelayRequest(
      post({ transaction: base64(await signedByMember(unsigned)) }),
      registered.value
    );
    expect(registered.sent).toHaveLength(1);
    expect(registered.told).toEqual([]);
  });

  test("a replacement that didn't land is told to nobody", async () => {
    for (const rpc of [
      // The program would refuse it.
      {
        simulate: async () => ({ err: "refused", logs: ["Program log: no"] }),
        send: async () => {},
        confirm: async () => ({ err: null }),
      },
      // It was sent and landed with an error.
      {
        simulate: async () => ({ err: null, logs: [] }),
        send: async () => {},
        confirm: async () => ({ err: "failed" }),
      },
      // It couldn't be sent.
      {
        simulate: async () => ({ err: null, logs: [] }),
        send: async () => {
          throw new Error("no connection");
        },
        confirm: async () => ({ err: null }),
      },
    ]) {
      const base = deps();
      const failing = deps({
        relay: async () => ({ ...(await base.value.relay()), rpc }),
      });
      const response = await handleRelayRequest(
        post({ transaction: base64(await signedByMember(replacing)) }),
        failing.value
      );
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(failing.told).toEqual([]);
    }
    // And one from another site, or without a session, never gets that far.
    const elsewhere = deps();
    await handleRelayRequest(
      post(
        { transaction: base64(await signedByMember(replacing)) },
        "https://evil.example"
      ),
      elsewhere.value
    );
    expect(elsewhere.told).toEqual([]);
  });

  test("a dev member's replacement is told to nobody: they have no address", async () => {
    const dev = deps({ sessionUser: async () => null });
    const response = await handleRelayRequest(
      post({
        memberId: "00000000-0000-4000-8000-000000000001",
        transaction: base64(replacing),
      }),
      dev.value
    );
    expect(response.status).toBe(200);
    expect(dev.sent).toHaveLength(1);
    expect(dev.told).toEqual([]);
  });

  test("a signed-in member's unsigned transaction is refused: no server-side signer for them", async () => {
    const { value, sent, devSigned } = deps();
    const response = await handleRelayRequest(
      post({ transaction: base64(unsigned) }),
      value
    );
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe("bad_transaction");
    expect(sent).toHaveLength(0);
    expect(devSigned).toHaveLength(0);
  });

  test("refused before anything is checked: another site, signed out, outside the network", async () => {
    const transaction = base64(await signedByMember(unsigned));
    const crossSite = deps();
    const fromElsewhere = await handleRelayRequest(
      post({ transaction }, "https://evil.example"),
      crossSite.value
    );
    expect(fromElsewhere.status).toBe(403);
    expect(await errorCode(fromElsewhere)).toBe("forbidden");

    const signedOut = deps({ sessionUser: async () => null });
    const noSession = await handleRelayRequest(
      post({ transaction }),
      signedOut.value
    );
    expect(noSession.status).toBe(401);
    expect(await errorCode(noSession)).toBe("signed_out");

    const outsider = deps({ isNetworkMember: async () => false });
    const notInNetwork = await handleRelayRequest(
      post({ transaction }),
      outsider.value
    );
    expect(notInNetwork.status).toBe(403);
    expect(await errorCode(notInNetwork)).toBe("not_in_network");

    for (const { sent } of [crossSite, signedOut, outsider])
      expect(sent).toHaveLength(0);
  });

  test("a dev member's id works only in dev builds, only for dev members, with the dev signer", async () => {
    const transaction = base64(unsigned);
    const devId = "00000000-0000-4000-8000-000000000001";

    const production = deps({ devMembers: async () => null });
    expect(
      (
        await handleRelayRequest(
          post({ memberId: devId, transaction }),
          production.value
        )
      ).status
    ).toBe(400);

    const notDev = deps();
    const unknown = await handleRelayRequest(
      post({ memberId: "00000000-0000-4000-8000-000000000002", transaction }),
      notDev.value
    );
    expect(await errorCode(unknown)).toBe("unknown_member");

    const dev = deps({ sessionUser: async () => null });
    const relayed = await handleRelayRequest(
      post({ memberId: devId, transaction }),
      dev.value
    );
    expect(relayed.status).toBe(200);
    expect(dev.devSigned).toEqual([devId]);
    expect(dev.sent).toHaveLength(1);
  });
});
