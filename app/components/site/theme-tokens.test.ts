import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import ts from "typescript";
import { CHART_BACKGROUND } from "../../lib/market/chart-theme";

/**
 * The site's two themes (dark mode since 2026-11-23): every color is a
 * variable in bench.css's two theme blocks, and nothing else names a color
 * of its own, so every page follows the switch. Checked here:
 *
 * - every variable has a value in both themes;
 * - outside the two blocks, the stylesheets name only variables;
 * - the components and pages name no color of their own, but for the few in
 *   ALLOWLIST, each kept on purpose;
 * - the dark theme's text, rings and lines stand out from what they sit on,
 *   by the ratios in DARK_PAIRS. Light mode isn't held to them: some of its
 *   labels are under 4.5:1 by design.
 */

const ROOT = path.resolve(import.meta.dir, "../../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const BENCH_CSS = "app/(site)/bench.css";
const SITE_CSS = "app/(site)/site.css";

/**
 * The dark theme's pairs, to tune its values against: each color of a row,
 * on each surface of the row, at least that contrast (WCAG 2.x, from 1 to
 * 21). A translucent color is laid on its surface first; "a over b" is a
 * translucent surface a laid on b. 7 is WCAG's AAA for text, 4.5 its AA, 3
 * its AA for large text and for what isn't text (rings, focus).
 */
const DARK_PAIRS = `
  what                 | at least | colors                                    | on
  text                 | 7        | --ink, --fg                               | --bg, --raised, --mint, --surface, --surface-2
  text                 | 7        | --ink, --fg                               | --soft, --soft2, --chip, --field, --seg-on
  secondary text       | 4.5      | --ink70, --ink60, --muted                 | --bg, --raised, --mint, --soft, --soft2, --chip, --field
  quiet text           | 4.5      | --ink55, --ink45, --tracktext, --faint    | --bg, --raised, --mint, --soft, --chip
  placeholders         | 3        | --ink30                                   | --bg, --raised, --field
  disabled             | 2.5      | --ink25                                   | --bg
  colored text         | 4.5      | --teal-text, --brand-text, --brand-strong | --bg, --raised, --mint, --field
  colored text         | 4.5      | --up, --down, --warn, --fail, --error     | --bg, --raised, --mint, --field
  a live pill          | 4.5      | --teal-text                               | --live-soft over --bg
  the copied sign      | 4.5      | --teal-text                               | --ok-soft over --bg
  a warning            | 4.5      | --warn                                    | --warn-soft over --bg, --note-bg over --bg
  on an ink fill       | 7        | --on-ink                                  | --ink
  on a colored fill    | 4.5      | --on-color                                | --brand, --teal, --red, --sell, --sell-hover, --fail-fill
  the docs' fee marks  | 3        | --fee-meteora, --fee-owner, --fee-bench   | --bg
  the docs' lifecycle  | 3        | --life-public, --life-private             | --bg
  the toast            | 7        | --bg                                      | --fg
  over a picture       | 4.5      | --over-pic-fg                             | --over-pic over --raised
  rings and focus      | 3        | --brand, --teal, --teal-text              | --bg
  rings and focus      | 3        | --pulled, --pulled-more, --closing        | --bg
  the two pulled rings | 1.4      | --pulled                                  | --pulled-more
  lines                | 1.25     | --ink10, --line                           | --bg
  lines                | 1.2      | --ink10, --line                           | --raised
  scrollbars at rest   | 2        | --scroll-thumb                            | --bg, --raised
  scrollbars in use    | 3        | --scroll-thumb-hover                      | --bg, --raised
`;

/** The 10 colors of the avatars' circles (bench-ui.tsx: `hues`). */
const AVATAR_HUES = [
  "#008B7F",
  "#0E6E68",
  "#1F5F7A",
  "#3D6B4F",
  "#6B5A2E",
  "#5B3F6E",
  "#7A3F45",
  "#2F4F6F",
  "#14706B",
  "#456B2F",
];

/**
 * The raw colors the components keep on purpose: each snippet, exactly as
 * written, and how many times it appears in its file outside comments. A
 * new raw color can't hide behind an entry: its count changes.
 */
const ALLOWLIST: {
  file: string;
  snippet: string;
  count: number;
  why: string;
}[] = [
  ...AVATAR_HUES.map((hue) => ({
    file: "app/components/site/bench-ui.tsx",
    snippet: `"${hue}"`,
    count: 1,
    why: "an avatar's circle: its initials are white on it in both themes",
  })),
  {
    file: "app/components/site/deposit-dialog.tsx",
    snippet: 'bgColor="#ffffff"',
    count: 1,
    why: "the QR code's quiet zone: dark on white in both themes, so every scanner reads it",
  },
  {
    file: "app/components/site/deposit-dialog.tsx",
    snippet: 'fgColor="#002B2F"',
    count: 1,
    why: "the QR code's modules, dark on white in both themes",
  },
  {
    file: "app/components/site/deposit-dialog.tsx",
    snippet: "bg-white",
    count: 1,
    why: "the QR code's tile: white in both themes, as its quiet zone",
  },
  {
    file: "app/components/site/transaction-popup.tsx",
    snippet: 'stroke="white"',
    count: 2,
    why: "the tick and the X, drawn on colored circles",
  },
  {
    file: "app/components/site/ui/responsive-dialog.tsx",
    snippet: "bg-white/65",
    count: 1,
    why: "a drawer's handle, over a picture",
  },
];

/** CSS's named colors (CSS Color 4), without transparent and currentColor: those are fine. */
const NAMED_COLORS = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black
  blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse
  chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan
  darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta
  darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
  darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink
  deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen
  fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey
  honeydew hotpink indianred indigo ivory khaki lavender lavenderblush
  lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow
  lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen
  lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime
  limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid
  mediumpurple mediumseagreen mediumslateblue mediumspringgreen
  mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
  navajowhite navy oldlace olive olivedrab orange orangered orchid
  palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff
  peru pink plum powderblue purple rebeccapurple red rosybrown royalblue
  saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue
  slateblue slategray slategrey snow springgreen steelblue tan teal thistle
  tomato turquoise violet wheat white whitesmoke yellow yellowgreen`.split(
    /\s+/
  )
);

/**
 * A hex color; not an entity (`&#123;`), a URL's fragment or a `url(#id)`.
 * Here and below, `_` is a space, as in Tailwind's arbitrary values.
 */
const HEX =
  /(?<![a-z\d&#/.?=%-]|url\(\s*["']?)#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})(?![a-z\d-])/gi;
/** A color function: rgb(), hsl() and the newer notations. */
const COLOR_FUNCTION =
  /(?<![a-z\d-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([^)]*\)?/gi;

/** Tailwind's own colors (v4.3's palette names, white and black). */
const PALETTE =
  "slate|gray|zinc|neutral|stone|taupe|mauve|mist|olive|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
/** Tailwind's utilities that take a color. */
const UTILITY =
  "bg|text|border(?:-[xytrblse])?|ring(?:-offset)?|outline|fill|stroke|divide|from|via|to|placeholder|decoration|caret|accent|shadow|inset-shadow|inset-ring|drop-shadow|text-shadow";
/**
 * A utility with one of Tailwind's colors: `bg-white`, `border-white/70`,
 * `text-gray-500`. A palette name without a shade (group 1) is a color only
 * when site.css doesn't name one of its own so.
 */
const TAILWIND_COLOR = new RegExp(
  `(?<![\\w-])(?:${UTILITY})-(?:white|black|(?:${PALETTE})-(?:50|[1-9]00|950)|(${PALETTE}))(?:/(?:[\\d.]+|\\[[^\\]]*\\]|\\([^)]*\\)))?(?![\\w-])`,
  "g"
);
/** A Tailwind arbitrary value, `[…]`: CSS, with `_` for spaces. */
const ARBITRARY = /\[([^\]\s]+)\]/g;
/** Attributes and style properties whose string is a CSS color or holds one. */
const COLOR_OWNER =
  /^(?:fill|stroke|background.*|border.*|outline.*|box-?shadow|text-?shadow|.*color)$/i;

/** `text` with [start, end) turned to spaces: positions and line numbers stay where they were. */
const blank = (text: string, start: number, end: number) =>
  text.slice(0, start) +
  text.slice(start, end).replace(/[^\n]/g, " ") +
  text.slice(end);

/** A stylesheet with its comments blanked. */
const withoutComments = (css: string) =>
  css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));

const lineAt = (text: string, at: number) =>
  text.slice(0, at).split("\n").length;

/**
 * The named colors in a piece of CSS, outside its quoted strings: names as
 * values, not inside names (`white-space`, `--teal`) or functions (`tan()`).
 * `_` parts words, as in Tailwind's arbitrary values.
 */
const namedColorsIn = (css: string) =>
  [
    ...css
      .replace(/(["'])(?:\\.|(?!\1).)*\1/g, (quoted) =>
        " ".repeat(quoted.length)
      )
      .matchAll(/(?<![#a-z\d-])[#a-z\d-]+(?![#a-z\d(-])/gi),
  ].filter((name) => NAMED_COLORS.has(name[0].toLowerCase()));

interface Block {
  start: number;
  end: number;
  vars: Map<string, string>;
}

/**
 * One theme's block in bench.css: light is the `:root{…}` right after the
 * comment `/* theme: light *\/`, dark is `:root[data-theme="dark"]{…}`,
 * right after a comment that starts `/* theme: dark`. Its variables by
 * name; a later one wins, as in CSS.
 */
function themeBlock(css: string, theme: "light" | "dark"): Block {
  const code = withoutComments(css);
  let start: number;
  if (theme === "light") {
    const marker = "/* theme: light */";
    const at = css.indexOf(marker);
    const root =
      at < 0 ? null : /^\s*:root\s*\{/.exec(css.slice(at + marker.length));
    if (!root)
      throw new Error(`${BENCH_CSS}: no ":root{" right after "${marker}"`);
    start = at + marker.length + root[0].indexOf(":root");
  } else {
    const root = /:root\[data-theme=(["']?)dark\1\]\s*\{/.exec(code);
    if (!root)
      throw new Error(`${BENCH_CSS}: no :root[data-theme="dark"] block`);
    start = root.index;
    const before = css.slice(0, start).trimEnd();
    const comment = before.slice(before.lastIndexOf("/*"));
    if (!comment.startsWith("/* theme: dark") || !comment.endsWith("*/"))
      throw new Error(
        `${BENCH_CSS}: the dark block comes right after a comment starting "/* theme: dark"`
      );
  }
  const open = code.indexOf("{", start);
  const close = code.indexOf("}", open);
  const vars = new Map<string, string>();
  for (const declaration of code.slice(open + 1, close).split(";")) {
    const found = /^\s*(--[\w-]+)\s*:\s*([\s\S]*?)\s*$/.exec(declaration);
    if (found) vars.set(found[1], found[2]);
  }
  return { start, end: close + 1, vars };
}

/** A stylesheet's declarations that name a raw color, as "file:line: declaration". */
function rawColorsInCss(file: string, code: string): string[] {
  const found = new Set<string>();
  for (const declaration of code.matchAll(/[-\w]+\s*:\s*([^;{}]*)(?=[;}])/g)) {
    const value = declaration[1];
    const at = declaration.index + declaration[0].length - value.length;
    for (const hit of [
      ...value.matchAll(HEX),
      ...value.matchAll(COLOR_FUNCTION),
      ...namedColorsIn(value),
    ])
      found.add(
        `${file}:${lineAt(code, at + hit.index)}: ${declaration[0].replace(/\s+/g, " ").trim()}`
      );
  }
  return [...found];
}

/**
 * The components and pages: app/components/site/, app/(site)/ and the chart
 * they share with the dev pages, without tests. The dev pages (app/dev/,
 * app/components/theme-toggle.tsx) and the mail's HTML
 * (app/lib/server/mailer.ts) keep colors of their own.
 */
function componentFiles(): string[] {
  const found = ["app/components/token-chart.tsx"];
  const walk = (directory: string) => {
    for (const name of readdirSync(path.join(ROOT, directory))) {
      const file = `${directory}/${name}`;
      if (statSync(path.join(ROOT, file)).isDirectory()) walk(file);
      else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
        found.push(file);
    }
  };
  walk("app/components/site");
  walk("app/(site)");
  return found.sort();
}

const isTemplatePart = (node: ts.Node) =>
  ts.isTemplateHead(node) ||
  ts.isTemplateMiddle(node) ||
  ts.isTemplateTail(node);

/** Whether an expression's value is its parent's value: through parentheses, `as`, `{…}`, either side of `?:`, `||`, `??`, `&&` and `+`; not a condition or a comparison. */
function passesOn(value: ts.Node): boolean {
  const parent = value.parent;
  if (ts.isConditionalExpression(parent)) return parent.condition !== value;
  if (ts.isBinaryExpression(parent))
    return [
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.QuestionQuestionToken,
      ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.PlusToken,
    ].includes(parent.operatorToken.kind);
  return (
    ts.isParenthesizedExpression(parent) ||
    ts.isAsExpression(parent) ||
    ts.isJsxExpression(parent)
  );
}

/** The attribute or property a string is the value of (`fill="…"`, `color: "…"`); "" for none. */
function ownerOf(node: ts.Node): string {
  let value = node;
  if (ts.isTemplateHead(node)) value = node.parent;
  else if (isTemplatePart(node)) value = node.parent.parent;
  while (passesOn(value)) value = value.parent;
  const parent = value.parent;
  if (ts.isJsxAttribute(parent)) return parent.name.getText();
  if (
    ts.isPropertyAssignment(parent) &&
    parent.initializer === value &&
    (ts.isIdentifier(parent.name) || ts.isStringLiteral(parent.name))
  )
    return parent.name.text;
  return "";
}

/** A module's name in an import or export: a path, not a class. */
const isModuleName = (node: ts.Node) =>
  ts.isImportDeclaration(node.parent) ||
  ts.isExportDeclaration(node.parent) ||
  ts.isExternalModuleReference(node.parent) ||
  (ts.isCallExpression(node.parent) &&
    node.parent.expression.kind === ts.SyntaxKind.ImportKeyword);

interface Hit {
  at: number;
  end: number;
  shown: string;
}

/**
 * The raw colors in a source's strings (JSX text and comments aren't
 * looked at): hex colors and color functions anywhere in a string,
 * Tailwind's own colors in a class, named colors in an arbitrary value
 * (`shadow-[…]`) and in the value of a color attribute or style property
 * (`fill="white"`, `color: "black"`). Hex in an `href`, `to`, `id` or
 * `htmlFor` is an anchor.
 */
function rawColorsIn(sf: ts.SourceFile, ownColors: Set<string>): Hit[] {
  const hits: Hit[] = [];
  const add = (at: number, length: number, shown: string) =>
    hits.push({ at, end: at + length, shown });
  const visit = (node: ts.Node) => {
    if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        isTemplatePart(node)) &&
      !isModuleName(node)
    ) {
      // Between the quotes, the backticks, `}` and `${`.
      const start = node.getStart(sf) + 1;
      const end =
        node.getEnd() -
        (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) ? 2 : 1);
      const content = sf.text.slice(start, end);
      const owner = ownerOf(node);
      if (!/^(?:href|to|id|htmlFor)$/.test(owner))
        for (const hex of content.matchAll(HEX))
          add(start + hex.index, hex[0].length, hex[0]);
      for (const call of content.matchAll(COLOR_FUNCTION))
        add(start + call.index, call[0].length, call[0]);
      for (const utility of content.matchAll(TAILWIND_COLOR))
        if (!utility[1] || !ownColors.has(utility[1]))
          add(start + utility.index, utility[0].length, utility[0]);
      for (const value of content.matchAll(ARBITRARY))
        for (const name of namedColorsIn(value[1]))
          add(start + value.index + 1 + name.index, name[0].length, value[0]);
      if (COLOR_OWNER.test(owner))
        for (const name of namedColorsIn(content))
          add(
            start + name.index,
            name[0].length,
            `${owner}=${sf.text.slice(start - 1, end + 1)}`
          );
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** Where a source's comments are, as [start, end) pairs: the trivia before every token. */
function commentsOf(sf: ts.SourceFile): [number, number][] {
  const found: [number, number][] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) return;
    for (const range of [
      ...(ts.getLeadingCommentRanges(sf.text, node.getFullStart()) ?? []),
      ...(ts.getTrailingCommentRanges(sf.text, node.getFullStart()) ?? []),
    ])
      found.push([range.pos, range.end]);
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return found;
}

const allowKey = ({ file, snippet }: { file: string; snippet: string }) =>
  `${file}: ${snippet}`;

/** Every component's raw colors outside the allowlist, as "file:line: snippet", and how often each allowlisted snippet was found. */
function scanComponents() {
  const ownColors = new Set(
    [...read(SITE_CSS).matchAll(/--color-([\w-]+)\s*:/g)].map((m) => m[1])
  );
  const raw: string[] = [];
  const counts: Record<string, number> = Object.fromEntries(
    ALLOWLIST.map((entry) => [allowKey(entry), 0])
  );
  for (const file of componentFiles()) {
    const sf = ts.createSourceFile(
      file,
      read(file),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const comments = commentsOf(sf);
    const allowed: [number, number][] = [];
    for (const entry of ALLOWLIST.filter((entry) => entry.file === file))
      for (
        let at = sf.text.indexOf(entry.snippet);
        at >= 0;
        at = sf.text.indexOf(entry.snippet, at + 1)
      )
        if (!comments.some(([start, end]) => at >= start && at < end)) {
          counts[allowKey(entry)]++;
          allowed.push([at, at + entry.snippet.length]);
        }
    for (const hit of rawColorsIn(sf, ownColors))
      if (!allowed.some(([start, end]) => hit.at >= start && hit.end <= end))
        raw.push(
          `${file}:${sf.getLineAndCharacterOfPosition(hit.at).line + 1}: ${hit.shown}`
        );
  }
  return { raw, counts };
}

type Rgba = [r: number, g: number, b: number, a: number];

/** A color as the theme blocks write one: #rgb, #rrggbb (also with alpha), rgb()/rgba(), transparent, or var() of another; null for anything else (a shadow, currentColor). */
function parseColor(
  value: string,
  vars: Map<string, string>,
  seen: string[] = []
): Rgba | null {
  const text = value.trim();
  const reference = /^var\(\s*(--[\w-]+)\s*\)$/.exec(text);
  if (reference) {
    const target = vars.get(reference[1]);
    if (target === undefined || seen.includes(reference[1])) return null;
    return parseColor(target, vars, [...seen, reference[1]]);
  }
  if (text.toLowerCase() === "transparent") return [0, 0, 0, 0];
  const hex = /^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.exec(text);
  if (hex) {
    const digits =
      hex[1].length <= 4
        ? [...hex[1]].map((digit) => digit + digit).join("")
        : hex[1];
    const byte = (i: number) => parseInt(digits.slice(2 * i, 2 * i + 2), 16);
    return [byte(0), byte(1), byte(2), digits.length === 8 ? byte(3) / 255 : 1];
  }
  const rgb =
    /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+)(%?)\s*)?\)$/i.exec(
      text
    );
  if (rgb)
    return [
      Number(rgb[1]),
      Number(rgb[2]),
      Number(rgb[3]),
      rgb[4] === undefined ? 1 : Number(rgb[4]) / (rgb[5] ? 100 : 1),
    ];
  return null;
}

/** `top` laid over `under`: source-over, in sRGB 0–255. */
function over([r, g, b, a]: Rgba, [R, G, B, A]: Rgba): Rgba {
  const alpha = a + A * (1 - a);
  if (alpha === 0) return [0, 0, 0, 0];
  const mix = (top: number, bottom: number) =>
    (top * a + bottom * A * (1 - a)) / alpha;
  return [mix(r, R), mix(g, G), mix(b, B), alpha];
}

/** WCAG 2.x relative luminance of an opaque color. */
function luminance([r, g, b]: Rgba) {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** WCAG 2.x contrast ratio of two opaque colors, from 1 to 21. */
function contrast(one: Rgba, other: Rgba) {
  const [light, dark] = [luminance(one), luminance(other)].sort(
    (x, y) => y - x
  );
  return (light + 0.05) / (dark + 0.05);
}

/** DARK_PAIRS, one pair per color and surface. */
function darkPairs() {
  const list = (cell: string) => cell.split(",").map((item) => item.trim());
  const [, ...rows] = DARK_PAIRS.split("\n").filter((row) => row.trim());
  return rows.flatMap((row) => {
    const cells = row.split("|").map((cell) => cell.trim());
    const min = Number(cells[1]);
    if (cells.length !== 4 || !(min > 0))
      throw new Error(
        `DARK_PAIRS: a row isn't what | at least | colors | on: ${row}`
      );
    return list(cells[2]).flatMap((color) =>
      list(cells[3]).map((surface) => ({ what: cells[0], min, color, surface }))
    );
  });
}

describe("the site's two themes", () => {
  test("every color variable has a value in both themes", () => {
    const css = read(BENCH_CSS);
    const light = [...themeBlock(css, "light").vars.keys()];
    const dark = [...themeBlock(css, "dark").vars.keys()];
    expect({
      "missing in dark": light.filter((name) => !dark.includes(name)),
      "missing in light": dark.filter((name) => !light.includes(name)),
    }).toEqual({ "missing in dark": [], "missing in light": [] });
  });

  test("outside the two blocks, the stylesheets name only variables", () => {
    const css = read(BENCH_CSS);
    let code = withoutComments(css);
    for (const block of [themeBlock(css, "light"), themeBlock(css, "dark")])
      code = blank(code, block.start, block.end);
    expect([
      ...rawColorsInCss(BENCH_CSS, code),
      ...rawColorsInCss(SITE_CSS, withoutComments(read(SITE_CSS))),
    ]).toEqual([]);
  });

  test("the embedded charts are drawn on the cards' colour, --bg, in each theme", () => {
    // The charts' addresses name their colours (chart-theme.ts): they are
    // the token page's cards' (the user, 2026-12-03: "card's background so
    // the chart blends into the page").
    const css = read(BENCH_CSS);
    const bg = (theme: "light" | "dark") =>
      themeBlock(css, theme).vars.get("--bg")?.toUpperCase();
    const fromCss: Record<string, string | undefined> = {
      light: bg("light"),
      dark: bg("dark"),
    };
    expect(fromCss).toEqual({ ...CHART_BACKGROUND });
  });
});

describe("the components and pages", () => {
  let scanned: ReturnType<typeof scanComponents> | undefined;
  const scan = () => (scanned ??= scanComponents());

  test("name no color of their own, but for the allowlist's", () => {
    expect(scan().raw).toEqual([]);
  });

  test("keep each allowlisted color as often as the allowlist says", () => {
    expect(scan().counts).toEqual(
      Object.fromEntries(
        ALLOWLIST.map((entry) => [allowKey(entry), entry.count])
      )
    );
  });
});

describe("the dark theme's contrast", () => {
  test("the math gives WCAG's known values", () => {
    const white: Rgba = [255, 255, 255, 1];
    expect(contrast([0, 0, 0, 1], white)).toBeCloseTo(21, 9);
    expect(contrast([118, 118, 118, 1], white)).toBeCloseTo(4.54, 2);
    expect(over([0, 0, 0, 0.5], white)).toEqual([127.5, 127.5, 127.5, 1]);
    expect(parseColor("#0a1", new Map())).toEqual([0, 170, 17, 1]);
    expect(parseColor("rgba(0,43,47,.7)", new Map())).toEqual([0, 43, 47, 0.7]);
    expect(parseColor("var(--a)", new Map([["--a", "#00000080"]]))).toEqual([
      0,
      0,
      0,
      128 / 255,
    ]);
  });

  test("text, rings and lines stand out from what they sit on", () => {
    const vars = themeBlock(read(BENCH_CSS), "dark").vars;
    const color = (name: string): Rgba => {
      const value = vars.get(name);
      const parsed = value === undefined ? null : parseColor(value, vars);
      if (!parsed)
        throw new Error(
          `DARK_PAIRS names ${name}: the dark block ${value === undefined ? "has no such variable" : `gives it no color (${value})`}`
        );
      return parsed;
    };
    const surfaceOf = (spec: string) => {
      const layers = spec.split(/\s+over\s+/).map(color);
      let surface = layers[layers.length - 1];
      if (surface[3] < 1)
        throw new Error(
          `DARK_PAIRS: the last surface of "${spec}" isn't opaque`
        );
      for (let i = layers.length - 2; i >= 0; i--)
        surface = over(layers[i], surface);
      return surface;
    };
    const failing: string[] = [];
    for (const { what, min, color: name, surface } of darkPairs()) {
      const under = surfaceOf(surface);
      const ratio = contrast(over(color(name), under), under);
      if (ratio < min)
        failing.push(
          `${name} on ${surface}: ${(Math.floor(ratio * 100) / 100).toFixed(2)}, needs ${min} (${what})`
        );
    }
    expect(failing).toEqual([]);
  });
});
