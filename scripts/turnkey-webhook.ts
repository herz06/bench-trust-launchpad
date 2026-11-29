/**
 * The watcher's webhook endpoint in Bench's parent Turnkey organization
 * (app/lib/server/turnkey-watch.ts; the verification round's R-H-07 and
 * N01-X1): one endpoint of the parent, subscribed to ACTIVITY_UPDATES,
 * receives the activities of every member's sub-organization too.
 *
 *   npm run turnkey:webhook -- --list
 *   npm run turnkey:webhook -- --create https://<Bench's host>/api/turnkey/activity
 *   npm run turnkey:webhook -- --delete <endpoint id>
 *
 * Runs under node with the settings from the environment or .env.local, and
 * the scripts' own Turnkey key (app/lib/server/turnkey-api-key.ts): a
 * webhook endpoint is an activity of the parent organization, so that key's
 * user needs a policy allowing ACTIVITY_TYPE_CREATE_WEBHOOK_ENDPOINT (and
 * DELETE), or the admin makes the endpoint in Turnkey's dashboard instead.
 * Prints the endpoints' ids, addresses and subscriptions; never a key. Exit
 * code 0 when done, 1 on a failure, 2 for a usage error.
 */
import { Turnkey } from "@turnkey/sdk-server";
import { serverEnv } from "../app/lib/server/env";
import { loadTurnkeyApiKey } from "../app/lib/server/turnkey-api-key";

const USAGE =
  "Usage: npm run turnkey:webhook -- --list | --create <https URL> | --delete <endpoint id>";

async function main(argv: readonly string[]): Promise<number> {
  const [mode, value, ...rest] = argv;
  if (
    rest.length > 0 ||
    !(
      (mode === "--list" && value === undefined) ||
      (mode === "--create" && value) ||
      (mode === "--delete" && value)
    )
  ) {
    console.error(USAGE);
    return 2;
  }
  if (serverEnv.TURNKEY_FAKE) {
    console.error(
      "TURNKEY_FAKE is set: the fake organization sends no webhooks."
    );
    return 2;
  }
  if (mode === "--create") {
    let url: URL;
    try {
      url = new URL(value!);
    } catch {
      console.error("The endpoint must be a URL.");
      return 2;
    }
    if (
      url.protocol !== "https:" ||
      !url.pathname.endsWith("/api/turnkey/activity")
    ) {
      console.error(
        "The endpoint must be https, at Bench's /api/turnkey/activity."
      );
      return 2;
    }
  }
  const key = await loadTurnkeyApiKey();
  const api = new Turnkey({
    apiBaseUrl: serverEnv.TURNKEY_API_URL,
    defaultOrganizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
    apiPublicKey: key.publicKey,
    apiPrivateKey: key.privateKey,
  }).apiClient();
  const organizationId = serverEnv.TURNKEY_ORGANIZATION_ID;
  if (mode === "--create") {
    const made = await api.createWebhookEndpoint({
      organizationId,
      name: "Bench watcher",
      url: value!,
      subscriptions: [{ eventType: "ACTIVITY_UPDATES" }],
    });
    console.log(
      `[webhook] made: ${(made as { endpointId?: string }).endpointId ?? "an endpoint"}, ACTIVITY_UPDATES`
    );
  } else if (mode === "--delete") {
    await api.deleteWebhookEndpoint({ organizationId, endpointId: value! });
    console.log(`[webhook] deleted: ${value}`);
  }
  const { webhookEndpoints } = (await api.listWebhookEndpoints({
    organizationId,
  })) as {
    webhookEndpoints?: {
      endpointId: string;
      url: string;
      isActive: boolean;
      subscriptions?: { eventType: string; isActive?: boolean }[];
    }[];
  };
  const endpoints = webhookEndpoints ?? [];
  console.log(
    `[webhook] ${endpoints.length} endpoint(s) in the parent organization`
  );
  for (const endpoint of endpoints)
    console.log(
      `[webhook] ${endpoint.endpointId}: ${endpoint.url} (${endpoint.isActive ? "active" : "paused"}; ${(endpoint.subscriptions ?? []).map((s) => `${s.eventType}${s.isActive === false ? " paused" : ""}`).join(", ") || "no subscription"})`
    );
  return 0;
}

let code = 1;
try {
  code = await main(process.argv.slice(2));
} catch (error) {
  console.error(
    `[webhook] stopped: ${error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : "unknown error"}`
  );
}
process.exit(code);
