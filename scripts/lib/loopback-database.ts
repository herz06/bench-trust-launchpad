/**
 * Dev scripts write made-up members, with wallets anyone can derive, into
 * the database they are pointed at (scripts/dev-members.ts, and the scripts
 * acting as generated members: generated-members.ts). So they take only a
 * database on this machine (the second review's H-34): its host is
 * loopback, `localhost`, 127.0.0.0/8 or ::1, written as an address and
 * nothing that resolves elsewhere. No imports, so a script can ask before it
 * loads anything that reads its settings.
 */
import { isIPv4 } from "node:net";

/** Why `url` isn't a database on this machine, or null where it is. Names no part of the URL. */
export function notLoopbackDatabase(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "DATABASE_URL isn't a URL";
  }
  // No host leaves it to PGHOST or a socket's path, neither of which is read here.
  if (host === "")
    return "DATABASE_URL names no host: only one on this machine";
  if (host === "localhost") return null;
  if (isIPv4(host) && host.startsWith("127.")) return null;
  // IPv6, as the URL writes it: ::1, or 127.0.0.0/8 written as IPv6.
  if (host === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host))
    return null;
  return "only a database on this machine (localhost, 127.0.0.1 or ::1): never one with real members";
}
