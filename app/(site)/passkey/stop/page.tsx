import { PasskeyStopView } from "@/app/components/site/passkey-stop-view";

export const metadata = { title: "Stop a new passkey" };

/**
 * Where the mail about a new passkey links to (STOP_PAGE_PATH): any passkey
 * the member already has stops a replacement that waits. It works signed
 * out and never asks for X or a code (app/lib/passkeys/stop-page.ts).
 */
export default function PasskeyStopPage() {
  return <PasskeyStopView />;
}
