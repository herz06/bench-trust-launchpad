const X_IMAGE_HOSTS = new Set(["pbs.twimg.com", "abs.twimg.com"]);

/**
 * The pictures to try, best first. X hands out a 48px `_normal` image, so ask for its 200px
 * version and keep the original in case that size doesn't exist.
 */
export function avatarSources(url: string | null | undefined): string[] {
  if (!url) return [];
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
