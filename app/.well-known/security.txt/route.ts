import { securityTxt } from "@/app/lib/security-contact";

/**
 * /.well-known/security.txt (RFC 9116): where to report a security weakness
 * in Bench (app/lib/security-contact.ts). Answered afresh on every request,
 * so the date it holds until is always ahead; it reads no setting and no
 * cookie, and says the same to everyone.
 */
export const dynamic = "force-dynamic";

export function GET(): Response {
  return new Response(securityTxt(new Date()), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
