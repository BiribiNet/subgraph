import test from 'node:test';
import assert from 'node:assert/strict';
import { projectForSubgraph, assertProjectResponse, verifyGoldskyProject, validateReleaseTarget, assertBuildNetwork } from './goldsky-project.mjs';
const mainnet = 'biribi-arbitrum-one';
const { projectId: BRB_PROJECT_ID, name: BRB_PROJECT_NAME } = projectForSubgraph(mainnet);
const project = { projectId: BRB_PROJECT_ID, name: BRB_PROJECT_NAME, currentlyAuthenticated: true };
test('requires authenticated BRB project ID and name, never merely project membership', () => {
  assert.deepEqual(assertProjectResponse({ data: [project] }, mainnet), { projectId: BRB_PROJECT_ID, name: BRB_PROJECT_NAME });
  for (const data of [[], [{ ...project, currentlyAuthenticated: false }], [{ ...project, name: 'other' }], [{ ...project, projectId: 'project_other' }], [project, project]]) {
    assert.throws(() => assertProjectResponse({ data }, mainnet));
  }
  assert.throws(() => assertProjectResponse({}, mainnet));
});
test('project checks are read-only and transport errors redact credentials', async () => {
  await verifyGoldskyProject('secret', mainnet, async (url, options) => {
    assert.equal(options.method, undefined);
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => ({ data: [project] }) };
  });
  await assert.rejects(verifyGoldskyProject('secret', mainnet, async () => { throw new Error('secret'); }), error => !error.message.includes('secret'));
});
test('Sepolia preflight distinguishes refused credentials and project drift without disclosing responses', async () => {
  const expected = projectForSubgraph('biribi');
  const active = { ...expected, currentlyAuthenticated: true };
  for (const [response, reason] of [
    [{ ok: false, status: 401, statusText: 'secret' }, 'HTTP 401'],
    [{ ok: true, json: async () => ({ data: [project] }) }, 'project ID mismatch'],
    [{ ok: true, json: async () => ({ data: [{ ...active, name: 'secret' }] }) }, 'project name mismatch'],
    [{ ok: true, json: async () => ({ data: [] }) }, 'no unique active project'],
    [{ ok: true, json: async () => { throw Error('secret'); } }, 'invalid project response'],
  ]) {
    await assert.rejects(verifyGoldskyProject('secret', 'biribi', async () => response),
      err => err.message.includes(reason) && !err.message.includes('secret'));
  }
});
test('mainnet cannot use the existing testnet subgraph name', () => {
  assertBuildNetwork('biribi', '    network: arbitrum-sepolia\n');
  assertBuildNetwork('biribi-arbitrum-one', '    network: arbitrum-one\n');
  assert.throws(() => assertBuildNetwork('biribi', '    network: arbitrum-one\n'));
  assert.throws(() => assertBuildNetwork('biribi-arbitrum-one', '    network: arbitrum-one\n    network: arbitrum-sepolia\n'));
  assert.throws(() => assertBuildNetwork('biribi', ''));
});
test('rejects path/shell injection, public aliases as versions and unknown names', () => {
  validateReleaseTarget('biribi-arbitrum-one', '0.1.0');
  for (const version of ['prod', 'latest', '1.0.0/../../prod', '$(whoami)', '', undefined]) assert.throws(() => validateReleaseTarget('biribi', version));
  assert.throws(() => validateReleaseTarget('other', '1.0.0'));
});

test('Sepolia and Arbitrum One require their own projects', () => {
  const sepolia = { projectId: 'project_cmfbfxud380il01v04gey3ym6', name: 'brb' };
  const payload = { data: [{ ...sepolia, currentlyAuthenticated: true }] };
  assert.deepEqual(assertProjectResponse(payload, 'biribi'), sepolia);
  assert.throws(() => assertProjectResponse(payload, mainnet), /Default Project/);
  assert.throws(() => assertProjectResponse({ data: [project] }, 'biribi'), /project brb/);
});
