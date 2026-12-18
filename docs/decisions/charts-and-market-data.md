> **Decision record, not a build instruction.** Kept to show why Bench embeds another site's chart (Birdeye's until 2026-12-14, GeckoTerminal's since) and keeps no candles of its own. Build from `docs-index.md` (steps 8 and 61) and `creator-withdrawal-model.md`.

# Charts and market data

> **Status: DECIDED 2026-11-10.** The chart is Birdeye's embedded widget. Price, market cap and "trusted with" are read from the chain and shown in dollars by default. A pull is shown in lists, not on the chart. Bench follows no swaps and keeps no candles.
>
> **Changed 2026-11-11:** a token's row and the head of its page show a pull as a red circle around the owner's image, with no number and no time beside it. The token's history still lists each pull. The prototype UI's 7-day line, 24h change, 24h volume and Trending filter are left out for now, since Bench follows no swaps; that is to be decided before mainnet, with Birdeye's answers (section 7).
>
> **Changed 2026-12-02:** the 24h change, 24h volume and 7-day line (built 2026-11-14 from Birdeye's API) come from GeckoTerminal through CoinGecko's API, on CoinGecko's Analyst plan: Birdeye's API has no figures for a token whose pool is DLMM Pro's. The chart stays Birdeye's widget (`docs-index.md`, step 9, "Changed 2026-12-02"). The same day the SOL/USD rate moved to CoinGecko's API as well, on the same plan: asked once a minute, it would have used up Birdeye's free allowance within the week. SOL's price by the hour, for the trades' dollars, stays Birdeye's (`docs-index.md`, step 41).
>
> **Changed 2026-12-14:** the chart is GeckoTerminal's, embedded as Birdeye's was, and SOL's price by the hour comes from CoinGecko's API. Birdeye's chart and its hourly prices stay as one server setting, `MARKET_DATA_SOURCE=birdeye` (`docs-index.md`, step 61). Offered beside it, and not taken: candles drawn on Bench's own page from GeckoTerminal's API (section 6), which would mark the pulls. Of section 4, a pull still can't be marked, GeckoTerminal learns what Birdeye did, and it too can change or withdraw its chart; a new token's chart is there within a minute, not minutes. Birdeye's API, which had nothing for DLMM Pro pools on 2 December, has their candles since the 3rd (seen 2026-12-14).

---

## 1. What was needed

- A chart for every live token.
- Live numbers: price and market cap, in dollars and in SOL, and "trusted with".
- The owner's pull visible to everyone once it has landed.
- As little of our own machinery as possible: the original step 8 was an indexer that follows every DAMM v2 swap and builds candles from them.

---

## 2. The options

TradingView and Birdeye are two different things. TradingView makes the chart itself: its free widgets show only TradingView's own symbols, so not our tokens, while its chart libraries draw whatever candles they are handed. Birdeye is a data provider: a candle API that covers DAMM v2 pools on mainnet, and a ready-made chart that can be embedded as an iframe.

| | Birdeye's embedded widget | TradingView's chart on our page, candles from a data API | Our own candles from swap events |
|---|---|---|---|
| What we build | One component | The chart's controls, an API client with a cache and a spending cap, a second source for devnet | An indexer that follows every swap, its storage, and a worker that keeps running |
| The pull on the chart | No: nobody can add a marker to an iframe | Yes: event marks are a standard feature | Yes |
| On devnet | Nothing | Through Meteora's data API, which serves devnet | Yes |
| Running cost | None | A Birdeye plan that grows with traffic | RPC and a worker |

---

## 3. The decision

1. **Chart:** Birdeye's embedded widget, pinned to the token's own pool.
2. **The pull:** shown in lists. A token's row carries the number of pulls and the time of the last one, both straight from its launch record (changed 2026-11-11: the row shows a red circle around the owner's image whenever that number is above 0, and neither the number nor the time). A token's history lists each pull with its time and the SOL paid, from the record Bench keeps of its own program's events.
3. **Numbers:** price, market cap and "trusted with" are read from the pool and the owner's position on the chain. They are exact, right the moment a pull lands, and they work on devnet.
4. **Dollars first:** every figure is given in dollars and in SOL, and dollars are what is shown by default. The SOL/USD rate comes from Birdeye's API. Without a rate only the SOL figure is given, labelled as SOL.

Why the embed: it is the least work and costs nothing, and the figures that matter are Bench's own, from the chain, on Bench's own page. The pull is shown where Bench controls what is said about it.

---

## 4. What the embed gives up (accepted)

- **No chart on devnet or localnet.** Our own pools are first seen in Birdeye's chart at go-live on mainnet. Until then the widget can only be looked at with other projects' pools.
- **No marker for a pull.** On the chart a pull shows only as the price falling. If Birdeye drops very small swaps, its chart keeps the old price until the next trade: a pull ends with a swap worth about 0.01% of the position. Bench's own numbers and lists are right either way.
- **Birdeye's labels are Birdeye's.** Its "liquidity" counts the unsold tokens in the pool and is not "trusted with".
- **A new token may take minutes to appear** after its launch.
- **Birdeye can change or withdraw the widget.** Then charts are gone until we build our own. Nothing else depends on it.
- **The visitor's browser loads the widget from Birdeye,** so Birdeye learns the visitor's address and which token they look at. The iframe is sandboxed and sends no referrer.

---

## 5. What was checked on 2026-11-10

- **The widget** is served at `https://embed.birdeye.so/tv-widget/<mint>?chain=solana&…` (the older `birdeye.so/tv-widget/…` redirects there), with no header that blocks framing, no key and no charge. Its page names these options: `viewMode`, `chartInterval`, `chartType`, `chartTimezone`, `chartLeftToolbar`, `theme`, `pairAddress`, `cssCustomProperties`, `chartOverrides`.
- **Not confirmed:** whether the embedded chart offers market cap and SOL prices, and whether `pairAddress` pins it to one pool. Its documentation page is gone from Birdeye's new docs, so this needs a look in a browser and a question to Birdeye.
- **Birdeye's API:** `GET /defi/price` costs 3 units a call. The free plan has 30,000 units a month at 1 call a second; the $39 plan allows 15 calls a second (2.5 million units a month on the pricing page, 1.5 million in the FAQ); WebSockets start at $199. Meteora DAMM v2 is in its DEX coverage. Devnet isn't served.
- **TradingView:** the free widgets carry TradingView's data only. Advanced Charts is free on application, for companies and public sites; Lightweight Charts is open source (Apache 2.0, with an attribution). Both take their data from the page and support event marks.
- **Others looked at:** DexScreener's API has prices and no candles. GeckoTerminal has candles per pool in dollars or in the quote token; its keyless API isn't meant for production. Meteora's own data API has candles from 5 minutes up for DAMM v2 pools, on mainnet and on devnet, with no key.

---

## 6. If the widget falls short

The next step is TradingView's Lightweight Charts on our own page, with Birdeye's candle API (since 2026-12-14 GeckoTerminal's, on the plan Bench has) behind Bench's backend and markers from the pull records, and Meteora's data API for devnet. Nothing built in step 8 has to be redone for it: the numbers, the pull records and the routes stay as they are.

---

## 7. Open, for Birdeye

(Moot since 2026-12-14, while the chart is GeckoTerminal's. Seen that day: Birdeye's chart does draw DLMM Pro pools, a Bench test token's and one created half an hour before, and offers market cap and SOL prices.)

1. Are DAMM v2 pools created through Bench's own config indexed from their first swap, whatever their size, and how soon after creation?
2. Which parameters does the chart widget take today? In particular `pairAddress`, market cap and SOL prices.
3. Are very small swaps kept in candles and prices?
4. The terms for embedding the widget on a commercial site, and notice before it changes.
5. Anything needed so tokens named `TT <n>` with one shared image aren't treated as duplicates or spam.
