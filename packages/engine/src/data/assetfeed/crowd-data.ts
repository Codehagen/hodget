import { z } from "zod"

import { DataQualityError, DataUnavailableError } from "../errors.js"

/**
 * Daily crowd numbers for US stocks from the AssetFeed Market Data API
 * (https://assetfeed.com/market-data/api?utm_source=github&utm_medium=pr&utm_campaign=integrations&utm_content=hodget): how many mentions a ticker got and
 * how bullish they were (0..100). Days are UTC.
 *
 * `null` sentiment means too few posts to tell. It is not a zero.
 *
 * The last 7 days are requested unless `days` asks for more. This port returns
 * whatever arrived; the point-in-time cutoff is the consumer's job (see the crowd
 * mood analyst). A refused request throws with the server's explanation.
 */

const ENDPOINT = "https://api.assetfeed.com/api/v2/get_chart_data"
const WINDOWS = [3, 7, 14, 30, 90, 180, 365] as const

export interface CrowdDay {
  readonly date: string
  readonly sentiment: number | null
  readonly mentions: number | null
}

export interface CrowdData {
  /** `null` when there is no data for the ticker at all. */
  days(ticker: string): Promise<readonly CrowdDay[] | null>
}

export interface AssetFeedConfig {
  /** Usually `process.env.ASSETFEED_API_KEY`. */
  readonly apiKey: string
  /** How far back to ask, if the key allows it. Default 7. */
  readonly days?: (typeof WINDOWS)[number]
  readonly fetch?: typeof fetch
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

function replySchema(value: z.ZodNumber) {
  return z.object({
    success: z.literal(true),
    data: z.object({
      asset: z.object({ identifier: z.string() }),
      series: z.array(z.object({ date: isoDate, value: value.nullable() })),
    }),
  })
}

const SCHEMAS = {
  index: replySchema(z.number().min(0).max(100)),
  mentions: replySchema(z.number().nonnegative()),
} as const

const refusalSchema = z.object({ error: z.object({ message: z.string() }) })

/** The server's own explanation when it sends one. */
async function refusal(response: Response): Promise<string> {
  const parsed = refusalSchema.safeParse(
    await response.json().catch(() => null)
  )
  if (parsed.success) return parsed.data.error.message
  if (response.status === 401) return "the API key was not accepted"
  if (response.status === 429) return "this key has no requests left for now"
  return "the request was not served"
}

/** Build one per run: each ticker is fetched once and then reused. */
export function createAssetFeedCrowdData(config: AssetFeedConfig): CrowdData {
  if (!config.apiKey)
    throw new Error("AssetFeed needs a key: set ASSETFEED_API_KEY")
  const window = config.days ?? 7
  // The API answers 422 to any other number, which would look like "no data".
  if (!WINDOWS.includes(window))
    throw new Error(`AssetFeed days must be one of ${WINDOWS.join(", ")}`)
  const fetchImpl = config.fetch ?? fetch
  const cache = new Map<string, Promise<readonly CrowdDay[] | null>>()

  async function series(ticker: string, kind: keyof typeof SCHEMAS) {
    const query = new URLSearchParams({
      class: "stock",
      identifier: ticker,
      kind,
      days: String(window),
    })
    let response: Response
    try {
      response = await fetchImpl(`${ENDPOINT}?${query}`, {
        headers: { Authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(15_000),
      })
    } catch (cause) {
      throw new DataUnavailableError("AssetFeed request failed", { cause })
    }
    // 422: no such asset, or it has no data of this kind.
    if (response.status === 422) return null
    if (!response.ok) {
      throw new DataUnavailableError(
        `AssetFeed answered HTTP ${response.status}: ${await refusal(response)}`
      )
    }
    const parsed = SCHEMAS[kind].safeParse(
      await response.json().catch(() => null)
    )
    if (!parsed.success) {
      throw new DataQualityError("unexpected AssetFeed reply", {
        cause: parsed.error,
      })
    }
    const { asset, series } = parsed.data.data
    // With no exact ticker the API searches by name and may answer about another
    // company. Those numbers are not ours.
    if (asset.identifier.toUpperCase() !== ticker.toUpperCase()) return null
    return series
  }

  async function load(ticker: string): Promise<readonly CrowdDay[] | null> {
    const [index, mentions] = await Promise.all([
      series(ticker, "index"),
      series(ticker, "mentions"),
    ])
    if (index === null || mentions === null) return null
    const counts = new Map(mentions.map((point) => [point.date, point.value]))
    return index.map((point) => ({
      date: point.date,
      sentiment: point.value,
      mentions: counts.get(point.date) ?? null,
    }))
  }

  return {
    days(ticker) {
      let pending = cache.get(ticker)
      if (!pending) {
        pending = load(ticker)
        cache.set(ticker, pending)
        pending.catch(() => cache.delete(ticker))
      }
      return pending
    },
  }
}
