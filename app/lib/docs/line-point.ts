/**
 * A point of a drawn line, for what sits on it (the token lifecycle's
 * pictures: app/components/site/docs/token-lifecycle.tsx).
 */

/**
 * Where a line is at `x`. A line is a path of the form "M x,y" with curves
 * after it ("C x1,y1 x2,y2 x,y" …) that never goes back from left to right,
 * so in each curve one place alone has that x. Past the line's end, its end.
 */
export function pointAt(line: string, x: number): { x: number; y: number } {
  const n = (line.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const along = (t: number, a: number, b: number, c: number, d: number) => {
    const u = 1 - t;
    return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
  };
  // Each curve: where the last one ended, two handles, and its own end.
  for (let i = 0; i + 7 < n.length; i += 6) {
    const [x0, y0, x1, y1, x2, y2, x3, y3] = n.slice(i, i + 8);
    if (x > x3) continue;
    let from = 0;
    let to = 1;
    for (let step = 0; step < 40; step++) {
      const middle = (from + to) / 2;
      if (along(middle, x0, x1, x2, x3) < x) from = middle;
      else to = middle;
    }
    return { x, y: along((from + to) / 2, y0, y1, y2, y3) };
  }
  return { x, y: n.at(-1) ?? 0 };
}
