/**
 * What Bench asks a browser for when it makes a passkey: ES256, a
 * discoverable passkey that always asks for the member's PIN or
 * biometrics, kept on the device itself by default (decided 2026-11-14),
 * and nothing that would keep a browser without such a place on its device
 * from offering what it has.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createPasskey } from "./webauthn";

const real = {
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
};

/** A browser whose passkey prompt the member cancels, after its request was read. */
function browserThatCancels() {
  const asked: CredentialCreationOptions[] = [];
  Object.defineProperty(globalThis, "window", {
    value: { PublicKeyCredential: class {} },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: {
      credentials: {
        create: async (options: CredentialCreationOptions) => {
          asked.push(options);
          throw new DOMException("cancelled", "NotAllowedError");
        },
      },
    },
    configurable: true,
    writable: true,
  });
  return asked;
}

afterEach(() => {
  for (const [name, descriptor] of Object.entries(real)) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
});

describe("the passkey a browser is asked for", () => {
  test("kept on the device by default, as a hint and not a rule", async () => {
    const asked = browserThatCancels();
    await expect(
      createPasskey({ rpId: "localhost", userName: "@herz0g" })
    ).rejects.toThrow("The passkey prompt was cancelled or timed out");
    expect(asked).toHaveLength(1);
    const publicKey = asked[0]
      .publicKey as PublicKeyCredentialCreationOptions & {
      hints?: string[];
    };
    expect(publicKey.hints).toEqual(["client-device"]);
    // No hard limit to the device: a browser without a place there, a
    // phone or a security key still works.
    expect(publicKey.authenticatorSelection?.authenticatorAttachment).toBe(
      undefined
    );
  });

  test("ES256, discoverable, and always the member's PIN or biometrics", async () => {
    const asked = browserThatCancels();
    await createPasskey({ rpId: "localhost", userName: "@herz0g" }).catch(
      () => {}
    );
    const publicKey = asked[0].publicKey!;
    expect(publicKey.pubKeyCredParams).toEqual([
      { type: "public-key", alg: -7 },
    ]);
    expect(publicKey.authenticatorSelection).toMatchObject({
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    });
    expect(publicKey.rp.id).toBe("localhost");
  });
});
