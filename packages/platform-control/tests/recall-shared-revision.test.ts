import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformControlService } from '../src/service.js';

const actor = { actorId: 'scheduler', kind: 'service' as const };
const operator = { actorId: 'qa', kind: 'operator' as const, orgId: 'A', region: 'EU' };
const entry = { knowledgeId: 'rule', revision: 1, contentDigest: 'a'.repeat(64) };
const next = { ...entry, revision: 2, contentDigest: 'c'.repeat(64) };
const release = { releaseId: 'other', manifestDigest: 'b'.repeat(64), version: 2 };
const scope = { orgId: 'A', region: 'EU', pluginId: 'dm-dvp' };
const current = { ...scope, ...release, state: 'CURRENT', entries: [entry, next] };

test('delivery checks withdrawn revisions in both entry points without reclassifying a sibling release', async () => {
  const pkg = { runId: 'r', state: 'SEALED' };
  const service = Object.create(PlatformControlService.prototype) as PlatformControlService;
  for (const [records, withdrawnEntries, code] of [
    [[entry], [entry], 'DELIVERY_RELEASE_WITHDRAWN'],
    [[next], [entry], 'DELIVERED'],
    [[entry], [], 'DELIVERED'],
    [[entry], undefined, 'DELIVERY_RELEASE_UNVERIFIED'],
    [undefined, [entry], 'DELIVERY_RELEASE_UNVERIFIED'],
  ] as const) {
    const knowledge = { ...scope, release, records };
    const authority = { ...current, withdrawnEntries };
    const access = { getRelease: async () => authority, getReleaseSync: () => authority };
    Object.assign(service, {
      deliveryPackageScope: () => pkg, requireKnowledgeAccess: () => access, knowledgeAccess: access,
      store: { runGet: () => ({ knowledge }) },
      deliveryPackages: { deliver: (_p: string, _n: unknown, _r: number, _a: string, verify: (k: unknown) => void) => {
        verify(knowledge);
        pkg.state = 'DELIVERED';
        return pkg;
      } },
    });
    for (const send of [
      () => service.deliverVerifiedPackage('pkg', undefined, 1, operator),
      async () => service.deliverDeliveryPackage('pkg', undefined, 1, operator),
    ]) {
      pkg.state = 'SEALED';
      if (code === 'DELIVERED') assert.equal((await send()).state, code);
      else await assert.rejects(send, { code });
      assert.equal(pkg.state, code === 'DELIVERED' ? 'DELIVERED' : 'SEALED');
      assert.equal(authority.state, 'CURRENT');
    }
  }
});

test('repeat demand rotates over active tenants with limit 1 and never claims outside the tenant transaction', () => {
  const service = Object.create(PlatformControlService.prototype) as PlatformControlService;
  const tenants = ['A', 'B', 'C'];
  const observed: string[] = [];
  let bound: string | undefined;
  const store = {
    db: { prepare: (sql: string) => ({
      all: () => tenants.map(tenant_id => ({ tenant_id })),
      get: (id: string) => {
        if (sql.includes('set_config')) bound = id;
        return { org: bound, org_id: bound };
      },
    }) },
    transaction: (fn: () => void) => { const prev = bound; try { fn(); } finally { bound = prev; } },
    recallRequestDue: (_limit: number, orgId: string) => {
      assert.equal(orgId, bound);
      return [{ orgId, defectDigest: 'syn', impactJson: JSON.stringify({
        impacted: [], impactedRuns: [], unknown: [], unaddressed: [],
      }) }];
    },
    recallRequestClaim: (item: { orgId: string }) => {
      assert.equal(bound, item.orgId);
      observed.push(item.orgId);
      return item;
    },
    recallRequestAck: () => true, audit: () => {},
  };
  Object.assign(service, { store });
  for (let i = 0; i < 6; ++i) assert.equal(service.publishRecallRequests(actor, { limit: 1 }).published, 1);
  assert.deepEqual(observed, [...tenants, ...tenants]);
  service.publishRecallRequests({ ...actor, orgId: 'B' }, { limit: 1 });
  assert.equal(observed.at(-1), 'B');
  assert.equal(bound, undefined);
});
