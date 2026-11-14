/**
 * What a token's image says about its owner's pulls (decided 2026-11-14):
 * a red circle after one pull, a darker red one from the second on, and on
 * hover, in words, how often. Pure, so the image only draws it.
 */

/** The image's words: "Never rugged", "Rugged once", "Rugged twice", "Rugged 3 times". */
export function ruggedLabel(pulls: number): string {
  if (!Number.isSafeInteger(pulls) || pulls <= 0) return "Never rugged";
  if (pulls === 1) return "Rugged once";
  if (pulls === 2) return "Rugged twice";
  return `Rugged ${pulls} times`;
}

/** The circle around the image: none, red after one pull, darker red from the second. */
export function ruggedRing(pulls: number): "none" | "once" | "more" {
  if (!Number.isSafeInteger(pulls) || pulls <= 0) return "none";
  return pulls === 1 ? "once" : "more";
}
