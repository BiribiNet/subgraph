import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseTarget, privateEndpoint, assertCandidate, assertMarkets, releaseRpc, runReleaseCheck } from './goldsky-release-check.mjs';
import { projectForSubgraph } from './goldsky-project.mjs';
const { projectId: BRB_PROJECT_ID } = projectForSubgraph('biribi-arbitrum-one');
test('release and recovery choices cannot select another chain or arbitrary versions', () => {
  assert.equal(releaseTarget('mainnet', 'promote', '1.1.0', '1.0.0').name, 'biribi-arbitrum-one');
  assert.equal(releaseTarget('testnet', 'restore-testnet', 'validation-restore-20261017').chainId, 421614);
  for (const args of [['mainnet','restore-testnet','1.1.0'], ['other','inspect','1.1.0'], ['mainnet','promote','1.1.0'], ['testnet','promote','1.1.0','1.1.0'], ['mainnet','inspect','../prod']]) assert.throws(() => releaseTarget(...args));
});
test('private queries cannot send a key to another origin, project, name or version', () => {
  const expected = `/api/private/${BRB_PROJECT_ID}/subgraphs/biribi-arbitrum-one/1.1.0/gn`;
  assert.equal(privateEndpoint('biribi-arbitrum-one', {version:'1.1.0',private_graphql_endpoint:expected}), 'https://api.goldsky.com'+expected);
  for (const path of ['https://evil.example'+expected, expected+'?key=bad', expected.replace('1.1.0','prod'),expected.replace(BRB_PROJECT_ID,'other'),expected.replace('biribi-arbitrum-one','biribi')]) assert.throws(() => privateEndpoint('biribi-arbitrum-one',{version:'1.1.0',private_graphql_endpoint:path}));
});
test('health, full synchronization and private-only access are mandatory', () => {
  const healthy = { health:'healthy',synced:true,public_endpoint_enabled:false,private_endpoint_enabled:true,deployments:[{}] };
  assert.doesNotThrow(() => assertCandidate(healthy));
  for (const change of [{synced:false},{health:'failed'},{public_endpoint_enabled:true},{private_endpoint_enabled:false},{deployments:[]},{deployments:[{fatal_error:'bad'}]},{deployments:[{non_fatal_errors:['bad']}]}]) assert.throws(() => assertCandidate({...healthy,...change}));
});
test('missing, duplicate, wrong and cross-market assets or banks fail reconciliation', () => {
  const manifest={markets:{brb:{marketId:1,asset:'0x1111',bank:'0xaaaa'},usdc:{marketId:2,asset:'0x2222',bank:'0xbbbb'}}};
  const markets=Object.values(manifest.markets);
  assert.doesNotThrow(()=>assertMarkets(markets,manifest));
  for (const data of [[],[markets[0],markets[0]],[markets[1],{...markets[0],bank:'0xbbbb'}],[markets[1],{...markets[0],asset:'0x2222'}]]) assert.throws(()=>assertMarkets(data,manifest));
});

function fixture({ candidateVersion = '1.1.0', candidateCid = 'candidate', changedProd = false, drift = false, wrongMarket = false, network = 'mainnet', prodMissing = false, placementMissing = false, missingFreshMetadata = false } = {}) {
  const market = { marketId:1,asset:'0x1111',bank:'0xaaaa' };
  const manifest = { markets: { brb: market } };
  const name=network==='mainnet'?'biribi-arbitrum-one':'biribi';
  const { projectId: BRB_PROJECT_ID, name: BRB_PROJECT_NAME } = projectForSubgraph(name);
  const entry = version => ({ version, health:'healthy',synced:true,public_endpoint_enabled:false,private_endpoint_enabled:true,deployments:[{}],
    private_graphql_endpoint:`/api/private/${BRB_PROJECT_ID}/subgraphs/${name}/${version}/gn` });
  const writes=[], runs=[], reports=[];
  let lists=0, promoted=false;
  const fetcher=async(url, options={}) => {
    let data;
    if (url.endsWith('/projects')) data={ data:[{ projectId:BRB_PROJECT_ID,name:BRB_PROJECT_NAME,currentlyAuthenticated:true }] };
    else if (url.endsWith('/subgraphs/'+name)) {
      lists++;
      data={data:[entry('1.0.0'),entry(candidateVersion),...(prodMissing&&!promoted?[]:[{...entry('prod'),tag:{target_version: changedProd && lists>1 ? '1.0.1' : promoted ? candidateVersion:'1.0.0'}}])]};
      if (missingFreshMetadata && lists > 1) data = {};
    } else if (url.endsWith('/deployments')) {
      // The real deployments filter does not contain aliases.
      data={data:[entry('1.0.0'),entry(candidateVersion)]};
    } else if (url.endsWith('/rpc')) data={result:'0x'+(network==='mainnet'?42161:421614).toString(16)};
    else if (options.method==='PUT') { writes.push(url); if(url.endsWith('/tags/prod')) promoted=true; data={}; }
    else {
      const candidate=url.includes('/'+candidateVersion+'/') || (url.includes('/prod/') && promoted);
      data={data:{_meta:{deployment:candidate?candidateCid:'live',hasIndexingErrors:false,block:{number:123}},markets:[wrongMarket?{...market,bank:'0xbbbb'}:market],roulettePlacements:placementMissing?[]:[{id:'0x1',transactionHash:'0x'+'a'.repeat(64)}]}};
    }
    return {ok:true,json:async()=>data};
  };
  return {writes,runs,reports,dependencies:{fetcher,readManifest:()=>manifest,writeReport:report=>reports.push(report),execute:(_node,args,options)=>{
    runs.push({args,env:options.env}); if(drift && args[0].includes('reconcile')) throw Error('Vault balance drift');
  }}};
}
const env={RELEASE_NETWORK:'mainnet',RELEASE_OPERATION:'promote',VERSION:'1.1.0',EXPECTED_LIVE_VERSION:'1.0.0',GOLDSKY_API_TOKEN:'credential'};
test('receipt and block readers verify their own fallbacks and keep vault calls on the state provider', async () => {
  const target = releaseTarget('mainnet', 'promote', '1.1.0', '1.0.0');
  const calls = [];
  const rpc = releaseRpc(target, async (url, options) => {
    const { method } = JSON.parse(options.body);
    assert.equal(options.headers.Authorization, undefined);
    calls.push([url, method]);
    if (method === 'eth_chainId') return { result: '0xa4b1' };
    if (url === target.rpc) throw Error('RPC unavailable');
    return { result: 'verified evidence' };
  });
  await rpc.read('eth_chainId', []);
  assert.deepEqual(await Promise.all([
    rpc.read('eth_getTransactionReceipt', ['hash']),
    rpc.read('eth_getBlockByNumber', ['block', false]),
  ]), ['verified evidence', 'verified evidence']);
  assert.equal(rpc.endpoint(), target.fallbackRpc);
  assert.deepEqual(calls, [
    [target.rpc, 'eth_chainId'], [target.rpc, 'eth_getTransactionReceipt'],
    [target.rpc, 'eth_getBlockByNumber'], [target.receiptFallbackRpc, 'eth_chainId'], [target.fallbackRpc, 'eth_chainId'],
    [target.receiptFallbackRpc, 'eth_getTransactionReceipt'],
    [target.fallbackRpc, 'eth_getBlockByNumber'],
  ]);
  await rpc.read('eth_getTransactionReceipt', ['another-hash']);
  await rpc.read('eth_call', [{}, '0x123']);
  assert.deepEqual(calls.slice(-2), [
    [target.receiptFallbackRpc, 'eth_getTransactionReceipt'], [target.fallbackRpc, 'eth_call'],
  ]);
});

test('a wrong-chain fallback prevents promotion before any tag write', async () => {
  const f = fixture();
  const target = releaseTarget('mainnet', 'promote', '1.1.0', '1.0.0');
  const fetcher = f.dependencies.fetcher;
  f.dependencies.fetcher = async (url, options) => {
    if (url === target.rpc) throw Error('RPC unavailable');
    if (url === target.fallbackRpc) return { ok: true, json: async () => ({ result: '0x1' }) };
    return fetcher(url, options);
  };
  await assert.rejects(runReleaseCheck(env, f.dependencies), /RPC chain mismatch/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.reports.at(-1).promotionAttempted, false);
});
test('a throttled receipt is retried with a bounded delay', async () => {
  const target = releaseTarget('mainnet', 'promote', '1.1.0', '1.0.0');
  let receipts = 0;
  const delays = [];
  const rpc = releaseRpc(target, async (url, options) => {
    assert.equal(url, target.rpc);
    if (JSON.parse(options.body).method === 'eth_chainId') return { result: '0xa4b1' };
    if (++receipts < 3) throw Object.assign(Error(), { httpStatus: 429 });
    return { result: 'receipt' };
  }, async ms => delays.push(ms));
  await rpc.read('eth_chainId', []);
  assert.equal(await rpc.read('eth_getTransactionReceipt', ['hash']), 'receipt');
  assert.deepEqual(delays, [800, 1600]);
});
test('mainnet promotion requires comparison and exact vault reconciliation before one private tag move',async()=>{
  const f=fixture(); const report=await runReleaseCheck(env,f.dependencies);
  assert.equal(report.promoted,true);
  assert.deepEqual(f.runs.map(run=>run.args),[['scripts/validate-deploy.mjs','1.0.0','1.1.0'],['scripts/reconcile-vaults.mjs','deployments/arbitrum-one.json']]);
  assert.equal(f.runs[1].env.TOLERANCE,'0');
  assert.equal(f.runs[1].env.RPC_URL,'https://arb1.arbitrum.io/rpc');
  assert.equal(f.writes.filter(url=>url.endsWith('/tags/prod')).length,1);
});
test('wrong markets, vault drift and a concurrently changed prod prevent every tag write',async()=>{
  for(const options of [{wrongMarket:true},{drift:true},{changedProd:true}]) {
    const f=fixture(options); await assert.rejects(runReleaseCheck(env,f.dependencies));
    assert.equal(f.writes.length,0);
    assert.equal(f.reports.at(-1).promoted,false);
  }
});
test('read-only Sepolia inspection distinguishes a missing version from a missing alias', async () => {
  for (const prodMissing of [true, false]) {
    const f = fixture({ network: 'testnet', prodMissing });
    const report = await runReleaseCheck({ ...env, RELEASE_NETWORK: 'testnet', RELEASE_OPERATION: 'inspect', VERSION: '0.2.0' }, f.dependencies);
    assert.equal(report.prodPresent, !prodMissing);
    assert.equal(report.candidatePresent, false);
    assert.equal(f.writes.length, 0);
  }
});
test('inspection distinguishes a 404 on an existing private alias from an absent alias', async () => {
  const f = fixture({ network: 'testnet' });
  const { fetcher } = f.dependencies;
  f.dependencies.fetcher = (url, opts) => url.endsWith('/prod/gn') ? { ok: false, status: 404 } : fetcher(url, opts);
  const report = await runReleaseCheck({ ...env, RELEASE_NETWORK: 'testnet', RELEASE_OPERATION: 'inspect' }, f.dependencies);
  assert.equal(report.prodPresent, true);
  assert.equal(report.prodPrivateOnly, true);
  assert.equal(report.prodQueryStatus, 404);
  assert.equal(report.prodIndex, null);
  assert.equal(report.candidate._meta.deployment, 'candidate');
  assert.equal(f.writes.length, 0);
});
test('restoring the historical Sepolia version checks its recorded CID before any tag change', async () => {
  const candidateVersion = '0.2.0';
  const restore = { ...env, RELEASE_NETWORK: 'testnet', RELEASE_OPERATION: 'restore-testnet', VERSION: candidateVersion };
  const options = { network: 'testnet', prodMissing: true, candidateVersion };
  const wrong = fixture(options);
  await assert.rejects(runReleaseCheck(restore, wrong.dependencies), /Unexpected deployment CID/);
  assert.equal(wrong.runs.length, 0);
  assert.equal(wrong.writes.length, 0);
  const known = fixture({ ...options, candidateCid: 'QmWo4aTAH5bGqMa4w4cs5rZzpV4fWkDRtYGkojhxS5tcuc' });
  assert.equal((await runReleaseCheck(restore, known.dependencies)).promoted, true);
});
test('Sepolia recovery only recreates a missing alias after receipts and zero-drift reconciliation',async()=>{
  const f=fixture({network:'testnet',prodMissing:true});
  const report=await runReleaseCheck({...env,RELEASE_NETWORK:'testnet',RELEASE_OPERATION:'restore-testnet'},f.dependencies);
  assert.equal(report.promoted,true);
  assert.deepEqual(f.runs.map(run=>run.args),[['scripts/reconcile-vaults.mjs','deployments/arbitrum-sepolia.json']]);
  assert.equal(f.writes.filter(url=>url.endsWith('/tags/prod')).length,1);
});
test('Sepolia recovery cannot overwrite an alias or publish without placement receipts',async()=>{
  for(const options of [{network:'testnet'},{network:'testnet',prodMissing:true,placementMissing:true}]) {
    const f=fixture(options);
    await assert.rejects(runReleaseCheck({...env,RELEASE_NETWORK:'testnet',RELEASE_OPERATION:'restore-testnet'},f.dependencies));
    assert.equal(f.writes.length,0);
  }
});
test('missing fresh deployment metadata cannot be mistaken for an absent Sepolia alias',async()=>{
  const f=fixture({network:'testnet',prodMissing:true,missingFreshMetadata:true});
  await assert.rejects(runReleaseCheck({...env,RELEASE_NETWORK:'testnet',RELEASE_OPERATION:'restore-testnet'},f.dependencies),/state is unknown/);
  assert.equal(f.writes.length,0);
  assert.equal(f.reports.at(-1).promotionAttempted,false);
});
