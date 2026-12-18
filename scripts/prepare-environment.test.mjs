import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { prepareManifest, marketAssetFilters, marketAssetSelector } from './prepare-environment.mjs';
const require = createRequire(import.meta.url);
const YAML = createRequire(require.resolve('@graphprotocol/graph-cli/package.json'))('yaml');
const text = readFileSync(new URL('../subgraph.yaml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const deployment = JSON.parse(readFileSync(new URL('../deployments/arbitrum-sepolia.json', import.meta.url)));
const mainnet = { ...deployment, chainId: 42161, handoffComplete: true, startBlock: 12345, startBlocks: { brb: 123 } };
mainnet.addresses = { ...mainnet.addresses };
delete mainnet.addresses.tipJar;
test('fresh mainnet rewrites all sources/templates and removes testnet history sources', () => {
  const generated = YAML.parse(prepareManifest(text, mainnet));
  for (const source of [...generated.dataSources, ...generated.templates]) assert.equal(source.network, 'arbitrum-one');
  assert.equal(generated.dataSources.length, 8);
  assert.equal(generated.dataSources.find(source => source.name === 'BRBToken').source.startBlock, 123);
  assert.equal(generated.dataSources.find(source => source.name === 'RouletteEngine').source.startBlock, 12345);
  assert.ok(!generated.dataSources.some(source => source.name.includes('Legacy') || source.name.includes('Previous') || source.name === 'TipJar'));
  assert.equal(readFileSync(new URL('../subgraph.yaml', import.meta.url), 'utf8').replace(/\r\n/g, '\n'), text);
});
test('fails closed on unknown chain, missing address, missing data source and bad block', () => {
  for (const changed of [{ chainId: 1 }, { handoffComplete: false }, { startBlock: 0 }, { addresses: { ...mainnet.addresses, roulette: '0x' } }]) {
    assert.throws(() => prepareManifest(text, { ...mainnet, ...changed }));
  }
  assert.throws(() => prepareManifest(text.replace('name: SideBet\n', 'name: Missing\n'), mainnet));
});

test('keeper mode removes CRE receiver and includes only the explicitly deployed TipJar', () => {
  const keeper = structuredClone(mainnet);
  keeper.automation = { mode: 'keeper' };
  delete keeper.addresses.automationReceiver;
  keeper.addresses.tipJar = '0x3333333333333333333333333333333333333333';
  keeper.startBlocks.tipJar = 456;
  const generated = YAML.parse(prepareManifest(text, keeper));
  assert.equal(generated.dataSources.length, 8);
  assert.ok(!generated.dataSources.some(source => source.name === 'AutomationReceiver'));
  assert.equal(generated.dataSources.find(source => source.name === 'TipJar').source.startBlock, 456);
  assert.ok(generated.templates.every(source => source.network === 'arbitrum-one'));
  assert.throws(() => prepareManifest(text, { ...keeper, automation: { mode: 'unknown' } }));
  keeper.addresses.automationReceiver = mainnet.addresses.automationReceiver;
  assert.throws(() => prepareManifest(text, keeper), /CRE receiver/);
});

test('explicit local candidate preparation preserves incomplete release evidence', () => {
  const incomplete = { ...mainnet, handoffComplete: false };
  assert.throws(() => prepareManifest(text, incomplete), /handoff/);
  assert.ok(prepareManifest(text, incomplete, { candidate: true }));
  assert.equal(incomplete.handoffComplete, false);
});

test('mainnet keeper handler matches its recorded non-indexed event; Sepolia is unchanged', () => {
  const deployed = JSON.parse(readFileSync(new URL('../deployments/arbitrum-one.json', import.meta.url)));
  const approval = manifest => YAML.parse(manifest).dataSources.find(source => source.name === 'CreExecutionAuthority')
    .mapping.eventHandlers.find(handler => handler.handler === 'handleExecutorApprovalUpdated').event;
  assert.equal(approval(prepareManifest(text, deployed, { candidate: true })), 'ExecutorApprovalUpdated(address,bool)');
  assert.equal(approval(prepareManifest(text, { ...deployment, chainId: 421614 })), 'ExecutorApprovalUpdated(indexed address,bool)');
  assert.equal(approval(text), 'ExecutorApprovalUpdated(indexed address,bool)');
  const withdrawal = manifest => YAML.parse(manifest).templates.find(source => source.name === 'BankVault').mapping.eventHandlers.find(handler => handler.handler === 'handleWithdrawalProcessed');
  assert.equal(withdrawal(prepareManifest(text, deployed)).receipt, true);
  assert.equal(withdrawal(text).receipt, undefined);
  const deposit = manifest => YAML.parse(manifest).templates.find(source => source.name === 'BankVault').mapping.eventHandlers.find(handler => handler.handler === 'handleDeposit');
  assert.equal(deposit(prepareManifest(text, deployed)).receipt, true);
  assert.equal(deposit(text).receipt, undefined);
});

test('mainnet payout listeners filter only canonical bank outflows and preserve future pairs', () => {
  const deployed = JSON.parse(readFileSync(new URL('../deployments/arbitrum-one.json', import.meta.url)));
  const generated = YAML.parse(prepareManifest(text, deployed));
  const filters = marketAssetFilters(deployed);
  assert.equal(filters.length, 2);
  const selector = marketAssetSelector(deployed);
  for (const filter of filters) {
    const template = generated.templates.find(item => item.name === filter.name);
    assert.deepEqual(template.mapping.eventHandlers[0].topic1, ['0x' + filter.bank.slice(2).padStart(64, '0')]);
    assert.match(selector, new RegExp(`asset.equals\\(Address.fromString\\("${filter.asset}"\\)\\) && bank.equals\\(Address.fromString\\("${filter.bank}"\\)\\)`));
  }
  assert.ok(selector.endsWith('return "MarketAsset"\n}'));
  assert.equal(generated.templates.find(item => item.name === 'MarketAsset').mapping.eventHandlers[0].topic1, undefined);
  const sepolia = { ...deployment, chainId: 421614 };
  assert.deepEqual(marketAssetFilters(sepolia), []);
  assert.ok(!YAML.parse(prepareManifest(text, sepolia)).templates.some(item => item.name.startsWith('MarketAssetBank')));
  assert.throws(() => marketAssetFilters({ ...deployed, markets: { invalid: { bank: '0x0', asset: deployed.markets.usdc.asset } } }), /Invalid market/);
});

test('indexes BRB/USDC reserve updates from the first Arbitrum One Sync', () => {
  const deployed = JSON.parse(readFileSync(new URL('../deployments/arbitrum-one.json', import.meta.url)));
  const prepared = YAML.parse(prepareManifest(text, deployed));
  const pool = prepared.dataSources.find(source => source.name === 'BrbUsdcPool');
  assert.equal(pool.network, 'arbitrum-one');
  assert.equal(pool.source.address, '0x848a51fad11746bca839df587c3cde450bdfb853');
  assert.equal(pool.source.startBlock, 515105244);
  assert.deepEqual(pool.mapping.eventHandlers, [{ event: 'Sync(uint112,uint112)', handler: 'handleBrbPoolSync' }]);
  assert.ok(!YAML.parse(prepareManifest(text, { ...deployment, chainId: 421614 })).dataSources.some(source => source.name === 'BrbUsdcPool'));
  assert.throws(() => prepareManifest(text, { ...deployed, startBlocks: {} }), /first Sync block/);
});
