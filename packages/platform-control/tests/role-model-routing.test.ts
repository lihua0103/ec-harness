// MDL-02 角色级模型路由：按角色取模型与族；复核角色必须异族，同族被拒；未指定复核模型时
// 显式标「同族审阅」；路由落库按 role_id 覆盖写。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '../src/registry.js';
import { closeFixtureDb, openFixtureDb } from './pg-fixture.js';
import {
  applyRoleModelRoutingSchema,
  ROLE_MODEL_ROUTING_SCHEMA_ID,
} from '../src/model/role-model-routing-schema.js';
import {
  assertCrossFamily,
  roleModelRoutingList,
  roleModelRoutingUpsert,
  routeForReviewer,
  routeForRole,
  type RoleModelCatalogue,
} from '../src/model/role-model-routing.js';

const catalogue: RoleModelCatalogue = {
  byRole: {
    'role-writer': [{ modelId: 'model-a', family: 'family-a' }],
    'role-reviewer-cross': [{ modelId: 'model-b', family: 'family-b' }],
    'role-reviewer-same': [{ modelId: 'model-a2', family: 'family-a' }],
  },
};

const sameFamily = (error: unknown): boolean =>
  error instanceof PlatformError && error.code === 'MODEL_REVIEW_SAME_FAMILY';

test('按角色取路由：返回该角色首个候选模型与族', (t) => {
  const route = routeForRole('role-writer', catalogue);
  assert.equal(route.modelId, 'model-a');
  assert.equal(route.family, 'family-a');
  assert.equal(route.explicit, true);
  assert.throws(
    () => routeForRole('role-unknown', catalogue),
    (error: unknown) => error instanceof PlatformError && error.code === 'MODEL_ROUTE_UNCONFIGURED',
  );
});

test('复核异族断言：异族通过，同族被拒', (t) => {
  assertCrossFamily({ modelId: 'model-b', family: 'family-b' }, { modelId: 'model-a', family: 'family-a' });
  assert.throws(
    () => assertCrossFamily({ modelId: 'model-a2', family: 'family-a' }, { modelId: 'model-a', family: 'family-a' }),
    sameFamily,
  );
  assert.throws(
    () => assertCrossFamily({ modelId: 'model-x', family: '' }, { modelId: 'model-a', family: 'family-a' }),
    (error: unknown) => error instanceof PlatformError && error.code === 'MODEL_REVIEW_FAMILY_UNKNOWN',
  );
});

test('复核路由：显式配了异族模型则通过，显式配同族则抛错', (t) => {
  const writer = routeForRole('role-writer', catalogue);
  const cross = routeForReviewer('role-reviewer-cross', writer, catalogue);
  assert.equal(cross.modelId, 'model-b');
  assert.equal(cross.sameFamilyReview, false);
  assert.throws(() => routeForReviewer('role-reviewer-same', writer, catalogue), sameFamily);
});

test('复核路由：未指定复核模型时退回写作模型并标同族审阅', (t) => {
  const writer = routeForRole('role-writer', catalogue);
  const fallback = routeForReviewer('role-no-reviewer', writer, catalogue);
  assert.equal(fallback.modelId, 'model-a');
  assert.equal(fallback.explicit, false);
  assert.equal(fallback.sameFamilyReview, true, '缺省必须显式记同族审阅，不伪装异族');
});

test('路由落库：建表可重复执行，按 role_id 覆盖写', (t) => {
  const db = openFixtureDb(t);
  applyRoleModelRoutingSchema(db);
  applyRoleModelRoutingSchema(db);
  assert.equal(ROLE_MODEL_ROUTING_SCHEMA_ID, 'dsh.role-model-routing/1');
  roleModelRoutingUpsert(db, { roleId: 'role-writer', modelId: 'model-a', family: 'family-a', updatedAt: '2026-12-11T00:00:00.000Z' });
  roleModelRoutingUpsert(db, { roleId: 'role-reviewer-cross', modelId: 'model-b', family: 'family-b', updatedAt: '2026-12-11T00:00:00.000Z' });
  roleModelRoutingUpsert(db, { roleId: 'role-writer', modelId: 'model-c', family: 'family-c', updatedAt: '2026-12-12T00:00:00.000Z' });
  const rows = roleModelRoutingList(db);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.roleId), ['role-reviewer-cross', 'role-writer']);
  assert.equal(rows[1].modelId, 'model-c');
  assert.equal(rows[1].family, 'family-c');
});
