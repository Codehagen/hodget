/**
 * Prints today's crowd mood view for one US ticker, using live AssetFeed data.
 * Skipped without a key.
 *
 * Run: ASSETFEED_API_KEY=... HODGET_TICKER=XNAS:AAPL \
 *   pnpm --filter @workspace/engine exec vitest run -c vitest.demo.config.ts scripts/crowd-mood.test.ts
 */
import { test } from "vitest"

import { createCrowdMoodAnalyst } from "../src/analysts/quant/crowd-mood.js"
import { createAssetFeedCrowdData } from "../src/data/assetfeed/crowd-data.js"
import { loadFixtureDataset } from "../src/data/fixture/dataset.js"
import { createFixtureMarketData } from "../src/data/fixture/fixture-market-data.js"

const apiKey = process.env.ASSETFEED_API_KEY

test.skipIf(!apiKey)("demo: crowd mood for one ticker", async () => {
  const analyst = createCrowdMoodAnalyst({
    data: createAssetFeedCrowdData({ apiKey: apiKey ?? "" }),
  })
  const signal = await analyst.predict({
    securityId: process.env.HODGET_TICKER ?? "XNAS:AAPL",
    asOf: new Date().toISOString(),
    // The port is required by the contract; this analyst does not read it.
    data: createFixtureMarketData(await loadFixtureDataset()),
  })

  console.log(
    `\n${signal.securityId}  conviction ${signal.conviction.toFixed(2)}`
  )
  console.log(`${signal.thesis}${signal.abstained ? " (abstained)" : ""}\n`)
})
