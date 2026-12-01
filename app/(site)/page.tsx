import { redirect } from "next/navigation";
import { HomeView } from "@/app/components/site/home-view";
import { inviteFromLink } from "@/app/lib/connections/screen";
import { loadMe } from "@/app/lib/server/me";

/**
 * The home page: Connections, for a member of the network. Everyone else
 * goes straight on to Trade:
 *
 * - a visitor who isn't signed in (the user, 2026-12-01: "the capital
 *   market for people page can be deleted, visitors should land on the trade
 *   page directly"; until then they got an invitation to sign in here);
 * - a member who isn't in the network yet (since 2026-11-30, UI round 10):
 *   Connections opens with their first invitation.
 *
 * For both the header's Connections tab is locked and says why
 * (app-shell.tsx). `?invite=<X handle>` fills the invite field (a token's
 * page links here for someone who isn't connected with its owner). The
 * member is read once per request (the layout reads the same).
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ invite?: string | string[] }>;
}) {
  const me = await loadMe();
  if (!me || !me.network) redirect("/trade");
  const { invite } = await searchParams;
  return <HomeView invite={inviteFromLink(invite)} />;
}
