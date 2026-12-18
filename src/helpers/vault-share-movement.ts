import { Address, BigInt, ethereum } from "@graphprotocol/graph-ts"
import { Market, VaultShareMovement } from "../../generated/schema"
import { bigintToBytes } from "./bigintToBytes"
import { ONE, ZERO } from "./number"
import { isTransfer } from "./withdrawal-fee"

export function recordShareMovement(
  event: ethereum.Event, market: Market, from: Address, to: Address, shares: BigInt
): void {
  if (shares.equals(ZERO) || from.equals(to)) return
  const movement = new VaultShareMovement(event.transaction.hash.concat(bigintToBytes(event.logIndex)))
  movement.market = market.id
  movement.bank = event.address
  movement.from = from
  movement.to = to
  movement.shares = shares
  movement.receiptVerified = false
  movement.transactionHash = event.transaction.hash
  movement.blockNumber = event.block.number
  movement.logIndex = event.logIndex
  movement.timestamp = event.block.timestamp
  movement.save()
}

// ERC-4626 emits the asset transfer, share mint and Deposit in that order.
// The mainnet withdrawal handler already verifies the payment and burn in the receipt.
export function depositPaid(event: ethereum.Event, token: Address, sender: Address, assets: BigInt): boolean {
  const receipt = event.receipt
  if (receipt === null) return false
  const logs = receipt.logs
  for (let i = 2; i < logs.length; i++) {
    if (!logs[i].logIndex.equals(event.logIndex)) continue
    const payment = logs[i - 2]
    if (!isTransfer(payment, token, sender, event.address)) return false
    const decoded = ethereum.decode("uint256", payment.data)
    return decoded !== null && decoded.toBigInt().equals(assets)
  }
  return false
}

// Only bind the immediately preceding mint/burn. A transaction can close a
// position and reopen another one for the same wallet in the same block.
export function attachOwnerFlow(
  event: ethereum.Event, owner: Address, assets: BigInt, shares: BigInt,
  deposit: boolean, receiptVerified: boolean
): void {
  if (event.logIndex.equals(ZERO) || shares.equals(ZERO)) return
  const id = event.transaction.hash.concat(bigintToBytes(event.logIndex.minus(ONE)))
  const movement = VaultShareMovement.load(id)
  if (movement == null || !movement.bank.equals(event.address) || !movement.shares.equals(shares)
    || !movement.blockNumber.equals(event.block.number)
    || !movement.from.equals(deposit ? Address.zero() : owner)
    || !movement.to.equals(deposit ? owner : Address.zero())) return
  movement.assets = assets
  movement.receiptVerified = receiptVerified
  movement.save()
}
