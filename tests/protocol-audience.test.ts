import { assert, clearStore, test } from "matchstick-as"
import { Address } from "@graphprotocol/graph-ts"
import { recordAudiencePlayer, recordAudienceVaultTransition } from "../src/helpers/protocol-audience"

test("deduplicates wallets across bets and vaults and removes only on the last exit", () => {
  clearStore()
  const a = Address.fromString("0x1111111111111111111111111111111111111111")
  const b = Address.fromString("0x2222222222222222222222222222222222222222")
  recordAudiencePlayer(a)
  recordAudiencePlayer(a)
  recordAudiencePlayer(b)
  recordAudiencePlayer(Address.zero())
  assert.fieldEquals("ProtocolAudience", "protocol", "uniquePlayers", "2")
  recordAudienceVaultTransition(a, true)
  recordAudienceVaultTransition(a, true)
  recordAudienceVaultTransition(b, true)
  assert.fieldEquals("ProtocolAudience", "protocol", "uniqueActiveStakers", "2")
  recordAudienceVaultTransition(a, false)
  assert.fieldEquals("ProtocolAudience", "protocol", "uniqueActiveStakers", "2")
  recordAudienceVaultTransition(a, false)
  assert.fieldEquals("ProtocolAudience", "protocol", "uniqueActiveStakers", "1")
  recordAudienceVaultTransition(a, true)
  assert.fieldEquals("ProtocolAudience", "protocol", "uniqueActiveStakers", "2")
})
