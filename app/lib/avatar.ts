import { publicPath } from "./public-path";

const X_IMAGE_HOSTS = new Set(["pbs.twimg.com", "abs.twimg.com"]);

/**
 * Where the site keeps pictures of its own: the made-up members of the Docs
 * page's previews (public/media/pfp; the user, 2026-12-01: "add images to
 * all pfps"). A member's picture is X's, by its full address; these are the
 * only ones taken by their path.
 */
export const OWN_PICTURES = "/media/pfp/";
const OWN_PICTURE = /^[a-z0-9-]+\.svg$/;

/** The address of one of the site's own pictures, by its name: "/media/pfp/mira.svg" (under "/docs" on the public Docs page). */
export function ownPicture(name: string): string {
  return publicPath(`${OWN_PICTURES}${name}.svg`);
}

function isOwnPicture(url: string): boolean {
  const folder = publicPath(OWN_PICTURES);
  return url.startsWith(folder) && OWN_PICTURE.test(url.slice(folder.length));
}

/**
 * The pictures to try, best first. X hands out a 48px `_normal` image, so ask for its 200px
 * version and keep the original in case that size doesn't exist.
 */
export function avatarSources(url: string | null | undefined): string[] {
  if (!url) return [];
  if (isOwnPicture(url)) return [url];
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return [];
  }
  if (!X_IMAGE_HOSTS.has(parsed.hostname)) return [url];
  const larger = url.replace(/_normal(\.[a-z0-9]+)?(?=$|\?)/i, "_200x200$1");
  return larger === url ? [url] : [larger, url];
}
