import { BigDecimal, BigInt } from "@graphprotocol/graph-ts"
import { Market, MarketAnnualReturn, MarketCapitalCheckpoint, MarketCapitalState, MarketDailyStat } from "../../generated/schema"
import { ZERO } from "./number"

const DAY_SECONDS = BigInt.fromI32(86400)
const WINDOW_DAYS: i32 = 90

function checkpointId(marketId: string, day: i32): string {
  return marketId + "-" + day.toString()
}

function updateAnnualReturn(marketId: string, endDay: i32, endCapitalSeconds: BigInt): void {
  if (endDay < WINDOW_DAYS) return
  const startDay = endDay - WINDOW_DAYS
  const row = new MarketAnnualReturn(marketId)
  row.market = marketId
  row.windowStart = BigInt.fromI32(startDay).times(DAY_SECONDS)
  row.windowEnd = BigInt.fromI32(endDay).times(DAY_SECONDS)

  const baseline = MarketCapitalCheckpoint.load(checkpointId(marketId, startDay))
  if (baseline != null) {
    const exposure = endCapitalSeconds.minus(baseline.capitalSeconds)
    if (exposure.gt(ZERO)) {
      let earnings = ZERO
      for (let day = startDay; day < endDay; day++) {
        const daily = MarketDailyStat.load(day.toString() + "-" + marketId)
        if (daily != null) {
          earnings = earnings.plus(daily.netRevenue).minus(daily.jackpotFunded).minus(daily.infraRevenue)
        }
      }
      row.vaultCapitalSeconds = exposure
      row.netRouletteEarnings = earnings
      // Exposure is already time weighted. Multiply by seconds per year and 100 for percent.
      row.annualizedNetRouletteReturn = earnings.toBigDecimal()
        .times(BigDecimal.fromString("3153600000")).div(exposure.toBigDecimal())
    }
  }
  row.save()
}

export function recordMarketCapital(market: Market, timestamp: BigInt): void {
  const day = timestamp.div(DAY_SECONDS).toI32()
  const assets = market.totalShares.gt(ZERO) ? market.totalAssets : ZERO
  let state = MarketCapitalState.load(market.id)
  if (state == null) {
    if (assets.le(ZERO)) return
    state = new MarketCapitalState(market.id)
    state.observedAt = timestamp
    state.assets = assets
    state.capitalSeconds = ZERO
    // A deposit at exactly midnight can start the first complete UTC day.
    if (timestamp.mod(DAY_SECONDS).equals(ZERO)) {
      const first = new MarketCapitalCheckpoint(checkpointId(market.id, day))
      first.capitalSeconds = ZERO
      first.save()
    }
    state.save()
    updateAnnualReturn(market.id, day, ZERO)
    return
  }
  if (timestamp.lt(state.observedAt)) return

  const priorDay = state.observedAt.div(DAY_SECONDS).toI32()
  if (priorDay == day && assets.equals(state.assets)) return

  if (priorDay < day) {
    // Bridge quiet days at the last known capital. Only the trailing window needs checkpoints.
    const firstDay = priorDay < day - WINDOW_DAYS ? day - WINDOW_DAYS : priorDay + 1
    let endCapitalSeconds = ZERO
    for (let boundaryDay = firstDay; boundaryDay <= day; boundaryDay++) {
      const boundary = BigInt.fromI32(boundaryDay).times(DAY_SECONDS)
      endCapitalSeconds = state.capitalSeconds.plus(state.assets.times(boundary.minus(state.observedAt)))
      const checkpoint = new MarketCapitalCheckpoint(checkpointId(market.id, boundaryDay))
      checkpoint.capitalSeconds = endCapitalSeconds
      checkpoint.save()
    }
    updateAnnualReturn(market.id, day, endCapitalSeconds)
  }

  state.capitalSeconds = state.capitalSeconds.plus(state.assets.times(timestamp.minus(state.observedAt)))
  state.observedAt = timestamp
  state.assets = assets
  state.save()
}
