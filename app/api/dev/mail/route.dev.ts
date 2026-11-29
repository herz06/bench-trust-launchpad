import { serverEnv } from "@/app/lib/server/env";
import { devMailOutbox } from "@/app/lib/server/mail-outbox.dev";

export const dynamic = "force-dynamic";

/**
 * Dev builds only (`*.dev.ts`): the mails this server kept instead of
 * sending them, because it has no key of Resend's (mail-outbox.dev.ts). The
 * newest 50, newest first: where the code that confirms an email address is
 * read while trying out a sign-up.
 *
 *   GET /api/dev/mail → { mails: [{ to, subject, text, html, kind? }] }
 *
 * Real mails never appear here: with a key they go to Resend and are kept
 * nowhere. Production has no such route.
 */
export async function GET() {
  if (!serverEnv.DEV_MOCKS) return new Response("Not found", { status: 404 });
  return Response.json(
    { mails: devMailOutbox.newest() },
    { headers: { "cache-control": "no-store" } }
  );
}
