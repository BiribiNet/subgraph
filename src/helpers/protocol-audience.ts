import { Bytes } from "@graphprotocol/graph-ts"
import { ProtocolAudience, ProtocolAudienceWallet } from "../../generated/schema"
import { ONE, ZERO } from "./number"
import { ZERO_ADDRESS } from "./constant"

function loadAudience(): ProtocolAudience {
  let audience = ProtocolAudience.load("protocol")
  if (audience == null) {
    audience = new ProtocolAudience("protocol")
    audience.uniquePlayers = ZERO
    audience.uniqueActiveStakers = ZERO
  }
  return audience
}

function loadWallet(address: Bytes): ProtocolAudienceWallet {
  let wallet = ProtocolAudienceWallet.load(address)
  if (wallet == null) {
    wallet = new ProtocolAudienceWallet(address)
    wallet.hasPlayed = false
    wallet.fundedVaults = 0
  }
  return wallet
}

export function recordAudiencePlayer(address: Bytes): void {
  if (address.toHexString() == ZERO_ADDRESS) return
  const wallet = loadWallet(address)
  if (wallet.hasPlayed) return
  wallet.hasPlayed = true
  wallet.save()

  const audience = loadAudience()
  audience.uniquePlayers = audience.uniquePlayers.plus(ONE)
  audience.save()
}

export function recordAudienceVaultTransition(address: Bytes, funded: boolean): void {
  const wallet = loadWallet(address)
  const before = wallet.fundedVaults
  if (!funded && before == 0) return
  wallet.fundedVaults = before + (funded ? 1 : -1)
  wallet.save()

  if (before == 0 || wallet.fundedVaults == 0) {
    const audience = loadAudience()
    audience.uniqueActiveStakers = funded
      ? audience.uniqueActiveStakers.plus(ONE)
      : audience.uniqueActiveStakers.minus(ONE)
    audience.save()
  }
}
