import { assert, clearStore, newMockEvent, test } from "matchstick-as"
import { Address, BigInt, ethereum } from "@graphprotocol/graph-ts"
import { BrbPoolQuote } from "../generated/schema"
import { handleBrbPoolSync } from "../src/mappings/brb-pool"

const POOL = "0x848a51fad11746bca839df587c3cde450bdfb853"

function sync(brb: string, usdc: string, block: i32): void {
  const event = newMockEvent()
  event.address = Address.fromString(POOL)
  event.block.number = BigInt.fromI32(block)
  event.parameters = [
    new ethereum.EventParam("reserve0", ethereum.Value.fromUnsignedBigInt(BigInt.fromString(brb))),
    new ethereum.EventParam("reserve1", ethereum.Value.fromUnsignedBigInt(BigInt.fromString(usdc))),
  ]
  handleBrbPoolSync(event)
}

test("updates one decimal-adjusted pool quote and clears it when liquidity is gone", () => {
  clearStore()
  sync("2400000000000000000000000", "24000000000", 1)
  assert.fieldEquals("BrbPoolQuote", POOL, "priceUsdc", "0.01")
  sync("2400000000000000000000000", "30000000000", 2)
  assert.fieldEquals("BrbPoolQuote", POOL, "priceUsdc", "0.0125")
  assert.fieldEquals("BrbPoolQuote", POOL, "blockNumber", "2")
  sync("0", "0", 3)
  assert.assertTrue(BrbPoolQuote.load(POOL)!.priceUsdc === null)
})
