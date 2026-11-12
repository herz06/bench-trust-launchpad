import { SettingsView } from "@/app/components/site/settings-view";

export const metadata = { title: "Settings" };

/** A member's settings: their passkeys, their email address and their display name. */
export default function Page() {
  return <SettingsView />;
}
