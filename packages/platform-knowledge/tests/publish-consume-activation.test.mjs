// D29 legacy 收口：进程内 legacy 激活路径（KnowledgeService/KnowledgeScopeBoundary.validate）与
// platform_knowledge_validate 工具按 Principal kind 收口。
// 断言：agent/operator/service 主体调用一律 KNOWLEDGE_ACTIVATION_NOT_ALLOWED 且候选保持 CANDIDATE；
// 仅 validator 主体可激活；模型工具面固定以 agent 主体调用，返回明确错误码与回执链路指引。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeService } from '../lib/index.js';
import { apply } from '../lib/cordis.js';
import { safeChecker, safeSeed } from './fixtures/safe-catalogue.mjs';

const makeService = () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-activate-'));
  const service = new KnowledgeService(join(root, 'knowledge.sqlite'), { safetyChecker: safeChecker });
  return { root, service, close: () => { service.close(); rmSync(root, { recursive: true, force: true }); } };
};

const ctx = (over = {}) => ({ pluginId: 'demo', projectId: 'P-1', orgId: 'acme', region: 'eu', ...over });
const validator = { actorId: 'exec-1', kind: 'validator', orgId: 'acme', region: 'eu' };
// L01：写入上下文只含可信租户字段（plugin 域）；项目仅出现在读取/验证上下文。
const writeCtx = { pluginId: 'demo', orgId: 'acme', region: 'eu' };
const principal = (kind, over = {}) => ({
  actorId: kind === 'validator' ? 'exec:validator-1' : `subject:${kind}`,
  kind,
  orgId: 'acme',
  region: 'eu',
  ...over,
});

const draft = (id = 'demo.k1') => safeSeed(id, 'claimA');

/** 已安装套件：正/反/边界三组，coverage 绑定候选 digest 与声明的 claims。 */
const installSuite = (service, knowledgeId, candidateDigest) => {
  service.registerValidator('demo', {
    id: 'activation-suite',
    version: '1',
    knowledgeIds: [knowledgeId],
    coverage: [{ knowledgeId, candidateDigest, claims: ['claim-a'] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
};

test('legacy validate：非 validator 主体（agent/operator/service）一律拒绝且不改变候选状态', async () => {
  const s = makeService();
  try {
    const captured = s.service.capture(writeCtx, draft());
    installSuite(s.service, captured.knowledgeId, captured.contentDigest);

    for (const kind of ['agent', 'operator', 'service']) {
      await assert.rejects(
        () => s.service.validate(ctx(), captured.knowledgeId, captured.revision, 'activation-suite', principal(kind)),
        /KNOWLEDGE_ACTIVATION_NOT_ALLOWED/,
        `${kind} 主体不得激活知识`,
      );
      assert.equal(s.service.get(ctx(), captured.knowledgeId).state, 'CANDIDATE', `${kind} 拒绝后仍是 CANDIDATE`);
    }

    // 省略 kind 的默认主体按最小权限 agent 处理，同样拒绝。
    await assert.rejects(
      () => s.service.validate(ctx(), captured.knowledgeId, captured.revision, 'activation-suite', { actorId: 'subject:untyped' }),
      /KNOWLEDGE_ACTIVATION_NOT_ALLOWED/,
    );

    // 门面（KnowledgeScopeBoundary）不再提供无主体激活通道：缺主体也由服务层拒绝。
    const { KnowledgeScopeBoundary } = await import('../lib/index.js');
    const boundary = new KnowledgeScopeBoundary(s.service, { pluginId: 'demo', orgId: 'acme', region: 'eu', allProjects: true });
    await assert.rejects(
      () => boundary.validate({ projectId: 'P-1' }, captured.knowledgeId, captured.revision, 'activation-suite', principal('agent')),
      /KNOWLEDGE_ACTIVATION_NOT_ALLOWED/,
    );
    assert.equal(s.service.get(ctx(), captured.knowledgeId).state, 'CANDIDATE');
  } finally {
    s.close();
  }
});

test('legacy validate：validator 主体可激活（正向对照），其余主体的拒绝不影响后续合法激活', async () => {
  const s = makeService();
  try {
    const captured = s.service.capture(writeCtx, draft());
    installSuite(s.service, captured.knowledgeId, captured.contentDigest);
    await assert.rejects(
      () => s.service.validate(ctx(), captured.knowledgeId, captured.revision, 'activation-suite', principal('agent')),
      /KNOWLEDGE_ACTIVATION_NOT_ALLOWED/,
    );
    const receipt = await s.service.validate(
      ctx(), captured.knowledgeId, captured.revision, 'activation-suite', principal('validator'),
    );
    assert.equal(receipt.state, 'ACTIVE');
    assert.equal(receipt.validationScope, 'CONTENT_CLAIMS');
    assert.equal(s.service.get(ctx(), captured.knowledgeId).state, 'ACTIVE');
  } finally {
    s.close();
  }
});

test('工具面 platform_knowledge_validate：固定 agent 主体 → KNOWLEDGE_ACTIVATION_NOT_ALLOWED，候选不激活', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pk-activate-tool-'));
  try {
    const registered = [];
    let provided;
    const ctxStub = {
      get: (name) => (name === 'clinicalKnowledgeSafetyChecker' ? safeChecker : undefined),
      provide: (name, value) => { provided = { name, value }; },
      effect: (fn) => { fn(); },
      tools: { register: (tool) => registered.push(tool) },
    };
    apply(ctxStub, {
      storePath: join(root, 'knowledge.sqlite'),
      scopes: [{ pluginId: 'demo', orgId: 'acme', region: 'eu', allProjects: true }],
    });
    assert.equal(provided?.name, 'clinicalKnowledge');
    const service = provided.value;
    try {
      const captured = service.capture(writeCtx, draft());
      installSuite(service, captured.knowledgeId, captured.contentDigest);
      const tool = registered.find((entry) => entry.name === 'platform_knowledge_validate');
      assert.ok(tool, '工具仍注册（返回明确错误码，而不是静默缺失）');
      const result = JSON.parse(await tool.execute({
        pluginId: 'demo',
        projectId: 'P-1',
        knowledgeId: captured.knowledgeId,
        revision: captured.revision,
        validatorId: 'activation-suite',
      }, {}));
      assert.equal(result.ok, false);
      assert.equal(result.error, 'KNOWLEDGE_ACTIVATION_NOT_ALLOWED');
      assert.equal(result.fallback, 'NONE');
      assert.match(result.hint, /V-01|applyValidationReceipt|回执/);
      assert.equal(service.get(ctx(), captured.knowledgeId).state, 'CANDIDATE', '工具调用不能自激活');
    } finally {
      service.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});