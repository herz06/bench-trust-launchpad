"use client";

import { useSession } from "@/app/lib/session/session";
import { AppShell } from "./app-shell";
import { ConnectionsView } from "./connections-view";
import { SignedOutHero } from "./signed-out-hero";

/**
 * The home page: the Connections page for a signed-in member, the invitation
 * to sign in for everyone else.
 */
export function HomeView({
  forceSignedOut = false,
  invite = "",
}: {
  /** The signed-out page whoever is looking: the sign-in's backdrop. */
  forceSignedOut?: boolean;
  /** An X handle the invite field starts with; "" for none. */
  invite?: string;
}) {
  const { me } = useSession();
  return (
    <AppShell view="connect">
      <section role="tabpanel" aria-label="Connections">
        {me && !forceSignedOut ? (
          <ConnectionsView me={me} invite={invite} />
        ) : (
          <SignedOutHero />
        )}
      </section>
    </AppShell>
  );
}
