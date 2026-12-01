import { publicPath } from "@/app/lib/public-path";
import { Avatar } from "../bench-ui";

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
 * layer for the same reason. What each line shows is said in words, over it
 * and under it, never by its colour alone (the words that stood on the
 * drawings, "Huge pump", "Huge dump" and "Continuous growth", went on
 * 2026-12-01 at the user's word, and the pump moved to the very start).
 *
 * At each drawing's start stand four small round pictures, the tokens it is
 * about (the user, the same day: "add small circles with images in the
 * beginning of the price chart. add 4 for each graph private profile should
 * have just TT in them, the 4 for public profile are attached"): four
 * launches around a public profile, in the pictures the user gave
 * (public/media/lifecycle/), and four trust tokens as the app itself draws
 * one whose owner is hidden: its own circle, "TT" on the token's colour.
 * They say nothing a reader needs read out, so they are decoration to a
 * screen reader.
 *
 * The lines wear a pair of colours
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
  /** The four tokens at the drawing's start: a picture each, or the trust token whose circle the app draws. */
  tokens: readonly ({ picture: `/${string}` } | { token: `TT ${number}` })[];
};

/** Where the tokens' pictures are (the user's four, cut round and small). */
const PICTURES = "/media/lifecycle/";

const LAUNCHES: readonly Launch[] = [
  {
    key: "public",
    title: "Public profile",
    behavior: "Hype-driven",
    shows:
      "The price over time: a huge pump right at the start, when everyone buys in, then a huge dump.",
    // Everyone buys in at once: straight up from the first moment, then
    // straight down, then nothing.
    line: "M0,124 C3,122 6,58 11,24 C13,10 18,7 22,17 C31,42 40,97 66,109 C110,124 215,128 300,129",
    tokens: [
      { picture: `${PICTURES}ansem.webp` },
      { picture: `${PICTURES}trump.webp` },
      { picture: `${PICTURES}believe.webp` },
      { picture: `${PICTURES}friendtech.webp` },
    ],
  },
  {
    key: "private",
    title: "Private profile",
    behavior: "Based on fundamentals",
    shows: "The price over time: continuous growth.",
    // One steady rise.
    line: "M0,120 C60,114 105,98 150,84 C200,68 250,46 300,26",
    // Four tokens whose circles the app colours differently (bench-ui.tsx).
    tokens: [
      { token: "TT 2" },
      { token: "TT 4" },
      { token: "TT 5" },
      { token: "TT 7" },
    ],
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
              <span className="docs-life-tokens" aria-hidden="true">
                {launch.tokens.map((token, index) =>
                  "picture" in token ? (
                    // eslint-disable-next-line @next/next/no-img-element -- a file of the site's own of 2 to 5 KB, shown at 28 px: nothing for next/image to make smaller, and the Docs page's own build has no image server
                    <img
                      key={index}
                      src={publicPath(token.picture)}
                      alt=""
                      width={28}
                      height={28}
                      loading="lazy"
                      decoding="async"
                    />
                  ) : (
                    <Avatar key={index} handle={token.token} size="sm" />
                  )
                )}
              </span>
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
