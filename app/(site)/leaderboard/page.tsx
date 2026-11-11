import { AppShell } from "@/app/components/site/app-shell";
import { Building } from "@/app/components/site/building";

export const metadata = { title: "Leaderboard" };

export default function Page() {
  return (
    <AppShell view="leaderboard">
      <section role="tabpanel" aria-label="Leaderboard">
        <Building what="The Leaderboard" />
      </section>
    </AppShell>
  );
}
