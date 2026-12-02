"use client";

import { useSession } from "@/app/lib/session/session";
import { AppShell } from "./app-shell";
import { ConnectionsView } from "./connections-view";

/**
 * The home page: the Connections page of a member in the network. The page
 * sends everyone else on to Trade before this is shown
 * (app/(site)/page.tsx), so without a member there is nothing to show: that
 * is the moment between signing out and the browser leaving the page
 * (session.tsx).
 */
export function HomeView({
  invite = "",
}: {
  /** An X handle the invite field starts with; "" for none. */
  invite?: string;
}) {
  const { me } = useSession();
  return (
    <AppShell view="connect" counted="invites">
      <section role="tabpanel" aria-label="Connections">
        {me && <ConnectionsView me={me} invite={invite} />}
      </section>
    </AppShell>
  );
}
