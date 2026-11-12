import { HomeView } from "@/app/components/site/home-view";
import { inviteFromLink } from "@/app/lib/connections/screen";

/**
 * The home page: Connections for a member, the invitation to sign in
 * otherwise. `?invite=<X handle>` fills the invite field (a token's page
 * links here for someone who isn't connected with its owner).
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ invite?: string | string[] }>;
}) {
  const { invite } = await searchParams;
  return <HomeView invite={inviteFromLink(invite)} />;
}
