import { assert, beforeEach, clearStore, describe, test } from "matchstick-as"
import { BigInt } from "@graphprotocol/graph-ts"
import { Market, MarketAnnualReturn, MarketReturnObservation } from "../generated/schema"
import { recordMarketAccounting } from "../src/helpers/market-accounting"
import { createRoundForTests, DEFAULT_USER, emitBetPlaced, emitDeposit, emitBetsReleased } from "./helpers"

const DAY = 86400
const START_DAY = 100

describe("Market annual return", () => {
  beforeEach(() => {
    clearStore()
    createRoundForTests(1, START_DAY * DAY)
  })

  test("Requires 90 full days and weights a mid-window deposit by its time in the vault", () => {
    emitDeposit(DEFAULT_USER, "100", "100", START_DAY * DAY)
    const collectingHistory = MarketAnnualReturn.load("1")!
    assert.assertTrue(collectingHistory.annualizedNetRouletteReturn === null)

    const market = Market.load("1")!
    recordMarketAccounting(market, "win", BigInt.fromI32(START_DAY * DAY + 1), BigInt.fromI32(3),
      ["netRevenue", "jackpotFunded", "infraRevenue"], [BigInt.fromI32(25), BigInt.fromI32(1), BigInt.fromI32(1)])
    emitDeposit(DEFAULT_USER, "200", "200", (START_DAY + 45) * DAY, 2)
    recordMarketAccounting(market, "loss", BigInt.fromI32((START_DAY + 89) * DAY + 1), BigInt.fromI32(4),
      ["netRevenue"], [BigInt.fromI32(-5)])
    recordMarketAccounting(market, "next-day", BigInt.fromI32((START_DAY + 90) * DAY), BigInt.fromI32(5),
      ["netRevenue"], [BigInt.fromI32(1000)])

    emitBetsReleased("0", "0", (START_DAY + 90) * DAY)
    assert.fieldEquals("MarketAnnualReturn", "1", "windowStart", "8640000")
    assert.fieldEquals("MarketAnnualReturn", "1", "windowEnd", "16416000")
    assert.fieldEquals("MarketAnnualReturn", "1", "vaultCapitalSeconds", "1555200000")
    assert.fieldEquals("MarketAnnualReturn", "1", "netRouletteEarnings", "18")
    assert.fieldEquals("MarketAnnualReturn", "1", "annualizedNetRouletteReturn", "36.5")
  })

  test("A partial first day is excluded and settled losses stay signed", () => {
    emitDeposit(DEFAULT_USER, "100", "100", START_DAY * DAY + 1)
    emitBetsReleased("0", "0", (START_DAY + 90) * DAY)
    assert.assertTrue(MarketAnnualReturn.load("1")!.annualizedNetRouletteReturn === null)

    const market = Market.load("1")!
    recordMarketAccounting(market, "loss", BigInt.fromI32((START_DAY + 90) * DAY), BigInt.fromI32(3),
      ["netRevenue"], [BigInt.fromI32(-9)])
    emitBetsReleased("0", "0", (START_DAY + 91) * DAY)
    assert.fieldEquals("MarketAnnualReturn", "1", "annualizedNetRouletteReturn", "-36.5")
  })

  test("Publishes an unannualized return when the prior snapshot is old enough", () => {
    emitDeposit(DEFAULT_USER, "100", "100", START_DAY * DAY)
    assert.assertTrue(MarketReturnObservation.load("1")!.return7Day === null)

    emitBetPlaced("10", START_DAY * DAY + 1)
    emitBetsReleased("10", "0", (START_DAY + 7) * DAY)
    assert.fieldEquals("MarketReturnObservation", "1", "return7Day", "10")
    assert.fieldEquals("MarketReturnObservation", "1", "from7Day", "8640000")
    assert.assertTrue(MarketReturnObservation.load("1")!.return30Day === null)
  })
})
