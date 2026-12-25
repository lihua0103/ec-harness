import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import Tools from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Plugin from '../src/cordis.ts';
import { draft } from './helpers.js';
import { AuthorizationError, type Principal } from '../src/policy.js';
import { validateConfig } from '../src/config.js';
import { requireIsolatedPg } from './isolated-pg-config.js';
import { createFixtureDatabase } from './pg-fixture.js';

// 本套件测的就是门面克隆路径：在任何 store/service 构造之前显式切回，跑完恢复。
process.env.EC_TEST_CONTROL_FACADE = 'clone';
after(() => { delete process.env.EC_TEST_CONTROL_FACADE; });

// 控制存储 PG 已成唯一口径（SQLite 回落已删除）：bundle 装配缺 PG 连接即拒绝启动。本套件
// 自给自足——经隔离守卫取本轮唯一连接参数（缺本轮标志或不一致直接抛错，绝不回落连共享/
// 普通 PG），随机唯一名测试库经统一建库入口 before 自建（建库即记账延迟删库）；门面库由
// DSH_HOME 下的存储路径派生，库段只提供同机坐标。
const pg = requireIsolatedPg();
const connectionString = (database: string): string => {
  const url = new URL(pg.url);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
};
const DB_NAME = `ecctlx_cordis_${process.pid}_${randomBytes(3).toString('hex')}`;
const DB_URL = connectionString(DB_NAME);

before(() => {
  createFixtureDatabase({ prefix: 'cordis', name: DB_NAME });
});

test('the control bundle mounts its tools and service without a worker executor', async () => {
  const ctx = new Context();
  const root = await mkdtemp(join(tmpdir(), 'platform-control-mount-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  try {
    // alpha.4 SystemPrompt needs the sessionProjections service chain, which this wiring cannot resolve; the prompt is not what these tests exercise.
    ctx.provide('systemPrompt', { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>);
    await ctx.plugin(Tools);
    // alpha.4 resolves tool lookups through a mounted root; install the native one as the host does.
    ctx.tools.setRoot(new NativeToolRegistry());
    const fiber = ctx.plugin(Plugin, { controlPgUrl: DB_URL });
    await fiber;
    assert(ctx.platformControl);
    assert.equal(typeof ctx.get('clinicalKnowledgeRunResolver'), 'function', 'bundle 必须向同进程知识服务提供 Run 解析器');
    for (const name of [
      'platform_control_status',
      'platform_app_register',
      'platform_run_create',
      'platform_run_cancel',
      'platform_run_artifacts',
      'platform_work_create',
      'platform_work_list',
      'platform_work_get',
      'platform_work_archive',
      'platform_work_runs',
      'platform_work_run_create',
      'platform_workbench_snapshot',
      'platform_model_catalog',
      'platform_model_catalog_register',
      'platform_model_preference_set',
      'platform_audit_events',
    ]) {
      assert(ctx.tools.get(name), name);
    }
    assert.throws(
      () => ctx.platformControl.createRun('missing', '1.0.0', {}, { actorId: 'session:test', kind: 'operator' }),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'APP_NOT_FOUND',
    );
    await fiber.dispose();
    assert.equal(ctx.tools.get('platform_control_status'), undefined);
  } finally {
    await ctx.fiber.dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});

test('bundle config is validated and allowedApps restricts the local operator', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-control-config-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  const principal: Principal = { actorId: 'session:test', kind: 'operator' };
  try {
    assert.throws(
      () => validateConfig({ unknownKey: true }),
      (error: unknown) => error instanceof Error && 'code' in error && error.code === 'PLATFORM_CONFIG_INVALID',
    );
    const ctx = new Context();
    // alpha.4 SystemPrompt needs the sessionProjections service chain, which this wiring cannot resolve; the prompt is not what these tests exercise.
    ctx.provide('systemPrompt', { tools: () => () => {} } satisfies Pick<Context['systemPrompt'], 'tools'>);
    await ctx.plugin(Tools);
    // alpha.4 resolves tool lookups through a mounted root; install the native one as the host does.
    ctx.tools.setRoot(new NativeToolRegistry());
    const fiber = ctx.plugin(Plugin, { allowedApps: ['listing'], controlPgUrl: DB_URL });
    await fiber;
    assert.equal(ctx.platformControl.registerApp(draft('listing'), principal).appId, 'listing');
    assert.throws(
      () => ctx.platformControl.registerApp(draft('other'), principal),
      (error: unknown) => error instanceof AuthorizationError && error.code === 'PLATFORM_APP_ACCESS_DENIED',
    );
    await fiber.dispose();
    await ctx.fiber.dispose();
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});
