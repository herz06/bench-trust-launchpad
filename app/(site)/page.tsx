import { redirect } from "next/navigation";
import { HomeView } from "@/app/components/site/home-view";
import { inviteFromLink } from "@/app/lib/connections/screen";
import { loadMe } from "@/app/lib/server/me";

/**
 * The home page: Connections for a member, the invitation to sign in
 * otherwise. `?invite=<X handle>` fills the invite field (a token's page
 * links here for someone who isn't connected with its owner). A member who
 * isn't in the network yet goes straight on to Trade (since 2026-11-30, UI
 * round 10): Connections opens with their first invitation. The member is
 * read once per request (the layout reads the same).
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ invite?: string | string[] }>;
}) {
  const me = await loadMe();
  if (me && !me.network) redirect("/trade");
  const { invite } = await searchParams;
  return <HomeView invite={inviteFromLink(invite)} />;
}
