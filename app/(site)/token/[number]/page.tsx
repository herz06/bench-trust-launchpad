import { notFound } from "next/navigation";
import { AppShell } from "@/app/components/site/app-shell";
import { Building } from "@/app/components/site/building";

/** A token's page, by its number: `TT 12` is /token/12. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ number: string }>;
}) {
  const { number } = await params;
  // The number only: who is behind a token is never part of a page's title.
  return { title: /^[1-9][0-9]{0,8}$/.test(number) ? `TT ${number}` : "Token" };
}

export default async function Page({
  params,
}: {
  params: Promise<{ number: string }>;
}) {
  const { number } = await params;
  if (!/^[1-9][0-9]{0,8}$/.test(number)) notFound();
  return (
    <AppShell view="token" tab="trade">
      <section aria-label="Token">
        <Building what={`The page of TT ${number}`} />
      </section>
    </AppShell>
  );
}
