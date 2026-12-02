import { recordMarketCapital } from "./market-annual-return"
import { recordMarketAccounting } from "./market-accounting"
import { BigInt, BigDecimal } from "@graphprotocol/graph-ts"
import { DailyStat, DailyPlayer, GlobalState, HourlyVolumeSnapshot, HourlyPlayer, Market, RouletteRound } from "../../generated/schema"
import { ZERO } from "./number"
import { getOrCreateGlobalState, GLOBAL_STATE_ID } from "./globalState"
import { normalizeAmountTo18 } from "./user"

/** Cross-market aggregates are denominated in 18 decimals, like `User.totalWagered`. */
const NORMALIZED_DECIMALS: i32 = 18

const SECONDS_PER_DAY = BigInt.fromI32(86400)
const SECONDS_PER_HOUR = BigInt.fromI32(3600)

export function getOrCreateDailyStats(timestamp: BigInt): DailyStat {
  const dayNumber = timestamp.div(SECONDS_PER_DAY)
  const id = dayNumber.toString()
  let stats = DailyStat.load(id)
  if (stats == null) {
    stats = new DailyStat(id)
    stats.date = dayNumber.toI32()
    stats.volume = ZERO
    stats.betCount = ZERO
    stats.uniquePlayers = ZERO
    stats.revenue = ZERO
    stats.burnAmount = ZERO
    stats.jackpotFunded = ZERO
    stats.vaultSharePrice = BigDecimal.fromString("0")
    // Carry the standing pool forward so a day with no jackpot activity still
    // reports the real pool size instead of 0. Loaded directly rather than via
    // `getOrCreateGlobalState()`, which would side-effect a `GlobalRound` into
    // existence while merely creating a daily bucket.
    const currentState = GlobalState.load(GLOBAL_STATE_ID)
    stats.jackpotPool = currentState == null ? ZERO : currentState.currentJackpot
    stats.roundsCompleted = ZERO
    stats.totalPayouts = ZERO
    stats.depositVolume = ZERO
    stats.depositCount = ZERO
    stats.withdrawalVolume = ZERO
    stats.withdrawalCount = ZERO
    stats.stakersRevenue = ZERO
    stats.timestamp = timestamp
  }
  return stats
}

export function trackDailyUniquePlayer(timestamp: BigInt, playerAddress: string): boolean {
  const dayNumber = timestamp.div(SECONDS_PER_DAY)
  const id = dayNumber.toString() + "-" + playerAddress
  let dp = DailyPlayer.load(id)
  if (dp == null) {
    dp = new DailyPlayer(id)
    dp.save()
    return true // new player today
  }
  return false
}

export function getOrCreateHourlySnapshot(timestamp: BigInt): HourlyVolumeSnapshot {
  const hourNumber = timestamp.div(SECONDS_PER_HOUR)
  const id = hourNumber.toString()
  let snapshot = HourlyVolumeSnapshot.load(id)
  if (snapshot == null) {
    snapshot = new HourlyVolumeSnapshot(id)
    snapshot.hour = hourNumber.toI32()
    snapshot.volume = ZERO
    snapshot.betCount = ZERO
    snapshot.uniquePlayers = ZERO
    snapshot.depositVolume = ZERO
    snapshot.withdrawalVolume = ZERO
    snapshot.totalPayouts = ZERO
    snapshot.stakersRevenue = ZERO
    snapshot.timestamp = hourNumber.times(SECONDS_PER_HOUR)
  }
  return snapshot
}

export function trackHourlyUniquePlayer(timestamp: BigInt, playerAddress: string): boolean {
  const hourNumber = timestamp.div(SECONDS_PER_HOUR)
  const id = hourNumber.toString() + "-" + playerAddress
  let hp = HourlyPlayer.load(id)
  if (hp == null) {
    hp = new HourlyPlayer(id)
    hp.save()
    return true // new player this hour
  }
  return false
}

export function updateRoundRevenueAggregates(round: RouletteRound, timestamp: BigInt, blockNumber: BigInt = ZERO): void {
  const accountingMarket = Market.load(round.market)
  if (accountingMarket != null) {
    const net = round.totalBets.minus(round.totalPayouts)
    const gross = net.gt(ZERO) ? net : ZERO
    const retained = gross.minus(round.jackpotRevenue).minus(round.infraRevenue)
    recordMarketAccounting(accountingMarket, "settled-" + round.id.toHexString(), timestamp, blockNumber,
      ["roundsCompleted", "netRevenue", "revenue", "losses", "stakersRevenue", "jackpotFunded", "infraRevenue"],
      [BigInt.fromI32(1), net, gross, net.lt(ZERO) ? ZERO.minus(net) : ZERO,
       retained.gt(ZERO) ? retained : ZERO, round.jackpotRevenue, round.infraRevenue])
    recordMarketCapital(accountingMarket, timestamp, true)
  }
  if (round.totalBets.le(round.totalPayouts)) {
    return
  }
  const grossRevenue = round.totalBets.minus(round.totalPayouts)
  const stakersShare = grossRevenue.minus(round.jackpotRevenue).minus(round.infraRevenue)
  // `RouletteRound` fields stay in the market's own units — one round, one asset, nothing mixes.
  // `DailyStat` and `GlobalState` are cross-market singletons, so what lands there is normalized to
  // 18 decimals like `totalWagered` already is. Without this a 6-decimal market contributed
  // revenue 10^12 times too small next to an 18-decimal one, and any RTP or house-profit figure
  // derived from the pair was meaningless.
  round.stakersRevenue = stakersShare.gt(ZERO) ? stakersShare : ZERO
  round.save()

  const roundMarket = Market.load(round.market)
  const assetDecimals = roundMarket != null ? roundMarket.assetDecimals : NORMALIZED_DECIMALS

  const daily = getOrCreateDailyStats(timestamp)
  daily.revenue = daily.revenue.plus(normalizeAmountTo18(grossRevenue, assetDecimals))
  if (stakersShare.gt(ZERO)) {
    const normalizedStakersShare = normalizeAmountTo18(stakersShare, assetDecimals)
    daily.stakersRevenue = daily.stakersRevenue.plus(normalizedStakersShare)
    // The hourly snapshot declares `stakersRevenue` but nothing ever wrote it.
    const hourly = getOrCreateHourlySnapshot(timestamp)
    hourly.stakersRevenue = hourly.stakersRevenue.plus(normalizedStakersShare)
    hourly.save()
    const globalState = getOrCreateGlobalState()
    globalState.totalStakerRevenue = globalState.totalStakerRevenue.plus(normalizedStakersShare)
    globalState.save()
  }
  daily.save()
}
