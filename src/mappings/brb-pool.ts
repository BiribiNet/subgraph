import { BigDecimal, BigInt, ethereum } from "@graphprotocol/graph-ts"
import { BrbPoolQuote } from "../../generated/schema"

const USDC_PER_BRB_SCALE = BigDecimal.fromString("1000000000000")

export function handleBrbPoolSync(event: ethereum.Event): void {
  // Arbitrum One pair order is BRB (18 decimals), then native USDC (6).
  const brbReserve = event.parameters[0].value.toBigInt()
  const usdcReserve = event.parameters[1].value.toBigInt()
  const id = event.address.toHexString()
  let quote = BrbPoolQuote.load(id)
  if (quote == null) quote = new BrbPoolQuote(id)

  quote.brbReserve = brbReserve
  quote.usdcReserve = usdcReserve
  quote.priceUsdc = brbReserve.gt(BigInt.zero()) && usdcReserve.gt(BigInt.zero())
    ? usdcReserve.toBigDecimal().times(USDC_PER_BRB_SCALE).div(brbReserve.toBigDecimal())
    : null
  quote.blockNumber = event.block.number
  quote.timestamp = event.block.timestamp
  quote.save()
}
