/**
 * A token's 7-day line as an SVG draws it (the Trade page's 7d column and
 * My Portfolio's Last 7 Days): the points spread evenly over the width, the
 * lowest price at the bottom and the highest at the top, with a margin of
 * 2 so the line's own width isn't cut off. Pure, so the component only draws it.
 */
export type SparkShape = {
  /** The line, as an SVG path. */
  line: string;
  /** The line closed down to the bottom: the area under it. */
  area: string;
  /** Where the line ends: its newest point. */
  end: readonly [number, number];
  /** Whether the newest price is at least the oldest: the line's colour. */
  rising: boolean;
};

/** The shape of `series` (oldest first) in a box of `width` × `height`; null for fewer than two usable points. */
export function sparkShape(
  series: readonly number[] | null | undefined,
  width: number,
  height: number
): SparkShape | null {
  const values = (series ?? []).filter((value) => Number.isFinite(value));
  if (values.length < 2 || !(width > 0) || !(height > 4)) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min;
  const points = values.map((value, index) => {
    const x = (index / (values.length - 1)) * width;
    // A flat line sits in the middle.
    const y =
      span === 0
        ? height / 2
        : height - 2 - ((value - min) / span) * (height - 4);
    return [x, y] as const;
  });
  const line = points
    .map(
      ([x, y], index) => `${index ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`
    )
    .join("");
  return {
    line,
    area: `${line}L${width} ${height}L0 ${height}Z`,
    end: points[points.length - 1],
    rising: values[values.length - 1] >= values[0],
  };
}
