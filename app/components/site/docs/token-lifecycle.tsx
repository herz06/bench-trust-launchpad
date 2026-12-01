/**
 * The token lifecycle, under Preserving Privacy (the user, 2026-12-01: "a
 * side to side comparison for launches with public and with private
 * profiles. public should show huge pump in the start because everyone is
 * buying in, then huge dump. private should be continuous growth. it should
 * be headlined token lifecycle and main difference should be buying
 * behavior, which is based on hype for public and fundamentals for
 * private").
 *
 * A sketch, not data: two price lines side by side, with no scale and no
 * figures, so nothing can be read off it as a number, and it has no hover
 * layer for the same reason. What each line shows is said in words, on it
 * and under it, never by its colour alone. The lines wear a pair of colours
 * of their own (bench.css: --life-public, --life-private; the site's fall
 * and rise in the light theme, a step darker in the dark one, both pairs
 * checked for colour blindness and against their page), and every word a
 * text colour. The drawing stretches with the card and its lines keep their
 * two pixels; the words are the page's own text around it, so they keep
 * their size.
 *
 * For a screen reader the figure is named by its headline, and each drawing
 * is one picture with what it shows as its name; the titles and the row
 * under each are read as they stand.
 */

/** The drawing's own measure: every path below is written in it. */
const WIDTH = 300;
const HEIGHT = 140;

type Launch = {
  key: "public" | "private";
  title: string;
  /** What the buying is based on: the difference the graphic is there to show. */
  behavior: string;
  /** What the drawing shows, for a screen reader. */
  shows: string;
  /** The price over time, left to right. */
  line: string;
  /** The words on the drawing, each where its part of the line is. */
  marks: readonly { text: string; left: string; top: string }[];
};

const LAUNCHES: readonly Launch[] = [
  {
    key: "public",
    title: "Public profile",
    behavior: "Based on hype",
    shows:
      "The price over time: a huge pump at the start, when everyone buys in, then a huge dump.",
    // Everyone buys in at once: straight up, then straight down, then nothing.
    line: "M0,120 C16,118 28,70 38,28 C43,8 51,6 57,20 C68,46 78,96 106,108 C150,122 230,127 300,128",
    marks: [
      { text: "Huge pump", left: "22%", top: "1%" },
      { text: "Huge dump", left: "38%", top: "42%" },
    ],
  },
  {
    key: "private",
    title: "Private profile",
    behavior: "Based on fundamentals",
    shows: "The price over time: continuous growth.",
    // One steady rise.
    line: "M0,120 C60,114 105,98 150,84 C200,68 250,46 300,26",
    marks: [{ text: "Continuous growth", left: "20%", top: "24%" }],
  },
];

export function TokenLifecycle() {
  return (
    <figure className="docs-life" aria-labelledby="docs-life-title">
      <div className="docs-life-head">
        <b id="docs-life-title">Token Lifecycle</b>
        <small>Main difference: buying behavior</small>
      </div>
      <div className="docs-life-grid">
        {LAUNCHES.map((launch) => (
          <div key={launch.key} className={`docs-life-panel is-${launch.key}`}>
            <p className="docs-life-title">
              <i aria-hidden="true" />
              {launch.title}
            </p>
            <div
              className="docs-life-chart"
              role="img"
              aria-label={launch.shows}
            >
              <svg
                viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path
                  className="area"
                  d={`${launch.line} L${WIDTH},${HEIGHT} L0,${HEIGHT} Z`}
                />
                <path
                  className="axis"
                  d={`M0,0 L0,${HEIGHT} L${WIDTH},${HEIGHT}`}
                />
                <path className="line" d={launch.line} />
              </svg>
              {launch.marks.map((mark) => (
                <span
                  key={mark.text}
                  className="docs-life-mark"
                  style={{ left: mark.left, top: mark.top }}
                >
                  {mark.text}
                </span>
              ))}
              <span className="docs-life-axis is-y">Price</span>
              <span className="docs-life-axis is-x">Time</span>
            </div>
            <dl className="docs-life-row">
              <dt>Buying behavior</dt>
              <dd>{launch.behavior}</dd>
            </dl>
          </div>
        ))}
      </div>
    </figure>
  );
}
