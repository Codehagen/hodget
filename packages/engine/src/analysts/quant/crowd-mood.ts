import type { CrowdData, CrowdDay } from "../../data/assetfeed/crowd-data.js"
import {
  createSecurityResolver,
  type SecurityResolver,
} from "../../data/symbols.js"
import type { Analyst, AnalystContext, Signal } from "../../types.js"

/**
 * Crowd mood quant analyst. Dumb on purpose: take the newest day it may use,
 * and ask whether people posting about the ticker were cheering or moaning.
 *
 * - **Conviction** is the sentiment index mapped from 0..100 to -1..+1, scaled
 *   down when fewer than `fullVoiceMentions` people spoke up.
 * - **One day only.** No comparison with a "usual" day, so quiet weekends
 *   cannot look like a spike or a slump.
 * - **PIT.** A day is used only from two days later: the data arrives late, so
 *   yesterday cannot be assumed to exist at the cutoff.
 * - **Honest silence.** A null sentiment (too few posts) abstains. It is never
 *   read as 0, and an older day is not substituted for it.
 */

export const CROWD_MOOD_ANALYST_ID = "quant.crowd-mood"

/** Calendar days between a day and the first cutoff that may use it. */
const LAG_DAYS = 2
/** Older than this (in calendar days before the cutoff) is not "recent". */
const MAX_AGE_DAYS = 4

export interface CrowdMoodConfig {
  readonly data: CrowdData
  /** Maps a securityId to its ticker and exchange. */
  readonly resolver?: SecurityResolver
  readonly id?: string
  /** Expected holding horizon of the view, in trading days. Default 1. */
  readonly horizonDays?: number
  /** Mentions at which the mood counts in full. Default 100. */
  readonly fullVoiceMentions?: number
}

function daysBefore(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

function newestOnOrBefore(
  days: readonly CrowdDay[],
  cutoff: string
): CrowdDay | null {
  let newest: CrowdDay | null = null
  for (const day of days) {
    if (day.date <= cutoff && (newest === null || day.date > newest.date))
      newest = day
  }
  return newest
}

export function createCrowdMoodAnalyst(config: CrowdMoodConfig): Analyst {
  const id = config.id ?? CROWD_MOOD_ANALYST_ID
  const horizonDays = config.horizonDays ?? 1
  const fullVoice = config.fullVoiceMentions ?? 100
  const resolver = config.resolver ?? createSecurityResolver()

  return {
    id,
    kind: "quant",
    async predict(ctx: AnalystContext): Promise<Signal> {
      const base = {
        analystId: id,
        securityId: ctx.securityId,
        asOf: ctx.asOf,
        horizonDays,
      }
      const abstain = (thesis: string): Signal => ({
        ...base,
        conviction: 0,
        thesis,
        abstained: true,
      })

      const ref = resolver.resolve(ctx.securityId)
      // US stock tickers only: the same letters elsewhere are another company.
      if (!ref || (ref.mic !== "XNAS" && ref.mic !== "XNYS"))
        return abstain("no crowd coverage")

      // A DataUnavailableError propagates from here: fail loud, never abstain.
      const days = await config.data.days(ref.symbol)
      if (days === null) return abstain("no crowd coverage")

      const asOfDate = ctx.asOf.slice(0, 10)
      const day = newestOnOrBefore(days, daysBefore(asOfDate, LAG_DAYS))
      if (!day) return abstain(`no crowd data known by ${asOfDate}`)
      if (day.date < daysBefore(asOfDate, MAX_AGE_DAYS)) {
        return abstain(`${day.date}: newest crowd data is too old`)
      }
      const { sentiment, mentions } = day
      if (sentiment === null || mentions === null) {
        return abstain(`${day.date}: too few posts to tell the mood`)
      }

      const loudness = Math.min(1, mentions / fullVoice)
      const mood =
        sentiment > 50
          ? "more cheering than moaning"
          : sentiment < 50
            ? "more moaning than cheering"
            : "evenly split"
      return {
        ...base,
        conviction: ((sentiment - 50) / 50) * loudness,
        thesis: `${day.date}: ${mentions} mentions, sentiment ${sentiment}/100, ${mood}`,
        components: { sentiment, mentions, loudness },
        abstained: false,
      }
    },
  }
}
