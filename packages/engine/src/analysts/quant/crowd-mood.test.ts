import { describe, expect, it } from "vitest"

import { runFixtureBacktest } from "../../backtest/fixture-backtest.js"
import type { CrowdData, CrowdDay } from "../../data/assetfeed/crowd-data.js"
import { DataUnavailableError } from "../../data/errors.js"
import { loadFixtureDataset } from "../../data/fixture/dataset.js"
import { createFixtureMarketData } from "../../data/fixture/fixture-market-data.js"
import { createSecurityResolver } from "../../data/symbols.js"
import { signalSchema } from "../../types.js"
import { createCrowdMoodAnalyst } from "./crowd-mood.js"

/** Seven invented days ending 2026-12-21, two days before the cutoff below. */
const AS_OF = "2026-12-23T21:00:00Z"

function week(last: Partial<CrowdDay> = {}): CrowdDay[] {
  const days = ["15", "16", "17", "18", "19", "20", "21"].map((d) => ({
    date: `2026-12-${d}`,
    sentiment: 40 as number | null,
    mentions: 500 as number | null,
  }))
  days[6] = { ...days[6]!, sentiment: 75, ...last }
  return days
}

function source(days: CrowdDay[] | null): CrowdData {
  return { days: async () => days }
}

async function predict(
  days: CrowdDay[] | null,
  asOf = AS_OF,
  securityId = "XNAS:AAPL"
) {
  const analyst = createCrowdMoodAnalyst({ data: source(days) })
  const signal = await analyst.predict({
    securityId,
    asOf,
    data: createFixtureMarketData(await loadFixtureDataset()),
  })
  return signalSchema.parse(signal)
}

describe("crowd mood", () => {
  it("turns the newest usable day into a number and one line why", async () => {
    const signal = await predict(week())

    expect(signal.abstained).toBe(false)
    expect(signal.conviction).toBeCloseTo(0.5, 12)
    expect(signal.horizonDays).toBe(1)
    expect(signal.thesis).toBe(
      "2026-12-21: 500 mentions, sentiment 75/100, more cheering than moaning"
    )
    expect(signal.components).toEqual({
      sentiment: 75,
      mentions: 500,
      loudness: 1,
    })
  })

  it("is negative when the crowd is moaning", async () => {
    const signal = await predict(week({ sentiment: 20 }))

    expect(signal.conviction).toBeCloseTo(-0.6, 12)
    expect(signal.thesis).toContain("more moaning than cheering")
  })

  it("shrinks towards zero when few people are talking", async () => {
    const signal = await predict(week({ mentions: 10 }))

    expect(signal.abstained).toBe(false)
    expect(signal.conviction).toBeCloseTo(0.05, 12)
  })

  it("keeps a genuine 50 as a neutral view, not an abstention", async () => {
    const signal = await predict(week({ sentiment: 50 }))

    expect(signal.abstained).toBe(false)
    expect(signal.conviction).toBe(0)
    expect(signal.thesis).toContain("evenly split")
  })

  it("abstains on a null sentiment instead of reading it as 0 or reusing an older day", async () => {
    const signal = await predict(week({ sentiment: null }))

    expect(signal.abstained).toBe(true)
    expect(signal.conviction).toBe(0)
    expect(signal.thesis).toBe("2026-12-21: too few posts to tell the mood")
    expect(signal.components).toBeUndefined()
  })

  it("is not affected by a null on an earlier day", async () => {
    const days = week()
    days[3] = { ...days[3]!, sentiment: null }

    expect((await predict(days)).conviction).toBeCloseTo(0.5, 12)
  })

  it("abstains when the mention count is unknown", async () => {
    expect((await predict(week({ mentions: null }))).abstained).toBe(true)
  })

  it("never reads yesterday or the decision day, even if the key delivers them", async () => {
    const days = [
      ...week(),
      { date: "2026-12-22", sentiment: 5, mentions: 500 },
      { date: "2026-12-23", sentiment: 5, mentions: 500 },
    ]

    expect((await predict(days)).conviction).toBeCloseTo(0.5, 12)
  })

  it("abstains for a cutoff before the data begins", async () => {
    const signal = await predict(week(), "2026-12-16T21:00:00Z")

    expect(signal.abstained).toBe(true)
    expect(signal.thesis).toBe("no crowd data known by 2026-12-16")
  })

  it("abstains when the newest day is too old to call recent", async () => {
    const signal = await predict(week(), "2026-12-28T21:00:00Z")

    expect(signal.abstained).toBe(true)
    expect(signal.thesis).toBe("2026-12-21: newest crowd data is too old")
  })

  it("abstains for a ticker without data", async () => {
    expect((await predict(null)).thesis).toBe("no crowd coverage")
  })

  it("abstains for a non-US listing without asking the source", async () => {
    const signal = await predict(week(), AS_OF, "XOSL:EQNR")

    expect(signal.abstained).toBe(true)
    expect(signal.thesis).toBe("no crowd coverage")
  })

  it("lets a source failure through (fail loud)", async () => {
    const analyst = createCrowdMoodAnalyst({
      data: {
        days: async () => {
          throw new DataUnavailableError("down")
        },
      },
    })

    await expect(
      analyst.predict({
        securityId: "XNAS:AAPL",
        asOf: AS_OF,
        data: createFixtureMarketData(await loadFixtureDataset()),
      })
    ).rejects.toThrow(DataUnavailableError)
  })

  it("runs through the fixture backtest and trades on an invented week", async () => {
    const dataset = await loadFixtureDataset()
    const invented: CrowdDay[] = ["01", "02", "03", "04", "05", "06", "07"].map(
      (d) => ({
        date: `2020-06-${d}`,
        sentiment: 80,
        mentions: 500,
      })
    )
    const securityId = "US-XNAS-SYNA"

    const result = await runFixtureBacktest(dataset, {
      analyst: createCrowdMoodAnalyst({
        data: source(invented),
        resolver: createSecurityResolver(dataset.securities),
      }),
      securityIds: [securityId],
      initialCash: { USD: 1_000_000 },
      range: { from: "2020-06-01", to: "2020-06-19" },
    })

    expect(result.trades.length).toBeGreaterThan(0)
    expect(result.trades[0]?.fill.side).toBe("buy")
    expect(result.trades[0]?.view.contributingAnalystIds).toEqual([
      "quant.crowd-mood",
    ])
    expect(result.trades[0]?.view.conviction).toBeCloseTo(0.6, 12)
  })
})
