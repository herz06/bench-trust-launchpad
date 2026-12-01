"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

type Part = "token" | "owner" | "liquidity" | "traders";
/** Money moving (teal) or what links the owner to the token and its money (grey). */
type Kind = "money" | "link";
type Direction = "up" | "down" | "left" | "right";

interface Head {
  x: number;
  y: number;
  direction: Direction;
}

interface Edge {
  kind: Kind;
  path: string;
  heads: Head[];
}

interface Label {
  kind: Kind;
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
  lines: string[];
  /** On its line rather than beside it: the page's color around the letters parts the line. */
  onLine?: boolean;
}

/** The four parts of the user's sketch, where it has them: the token on top, the owner left, the traders right, the liquidity below. */
const PARTS: { key: Part; label: string }[] = [
  { key: "token", label: "Trust Token" },
  { key: "owner", label: "Owner" },
  { key: "liquidity", label: "Liquidity" },
  { key: "traders", label: "Traders" },
];

/** The labels' widths at 15 px (Inter, semibold), measured in the browser: what the icons are placed by until the page has measured its own. */
const LABEL_WIDTHS: Record<Part, number> = {
  token: 77.6,
  owner: 44.7,
  liquidity: 57.4,
  traders: 51.2,
};

/** Below this width the boxes are smaller and without icons, and the middle label takes two lines. */
const NARROW = 520;
const ICON = 20;
const ICON_GAP = 8;
/** What the sketch's four words say, for a screen reader. */
const DESCRIPTION =
  "The trust token represents its owner. Traders buy and sell it: their money flows into its liquidity, and out of it when they sell. The owner has access to that liquidity.";

/**
 * The concept paper's "GRAPHIC", under The Missing Piece (UI round 7,
 * 2026-11-24): the user's sketch of the model, its four parts and the words
 * between them, drawn with the arrows the paragraph after it describes (the
 * user: "transform this graphic into nice looking one and complete it with
 * arrows/connections base on the logic"). The trust token represents the
 * owner; traders buy and sell it; their money flows into its liquidity, and
 * out of it when they sell; the owner has access to that liquidity. Teal is
 * where money moves, grey what ties the owner to it; colors are bench.css's
 * variables, in both themes. The traders' arrow points at the token alone
 * (the user, 2026-12-01: "the arrow from traders to trust token should only
 * go to the trust token not double sided"; it had a head at each end), and
 * the token's box reads "Trust Token" since that day.
 *
 * Drawn at the width it has, as the fee model is, so its text keeps its
 * size on a phone.
 */
export function MissingPiece() {
  const box = useRef<HTMLDivElement>(null);
  const labels = useRef<Partial<Record<Part, SVGTextElement | null>>>({});
  const [width, setWidth] = useState(640);
  const [labelWidths, setLabelWidths] = useState(LABEL_WIDTHS);
  const wide = width >= NARROW;

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.max(280, Math.round(entry.contentRect.width)))
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The icons stand left of the labels, the two centered in the box together: measured once the page's font is in.
  useEffect(() => {
    if (!wide) return;
    let live = true;
    void document.fonts.ready.then(() => {
      if (!live) return;
      const measured = { ...LABEL_WIDTHS };
      for (const { key } of PARTS) {
        const length = labels.current[key]?.getComputedTextLength() ?? 0;
        if (length > 0) measured[key] = Math.round(length * 10) / 10;
      }
      setLabelWidths((current) =>
        PARTS.every(({ key }) => current[key] === measured[key])
          ? current
          : measured
      );
    });
    return () => {
      live = false;
    };
  }, [wide]);

  const drawing = layout(width);
  const { size, at } = drawing;

  return (
    <figure className="docs-piece">
      <div ref={box}>
        <svg
          className={wide ? undefined : "narrow"}
          viewBox={`0 0 ${width} ${drawing.height}`}
          width="100%"
          height={drawing.height}
          role="img"
          aria-label={DESCRIPTION}
        >
          {drawing.edges.map((edge, index) => (
            <g key={index}>
              <path className={`piece-edge ${edge.kind}`} d={edge.path} />
              {edge.heads.map((head, number) => (
                <polygon
                  key={number}
                  className={`piece-head ${edge.kind}`}
                  points={arrowhead(head, drawing.head)}
                />
              ))}
            </g>
          ))}
          {drawing.labels.map((label, index) => (
            <text
              key={index}
              className={`piece-label ${label.kind}${label.onLine ? " on-line" : ""}`}
              x={label.x}
              y={label.y}
              textAnchor={label.anchor}
            >
              {label.lines.map((line, number) => (
                <tspan key={number} x={label.x} dy={number === 0 ? 0 : 14}>
                  {line}
                </tspan>
              ))}
            </text>
          ))}
          {PARTS.map(({ key, label }) => {
            const center = at[key];
            const content = ICON + ICON_GAP + labelWidths[key];
            const left = center.x - content / 2;
            return (
              <g
                key={key}
                className={key === "token" ? "piece-part is-token" : "piece-part"}
              >
                <rect
                  x={center.x - size.width / 2}
                  y={center.y - size.height / 2}
                  width={size.width}
                  height={size.height}
                  rx={size.radius}
                />
                {wide && (
                  <g
                    className="piece-icon"
                    transform={`translate(${left} ${center.y - ICON / 2}) scale(${ICON / 24})`}
                  >
                    {ICONS[key]}
                  </g>
                )}
                <text
                  ref={(element) => {
                    labels.current[key] = element;
                  }}
                  x={wide ? left + ICON + ICON_GAP : center.x}
                  y={center.y + (wide ? 5 : 4.5)}
                  textAnchor={wide ? "start" : "middle"}
                >
                  {label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </figure>
  );
}

/**
 * Where everything goes at a width: the parts in a diamond, as the sketch
 * has them; the arrows bent at a right angle (rounded) from the owner and
 * the traders to the token and the liquidity, and straight between those
 * two; each label over or under its arrow, on the outside, and the middle
 * one on its arrow.
 */
function layout(width: number) {
  const wide = width >= NARROW;
  const size = wide
    ? { width: 156, height: 48, radius: 12 }
    : { width: 100, height: 40, radius: 10 };
  const height = wide ? 300 : 248;
  const head = wide ? { length: 8, half: 4.5 } : { length: 7, half: 4 };
  /** Between an arrow's tip and the box it points at. */
  const gap = 4;
  /** The radius of a bent arrow's corner. */
  const bend = wide ? 12 : 10;
  const inset = 2;
  const x = {
    left: inset + size.width / 2,
    middle: width / 2,
    right: width - inset - size.width / 2,
  };
  const rowY = wide ? 48 : 36;
  const y = { top: rowY, middle: height / 2, bottom: height - rowY };
  const at: Record<Part, { x: number; y: number }> = {
    token: { x: x.middle, y: y.top },
    owner: { x: x.left, y: y.middle },
    liquidity: { x: x.middle, y: y.bottom },
    traders: { x: x.right, y: y.middle },
  };
  // The token and the liquidity share a column, the owner and the traders a row.
  const middleLeft = x.middle - size.width / 2;
  const middleRight = x.middle + size.width / 2;
  const sideTop = y.middle - size.height / 2;
  const sideBottom = y.middle + size.height / 2;
  // A line ends where its arrowhead starts, so the two never overlap.
  const tip = gap + head.length;

  const edges: Edge[] = [
    {
      // The trust token represents the owner.
      kind: "link",
      path: `M${middleLeft} ${y.top}H${x.left + bend}Q${x.left} ${y.top} ${x.left} ${y.top + bend}V${sideTop - tip}`,
      heads: [{ x: x.left, y: sideTop - gap, direction: "down" }],
    },
    {
      // The owner has access to the liquidity.
      kind: "link",
      path: `M${x.left} ${sideBottom}V${y.bottom - bend}Q${x.left} ${y.bottom} ${x.left + bend} ${y.bottom}H${middleLeft - tip}`,
      heads: [{ x: middleLeft - gap, y: y.bottom, direction: "right" }],
    },
    {
      // Traders buy and sell the token: one arrow, from the traders to the token.
      kind: "money",
      path: `M${x.right} ${sideTop}V${y.top + bend}Q${x.right} ${y.top} ${x.right - bend} ${y.top}H${middleRight + tip}`,
      heads: [{ x: middleRight + gap, y: y.top, direction: "left" }],
    },
    {
      // What they pay flows into the liquidity, and out of it when they sell.
      kind: "money",
      path: `M${x.middle} ${y.top + size.height / 2 + tip}V${y.bottom - size.height / 2 - tip}`,
      heads: [
        { x: x.middle, y: y.top + size.height / 2 + gap, direction: "up" },
        { x: x.middle, y: y.bottom - size.height / 2 - gap, direction: "down" },
      ],
    },
  ];

  // Baselines: over a line, and under one (the line, the space, the letters' height).
  const over = y.top - (wide ? 9 : 8);
  const under = y.bottom + (wide ? 19 : 17);
  const labels: Label[] = wide
    ? [
        {
          kind: "link",
          x: (x.left + middleLeft) / 2,
          y: over,
          anchor: "middle",
          lines: ["represents"],
        },
        {
          kind: "money",
          x: (middleRight + x.right) / 2,
          y: over,
          anchor: "middle",
          lines: ["$ buy/sell"],
        },
        {
          kind: "link",
          x: (x.left + middleLeft) / 2,
          y: under,
          anchor: "middle",
          lines: ["has access to"],
        },
        {
          kind: "money",
          x: x.middle,
          y: y.middle + 4.5,
          anchor: "middle",
          lines: ["$ flows in/flows out"],
          onLine: true,
        },
      ]
    : [
        {
          kind: "link",
          x: middleLeft - 6,
          y: over,
          anchor: "end",
          lines: ["represents"],
        },
        {
          kind: "money",
          x: middleRight + 6,
          y: over,
          anchor: "start",
          lines: ["$ buy/sell"],
        },
        {
          kind: "link",
          x: middleLeft - 6,
          y: under,
          anchor: "end",
          lines: ["has access to"],
        },
        {
          kind: "money",
          x: x.middle,
          y: y.middle - 3,
          anchor: "middle",
          lines: ["$ flows in/", "flows out"],
          onLine: true,
        },
      ];

  return { height, size, head, at, edges, labels };
}

/** A filled arrowhead with its tip at the point. */
function arrowhead(
  { x, y, direction }: Head,
  { length, half }: { length: number; half: number }
): string {
  switch (direction) {
    case "down":
      return `${x},${y} ${x - half},${y - length} ${x + half},${y - length}`;
    case "up":
      return `${x},${y} ${x - half},${y + length} ${x + half},${y + length}`;
    case "left":
      return `${x},${y} ${x + length},${y - half} ${x + length},${y + half}`;
    case "right":
      return `${x},${y} ${x - length},${y - half} ${x - length},${y + half}`;
  }
}

/** The parts' icons, drawn on 24 × 24 and shown at 20: a coin with Bench's mark, a person, a drop, two people. */
const ICONS: Record<Part, ReactNode> = {
  token: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.6v8.8M8.2 9.8l7.6 4.4M8.2 14.2l7.6-4.4" />
    </>
  ),
  owner: (
    <>
      <circle cx="12" cy="8" r="3.7" />
      <path d="M4.8 20c.4-3.9 3.4-6.6 7.2-6.6s6.8 2.7 7.2 6.6" />
    </>
  ),
  liquidity: (
    <>
      <path d="M12 3.4c3.3 4.3 6.3 7.6 6.3 11.1a6.3 6.3 0 0 1-12.6 0c0-3.5 3-6.8 6.3-11.1Z" />
      <path d="M9.2 14.8a2.9 2.9 0 0 0 2.6 2.8" />
    </>
  ),
  traders: (
    <>
      <circle cx="9" cy="8.5" r="3.3" />
      <path d="M2.9 19.6c.3-3.4 2.9-5.8 6.1-5.8s5.8 2.4 6.1 5.8" />
      <path d="M15.4 5.4a3.2 3.2 0 0 1 0 6.3" />
      <path d="M17.6 14.2c2 .7 3.3 2.7 3.5 5.4" />
    </>
  ),
};
