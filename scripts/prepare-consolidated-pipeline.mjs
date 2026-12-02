import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const YAML = createRequire(require.resolve('@graphprotocol/graph-cli/package.json'))('yaml');

const MAINNET_PIPELINES = [
  { name: 'biribi-roulette-events', branch: 'mirror', sink: 'webhook_events', path: '/api/mirror' },
  { name: 'biribi-cre-countdown', branch: 'countdown', sink: 'cre_schedule_webhook', path: '/webhook' },
  { name: 'biribi-keeper-payout', branch: 'payout', sink: 'keeper_payout_webhook', path: '/webhook/payout' },
];
const SOURCE = 'raw_logs_arbitrum_one';
const IDENTIFIER = /^[a-z][a-z0-9_]*$/i;

function onlyEntry(record, error) {
  const entries = Object.entries(record ?? {});
  if (entries.length !== 1) throw new Error(error);
  return entries[0];
}

/** Combine current dashboard exports without rebuilding or changing their event filters or payloads. */
export function consolidateMainnetPipelines(exports) {
  if (exports.length !== MAINNET_PIPELINES.length) throw new Error('Exactly three live pipeline exports are required.');
  const pipelines = exports.map(text => YAML.parse(text));
  const result = {
    name: 'biribi-mainnet-webhooks',
    resource_size: 's',
    use_dedicated_ip: false,
    job: false,
    sources: {},
    transforms: {},
    sinks: {},
  };
  let keeperOrigin;

  for (const { name, branch, sink, path } of MAINNET_PIPELINES) {
    const pipeline = pipelines.find(candidate => candidate?.name === name);
    if (!pipeline || pipeline.job || pipeline.use_dedicated_ip || pipeline.resource_size !== 's') {
      throw new Error(`Expected the live small streaming configuration for ${name}.`);
    }
    const [sourceName, source] = onlyEntry(pipeline.sources, `Expected one source for ${name}.`);
    if (!IDENTIFIER.test(sourceName) || source.type !== 'dataset' ||
        source.dataset_name !== 'arbitrum_one.raw_logs' || source.version !== '1.0.0' || source.start_at !== 'latest') {
      throw new Error(`Expected the latest-only Arbitrum One dataset for ${name}.`);
    }
    const canonicalSource = result.sources[SOURCE];
    if (canonicalSource && Object.keys({ ...canonicalSource, ...source }).some(key => canonicalSource[key] !== source[key])) {
      throw new Error('All three live sources must have identical settings.');
    }
    result.sources[SOURCE] = source;

    const [sinkName, webhook] = onlyEntry(pipeline.sinks, `Expected one sink for ${name}.`);
    const url = new URL(webhook.url);
    if (sinkName !== sink || webhook.type !== 'webhook' || !webhook.secret_name ||
        url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== path ||
        (branch === 'mirror' && url.hostname !== 'biribi.net')) {
      throw new Error(`Unexpected sink or authentication configuration for ${name}.`);
    }
    if (branch !== 'mirror') {
      if (keeperOrigin && keeperOrigin !== url.origin) throw new Error('Countdown and payout must use the same keeper origin.');
      keeperOrigin = url.origin;
    }

    const names = new Map([[sourceName, SOURCE]]);
    const transforms = Object.entries(pipeline.transforms ?? {});
    for (const [key, transform] of transforms) {
      if (names.has(key) || !IDENTIFIER.test(key) || transform.type !== 'sql' || typeof transform.sql !== 'string') {
        throw new Error(`Unexpected transform in ${name}.`);
      }
      names.set(key, `${branch}_${key}`);
    }
    for (const [key, transform] of transforms) {
      // The live definitions reference their source and intermediate tables through FROM/JOIN.
      // Keep selects, address filters, ABI strings and webhook options as exported.
      const sql = transform.sql.replace(/(\b(?:FROM|JOIN)\s+)(`?)([a-z][a-z0-9_]*)(\2)/gi, (match, clause, quote, reference) => {
        if (!names.has(reference)) throw new Error(`Unknown SQL relation ${reference} in ${name}.`);
        return clause + quote + names.get(reference) + quote;
      });
      result.transforms[names.get(key)] = { ...transform, sql };
    }
    if (!Object.hasOwn(pipeline.transforms ?? {}, webhook.from)) throw new Error(`Missing webhook transform for ${name}.`);
    result.sinks[sinkName] = { ...webhook, from: names.get(webhook.from) };
  }

  return YAML.stringify(result, { lineWidth: 0 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [output, ...inputs] = process.argv.slice(2);
  if (!output || inputs.length !== 3) {
    throw new Error('Usage: prepare-consolidated-pipeline.mjs <new-output.yaml> <mirror-export.yaml> <countdown-export.yaml> <payout-export.yaml>');
  }
  writeFileSync(output, consolidateMainnetPipelines(inputs.map(file => readFileSync(file, 'utf8'))), { flag: 'wx' });
  console.log('Prepared biribi-mainnet-webhooks locally. No Goldsky changes applied.');
}
