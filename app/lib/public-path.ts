/**
 * The address of a file under `public/` as this build serves it.
 *
 * The app serves `public/` from the site's root. The public Docs page
 * (`next.config.ts`, the docs build) lives under `/docs`, and Next puts that
 * prefix on its own files only: a plain `src` or `poster` has to carry it
 * itself. The build sets `NEXT_PUBLIC_BASE_PATH`; the app leaves it unset.
 */
export const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";

export function publicPath(path: `/${string}`): string {
  return `${BASE_PATH}${path}`;
}
