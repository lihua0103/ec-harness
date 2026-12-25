// production profile 回归：reviewTools 是显式 per-run 复盘面开关（curation Run 形态）。
//  - NODE_ENV=production + reviewTools=true：复盘面/技能在 production 生效，capture_safe 不再被
//    生产关闭闸拦成 NO_OUTPUT；legacy platform_knowledge_capture 仍拒绝；validate 恒拒。
//  - NODE_ENV=production + 默认（未开 reviewTools）：生成面保持关闭，技能不注册，
//    capture_safe 仍返回 NO_OUTPUT/KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED。
// 全部使用隔离 PG 与合成字符串，不涉及真实数据或凭据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireDrillPg } from '../../../scripts/lib/clinical-drill-pg.mjs';
import { createDrillDatabase, createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';
import { apply } from '../src/cordis.ts';

const tenant = { orgId: 'synthetic-org', region: 'test' };
const pluginId = 'synthetic';
const project = 'proj-a';
const scope = { pluginId, projectId: project };
const scopeDeclaration = { ...tenant, pluginId, projectIds: [project], locale: 'en-US' };

/** production 受控知识库（RLS + instance org 绑定，同 production-authority 夹具口径）。
 *  requireDrillPg 拒绝 production 环境，必须在切换 NODE_ENV 之前完成校验。 */
function productionDatabase(t) {
  const isolated = requireDrillPg();
  const psql = isolated === 'LOCAL_SYNTHETIC_ONLY' ? join(process.env.PG_BIN, 'psql') : process.env.PG_PSQL_BIN;
  const original = { ...process.env };
  const admin = new URL(original.KNOWLEDGE_PG_URL);
  const suffix = randomUUID().replaceAll('-', '');
  const database = 'ecpknw_prodreview_' + suffix;
  const login = 'writer_' + suffix;
  const password = randomUUID().replaceAll('-', '');
  const exec = (db, input, ...args) => {
    const result = spawnSync(psql, ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', db, ...args],
      { env: original, input, encoding: 'utf8', timeout: 60000 });
    // SQL 与口令不进入测试日志。
    assert.equal(result.status, 0, 'isolated production review database provisioning failed');
  };
  if (isolated === 'LOCAL_SYNTHETIC_ONLY') {
    createDrillDatabase(exec, admin.pathname.slice(1), database);
  } else {
    createFixtureDatabase({ prefix: 'ecpknw_', name: database });
  }
  const install = (file) => exec(database, '', '-v', 'instance_org=' + tenant.orgId,
    '-f', fileURLToPath(new URL('../pg/' + file + '.sql', import.meta.url)));
  install('identity');
  install('schema-ladder');
  exec(database, "CREATE ROLE " + login + " LOGIN NOSUPERUSER NOBYPASSRLS IN ROLE ec_knowledge_writer PASSWORD '" + password + "';");
  admin.pathname = '/' + database;
  const writer = new URL(admin);
  writer.username = login;
  writer.password = password;
  install('rls-policies');
  install('bind-instance-org');
  process.env.NODE_ENV = 'production';
  process.env.KNOWLEDGE_PG_URL = writer.href;
  process.env.EC_KNOWLEDGE_INSTANCE_ORG_ID = tenant.orgId;
  t.after(() => {
    for (const key of ['NODE_ENV', 'KNOWLEDGE_PG_URL', 'EC_KNOWLEDGE_INSTANCE_ORG_ID']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
}

function harness(t, config) {
  productionDatabase(t);
  const registered = [];
  const disposals = [];
  const provided = new Map([['skills', {
    register: (skill) => {
      registered.push(skill);
      return () => disposals.push(skill.name);
    },
  }]]);
  const tools = new Map();
  const cleanup = [];
  apply({
    get: (name) => provided.get(name),
    provide: (name, value) => provided.set(name, value),
    tools: { register: (tool) => tools.set(tool.name, tool) },
    effect: (fn) => cleanup.push(fn()),
  }, { scopes: [scopeDeclaration], ...config });
  t.after(() => {
    for (const fn of cleanup.reverse()) {
      try { fn?.(); } catch { /* 清理失败不掩盖断言结果 */ }
    }
  });
  return { tools, provided, registered, disposals };
}

const call = async (tools, name, args) => JSON.parse(await tools.get(name).execute(args, {}));

const capturePayload = () => ({
  schemaVersion: 1,
  idempotencyKey: randomUUID(),
  abstraction: {
    applicability: ['Synthetic strings'],
    method: 'Trim whitespace',
    validationStrategy: 'Compare trimmed synthetic strings',
    limitations: ['Not a semantic validator'],
    syntheticCases: [{ input: ' a ', expected: 'a' }],
    version: '1.0.0',
  },
});

test('production + reviewTools=true（per-run 复盘面）：技能/复盘工具注册，capture_safe 不被生产闸拦，validate 仍恒拒', async (t) => {
  const { tools, registered } = harness(t, { reviewTools: true });
  // 复盘技能在 production 下随显式 per-run reviewTools 注册（curation Run 依赖 knowledge-engineer）。
  assert.deepEqual(registered.map((skill) => skill.name).sort(), ['knowledge-engineer', 'knowledge-review']);
  // 复盘工具面同样可用；候选/个案读取不被 R6 生成面边界拒绝。
  for (const name of ['platform_knowledge_learning_cases', 'platform_knowledge_learning_case_dispose', 'platform_knowledge_candidates']) {
    assert.ok(tools.get(name), `${name} 已注册`);
  }
  const cases = await call(tools, 'platform_knowledge_learning_cases', { ...scope, status: 'PENDING' });
  assert.equal(cases.ok, undefined, JSON.stringify(cases));
  assert.ok(Array.isArray(cases.cases));
  // capture_safe 不再返回生产关闭闸的 NO_OUTPUT/KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED：
  // 形状错误由服务层返回 KNOWLEDGE_SAFE_SHAPE_INVALID；合法输入进入来源个案查找（无个案 → LEARNING_CASE_NOT_FOUND）。
  const shape = await call(tools, 'platform_knowledge_capture_safe', { ...scope, sourceCaseId: 'case-absent', inputJson: '{}' });
  assert.equal(shape.status, 'NO_OUTPUT');
  assert.equal(shape.code, 'KNOWLEDGE_SAFE_SHAPE_INVALID');
  assert.notEqual(shape.code, 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
  const captured = await call(tools, 'platform_knowledge_capture_safe', {
    ...scope, sourceCaseId: 'case-absent', inputJson: JSON.stringify(capturePayload()),
  });
  assert.notEqual(captured.code, 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
  assert.notEqual(captured.status, 'NO_OUTPUT');
  assert.equal(captured.ok, false);
  assert.equal(captured.error, 'LEARNING_CASE_NOT_FOUND');
  // legacy platform_knowledge_capture 保持原样：production 下仍拒绝。
  const legacy = await call(tools, 'platform_knowledge_capture', { ...scope, draftJson: '{}' });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.error, 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
  // validate 恒拒不变（与 reviewSurface 无关）。
  const validated = await call(tools, 'platform_knowledge_validate', {
    ...scope, knowledgeId: 'missing-candidate', revision: 1, validatorId: 'synthetic-validator',
  });
  assert.equal(validated.ok, false);
  assert.equal(validated.error, 'KNOWLEDGE_ACTIVATION_NOT_ALLOWED');
  assert.equal(validated.fallback, 'NONE');
});

test('production 默认（未开 reviewTools）：生成面保持关闭，技能不注册，capture_safe 仍 NO_OUTPUT 拒绝', async (t) => {
  const { tools, registered } = harness(t, {});
  // 默认生产面关闭：复盘技能与复盘工具均不暴露。
  assert.equal(registered.length, 0, '默认生成面不注册复盘技能');
  for (const name of ['platform_knowledge_learning_cases', 'platform_knowledge_learning_case_dispose', 'platform_knowledge_candidates']) {
    assert.equal(tools.get(name), undefined, `${name} 不注册`);
  }
  // 候选读取仍被生成面边界拒绝。
  const search = await call(tools, 'platform_knowledge_search', { ...scope, states: ['CANDIDATE'] });
  assert.equal(search.ok, false);
  assert.equal(search.error, 'KNOWLEDGE_REVIEW_SCOPE_REQUIRED');
  const projections = await call(tools, 'platform_knowledge_projections', scope);
  assert.equal(projections.ok, false);
  assert.equal(projections.error, 'KNOWLEDGE_REVIEW_SCOPE_REQUIRED');
  // capture_safe 在默认生产面仍返回 NO_OUTPUT 关闭闸（先于形状/来源个案校验）。
  for (const inputJson of ['{}', JSON.stringify(capturePayload())]) {
    const rejected = await call(tools, 'platform_knowledge_capture_safe', { ...scope, sourceCaseId: 'case-absent', inputJson });
    assert.equal(rejected.status, 'NO_OUTPUT');
    assert.equal(rejected.code, 'KNOWLEDGE_SAFE_CAPTURE_NOT_ALLOWED');
  }
  // validate 同样保持恒拒。
  const validated = await call(tools, 'platform_knowledge_validate', {
    ...scope, knowledgeId: 'missing-candidate', revision: 1, validatorId: 'synthetic-validator',
  });
  assert.equal(validated.error, 'KNOWLEDGE_ACTIVATION_NOT_ALLOWED');
});
