import { notFound } from "next/navigation";
import { TokenView } from "@/app/components/site/token-view";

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
  searchParams,
}: {
  params: Promise<{ number: string }>;
  searchParams: Promise<{ from?: string | string[] }>;
}) {
  const { number } = await params;
  if (!/^[1-9][0-9]{0,8}$/.test(number)) notFound();
  // Where the back link leads: the page the visitor came from.
  const { from } = await searchParams;
  return (
    <TokenView
      number={Number(number)}
      from={
        from === "connect" || from === "profile" || from === "portfolio"
          ? from
          : "trade"
      }
    />
  );
}
