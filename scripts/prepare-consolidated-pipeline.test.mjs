import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { consolidateMainnetPipelines } from './prepare-consolidated-pipeline.mjs';

const require = createRequire(import.meta.url);
const YAML = createRequire(require.resolve('@graphprotocol/graph-cli/package.json'))('yaml');
const keeper = 'https://keeper.example.com';

function liveExports() {
  const sources = {
    raw_logs_arbitrum_one: { type: 'dataset', dataset_name: 'arbitrum_one.raw_logs', version: '1.0.0', start_at: 'latest' },
  };
  return [
    ['biribi-roulette-events', 'roulette_events', 'webhook_events', 'https://biribi.net/api/mirror', 'BIRIBI_MAINNET_MIRROR', 'param1'],
    ['biribi-cre-countdown', 'countdown_started', 'cre_schedule_webhook', keeper + '/webhook', 'BIRIBI_MAINNET_COUNTDOWN', 'lock_at'],
    ['biribi-keeper-payout', 'payout_wake', 'keeper_payout_webhook', keeper + '/webhook/payout', 'BIRIBI_MAINNET_PAYOUT', 'event_name'],
  ].map(([name, output, sink, url, secret_name, column]) => ({
    name, resource_size: 's', use_dedicated_ip: false, job: false, sources: structuredClone(sources),
    transforms: {
      decoded_events: {
        type: 'sql', primary_key: 'id',
        sql: `SELECT id, _gs_log_decode('["${name}"]', topics, data) AS decoded FROM raw_logs_arbitrum_one WHERE address = '0x123'`,
      },
      [output]: {
        type: 'sql', primary_key: 'id',
        sql: `SELECT id, decoded.event_params[1] AS ${column}\nFROM \`decoded_events\`\nWHERE decoded IS NOT NULL`,
      },
    },
    sinks: { [sink]: { type: 'webhook', url, secret_name, from: output, one_row_per_request: false, skip_on_error: null } },
  }));
}

const prepare = pipelines => YAML.parse(consolidateMainnetPipelines(pipelines.map(pipeline => YAML.stringify(pipeline))));

test('shares one source while preserving the original three SQL branches and webhook contracts', () => {
  const [mirror, countdown, payout] = liveExports();
  const result = prepare([payout, mirror, countdown]);
  assert.equal(result.name, 'biribi-mainnet-webhooks');
  assert.equal(result.resource_size, 's');
  assert.deepEqual(result.sources, mirror.sources);
  assert.equal(Object.keys(result.transforms).length, 6);
  for (const [prefix, original] of [['mirror', mirror], ['countdown', countdown], ['payout', payout]]) {
    const [name, sink] = Object.entries(original.sinks)[0];
    assert.deepEqual(result.sinks[name], { ...sink, from: `${prefix}_${sink.from}` });
    assert.deepEqual(result.transforms[`${prefix}_decoded_events`], original.transforms.decoded_events);
    assert.deepEqual(result.transforms[`${prefix}_${sink.from}`], {
      ...original.transforms[sink.from],
      sql: original.transforms[sink.from].sql.replace('FROM `decoded_events`', `FROM \`${prefix}_decoded_events\``),
    });
  }
});

test('rejects historical replay, non-mainnet data, and changed webhook targets', () => {
  const [mirror, countdown, payout] = liveExports();
  mirror.sources.raw_logs_arbitrum_one.start_at = 'earliest';
  assert.throws(() => prepare([mirror, countdown, payout]), /latest-only Arbitrum One/);
  mirror.sources.raw_logs_arbitrum_one.start_at = 'latest';
  mirror.sources.raw_logs_arbitrum_one.dataset_name = 'arbitrum_sepolia.raw_logs';
  assert.throws(() => prepare([mirror, countdown, payout]), /latest-only Arbitrum One/);
  const original = liveExports();
  original[2].sinks.keeper_payout_webhook.url = 'https://other.example.com/webhook/payout';
  assert.throws(() => prepare(original), /same keeper origin/);
  original[2].sinks.keeper_payout_webhook.url = keeper + '/webhook/payout?secret=unexpected';
  assert.throws(() => prepare(original), /Unexpected sink or authentication/);
});

test('rejects unmapped SQL relations and missing pipelines', () => {
  const pipelines = liveExports();
  pipelines[0].transforms.roulette_events.sql = 'SELECT * FROM unexpected';
  assert.throws(() => prepare(pipelines), /Unknown SQL relation unexpected/);
  assert.throws(() => prepare(pipelines.slice(1)), /Exactly three/);
});
