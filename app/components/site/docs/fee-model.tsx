"use client";

import { useEffect, useRef, useState } from "react";
import {
  FEE_SPLIT,
  START_FEE_BPS,
  feeLabel,
  feeSteps,
  shareOfTradeLabel,
} from "@/app/lib/docs/fee-model";

const STEPS = feeSteps();
/** The axis: 100 SOL to 150,000 SOL of market cap, on a log scale, so every step shows. */
const MIN_CAP = 100;
const MAX_CAP = 150_000;
/** The fee axis: up to 1.6%, so the start's 1.50% has room above it. */
const MAX_FEE_BPS = 160;
const FEE_TICKS = [25, 50, 75, 100, 125, 150];
const CAP_TICKS = [100, 1_000, 10_000, 100_000];
/** Where the slider starts: 10,000 SOL of market cap. */
const START_POSITION = 0.63;
const SLIDER_STEPS = 1_000;
/** The parts of each fee, from the base of a step up: Bench, Meteora, the owner on top. */
const STACK = ["bench", "meteora", "owner"] as const;

const shareOf = (key: (typeof STACK)[number]) =>
  FEE_SPLIT.find((part) => part.key === key)?.share ?? 0;

/** The market cap at a slider position from 0 to 1, on the log scale. */
function capAt(position: number): number {
  const [low, high] = [Math.log10(MIN_CAP), Math.log10(MAX_CAP)];
  return 10 ** (low + position * (high - low));
}

/** The step a market cap is in: the last that starts at or below it. */
function stepAt(cap: number) {
  let current = STEPS[0];
  for (const step of STEPS) if (step.fromMarketCapSol <= cap) current = step;
  return current;
}

/** A market cap in the sentence and the table: whole under 1,000, to the 10 under 10,000, to the 100 above. */
const capText = (cap: number) => {
  const unit = cap < 1_000 ? 1 : cap < 10_000 ? 10 : 100;
  return `${(Math.round(cap / unit) * unit).toLocaleString("en-US")} SOL`;
};
const tickText = (cap: number) =>
  cap >= 1_000 ? `${cap / 1_000}K SOL` : `${cap} SOL`;

/**
 * The concept paper's "FEE MODEL", drawn as the user's picture has it
 * (2026-11-23, after a static graphic: "this is the way I wanted the fee
 * model"): the fee's steps over the market cap on a log scale, each step
 * split into who gets what (Bench at the base, Meteora, the token owner on
 * top), and a slider that moves a line along the market cap and says the
 * fee and each part there. Numbers from app/lib/docs/fee-model.ts; colors
 * are bench.css's `--fee-*` variables, in both themes. A table carries the
 * same figures for screen readers.
 */
export function FeeModel() {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [position, setPosition] = useState(START_POSITION);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.max(280, Math.round(entry.contentRect.width)))
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const narrow = width < 480;
  const height = narrow ? 220 : 280;
  const pad = { left: narrow ? 42 : 50, right: 10, top: 12, bottom: 26 };
  const plotWidth = width - pad.left - pad.right;
  const base = height - pad.bottom;
  const plotHeight = base - pad.top;
  const x = (cap: number) =>
    pad.left +
    ((Math.log10(cap) - Math.log10(MIN_CAP)) /
      (Math.log10(MAX_CAP) - Math.log10(MIN_CAP))) *
      plotWidth;
  const y = (bps: number) => base - (bps / MAX_FEE_BPS) * plotHeight;

  const cap = capAt(position);
  const current = stepAt(cap);
  const markerX = x(cap);

  return (
    <figure className="docs-fees" aria-labelledby="docs-fees-title">
      <div className="docs-fees-head">
        <b id="docs-fees-title">The fee falls as a token grows</b>
        <small>Back to {feeLabel(START_FEE_BPS)} after a pull</small>
      </div>
      <p className="docs-fees-now" aria-live="polite">
        At <b>{capText(cap)}</b> of market cap the fee is{" "}
        <b>{feeLabel(current.feeBps)}</b>:{" "}
        {shareOfTradeLabel(current.feeBps, shareOf("owner"))} to the token
        owner, {shareOfTradeLabel(current.feeBps, shareOf("meteora"))} to
        Meteora and {shareOfTradeLabel(current.feeBps, shareOf("bench"))} to
        Bench.
      </p>
      <div className="docs-fee-chart" ref={box} aria-hidden="true">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          width="100%"
          height={height}
        >
          {FEE_TICKS.map((tick) => (
            <g key={tick}>
              <line
                className="grid"
                x1={pad.left}
                x2={width - pad.right}
                y1={y(tick)}
                y2={y(tick)}
              />
              <text
                className="tick"
                x={pad.left - 8}
                y={y(tick)}
                textAnchor="end"
                dominantBaseline="middle"
              >
                {feeLabel(tick)}
              </text>
            </g>
          ))}
          {STEPS.map((step, index) => {
            const left = x(Math.max(step.fromMarketCapSol, MIN_CAP));
            const right = x(STEPS[index + 1]?.fromMarketCapSol ?? MAX_CAP);
            // A hairline of the surface between steps, as the picture has.
            const stepWidth = Math.max(0.5, right - left - 1);
            let below = 0;
            return (
              <g key={step.step}>
                {STACK.map((part) => {
                  const top = below + step.feeBps * shareOf(part);
                  const rect = (
                    <rect
                      key={part}
                      className={part}
                      x={left}
                      width={stepWidth}
                      y={y(top)}
                      height={y(below) - y(top)}
                    />
                  );
                  below = top;
                  return rect;
                })}
              </g>
            );
          })}
          <line className="axis" x1={pad.left} x2={width - pad.right} y1={base} y2={base} />
          {CAP_TICKS.map((tick, index) => (
            <text
              key={tick}
              className="tick"
              x={x(tick)}
              y={height - 6}
              textAnchor={index === 0 ? "start" : "middle"}
            >
              {tickText(tick)}
            </text>
          ))}
          <line
            className="marker"
            x1={markerX}
            x2={markerX}
            y1={pad.top}
            y2={base}
          />
          <circle
            className="marker-dot"
            cx={markerX}
            cy={y(current.feeBps)}
            r={6}
          />
        </svg>
      </div>
      <label className="docs-fee-slider">
        <span>Market cap</span>
        <input
          type="range"
          min={0}
          max={SLIDER_STEPS}
          value={Math.round(position * SLIDER_STEPS)}
          aria-valuetext={`${capText(cap)}, fee ${feeLabel(current.feeBps)}`}
          onChange={(event) =>
            setPosition(Number(event.target.value) / SLIDER_STEPS)
          }
        />
      </label>
      <ul className="docs-fee-legend">
        {[...STACK].reverse().map((key) => {
          const part = FEE_SPLIT.find((one) => one.key === key);
          if (!part) return null;
          return (
            <li key={key}>
              <i className={`docs-fee-key ${key}`} aria-hidden="true" />
              <span>{part.who}</span>
              <b>{Math.round(part.share * 100)}%</b>
            </li>
          );
        })}
      </ul>

      {/* For screen readers only: a box of 1 px that clips what it holds (bench.css gives every table a minimum width). */}
      <div className="docs-sr">
      <table>
        <caption>The fee on buys and sells, by market cap</caption>
        <thead>
          <tr>
            <th scope="col">From a market cap of</th>
            <th scope="col">Fee</th>
            <th scope="col">Token owner</th>
            <th scope="col">Meteora</th>
            <th scope="col">Bench</th>
          </tr>
        </thead>
        <tbody>
          {STEPS.map((step) => (
            <tr key={step.step}>
              <td>{capText(step.fromMarketCapSol)}</td>
              <td>{feeLabel(step.feeBps)}</td>
              <td>{shareOfTradeLabel(step.feeBps, shareOf("owner"))}</td>
              <td>{shareOfTradeLabel(step.feeBps, shareOf("meteora"))}</td>
              <td>{shareOfTradeLabel(step.feeBps, shareOf("bench"))}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </figure>
  );
}
