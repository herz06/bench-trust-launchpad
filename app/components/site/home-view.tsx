"use client";

import { useSession } from "@/app/lib/session/session";
import { AppShell } from "./app-shell";
import { Building } from "./building";
import { SignedOutHero } from "./signed-out-hero";

/**
 * The home page: the Connections page for a signed-in member, the invitation
 * to sign in for everyone else.
 */
export function HomeView({
  forceSignedOut = false,
}: {
  /** The signed-out page whoever is looking: the sign-in's backdrop. */
  forceSignedOut?: boolean;
}) {
  const { me } = useSession();
  return (
    <AppShell view="connect">
      <section role="tabpanel" aria-label="Connections">
        {me && !forceSignedOut ? (
          <Building what="The Connections page" />
        ) : (
          <SignedOutHero />
        )}
      </section>
    </AppShell>
  );
}
