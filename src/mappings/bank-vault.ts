import { recordMarketAccounting } from "../helpers/market-accounting"
import { Address, BigInt, Bytes, ethereum, log, store } from "@graphprotocol/graph-ts"
import {
  Deposit,
  Withdraw,
  Transfer as VaultShareTransfer,
  WithdrawalRequested,
  WithdrawalProcessed,
  BetPlaced,
  Approval,
  RoleGranted,
  RoleRevoked,
  RoleAdminChanged,
  BetsReleased,
  SideBetStakeLocked,
  PayoutBatchProcessed,
  FundsTransferred,
  MinBetUpdated,
  SideBetControllerUpdated,
} from "../../generated/templates/BankVault/BankVault4626"
import {
  VaultDeposit,
  VaultWithdrawal,
  LargeWithdrawalRequest,
  OpenWithdrawalRequest,
  WithdrawTransaction,
  TokenApproval,
  ContractUpgrade,
  Market,
  GlobalState,
  UserMarketStats,
} from "../../generated/schema"
import { updateUserStakingStats, updateUserSBRBBalance, getOrCreateUser, updateUserDepositCostBasis, updateUserWithdrawalCostBasis, updateUserLastActive } from "../helpers/user"
import { bigintToBytes } from "../helpers/bigintToBytes"
import { attachOwnerFlow, depositPaid, recordShareMovement } from "../helpers/vault-share-movement"
import {
  ROLE_CONTRACT_BANK_VAULT,
  grantRoleHolder,
  revokeRoleHolder,
  updateRoleAdmin,
} from "../helpers/access-control"
import { getOrCreateGlobalState } from "../helpers/globalState"
import { calculateMarketAPYs } from "../helpers/marketApy"
import { recordMarketCapital } from "../helpers/market-annual-return"
import { addVaultDepositTotals, subtractVaultAssetsTotals } from "../helpers/vaultClassTotals"
import { BPS_DENOMINATOR, ONE, ZERO } from "../helpers/number"
import { getOrCreateDailyStats, getOrCreateHourlySnapshot } from "../helpers/aggregation"
import { normalizeAmountTo18 } from "../helpers/user"
import { loadMarketByBank } from "../helpers/market"
import { consumeTxBrbDonation, recordTxDepositToBank } from "../helpers/tx-activity"
import { releasePendingBets } from "../helpers/vault-liquidity"
import {
  addGrossVaultBalance,
  addLockedBetLiquidity,
  setLockedBetLiquidity,
  subtractGrossVaultBalance,
  syncMarketTotalAssets,
} from "../helpers/vault-ledger"
import { BRB_TOKEN_ADDRESS } from "../helpers/constant"
import {
  recordUserMarketStake,
  recordUserMarketSbrbShares,
  userMarketStatsId,
} from "../helpers/user-market-stats"

/**
 * Unwind the donation this transaction's inbound BRB transfer was wrongly booked as.
 *
 * The transfer lands before the vault event that explains it (ERC-4626 pulls the assets, then
 * emits `Deposit`), so `brb.ts` has already counted it as a gift by the time we get here. It
 * leaves a `TxBrbDonation` record of what it actually booked, and we undo exactly that — never
 * an amount inferred from `assets`. The distinction matters: a transfer can be excluded from
 * donation accounting by the bet/deposit scratch, in which case nothing was booked and there is
 * nothing to undo. Guessing from `assets` there would drain someone else's genuine donation, the
 * vault's real gross balance, and a global counter that was never credited.
 *
 * Restricted to BRB markets on purpose: only BRB transfers are booked as donations, so on any
 * other market `assets` would be a different token's units than the recorded amount.
 */
function undoBrbDonationIfNeeded(
  market: Market,
  globalState: GlobalState,
  txHash: Bytes,
  bank: Bytes,
  assets: BigInt
): void {
  if (!Address.fromBytes(market.asset).equals(BRB_TOKEN_ADDRESS)) {
    return
  }
  const undone = consumeTxBrbDonation(txHash, bank, assets)
  if (undone.equals(ZERO)) {
    return
  }
  // Both counters were credited by the same booking, so both can absorb it. A shortfall means
  // the ledger drifted elsewhere: clamp so the store never goes negative, but say so — silently
  // absorbing the gap is what hid this class of bug before.
  if (market.brbDonations.lt(undone) || globalState.totalTransfersToPool.lt(undone)) {
    log.warning("Donation undo of {} exceeds booked totals (market {} has {}, pool has {})", [
      undone.toString(),
      market.id,
      market.brbDonations.toString(),
      globalState.totalTransfersToPool.toString(),
    ])
  }
  market.brbDonations = market.brbDonations.ge(undone) ? market.brbDonations.minus(undone) : ZERO
  globalState.totalTransfersToPool = globalState.totalTransfersToPool.ge(undone)
    ? globalState.totalTransfersToPool.minus(undone)
    : ZERO
  subtractGrossVaultBalance(market, undone)
}

export function handleDeposit(event: Deposit): void {
  const market = loadMarketByBank(event.address)
  if (market == null) {
    return
  }

  const globalState = getOrCreateGlobalState()

  recordTxDepositToBank(event.transaction.hash, event.params.assets)
  undoBrbDonationIfNeeded(market, globalState, event.transaction.hash, event.address, event.params.assets)

  const depositId = event.transaction.hash.concat(bigintToBytes(event.logIndex))
  const deposit = new VaultDeposit(depositId)
  deposit.market = market.id
  // Adresse du vault émetteur : le frontend filtre l'historique de staking par `bank`.
  deposit.bank = event.address
  deposit.user = event.params.owner
  deposit.assets = event.params.assets
  deposit.shares = event.params.shares
  deposit.blockNumber = event.block.number
  deposit.timestamp = event.block.timestamp
  deposit.transactionHash = event.transaction.hash
  deposit.save()
  if (event.params.sender.equals(event.params.owner)) {
    attachOwnerFlow(event, event.params.owner, event.params.assets, event.params.shares, true,
      depositPaid(event, Address.fromBytes(market.asset), event.params.sender, event.params.assets))
  }

  updateUserStakingStats(event.params.owner, event.params.assets, market.assetDecimals, true, event.block.timestamp)
  recordMarketAccounting(market, event.transaction.hash.toHexString() + "-" + event.logIndex.toString() + "-deposit", event.block.timestamp, event.block.number, ["depositVolume"], [event.params.assets])
  recordUserMarketStake(event.params.owner, market, event.params.assets, true, event.block.timestamp)
  updateUserLastActive(event.params.owner, event.block.timestamp)
  updateUserDepositCostBasis(event.params.owner, event.params.assets, event.params.shares)

  addVaultDepositTotals(market, globalState, event.params.assets)
  addGrossVaultBalance(market, event.params.assets)
  market.totalShares = market.totalShares.plus(event.params.shares)
  market.totalDepositVolume = market.totalDepositVolume.plus(event.params.assets)

  calculateMarketAPYs(market, event.block.timestamp, event.block.number)

  // `DailyStat` / `HourlyVolumeSnapshot` are cross-market singletons, so what lands
  // there is normalized to 18 decimals like `volume` and `revenue` already are.
  // Raw, a 6-decimal deposit counted 10^12 times too small beside an 18-decimal one.
  // The per-market `market.totalDepositVolume` above stays in the market's own units.
  const normalizedDeposit = normalizeAmountTo18(event.params.assets, market.assetDecimals)

  const dailyStatsDeposit = getOrCreateDailyStats(event.block.timestamp)
  dailyStatsDeposit.depositVolume = dailyStatsDeposit.depositVolume.plus(normalizedDeposit)
  dailyStatsDeposit.depositCount = dailyStatsDeposit.depositCount.plus(BigInt.fromI32(1))
  dailyStatsDeposit.vaultSharePrice = market.sharePrice
  dailyStatsDeposit.save()

  const hourlyDeposit = getOrCreateHourlySnapshot(event.block.timestamp)
  hourlyDeposit.depositVolume = hourlyDeposit.depositVolume.plus(normalizedDeposit)
  hourlyDeposit.save()

  // All-time counterpart of DailyStat.depositVolume — also a flat cross-market
  // sum, so it carries the same 18-decimal normalization. The per-asset-class
  // totals in `addVaultDepositTotals` stay raw: they are split by class
  // precisely so nothing mixes there.
  globalState.totalDeposited = globalState.totalDeposited.plus(normalizedDeposit)

  market.save()
  globalState.save()
}

/** ERC-4626 Withdraw never fires on-chain — vault uses WithdrawalRequested + WithdrawalProcessed. */
export function handleWithdraw(_event: Withdraw): void {}

export function handleWithdrawalRequested(event: WithdrawalRequested): void {
  recordWithdrawalRequested(event, event.params.owner, event.params.bps)
}

export function recordWithdrawalRequested(event: ethereum.Event, owner: Address, bpsValue: i32): void {
  const market = loadMarketByBank(event.address)
  const globalState = getOrCreateGlobalState()
  const user = getOrCreateUser(owner)

  let estimatedAssets = ZERO
  const bps = BigInt.fromI32(bpsValue)
  // Per-market shares, not `user.sbrbBalance`: that sums share balances across vaults whose share
  // decimals differ (asset decimals + 6), so a USDC position mixed with a BRB one skewed the estimate
  // by up to 10^12. The schema flags the same hazard on the field itself. The old
  // `cumulativeDepositShares` fallback was dropped because it is cross-vault in exactly the same way.
  let sharesHeld = ZERO
  if (market != null) {
    const stats = UserMarketStats.load(userMarketStatsId(owner, market.id))
    if (stats != null) {
      sharesHeld = stats.sbrbShares
    }
  }
  if (
    market != null &&
    !sharesHeld.equals(ZERO) &&
    !market.totalShares.equals(ZERO) &&
    bps.gt(ZERO)
  ) {
    const sharesRequested = sharesHeld.times(bps).div(BPS_DENOMINATOR)
    estimatedAssets = sharesRequested
      .times(market.totalAssets)
      .div(market.totalShares)
  }

  const requestId = event.transaction.hash.concat(bigintToBytes(event.logIndex))
  const request = new LargeWithdrawalRequest(requestId)
  request.user = owner
  request.amount = estimatedAssets
  if (market != null) {
    request.market = market.id
  }
  request.bank = event.address
  globalState.withdrawalQueueCounter = globalState.withdrawalQueueCounter.plus(ONE)
  request.queuePosition = globalState.withdrawalQueueCounter
  request.requestedAt = event.block.timestamp
  request.isCancelled = false
  request.blockNumber = event.block.number
  request.transactionHash = event.transaction.hash
  request.save()

  // Track the open request per (user, bank): a user may hold a concurrent request in each vault.
  // The legacy single `User.openWithdrawalRequestId` pointer is kept for backward compatibility but
  // is no longer authoritative for the pending-amount decrement (it was overwritten across vaults).
  const openKey = owner.concat(event.address)
  let open = OpenWithdrawalRequest.load(openKey)
  if (open == null) {
    open = new OpenWithdrawalRequest(openKey)
  }
  open.request = requestId
  open.save()

  user.openWithdrawalRequestId = requestId
  user.save()

  globalState.totalPendingLargeWithdrawals = globalState.totalPendingLargeWithdrawals.plus(estimatedAssets)
  globalState.save()
}

export function handleWithdrawalProcessed(event: WithdrawalProcessed): void {
  recordWithdrawalProcessed(event, event.params.owner, event.params.assetsPaid, event.params.sharesBurned)
  if (event.params.receiver.equals(event.params.owner)) {
    attachOwnerFlow(event, event.params.owner, event.params.assetsPaid, event.params.sharesBurned, false, false)
  }
}

export function recordWithdrawalProcessed(event: ethereum.Event, owner: Address, assetsPaid: BigInt, sharesBurned: BigInt): void {
  const market = loadMarketByBank(event.address)
  if (market == null) {
    return
  }

  const globalState = getOrCreateGlobalState()
  const user = getOrCreateUser(owner)

  // Fallback decrement when the request row is missing (e.g. pre-migration
  // rows): keep the clamped assetsPaid subtraction.
  let pendingDecrement = assetsPaid

  // Resolve the open request per (user, bank) so a concurrent withdrawal in another vault cannot
  // point us at the wrong request. `event.address` is the bank (BankVault4626 proxy).
  const openKey = owner.concat(event.address)
  const open = OpenWithdrawalRequest.load(openKey)
  const openReqId = open ? open.request : null
  if (openReqId) {
    const req = LargeWithdrawalRequest.load(openReqId)
    if (req) {
      // Subtract exactly what handleWithdrawalRequested added (the estimate) —
      // assetsPaid is 0 for cancellations and can differ from the estimate for
      // real processing, both of which permanently drift the aggregate.
      pendingDecrement = req.amount
      req.processedAt = event.block.timestamp
      if (assetsPaid.equals(ZERO) && sharesBurned.equals(ZERO)) {
        // cancelWithdrawal() emits WithdrawalProcessed(owner, bps, receiver, 0, 0):
        // nothing was paid out — the request left the queue as a cancellation.
        // processedAt doubles as "when the request was closed on-chain" (there
        // is no cancelledAt field); consumers check isCancelled first.
        req.isCancelled = true
      }
      req.save()
    }
    // The request left the queue: drop the per-(user, bank) pointer and clear the legacy field.
    store.remove("OpenWithdrawalRequest", openKey.toHexString())
    user.openWithdrawalRequestId = null
    user.save()
  }

  if (globalState.totalPendingLargeWithdrawals.lt(pendingDecrement)) {
    globalState.totalPendingLargeWithdrawals = ZERO
  } else {
    globalState.totalPendingLargeWithdrawals = globalState.totalPendingLargeWithdrawals.minus(pendingDecrement)
  }

  if (assetsPaid.gt(ZERO) || sharesBurned.gt(ZERO)) {
    const withdrawalId = event.transaction.hash.concat(bigintToBytes(event.logIndex))
    const withdrawal = new VaultWithdrawal(withdrawalId)
    withdrawal.market = market.id
    // Adresse du vault émetteur : le frontend filtre l'historique de staking par `bank`.
    withdrawal.bank = event.address
    withdrawal.user = owner
    withdrawal.assets = assetsPaid
    withdrawal.shares = sharesBurned
    withdrawal.blockNumber = event.block.number
    withdrawal.timestamp = event.block.timestamp
    withdrawal.transactionHash = event.transaction.hash
    withdrawal.save()

    updateUserStakingStats(owner, assetsPaid, market.assetDecimals, false, event.block.timestamp)
    recordMarketAccounting(market, event.transaction.hash.toHexString() + "-" + event.logIndex.toString() + "-withdraw", event.block.timestamp, event.block.number, ["withdrawalVolume"], [assetsPaid])
    recordUserMarketStake(owner, market, assetsPaid, false, event.block.timestamp)
    updateUserLastActive(owner, event.block.timestamp)
    updateUserWithdrawalCostBasis(owner, sharesBurned)

    let wt = WithdrawTransaction.load(event.transaction.hash)
    if (wt == null) {
      wt = new WithdrawTransaction(event.transaction.hash)
      wt.user = owner
      wt.blockNumber = event.block.number
      wt.timestamp = event.block.timestamp
      wt.save()
    }

    subtractGrossVaultBalance(market, assetsPaid)
    syncMarketTotalAssets(market)
    market.totalWithdrawVolume = market.totalWithdrawVolume.plus(assetsPaid)

    subtractVaultAssetsTotals(market, globalState, assetsPaid)
    calculateMarketAPYs(market, event.block.timestamp, event.block.number)

    // Same normalization as deposits: the cross-market aggregates carry 18-decimal
    // units, `market.totalWithdrawVolume` keeps the market's own.
    const normalizedWithdrawal = normalizeAmountTo18(assetsPaid, market.assetDecimals)

    const dailyStatsWithdraw = getOrCreateDailyStats(event.block.timestamp)
    dailyStatsWithdraw.withdrawalVolume = dailyStatsWithdraw.withdrawalVolume.plus(normalizedWithdrawal)
    dailyStatsWithdraw.withdrawalCount = dailyStatsWithdraw.withdrawalCount.plus(BigInt.fromI32(1))
    dailyStatsWithdraw.vaultSharePrice = market.sharePrice
    dailyStatsWithdraw.save()

    const hourlyWithdraw = getOrCreateHourlySnapshot(event.block.timestamp)
    hourlyWithdraw.withdrawalVolume = hourlyWithdraw.withdrawalVolume.plus(normalizedWithdrawal)
    hourlyWithdraw.save()

    globalState.totalWithdrawn = globalState.totalWithdrawn.plus(normalizedWithdrawal)

    market.save()
  }

  globalState.save()
}

export function handleBetsReleased(event: BetsReleased): void {
  const market = loadMarketByBank(event.address)
  if (market == null) {
    return
  }
  releasePendingBets(market, event.params.amount)
  setLockedBetLiquidity(market, event.params.newLockedTotal)
  calculateMarketAPYs(market, event.block.timestamp, event.block.number)
  market.save()
}

export function handleSideBetStakeLocked(event: SideBetStakeLocked): void {
  const market = loadMarketByBank(event.address)
  if (market == null) {
    return
  }
  const globalState = getOrCreateGlobalState()
  // On a BRB market the stake already arrived as an ERC-20 Transfer into the bank, which `brb.ts`
  // counted as a donation and added to gross — so adding it again here doubled it, inflating
  // totalAssets, sharePrice and every APY snapshot in favour of the BRB vault. A TxActivity scratch
  // cannot fix this: the token emits Transfer during the pull, strictly before this event, so the
  // earlier handler can never see a flag written here. Undo retroactively, exactly as deposits do.
  undoBrbDonationIfNeeded(market, globalState, event.transaction.hash, event.address, event.params.stake)
  addGrossVaultBalance(market, event.params.stake)
  setLockedBetLiquidity(market, event.params.newLockedTotal)
  market.lockedSideBetLiquidity = market.lockedSideBetLiquidity.plus(event.params.payoutReserve)
  calculateMarketAPYs(market, event.block.timestamp, event.block.number)
  market.save()
  globalState.save()
}

// No APY recalc here: gross and locked rise by the same amount, so totalAssets
// (and the share price) are unchanged — keep the hottest vault path BigDecimal-free.
export function handleBetPlaced(event: BetPlaced): void {
  const market = loadMarketByBank(event.address)
  if (market == null) {
    return
  }
  addGrossVaultBalance(market, event.params.amount)
  addLockedBetLiquidity(market, event.params.amount)
  market.save()
}

export function handlePayoutBatchProcessed(event: PayoutBatchProcessed): void {
  const market = loadMarketByBank(event.address)
  if (market == null) {
    return
  }
  subtractGrossVaultBalance(market, event.params.totalPaid)
  calculateMarketAPYs(market, event.block.timestamp, event.block.number)
  market.save()
}

export function handleFundsTransferred(event: FundsTransferred): void {
  const market = loadMarketByBank(event.address)
  if (market == null) {
    return
  }
  subtractGrossVaultBalance(market, event.params.amount)
  calculateMarketAPYs(market, event.block.timestamp, event.block.number)
  market.save()
}

export function handleMinBetUpdated(event: MinBetUpdated): void {
  const market = loadMarketByBank(event.address)
  if (market == null) {
    return
  }
  market.minBet = event.params.newMinBet
  market.save()
}

export function handleSideBetControllerUpdated(event: SideBetControllerUpdated): void {
  const market = loadMarketByBank(event.address)
  if (market == null) {
    return
  }
  market.sideBetController = event.params.newController
  market.save()
}

export function handleTransfer(event: VaultShareTransfer): void {
  const market = loadMarketByBank(event.address)
  if (market != null) {
    recordShareMovement(event, market, event.params.from, event.params.to, event.params.value)
    recordUserMarketSbrbShares(event.params.from, market, event.params.value, false)
    recordUserMarketSbrbShares(event.params.to, market, event.params.value, true)

    // Withdrawals and standalone recovery burns both emit this ERC-20 event.
    // The withdrawal handler still accounts for the assets paid and receipt.
    if (event.params.to.equals(Address.zero()) && event.params.value.gt(ZERO)) {
      market.totalShares = market.totalShares.ge(event.params.value)
        ? market.totalShares.minus(event.params.value)
        : ZERO
      syncMarketTotalAssets(market)
      recordMarketCapital(market, event.block.timestamp)
      market.save()
    }
  }
  updateUserSBRBBalance(event.params.from, event.params.value, false)
  updateUserSBRBBalance(event.params.to, event.params.value, true)
}

export function handleApproval(event: Approval): void {
  const id = event.transaction.hash.concat(bigintToBytes(event.logIndex))
  const approval = new TokenApproval(id)
  approval.token = "vault"
  approval.owner = event.params.owner
  approval.spender = event.params.spender
  approval.value = event.params.value
  approval.blockNumber = event.block.number
  approval.timestamp = event.block.timestamp
  approval.transactionHash = event.transaction.hash
  approval.save()
}

export function handleRoleGranted(event: RoleGranted): void {
  grantRoleHolder(
    event.address,
    ROLE_CONTRACT_BANK_VAULT,
    event.params.role,
    event.params.account,
    event.params.sender,
    event.block.timestamp
  )
}

export function handleRoleRevoked(event: RoleRevoked): void {
  revokeRoleHolder(
    event.address,
    event.params.role,
    event.params.account,
    event.params.sender,
    event.block.timestamp
  )
}

export function handleRoleAdminChanged(event: RoleAdminChanged): void {
  updateRoleAdmin(
    event.address,
    ROLE_CONTRACT_BANK_VAULT,
    event.params.role,
    event.params.newAdminRole
  )
}

import { WithdrawalIdentified, WithdrawalPaid } from "../../generated/templates/BankVault/BankVault4626"
import { ProtocolWithdrawalReceipt } from "../../generated/schema"

export function handleWithdrawalIdentified(event: WithdrawalIdentified): void {
  const row = new ProtocolWithdrawalReceipt(event.address.toHexString() + "-" + event.params.requestId.toString())
  row.bank = event.address
  row.requestId = event.params.requestId
  row.owner = event.params.owner
  row.receiver = event.params.receiver
  row.bps = event.params.bps
  row.requestedAt = event.block.timestamp
  row.requestTransaction = event.transaction.hash
  row.save()
}
export function handleWithdrawalPaid(event: WithdrawalPaid): void {
  recordWithdrawalPayment(event, event.params.requestId, event.params.owner, event.params.assetsPaid, event.params.sharesBurned)
}

export function recordWithdrawalPayment(event: ethereum.Event, requestId: BigInt, owner: Address, assetsPaid: BigInt, sharesBurned: BigInt): void {
  const id = event.address.toHexString() + "-" + requestId.toString()
  let row = ProtocolWithdrawalReceipt.load(id)
  if (row == null) {
    row = new ProtocolWithdrawalReceipt(id)
    row.bank = event.address
    row.requestId = requestId
    row.owner = owner
  }
  row.processedAt = event.block.timestamp
  row.assetsPaid = assetsPaid
  row.sharesBurned = sharesBurned
  row.paymentTransaction = event.transaction.hash
  row.save()
}
