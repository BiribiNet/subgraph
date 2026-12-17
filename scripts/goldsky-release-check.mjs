import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { API_BASE, projectForSubgraph, goldskyToken, verifyGoldskyProject, validateReleaseTarget } from './goldsky-project.mjs';
import { promoteRelease } from './goldsky-promote.mjs';
import { verifyTipPoints } from './verify-tip-points.mjs';

const MAINNET_FALLBACK_RPC = 'https://arbitrum-one-rpc.publicnode.com';
const MAINNET_RECEIPT_RPC = 'https://arbitrum.drpc.org';
const TRANSIENT_RPC_STATUS = new Set([429, 500, 502, 503, 504]);
// Immutable Sepolia bundle recorded in DEPLOY.md at release time.
const SEPOLIA_020_CID = 'QmWo4aTAH5bGqMa4w4cs5rZzpV4fWkDRtYGkojhxS5tcuc';

export function releaseTarget(network, operation, version, previous) {
  if (!['mainnet', 'testnet'].includes(network) || !['inspect', 'validate', 'promote', 'restore-testnet'].includes(operation)) throw Error('Invalid release operation/network');
  if (operation === 'restore-testnet' && network !== 'testnet') throw Error('Recovery is limited to the missing Sepolia alias');
  const name = network === 'mainnet' ? 'biribi-arbitrum-one' : 'biribi';
  validateReleaseTarget(name, version);
  if (['validate', 'promote'].includes(operation)) {
    validateReleaseTarget(name, previous);
    if (version === previous) throw Error('Candidate must differ from rollback version');
  }
  return { name, chainId: network === 'mainnet' ? 42161 : 421614,
    rpc: network === 'mainnet' ? 'https://arb1.arbitrum.io/rpc' : 'https://sepolia-rollup.arbitrum.io/rpc',
    fallbackRpc: network === 'mainnet' ? MAINNET_FALLBACK_RPC : null,
    receiptFallbackRpc: network === 'mainnet' ? MAINNET_RECEIPT_RPC : null,
    manifestPath: network === 'mainnet' ? 'deployments/arbitrum-one.json' : 'deployments/arbitrum-sepolia.json' };
}
export function privateEndpoint(name, entry) {
  const url = new URL(entry.private_graphql_endpoint, API_BASE);
  if (url.origin !== API_BASE || url.username || url.password || url.search || url.hash
      || url.pathname !== `/api/private/${projectForSubgraph(name).projectId}/subgraphs/${name}/${entry.version}/gn`) throw Error('Unexpected private endpoint');
  return url.href;
}
export function assertCandidate(entry) {
  if (!entry || entry.health !== 'healthy' || entry.synced !== true || entry.public_endpoint_enabled !== false
      || entry.private_endpoint_enabled !== true || !entry.deployments?.length
      || entry.deployments.some(item => item.fatal_error || item.non_fatal_errors?.length)) throw Error('Candidate must be healthy, synchronized and private-only');
}
export function assertMarkets(markets, manifest) {
  const expected = Object.values(manifest.markets);
  if (!Array.isArray(markets) || markets.length !== expected.length) throw Error('Incomplete market catalogue');
  for (const market of expected) {
    const matches = markets.filter(item => String(item.marketId) === String(market.marketId));
    if (matches.length !== 1 || matches[0].asset?.toLowerCase() !== market.asset.toLowerCase()
        || matches[0].bank?.toLowerCase() !== market.bank.toLowerCase()) throw Error('Market identity differs from the canonical manifest');
  }
}

export function releaseRpc(target, json, pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  let endpoint = target.rpc;
  let verified = false;
  let receiptEndpoint;
  const fallbackVerifications = new Map();
  const request = async (url, method, params) => {
    const options = {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    };
    for (let attempt = 0; ; attempt++) {
      try {
        return (await json(url, options)).result;
      } catch (cause) {
        const transient = TRANSIENT_RPC_STATUS.has(cause.httpStatus) || cause.rpcCode === -32005;
        if (!transient || attempt >= 2) {
          const detail = cause.httpStatus ? ` (HTTP ${cause.httpStatus})`
            : cause.rpcCode !== undefined ? ` (JSON-RPC ${cause.rpcCode})` : '';
          throw Error(`Arbitrum RPC ${method} failed${detail}`);
        }
        await pause(800 * 2 ** attempt);
      }
    }
  };
  const verifyChain = value => {
    if (typeof value !== 'string' || !/^0x[\da-f]+$/i.test(value) || BigInt(value) !== BigInt(target.chainId)) {
      throw Error('RPC chain mismatch');
    }
  };
  const read = async (method, params) => {
    const historicalReceipt = method === 'eth_getTransactionReceipt' && target.receiptFallbackRpc;
    const attempted = (historicalReceipt && receiptEndpoint) || endpoint;
    if (method !== 'eth_chainId' && !verified) throw Error('Release RPC chain not verified');
    let result;
    try {
      result = await request(attempted, method, params);
    } catch (error) {
      const fallback = historicalReceipt ? target.receiptFallbackRpc : target.fallbackRpc;
      if (!fallback || attempted === fallback) throw error;
      if (!fallbackVerifications.has(fallback)) {
        fallbackVerifications.set(fallback, request(fallback, 'eth_chainId', []).then(chain => {
          verifyChain(chain);
          return chain;
        }));
      }
      const chain = await fallbackVerifications.get(fallback);
      if (historicalReceipt) receiptEndpoint = fallback;
      else endpoint = fallback;
      result = method === 'eth_chainId' ? chain : await request(fallback, method, params);
    }
    if (method === 'eth_chainId') {
      verifyChain(result);
      verified = true;
    }
    return result;
  };
  return { read, endpoint: () => endpoint };
}

export async function runReleaseCheck(env = process.env, {
  fetcher = fetch, execute = execFileSync,
  readManifest = path => JSON.parse(readFileSync(path, 'utf8')),
  writeReport = report => writeFileSync('goldsky-release-status.json', JSON.stringify(report, null, 2) + '\n'),
} = {}) {
  const { RELEASE_NETWORK: network, RELEASE_OPERATION: operation, VERSION: version, EXPECTED_LIVE_VERSION: previous } = env;
  const target = releaseTarget(network, operation, version, previous);
  const token = goldskyToken(env);
  await verifyGoldskyProject(token, target.name, fetcher);
  const auth = { Authorization: `Bearer ${token}` };
  async function json(url, options = {}) {
    try {
      const response = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw Object.assign(Error(), { httpStatus: response.status });
      const body = await response.json();
      if (body.errors || body.error) {
        const code = body.error?.code;
        throw Object.assign(Error(), { rpcCode: Number.isInteger(code) ? code : undefined });
      }
      return body;
    } catch (cause) {
      throw Object.assign(Error('Release request failed; credential-bearing request details omitted'), {
        httpStatus: cause?.httpStatus,
        rpcCode: cause?.rpcCode,
      });
    }
  }
  // The scoped name listing includes deployment versions AND aliases.
  const entries = (await json(`${API_BASE}/api/admin/subgraph/v1/subgraphs/${target.name}`, { headers: auth })).data;
  if (!Array.isArray(entries)) throw Error('Missing deployment metadata');
  const candidate = entries.find(item => item.version === version);
  const prod = entries.find(item => item.version === 'prod');
  const query = async entry => (await json(privateEndpoint(target.name, entry), { method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: `{ _meta { deployment block { number } hasIndexingErrors } markets(orderBy:marketId) { marketId asset bank }
      ${network === 'testnet' ? 'roulettePlacements(first:1,orderBy:timestamp,orderDirection:desc) { id transactionHash }' : ''} }` }),
  })).data;
  const report = { network, operation, version, expectedLiveVersion: previous || null, checkedAt: new Date().toISOString(),
    prodPresent: Boolean(prod), candidatePresent: Boolean(candidate),
    health: candidate?.health ?? null, synced: candidate?.synced ?? false, progress: candidate?.deployments?.[0]?.indexing_progress ?? null,
    privateOnly: candidate?.private_endpoint_enabled === true && candidate?.public_endpoint_enabled === false,
    prodTarget: prod?.tag?.target_version ?? null, candidate: null, promotionAttempted: false, promoted: false };
  let data;
  try {
    try {
      if (candidate?.private_endpoint_enabled === true) data = await query(candidate);
    } catch (error) {
      if (operation !== 'inspect') throw error;
      if (Number.isInteger(error.httpStatus)) report.queryStatus = error.httpStatus;
      report.queryReady = false;
    }
    report.candidate = data ?? null;
    if (operation === 'inspect') {
      if (network === 'testnet' && prod) {
        report.prodPrivateOnly = prod.private_endpoint_enabled === true && prod.public_endpoint_enabled === false;
        if (prod.private_endpoint_enabled === true) {
          try {
            report.prodIndex = (await query(prod))?._meta ?? null;
          } catch (error) {
            report.prodIndex = null;
            if (Number.isInteger(error.httpStatus)) report.prodQueryStatus = error.httpStatus;
          }
        }
      }
      return report;
    }
    assertCandidate(candidate);
    if (!data?._meta || data._meta.hasIndexingErrors !== false) throw Error('Candidate query is not healthy');
    if (operation === 'restore-testnet' && version === '0.2.0' && data._meta.deployment !== SEPOLIA_020_CID) {
      throw Error('Unexpected deployment CID for the historical Sepolia release');
    }
    const manifest = readManifest(target.manifestPath);
    assertMarkets(data.markets, manifest);
    const rpc = releaseRpc(target, json);
    await rpc.read('eth_chainId', []);
    if (env.VERIFY_TIP_POINTS === '1' && network === 'mainnet') {
      report.tipVerification = await verifyTipPoints({ manifest, block: data._meta.block.number,
        graphql: async query => (await json(privateEndpoint(target.name, candidate), { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) })).data,
        rpc: rpc.read,
      });
    }
    if (operation === 'restore-testnet') {
      if (prod) throw Error('Cannot recover over an existing prod alias');
      if (!data.roulettePlacements?.some(item => /^0x[\da-f]{64}$/i.test(item.transactionHash ?? ''))) throw Error('Restoration requires indexed placement receipts');
    } else {
      const rollback = entries.find(item => item.version === previous);
      if (!prod || prod.tag?.target_version !== previous || !rollback) throw Error('Prod target changed; inspect before release');
      const [liveData, rollbackData] = await Promise.all([query(prod), query(rollback)]);
      if (liveData?._meta?.deployment !== rollbackData?._meta?.deployment) throw Error('Rollback does not match the live deployment');
      execute(process.execPath, ['scripts/validate-deploy.mjs', previous, version], { stdio: 'inherit',
        env: { ...env, GOLDSKY_API_TOKEN: token, GOLDSKY_SUBGRAPH_NAME: target.name } });
    }
    execute(process.execPath, ['scripts/reconcile-vaults.mjs', target.manifestPath], { stdio: 'inherit',
      env: { ...env, RPC_URL: rpc.endpoint(), SUBGRAPH_URL: privateEndpoint(target.name, candidate), SUBGRAPH_AUTH_TOKEN: token, TOLERANCE: '0' } });
    if (operation === 'promote' || operation === 'restore-testnet') {
      // Recheck alias identity immediately before the only tag mutation.
      const fresh = (await json(`${API_BASE}/api/admin/subgraph/v1/subgraphs/${target.name}`, { headers: auth })).data;
      if (!Array.isArray(fresh)) throw Error('Missing fresh deployment metadata; prod state is unknown');
      const live = fresh.find(item => item.version === 'prod');
      if (operation === 'restore-testnet' ? live : live?.tag?.target_version !== previous) throw Error('Prod changed during validation');
      report.promotionAttempted = true;
      await promoteRelease(target.name, version, token, fetcher);
      const after = await query({ version: 'prod', private_graphql_endpoint: `/api/private/${projectForSubgraph(target.name).projectId}/subgraphs/${target.name}/prod/gn` });
      if (after?._meta?.deployment !== data._meta.deployment || after._meta.hasIndexingErrors !== false) throw Error('Promoted alias verification failed; inspect before retrying');
      report.promoted = true;
    }
    return report;
  } finally {
    writeReport(report);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await runReleaseCheck(), null, 2));
}
