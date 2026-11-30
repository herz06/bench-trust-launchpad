import { Fragment } from "react";
import {
  EXAMPLE_OPENING,
  EXAMPLE_ORDERS,
  EXAMPLE_START,
  EXAMPLE_STRETCHES,
  EXAMPLE_SUPPLY_PERCENT,
  EXAMPLE_TOKENS,
  EXAMPLE_TOTAL,
} from "@/app/lib/docs/fill-example";

/** Where an amount of the sale sits along the fill, as a share of the whole: "21.05%". */
function along(sol: number): string {
  return `${((sol / EXAMPLE_TOTAL) * 100).toFixed(2)}%`;
}

/** Whole numbers as the app writes them: "739,823". */
function whole(value: number): string {
  return value.toLocaleString("en-US");
}

/**
 * Under 6.2 Trusted Sale: a sale of three orders worked through (UI round 9,
 * 2026-11-30; the user: "add an example for the trusted sale distribution,
 * with refunds etc. just three participants with different trust levels").
 * Its numbers come from app/lib/docs/fill-example.ts, which a test holds to
 * the app's own fill and launch.
 *
 * Each buyer has a lane; along it, the sale grows from 0 to what the launch
 * buys with, in the stretches where the orders still buying share each new
 * SOL equally, and the lane shows what its order bought in each. Then the
 * same in words, and what each order came to.
 */
export function FillExample() {
  const [ben, ana, cleo] = EXAMPLE_ORDERS;
  const [first, second, third] = EXAMPLE_STRETCHES;
  return (
    <figure className="docs-fill">
      <div className="docs-fill-head">
        <b>Example: three orders in one Trusted Sale</b>
        <small>In SOL, for a token that starts at {EXAMPLE_START} SOL</small>
      </div>
      <p>
        {ben.name}, {ana.name} and {cleo.name} are connections of the token
        owner. Each places an order: an amount, and a trust level, the most they
        would trust the owner with in total, which nobody else sees. When the
        owner closes the sale, it fills from 0 upward, each new SOL shared
        equally between the orders still buying.
      </p>
      <div
        className="docs-fill-lanes"
        role="img"
        aria-label={`The sale fills from 0 to ${EXAMPLE_TOTAL} SOL. ${ben.name} buys ${ben.bought}, ${ana.name} ${ana.bought} with ${ana.back} back, ${cleo.name} ${cleo.bought}.`}
      >
        <span className="docs-fill-corner" />
        <div className="docs-fill-stretches" aria-hidden="true">
          {EXAMPLE_STRETCHES.map((stretch) => (
            <span
              key={stretch.from}
              style={{
                left: along(stretch.from),
                width: along(stretch.to - stretch.from),
              }}
            >
              {stretch.buyers.length === 1
                ? `${stretch.buyers[0]} alone`
                : `${stretch.buyers.length} buying`}
            </span>
          ))}
        </div>
        {EXAMPLE_ORDERS.map((order) => (
          <Fragment key={order.name}>
            <div className="docs-fill-who">
              <b>{order.name}</b>
              <small>
                {order.amount}, level {order.level}
              </small>
            </div>
            <div className="docs-fill-track">
              {EXAMPLE_STRETCHES.filter((stretch) =>
                stretch.buyers.includes(order.name)
              ).map((stretch) => (
                <span
                  key={stretch.from}
                  className="docs-fill-seg"
                  style={{
                    left: `calc(${along(stretch.from)} + 1.5px)`,
                    width: `calc(${along(stretch.to - stretch.from)} - 3px)`,
                  }}
                >
                  +{stretch.each}
                </span>
              ))}
              {order.back > 0 && (
                <span
                  className="docs-fill-stop"
                  style={{ left: along(order.level) }}
                >
                  <span className="docs-fill-why">level reached · </span>
                  {order.back} back
                </span>
              )}
            </div>
          </Fragment>
        ))}
        <span />
        <div className="docs-fill-ticks" aria-hidden="true">
          {[0, ...EXAMPLE_STRETCHES.map((stretch) => stretch.to)].map((sol) => (
            <span key={sol} style={{ left: along(sol) }}>
              {sol === EXAMPLE_TOTAL ? `${sol} SOL` : sol}
            </span>
          ))}
        </div>
      </div>
      <ol className="docs-fill-steps">
        <li>
          <b>
            From {first.from} to {first.to}:
          </b>{" "}
          all three buy, {first.each} each. {ben.name}&apos;s order of{" "}
          {ben.amount} is full.
        </li>
        <li>
          <b>
            From {second.from} to {second.to}:
          </b>{" "}
          {ana.name} and {cleo.name} buy, {second.each} each. The sale has
          reached {ana.name}&apos;s trust level of {ana.level}: her order stops
          at {ana.bought}.
        </li>
        <li>
          <b>
            From {third.from} to {third.to}:
          </b>{" "}
          {cleo.name} buys alone, {third.each} more. Her order of {cleo.amount}{" "}
          is full, below her trust level of {cleo.level}.
        </li>
        <li>
          <b>The launch</b> buys with {EXAMPLE_TOTAL} SOL:{" "}
          {whole(EXAMPLE_TOKENS)} tokens, {EXAMPLE_SUPPLY_PERCENT}% of the
          supply. The token opens at a market cap of about {EXAMPLE_OPENING}{" "}
          SOL, and {ana.name} gets her {ana.back} SOL back.
        </li>
      </ol>
      <div className="docs-fill-table">
        <table>
          <thead>
            <tr>
              <th scope="col">Order</th>
              <th scope="col">Bought</th>
              <th scope="col">Back</th>
              <th scope="col">Tokens</th>
              <th scope="col">Average price</th>
            </tr>
          </thead>
          <tbody>
            {EXAMPLE_ORDERS.map((order) => (
              <tr key={order.name}>
                <th scope="row">{order.name}</th>
                <td>{order.bought} SOL</td>
                <td>{order.back > 0 ? `${order.back} SOL` : "—"}</td>
                <td>{whole(order.tokens)}</td>
                <td>{order.averagePrice.toFixed(2)}×</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="docs-fill-note">
        Average price as a multiple of the starting price. The tokens of each
        stretch are shared equally between the orders buying in it, and the
        price rises as the sale grows, so an order that stops early pays less on
        average.
      </p>
    </figure>
  );
}
