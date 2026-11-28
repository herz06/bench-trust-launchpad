import { describe, expect, test } from "bun:test";
import { turnkeyRefusal } from "./refusals";

// Turnkey's refusals as the two SDKs raise them (refusals.ts): the server's
// as they come, the browser's wrapped by @turnkey/core.

/** As @turnkey/sdk-types' TurnkeyRequestError builds one from a 429's JSON body. */
function requestError(code: number, message: string, details: unknown = null) {
  return Object.assign(
    new Error(
      `Turnkey error ${code}: ${message}${details ? ` (Details: ${JSON.stringify(details)})` : ""}`
    ),
    { name: "TurnkeyRequestError", code, details }
  );
}

/** As @turnkey/core's withTurnkeyErrorHandling wraps a request's error. */
function wrapped(cause: unknown, message = "Failed to sign transaction") {
  return Object.assign(new Error(message), {
    name: "TurnkeyError",
    code: "SIGN_TRANSACTION_ERROR",
    cause,
  });
}

describe("Turnkey's refusals (the verification round's N-01)", () => {
  test("the rate, in every form Turnkey and the SDK give it", () => {
    for (const error of [
      requestError(
        8,
        "Resource exhausted; please wait a minute and try again."
      ),
      requestError(
        14,
        "Too many requests in a short period of time. Please wait a few minutes and try again."
      ),
      requestError(
        14,
        "Too many requests for this type of activity. Please wait a few minutes and try again."
      ),
      requestError(
        8,
        "this sub-organization cannot execute activities because its parent has been rate limited. Please reach out to the Turnkey team (help@turnkey.com) for more information."
      ),
      // Only the detail says it.
      requestError(3, "denied", [
        {
          "@type": "type.googleapis.com/errors.v1.TurnkeyErrorDetail",
          turnkeyErrorCode: "RATE_LIMIT_EXCEEDED",
        },
      ]),
      // A 429 whose body isn't JSON: the SDK throws "<status> <statusText>".
      new Error("429 Too Many Requests"),
      Object.assign(new Error("Request failed"), { statusCode: 429 }),
    ])
      expect(turnkeyRefusal(error)).toBe("rate");
  });

  test("the monthly signing quota, before the rate its words also say", () => {
    for (const error of [
      requestError(
        8,
        "Resource exhausted: Signing is disabled because your organization is over its allotted quota. Please upgrade to a paid plan."
      ),
      requestError(
        8,
        "this sub-organization cannot execute activities because its parent is over its allotted quota. Please reach out to the Turnkey team (help@turnkey.com) for more information."
      ),
      requestError(8, "Resource exhausted", [
        { turnkeyErrorCode: "SIGNING_QUOTA_EXCEEDED" },
      ]),
    ])
      expect(turnkeyRefusal(error)).toBe("quota");
  });

  test("in the browser, behind @turnkey/core's own error, at any depth up to five", () => {
    expect(
      turnkeyRefusal(wrapped(requestError(8, "Resource exhausted; wait")))
    ).toBe("rate");
    expect(
      turnkeyRefusal(
        wrapped(
          wrapped(requestError(8, "over its allotted quota")),
          "Failed to fetch wallets"
        )
      )
    ).toBe("quota");
    let deep: unknown = requestError(8, "Resource exhausted");
    for (let i = 0; i < 5; i++) deep = wrapped(deep);
    expect(turnkeyRefusal(deep)).toBeNull();
  });

  test("neither: a user's own limits, other refusals, other things thrown", () => {
    for (const error of [
      requestError(8, "user has exceeded maximum authenticators"),
      requestError(8, "user has exceeded maximum short-lived api keys"),
      requestError(7, "request not authorized"),
      requestError(16, "could not verify api key signature"),
      new Error("500 Internal Server Error"),
      wrapped(new Error("Failed to fetch")),
      undefined,
      null,
      "429",
      { message: 429 },
    ])
      expect(turnkeyRefusal(error)).toBeNull();
    // A cycle of causes ends.
    const looped: { message: string; cause?: unknown } = { message: "x" };
    looped.cause = looped;
    expect(turnkeyRefusal(looped)).toBeNull();
  });
});
