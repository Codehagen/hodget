import { describe, expect, it, vi } from "vitest"

import { DataQualityError, DataUnavailableError } from "../errors.js"
import { createAssetFeedCrowdData } from "./crowd-data.js"

type Series = Array<{ date: string; value: number | null }>

const WEEK = ["15", "16", "17", "18", "19", "20", "21"].map(
  (d) => `2026-12-${d}`
)

function series(values: Array<number | null>): Series {
  return WEEK.map((date, i) => ({ date, value: values[i] ?? null }))
}

function reply(kind: string, data: Series, identifier = "AAPL"): Response {
  const asset = { class: "stock", identifier, name: "Test company" }
  return new Response(
    JSON.stringify({ success: true, data: { asset, kind, series: data } })
  )
}

function fakeFetch(index: Series, mentions: Series) {
  return vi.fn<typeof fetch>(async (input) => {
    const kind = new URL(String(input)).searchParams.get("kind") ?? ""
    return reply(kind, kind === "index" ? index : mentions)
  })
}

const INDEX = series([40, 45, 50, null, 55, 60, 72])
const MENTIONS = series([900, 950, 800, 3, 200, 180, 847])

describe("createAssetFeedCrowdData", () => {
  it("asks for 7 days of both series with the key in a header", async () => {
    const fetchImpl = fakeFetch(INDEX, MENTIONS)
    await createAssetFeedCrowdData({
      apiKey: "test-key",
      fetch: fetchImpl,
    }).days("AAPL")

    const urls = fetchImpl.mock.calls.map(([input]) => String(input)).sort()
    expect(urls).toEqual([
      "https://api.assetfeed.com/api/v2/get_chart_data?class=stock&identifier=AAPL&kind=index&days=7",
      "https://api.assetfeed.com/api/v2/get_chart_data?class=stock&identifier=AAPL&kind=mentions&days=7",
    ])
    for (const [, init] of fetchImpl.mock.calls) {
      expect(new Headers(init?.headers).get("authorization")).toBe(
        "Bearer test-key"
      )
    }
  })

  it("joins the two series by date and keeps null as null", async () => {
    const source = createAssetFeedCrowdData({
      apiKey: "k",
      fetch: fakeFetch(INDEX, MENTIONS),
    })
    const days = await source.days("AAPL")

    expect(days).toHaveLength(7)
    expect(days?.[3]).toEqual({
      date: "2026-12-18",
      sentiment: null,
      mentions: 3,
    })
    expect(days?.[6]).toEqual({
      date: "2026-12-21",
      sentiment: 72,
      mentions: 847,
    })
  })

  it("reads each ticker once per source, so a backtest does not repeat requests", async () => {
    const fetchImpl = fakeFetch(INDEX, MENTIONS)
    const source = createAssetFeedCrowdData({ apiKey: "k", fetch: fetchImpl })
    await source.days("AAPL")
    await source.days("AAPL")

    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("returns null for a ticker the API has no data for (422)", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response("{}", { status: 422 })
    )
    const source = createAssetFeedCrowdData({ apiKey: "k", fetch: fetchImpl })

    await expect(source.days("ZZZZ")).resolves.toBeNull()
  })

  it("ignores a reply about another asset than the ticker asked for", async () => {
    // The server searches by symbol and company name when no ticker matches exactly.
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      reply("index", INDEX, "SNOWX")
    )
    const source = createAssetFeedCrowdData({ apiKey: "k", fetch: fetchImpl })

    await expect(source.days("SNOW")).resolves.toBeNull()
  })

  it.each([401, 429, 500])(
    "fails loud on HTTP %i and retries on the next call",
    async (status) => {
      const fetchImpl = vi.fn<typeof fetch>(
        async () => new Response("{}", { status })
      )
      const source = createAssetFeedCrowdData({ apiKey: "k", fetch: fetchImpl })

      await expect(source.days("AAPL")).rejects.toThrow(DataUnavailableError)
      await expect(source.days("AAPL")).rejects.toThrow(`HTTP ${status}`)
      expect(fetchImpl.mock.calls.length).toBeGreaterThan(2)
    }
  )

  it.each([
    [401, "invalid_api_key", "Invalid or revoked API key."],
    [429, "credits_exhausted", "You've used all your credits for this period."],
    [429, "rate_limited", "Hourly request limit reached."],
    [403, "tier_restricted", "Your plan includes up to 7 days of history."],
  ])("says why a %i %s request was refused", async (status, code, message) => {
    const body = JSON.stringify({ success: false, error: { code, message } })
    const source = createAssetFeedCrowdData({
      apiKey: "test-key",
      fetch: vi.fn<typeof fetch>(
        async () => new Response(body, { status })
      ),
    })

    await expect(source.days("AAPL")).rejects.toThrow(
      `HTTP ${status}: ${message}`
    )
  })

  it.each([
    [401, "the API key was not accepted"],
    [429, "no requests left"],
    [503, "the request was not served"],
  ])("still explains a %i without a readable body", async (status, text) => {
    const source = createAssetFeedCrowdData({
      apiKey: "k",
      fetch: vi.fn<typeof fetch>(
        async () => new Response("<html>", { status })
      ),
    })

    await expect(source.days("AAPL")).rejects.toThrow(text)
  })

  it("asks for a longer window when days is set", async () => {
    const fetchImpl = fakeFetch(INDEX, MENTIONS)
    await createAssetFeedCrowdData({
      apiKey: "k",
      days: 30,
      fetch: fetchImpl,
    }).days("AAPL")

    for (const [input] of fetchImpl.mock.calls) {
      expect(String(input)).toMatch(/&days=30$/)
    }
  })

  it("refuses a window the API does not have", () => {
    expect(() =>
      createAssetFeedCrowdData({ apiKey: "k", days: 10 as 7 })
    ).toThrow("days must be one of")
  })

  it("fails loud when the network is down", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError("fetch failed")
    })
    const source = createAssetFeedCrowdData({ apiKey: "k", fetch: fetchImpl })

    await expect(source.days("AAPL")).rejects.toThrow(DataUnavailableError)
  })

  it("rejects a reply that is not the documented shape", async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response('{"success":true,"data":{}}')
    )
    const source = createAssetFeedCrowdData({ apiKey: "k", fetch: fetchImpl })

    await expect(source.days("AAPL")).rejects.toThrow(DataQualityError)
  })

  it("rejects a sentiment value outside 0..100", async () => {
    const bad = series([40, 45, 50, 50, 55, 60, 172])
    const source = createAssetFeedCrowdData({
      apiKey: "k",
      fetch: fakeFetch(bad, MENTIONS),
    })

    await expect(source.days("AAPL")).rejects.toThrow(DataQualityError)
  })

  it("refuses to start without a key", () => {
    expect(() => createAssetFeedCrowdData({ apiKey: "" })).toThrow(
      "ASSETFEED_API_KEY"
    )
  })
})
