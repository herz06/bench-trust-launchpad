import { pointAt } from "@/app/lib/docs/line-point";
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
 * On each line sit small round pictures, the tokens it is about (the user,
 * the same day: "add small circles with images in the beginning of the
 * price chart. add 4 for each graph private profile should have just TT in
 * them, the 4 for public profile are attached", and when they stood beside
 * it: "place the four images in the privacy design on the token graph").
 * Two of each since 2026-12-02 (the user: "remove two TT circles from the
 * privacy graphic, and place the two remaining ones at the start of the
 * curve", and "remove the friend tech and believe logo circles, and place
 * the ansem and trump circles where those two were"): two launches around
 * a public profile, in the pictures the user gave (public/media/lifecycle/),
 * down the dump; and two trust tokens as the app itself draws one whose
 * owner is hidden, its own circle with "TT" on the token's colour, at the
 * start of the rise. Each is placed by where the line is at its moment
 * (`pointAt`), so a picture can't come off a line that is redrawn. They
 * say nothing a reader needs read out, so they are decoration to a screen
 * reader.
 *
 * Under each drawing stands what the buying is based on, by itself (the
 * user: "remove Buying behavior on both sides and place hype etc and
 * fundamentals etc. where they were, so on the left side below the
 * graphics"): the headline's second half says that this is the difference.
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
  /**
   * The tokens on the line, each at its moment (`at`, in the drawing's own
   * measure, left to right): a picture, or the trust token whose circle the
   * app draws.
   */
  tokens: readonly (
    | { at: number; picture: `/${string}` }
    | { at: number; token: `TT ${number}` }
  )[];
};

/** Where the tokens' pictures are (two of the user's four, cut round and small). */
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
    // Down the dump, where Believe's and friend.tech's stood until
    // 2026-12-02 (at 66 and 113), in their order as before.
    tokens: [
      { at: 66, picture: `${PICTURES}ansem.webp` },
      { at: 113, picture: `${PICTURES}trump.webp` },
    ],
  },
  {
    key: "private",
    title: "Private profile",
    behavior: "Based on fundamentals",
    shows: "The price over time: continuous growth.",
    // One steady rise.
    line: "M0,120 C60,114 105,98 150,84 C200,68 250,46 300,26",
    // Two tokens whose circles the app colours differently (bench-ui.tsx),
    // at the start of the rise, as far apart as a phone needs them.
    tokens: [
      { at: 20, token: "TT 2" },
      { at: 56, token: "TT 4" },
    ],
  },
];

/** A length of the drawing as a share of it, for a picture's place. */
const share = (length: number, of: number) =>
  `${((length / of) * 100).toFixed(2)}%`;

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
                {launch.tokens.map((token) => {
                  const point = pointAt(launch.line, token.at);
                  return (
                    <span
                      key={token.at}
                      style={{
                        left: share(point.x, WIDTH),
                        top: share(point.y, HEIGHT),
                      }}
                    >
                      {"picture" in token ? (
                        // eslint-disable-next-line @next/next/no-img-element -- a file of the site's own of 2 to 5 KB, shown at 28 px: nothing for next/image to make smaller, and the Docs page's own build has no image server
                        <img
                          src={publicPath(token.picture)}
                          alt=""
                          width={28}
                          height={28}
                          loading="lazy"
                          decoding="async"
                        />
                      ) : (
                        <Avatar handle={token.token} size="sm" />
                      )}
                    </span>
                  );
                })}
              </span>
              <span className="docs-life-axis is-y">Price</span>
              <span className="docs-life-axis is-x">Time</span>
            </div>
            <p className="docs-life-row">{launch.behavior}</p>
          </div>
        ))}
      </div>
    </figure>
  );
}
