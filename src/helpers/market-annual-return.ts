import { BigDecimal, BigInt } from "@graphprotocol/graph-ts"
import { Market, MarketAnnualReturn, MarketCapitalCheckpoint, MarketCapitalState, MarketDailyStat, MarketRouletteReturn } from "../../generated/schema"
import { ZERO } from "./number"

const DAY_SECONDS = BigInt.fromI32(86400)
const WINDOW_DAYS: i32 = 90

function checkpointId(marketId: string, day: i32): string {
  return marketId + "-" + day.toString()
}

function dailyEarnings(marketId: string, day: i32): BigInt {
  const stat = MarketDailyStat.load(day.toString() + "-" + marketId)
  return stat == null ? ZERO : stat.netRevenue.minus(stat.jackpotFunded).minus(stat.infraRevenue)
}

function earningsBetweenDays(marketId: string, startDay: i32, endDay: i32): BigInt {
  let earnings = ZERO
  for (let day = startDay; day < endDay; day++) {
    earnings = earnings.plus(dailyEarnings(marketId, day))
  }
  return earnings
}

function updateObservedRouletteReturn(marketId: string, startDay: i32, day: i32,
  timestamp: BigInt, capitalSeconds: BigInt, closedDayEarnings: BigInt): void {
  if (startDay > day) return
  const baseline = MarketCapitalCheckpoint.load(checkpointId(marketId, startDay))
  if (baseline == null) return
  const windowStart = BigInt.fromI32(startDay).times(DAY_SECONDS)
  const elapsed = timestamp.minus(windowStart)
  const exposure = capitalSeconds.minus(baseline.capitalSeconds)
  if (elapsed.le(ZERO) || exposure.le(ZERO)) return

  const earnings = closedDayEarnings.plus(dailyEarnings(marketId, day))
  const row = new MarketRouletteReturn(marketId)
  row.market = marketId
  row.windowStart = windowStart
  row.windowEnd = timestamp
  row.netRouletteEarnings = earnings
  row.vaultCapitalSeconds = exposure
  row.netRouletteReturn = earnings.times(elapsed).times(BigInt.fromI32(100)).toBigDecimal()
    .div(exposure.toBigDecimal())
  row.save()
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
      const earnings = earningsBetweenDays(marketId, startDay, endDay)
      row.vaultCapitalSeconds = exposure
      row.netRouletteEarnings = earnings
      // Exposure is already time weighted. Multiply by seconds per year and 100 for percent.
      row.annualizedNetRouletteReturn = earnings.toBigDecimal()
        .times(BigDecimal.fromString("3153600000")).div(exposure.toBigDecimal())
    }
  }
  row.save()
}

export function recordMarketCapital(market: Market, timestamp: BigInt, roundSettled: bool = false): void {
  const day = timestamp.div(DAY_SECONDS).toI32()
  const assets = market.totalShares.gt(ZERO) ? market.totalAssets : ZERO
  let state = MarketCapitalState.load(market.id)
  if (state == null) {
    if (assets.le(ZERO)) return
    state = new MarketCapitalState(market.id)
    const midnight = timestamp.mod(DAY_SECONDS).equals(ZERO)
    state.firstCompleteDay = midnight ? day : day + 1
    state.earningsBeforeCurrentDay = ZERO
    state.observedAt = timestamp
    state.assets = assets
    state.capitalSeconds = ZERO
    // A deposit at exactly midnight can start the first complete UTC day.
    if (midnight) {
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
  if (priorDay == day && assets.equals(state.assets) && !roundSettled) return

  const startDay = state.firstCompleteDay > day - WINDOW_DAYS ? state.firstCompleteDay : day - WINDOW_DAYS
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
    state.earningsBeforeCurrentDay = earningsBetweenDays(market.id, startDay, day)
  }

  state.capitalSeconds = state.capitalSeconds.plus(state.assets.times(timestamp.minus(state.observedAt)))
  state.observedAt = timestamp
  state.assets = assets
  state.save()
  updateObservedRouletteReturn(market.id, startDay, day, timestamp, state.capitalSeconds, state.earningsBeforeCurrentDay)
}
