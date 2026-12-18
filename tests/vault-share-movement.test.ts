import { Address, BigInt, Bytes, ethereum } from '@graphprotocol/graph-ts';
import { assert, beforeEach, clearStore, describe, newMockEvent, test } from 'matchstick-as';
import { VaultShareMovement } from '../generated/schema';
import { bigintToBytes } from '../src/helpers/bigintToBytes';
import { ZERO_ADDRESS } from '../src/helpers/constant';
import { Deposit } from '../generated/templates/BankVault/BankVault4626';
import { depositPaid } from '../src/helpers/vault-share-movement';
import { handleDeposit } from '../src/mappings/bank-vault';
import {
  DEFAULT_USER, TEST_ASSET, TEST_BANK, emitVaultShareTransfer, emitWithdrawalProcessed, setupTestMarket,
} from './helpers';

const SAM = '0x1111000000000000000000000000000000000001';
const TIME = 1_000_000;

function movement(index: i32): VaultShareMovement {
  const id = newMockEvent().transaction.hash.concat(bigintToBytes(BigInt.fromI32(index)));
  return VaultShareMovement.load(id)!;
}

function topic(address: Address): Bytes {
  return Bytes.fromHexString('0x000000000000000000000000' + address.toHexString().slice(2));
}

describe('Vault share chronology', () => {
  beforeEach(() => {
    clearStore();
    setupTestMarket();
  });

  test('tracks transfers between owners and burns without manufacturing a payment', () => {
    emitVaultShareTransfer(ZERO_ADDRESS, DEFAULT_USER, '100', TIME, 1);
    emitVaultShareTransfer(DEFAULT_USER, DEFAULT_USER, '100', TIME, 2);
    emitVaultShareTransfer(DEFAULT_USER, SAM, '0', TIME, 3);
    emitVaultShareTransfer(DEFAULT_USER, SAM, '40', TIME, 4);
    emitWithdrawalProcessed(DEFAULT_USER, 10000, DEFAULT_USER, '35', '60', TIME, 6);
    emitVaultShareTransfer(ZERO_ADDRESS, DEFAULT_USER, '12', TIME, 7);
    assert.entityCount('VaultShareMovement', 4);
    const sent = movement(4);
    assert.bytesEquals(TEST_BANK, sent.bank);
    assert.bytesEquals(Address.fromString(DEFAULT_USER), sent.from);
    assert.bytesEquals(Address.fromString(SAM), sent.to);
    assert.bigIntEquals(BigInt.fromI32(TIME), sent.timestamp);
    assert.bigIntEquals(BigInt.fromI32(4), sent.logIndex);
    assert.bigIntEquals(BigInt.fromI32(40), sent.shares);
    assert.assertTrue(sent.assets === null);
    assert.bigIntEquals(BigInt.fromI32(35), movement(5).assets!);
    assert.assertTrue(!movement(5).receiptVerified);
    assert.assertTrue(movement(7).assets === null);
  });

  test('a redirected withdrawal does not certify a gain for the share owner', () => {
    emitVaultShareTransfer(ZERO_ADDRESS, DEFAULT_USER, '10', TIME, 1);
    emitWithdrawalProcessed(DEFAULT_USER, 10000, SAM, '25', '10', TIME, 4);
    assert.assertTrue(movement(3).assets === null);
  });

  test('attaches only a matching owner payment to the preceding mint', () => {
    const user = Address.fromString(DEFAULT_USER);
    const assets = BigInt.fromI32(10);
    const shares = BigInt.fromI32(15);
    emitVaultShareTransfer(ZERO_ADDRESS, DEFAULT_USER, '15', TIME, 1);
    const event = changetype<Deposit>(newMockEvent());
    event.parameters = [
      new ethereum.EventParam('sender', ethereum.Value.fromAddress(user)),
      new ethereum.EventParam('owner', ethereum.Value.fromAddress(user)),
      new ethereum.EventParam('assets', ethereum.Value.fromUnsignedBigInt(assets)),
      new ethereum.EventParam('shares', ethereum.Value.fromUnsignedBigInt(shares)),
    ];
    event.logIndex = BigInt.fromI32(2);
    event.block.number = BigInt.fromI32(TIME / 100);
    event.block.timestamp = BigInt.fromI32(TIME);
    event.address = TEST_BANK;
    const sig = Bytes.fromHexString('0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef');
    const data = ethereum.encode(ethereum.Value.fromUnsignedBigInt(assets))!;
    const paid = new ethereum.Log(TEST_ASSET, [sig, topic(user), topic(TEST_BANK)], data, Bytes.empty(),
      Bytes.empty(), Bytes.empty(), BigInt.zero(), BigInt.zero(), BigInt.zero(), '', null);
    const minted = new ethereum.Log(TEST_BANK, [sig, topic(Address.zero()), topic(user)],
      ethereum.encode(ethereum.Value.fromUnsignedBigInt(shares))!, Bytes.empty(), Bytes.empty(), Bytes.empty(),
      BigInt.zero(), BigInt.fromI32(1), BigInt.zero(), '', null);
    const marker = new ethereum.Log(TEST_BANK, [], Bytes.empty(), Bytes.empty(), Bytes.empty(),
      Bytes.empty(), BigInt.zero(), BigInt.zero(), BigInt.zero(), '', null);
    marker.logIndex = event.logIndex;
    event.receipt = new ethereum.TransactionReceipt(event.transaction.hash, BigInt.zero(), Bytes.empty(),
      BigInt.zero(), BigInt.zero(), BigInt.zero(), Address.zero(), [paid, minted, marker],
      BigInt.fromI32(1), Bytes.empty(), Bytes.empty());
    assert.assertTrue(!depositPaid(event, TEST_ASSET, user, shares));
    assert.assertTrue(!depositPaid(event, TEST_BANK, user, assets));
    handleDeposit(event);
    assert.bigIntEquals(assets, movement(1).assets!);
    assert.assertTrue(movement(1).receiptVerified);
  });
});
