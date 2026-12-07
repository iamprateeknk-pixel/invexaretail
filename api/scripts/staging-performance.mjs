import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { verifyStagingReadiness, verifyStagingTarget } from '../../web/e2e/staging-preflight.js';
import { summarize } from './load-test.mjs';

const EXPECTED_ACTORS = 100;
const EXPECTED_STORES = 6;
const MIN_ITEMS = 20_000;
const PACE_MS = 350;
const P95_BUDGET_MS = 500;
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_TOKEN_LIFETIME_S = 180;

function readRoster(roster) {
  if (!Array.isArray(roster) || roster.length !== EXPECTED_ACTORS) {
    throw new Error('Configure exactly 100 staging actor sessions.');
  }
  const users = new Set();
  const companies = new Set();
  const stores = new Set();
  for (const actor of roster) {
    if (!actor || typeof actor.accessToken !== 'string' || typeof actor.locationId !== 'string'
        || !/^[a-zA-Z0-9_-]{1,128}$/.test(actor.locationId)
        || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(actor.accessToken)) {
      throw new Error('Each actor needs a staging access token and a store ID.');
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.from(actor.accessToken.split('.')[1], 'base64url').toString('utf8'));
    } catch {
      throw new Error('A fixture access token has an invalid payload.');
    }
    if (typeof payload?.userId !== 'string' || !payload.userId || typeof payload?.companyId !== 'string'
        || !payload.companyId || payload.tokenType !== 'access' || !Number.isSafeInteger(payload.exp)
        || payload.exp <= Date.now() / 1000 + MIN_TOKEN_LIFETIME_S) {
      throw new Error('Every fixture token must be an unexpired staging access token with sufficient remaining lifetime.');
    }
    // This only checks uniqueness and lifetime. The target authenticates every token before its scope counts as verified.
    users.add(payload.userId);
    companies.add(payload.companyId);
    stores.add(actor.locationId);
  }
  if (users.size !== EXPECTED_ACTORS) throw new Error('The roster must contain 100 distinct actors.');
  if (companies.size !== 1 || stores.size !== EXPECTED_STORES) {
    throw new Error('The roster must cover six distinct stores in one company.');
  }
  return stores;
}

async function measuredRound(roster, scenario, request, wait) {
  const started = performance.now();
  const samples = [];
  const pending = [];
  let rateLimited = false;
  for (const actor of roster) {
    if (rateLimited) break;
    pending.push((async () => {
      const sent = performance.now();
      let ok = false;
      try {
        const response = await request(scenario.path(actor), actor);
        if (response.status === 429) rateLimited = true;
        const payload = await response.json();
        ok = response.ok && scenario.accept(payload, actor);
      } catch {
        // Transport, malformed payload and authorization failures count against the scenario.
      }
      samples.push({ ok, ms: performance.now() - sent });
    })());
    await wait(PACE_MS);
  }
  await Promise.all(pending);
  if (rateLimited) throw new Error('Staging rate limit reached. The performance run stopped without retrying.');
  const coveredActors = samples.filter(({ ok }) => ok).length;
  return { name: scenario.name, coveredActors, ...summarize(samples, performance.now() - started) };
}

export async function runStagingPerformance({ apiUrl, release, roster, fetchImpl = fetch, wait = delay }) {
  const stores = readRoster(roster);
  const target = URL.parse(apiUrl);
  if (!target || target.protocol !== 'https:' || target.username || target.password
      || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('Staging performance requires an HTTPS API origin.');
  }
  await verifyStagingTarget(target.origin, release, fetchImpl);
  await verifyStagingReadiness(target.origin, release, fetchImpl);
  const request = (path, actor) => fetchImpl(new URL(path, target), {
    headers: { Authorization: `Bearer ${actor.accessToken}` },
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  async function catalogueFingerprint() {
    const reply = await request('/api/v1/items/version', roster[0]);
    if (!reply.ok) throw new Error('Could not verify the staging catalogue fixture.');
    const { version } = await reply.json();
    const items = typeof version === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(version) ? Number(version.split('.')[0]) : 0;
    if (!Number.isSafeInteger(items) || items < MIN_ITEMS) throw new Error('The staging fixture must contain at least 20,000 items.');
    return { version, items };
  }

  const initialCatalogue = await catalogueFingerprint();
  await wait(PACE_MS);
  const scenarios = [
    {
      name: 'workspace-bootstrap',
      path: () => '/api/v1/workspace/bootstrap',
      accept: (body, actor) => body?.role === 'STORE_USER' && Array.isArray(body.locations)
        && body.locations.some(({ id, type }) => id === actor.locationId && type === 'store'),
    },
    {
      name: 'item-search',
      path: () => '/api/v1/items/search?limit=25',
      accept: (body) => Array.isArray(body?.items) && body.items.length > 0 && body.items.length <= 25,
    },
    {
      name: 'blind-count-workspace',
      path: (actor) => `/api/v1/count-workspace/${encodeURIComponent(actor.locationId)}`,
      accept: (body) => Array.isArray(body?.items) && Array.isArray(body.counts) && Array.isArray(body.assignments),
    },
  ];
  const endpoints = [];
  for (const scenario of scenarios) {
    const result = await measuredRound(roster, scenario, request, wait);
    if (scenario.name === 'workspace-bootstrap' && result.coveredActors !== EXPECTED_ACTORS) {
      throw new Error('Staging bootstrap did not confirm store access for every fixture worker.');
    }
    endpoints.push(result);
  }
  const finalCatalogue = await catalogueFingerprint();
  if (finalCatalogue.version !== initialCatalogue.version) throw new Error('The staging catalogue changed during the run.');
  await verifyStagingTarget(target.origin, release, fetchImpl);
  await verifyStagingReadiness(target.origin, release, fetchImpl);

  return {
    release, profile: 'store-worker-read', actors: EXPECTED_ACTORS, stores: stores.size, catalogueItems: initialCatalogue.items,
    requestSpacingMs: PACE_MS, p95BudgetMs: P95_BUDGET_MS, endpoints,
    passed: endpoints.every(({ coveredActors, p95 }) => coveredActors === EXPECTED_ACTORS && p95 <= P95_BUDGET_MS),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const raw = process.env.E2E_PERFORMANCE_ROSTER;
    const out = process.env.STAGING_PERFORMANCE_OUT;
    if (!raw || !out) throw new Error('Configure the staging performance roster and evidence output path.');
    let roster;
    try { roster = JSON.parse(raw); } catch { throw new Error('The staging performance roster must be JSON.'); }
    const report = await runStagingPerformance({ apiUrl: process.env.E2E_API_URL, release: process.env.E2E_EXPECTED_RELEASE, roster });
    await writeFile(out, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
