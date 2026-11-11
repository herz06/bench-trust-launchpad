import { notFound } from "next/navigation";

/**
 * Every address no other page answers. With a root layout for the real pages
 * and another for the dev pages, Next has no single layout to draw its own
 * "not found" in, so this page hands such addresses to the site's
 * (not-found.tsx).
 */
export default function Missing() {
  notFound();
}
