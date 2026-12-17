import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const mainnetProject = { projectId: 'project_cmxnhy5374l9v01u92in235ji', name: 'Default Project' };
const testnetProject = { projectId: 'project_cmfbfxud380il01v04gey3ym6', name: 'brb' };
export const API_BASE = 'https://api.goldsky.com';

export function projectForSubgraph(name) {
  if (name === 'biribi-arbitrum-one') return mainnetProject;
  if (name === 'biribi') return testnetProject;
  throw new Error('Unknown Goldsky subgraph.');
}

export function goldskyToken(env = process.env) {
  const configured = env.GOLDSKY_API_TOKEN?.trim() || env.GOLDSKY_TOKEN?.trim();
  if (configured) return configured;
  const file = join(homedir(), '.goldsky', 'auth_token');
  const token = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  if (!token) throw new Error('Set GOLDSKY_API_TOKEN or log in to the target Goldsky project.');
  return token;
}

export function assertProjectResponse(payload, subgraph) {
  const { projectId, name } = projectForSubgraph(subgraph);
  if (!Array.isArray(payload?.data)) throw new Error('Cannot verify Goldsky project identity.');
  const active = payload.data.filter(project => project.currentlyAuthenticated === true);
  if (active.length !== 1 || active[0].projectId !== projectId || active[0].name !== name) {
    throw new Error(`Refusing Goldsky action: token must authenticate project ${name} (${projectId}).`);
  }
  return { projectId, name };
}

export async function verifyGoldskyProject(token, subgraph, fetcher = fetch) {
  const { projectId } = projectForSubgraph(subgraph);
  let reason = 'transport failure';
  try {
    const response = await fetcher(`${API_BASE}/api/admin/project/v1/projects`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000), redirect: 'error',
    });
    if (!response.ok) {
      if (Number.isInteger(response.status)) reason = `HTTP ${response.status}`;
      throw new Error();
    }
    reason = 'invalid project response';
    const payload = await response.json();
    if (Array.isArray(payload?.data)) {
      const active = payload.data.filter(p => p?.currentlyAuthenticated === true);
      reason = active.length !== 1 ? 'no unique active project'
        : active[0].projectId === projectId ? 'project name mismatch' : 'project ID mismatch';
    }
    return assertProjectResponse(payload, subgraph);
  } catch {
    // Transport exceptions and response bodies can contain credentials.
    throw new Error(`Goldsky project verification failed (${reason}); no mutation sent. Expected ${projectId}.`);
  }
}

export function validateReleaseTarget(name, version) {
  if (!['biribi', 'biribi-arbitrum-one'].includes(name) || !/^(?:\d+\.\d+\.\d+|validation-[a-z0-9][a-z0-9-]{0,90})$/.test(version ?? '')) {
    throw new Error('Use biribi/<version> for existing testnet or biribi-arbitrum-one/<version> for mainnet; version must be immutable.');
  }
}

export function assertBuildNetwork(name, manifest) {
  const expected = name === 'biribi-arbitrum-one' ? 'arbitrum-one' : 'arbitrum-sepolia';
  const networks = [...manifest.matchAll(/^\s+["']?network["']?:\s*["']?([a-z0-9-]+)["']?\s*$/gm)].map(match => match[1]);
  if (!networks.length || networks.some(network => network !== expected)) {
    throw new Error(`Refusing cross-environment deployment: ${name} requires every source/template on ${expected}.`);
  }
}
