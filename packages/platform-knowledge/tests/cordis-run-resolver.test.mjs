/** 同进程解析器装配：未配置 runBindingFile 时也安装 Run 绑定解析闭包，按 ctx.get('clinicalKnowledgeRunResolver')
 *  解析；无解析器/不完整登记仍失败关闭，有完整登记则成功。合成夹具（临时存储、合成绑定与安全目录种子）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../src/cordis.ts';
import { KnowledgeService } from '../src/service.ts';
import { receiptChecker, receiptSeed } from './fixtures/safe-receipt-catalogue.mjs';

const pluginId = 'demo';
const orgId = 'acme';
const region = 'eu';
const projectId = 'P-1';
const context = { pluginId, orgId, region, projectId };
const scope = { pluginId, orgId, region, projectIds: [projectId] };
const manager = { actorId: 'release:manager', kind: 'operator', orgId, region };
const validator = { actorId: 'exec-1', kind: 'validator', orgId, region };

async function prepareStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'pk-cordis-resolver-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const storePath = join(root, 'knowledge.sqlite');
  const source = new KnowledgeService(storePath, { safetyChecker: receiptChecker });
  try {
    const captured = source.capture({ pluginId, orgId, region }, receiptSeed('resolver.k1'));
    source.registerValidator(pluginId, {
      id: 'suite-resolver', version: '1', knowledgeIds: ['resolver.k1'],
      coverage: [{ knowledgeId: 'resolver.k1', candidateDigest: captured.contentDigest, claims: ['claim-a'] }],
      cases: [
        { id: 'pos', group: 'positive', input: 1, expected: 1 },
        { id: 'neg', group: 'negative', input: 2, expected: 2 },
        { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
      ],
      execute: async (_record, testCase) => testCase.input,
    });
    const receipt = await source.validate(context, 'resolver.k1', captured.revision, 'suite-resolver', validator);
    assert.equal(receipt.state, 'ACTIVE');
    source.publishRelease(manager, {
      pluginId, audience: 'org:acme', entries: [{ knowledgeId: 'resolver.k1', revision: captured.revision }], expectedVersion: 0,
    });
    const bind = source.bindKnowledge(manager, {
      pluginId, projectId, appId: 'app-demo', appVersion: '1.0.0',
      releaseDigest: 'release-digest-1', idempotencyKey: 'bind:run-1:1',
    });
    return { root, storePath, bind };
  } finally {
    source.close();
  }
}

function mount(t, root, storePath, provided = new Map(), extra = {}) {
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  const disposers = [];
  apply({
    get: name => provided.get(name), provide: (name, value) => provided.set(name, value),
    tools: { register() {} }, effect: fn => disposers.push(fn()),
  }, { storePath, scopes: [scope], ...extra });
  t.after(() => {
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch { /* 关闭失败不掩盖断言结果 */ }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  });
  return provided;
}

const activeOf = (bind) => ({
  context,
  bindId: bind.bindId,
  bindDigest: bind.bindDigest,
  bindingEpoch: bind.bindingEpoch,
  snapshotDigest: bind.snapshot.snapshotDigest,
});

test('无 runBindingFile 时仍安装 resolver：无解析器或登记不完整失败关闭，提供完整解析器后读取成功', async (t) => {
  const { root, storePath, bind } = await prepareStore(t);
  const provided = mount(t, root, storePath, new Map([['clinicalKnowledgeSafetyChecker', receiptChecker]]));
  const service = provided.get('clinicalKnowledge');
  assert.equal(provided.get('clinicalKnowledgeRunResolver'), undefined);
  assert.throws(
    () => service.readPinned(context, { runId: 'run-1', pluginId }),
    /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/,
    '无解析器且无绑定文件必须失败关闭',
  );
  provided.set('clinicalKnowledgeRunResolver', () => ({ bindId: bind.bindId, context }));
  assert.throws(
    () => service.readPinned(context, { runId: 'run-1', pluginId }),
    /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/,
    '缺少 bindDigest/bindingEpoch/snapshotDigest 的登记不得放行',
  );
  provided.set('clinicalKnowledgeRunResolver', id => id === 'run-1' ? activeOf(bind) : undefined);
  const out = service.readPinned(context, { runId: 'run-1', pluginId });
  assert.equal(out.bind.bindId, bind.bindId);
  assert.equal(out.items.length, 1);
  assert.throws(
    () => service.readPinned(context, { runId: 'run-other', pluginId }),
    /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/,
    '解析器未命中的 Run 仍失败关闭',
  );
});

test('无 runBindingFile 时按 runBindingDir 回落查找 worker 绑定文件，目录无匹配仍失败关闭', async (t) => {
  const { root, storePath, bind } = await prepareStore(t);
  const jobs = join(root, 'platform-jobs');
  const jobDir = join(jobs, 'worker-run-1-x');
  mkdirSync(jobDir, { recursive: true });
  writeFileSync(join(jobDir, 'knowledge-binding.json'), JSON.stringify({
    runId: 'run-1',
    bindingMode: 'service',
    bindId: bind.bindId,
    bindDigest: bind.bindDigest,
    bindingEpoch: bind.bindingEpoch,
    context,
    snapshotDigest: bind.snapshot.snapshotDigest,
    expiresAt: '2999-01-01T00:00:00.000Z',
    records: bind.snapshot.records.map(r => ({ knowledgeId: r.knowledgeId, revision: r.revision, contentDigest: r.contentDigest })),
  }));
  const provided = mount(t, root, storePath, new Map([['clinicalKnowledgeSafetyChecker', receiptChecker]]), { runBindingDir: jobs });
  const service = provided.get('clinicalKnowledge');
  const out = service.readPinned(context, { runId: 'run-1', pluginId });
  assert.equal(out.bind.bindId, bind.bindId);
  assert.equal(out.items.length, 1);
  assert.throws(
    () => service.readPinned(context, { runId: 'run-missing', pluginId }),
    /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/,
    '目录无匹配绑定文件必须失败关闭',
  );
});

test('runBindingFile 指向自身 run 未命中时，回落同目录按 runId 查找绑定文件；无匹配仍失败关闭', async (t) => {
  const { root, storePath, bind } = await prepareStore(t);
  const jobs = join(root, 'platform-jobs');
  const bindingOf = (runId) => JSON.stringify({
    runId,
    bindingMode: 'service',
    bindId: bind.bindId,
    bindDigest: bind.bindDigest,
    bindingEpoch: bind.bindingEpoch,
    context,
    snapshotDigest: bind.snapshot.snapshotDigest,
    expiresAt: '2999-01-01T00:00:00.000Z',
    records: bind.snapshot.records.map(r => ({ knowledgeId: r.knowledgeId, revision: r.revision, contentDigest: r.contentDigest })),
  });
  const selfDir = join(jobs, 'worker-run-a-0');
  const leadDir = join(jobs, 'worker-run-b-1');
  mkdirSync(selfDir, { recursive: true });
  mkdirSync(leadDir, { recursive: true });
  const bindingPath = join(selfDir, 'knowledge-binding.json');
  writeFileSync(bindingPath, bindingOf('run-a'));
  writeFileSync(join(leadDir, 'knowledge-binding.json'), bindingOf('run-b'));
  const provided = mount(t, root, storePath, new Map([['clinicalKnowledgeSafetyChecker', receiptChecker]]), { runBindingFile: bindingPath });
  const service = provided.get('clinicalKnowledge');
  const out = service.readPinned(context, { runId: 'run-b', pluginId });
  assert.equal(out.bind.bindId, bind.bindId);
  assert.equal(out.items.length, 1);
  assert.throws(
    () => service.readPinned(context, { runId: 'run-c', pluginId }),
    /KNOWLEDGE_BIND_RUN_NOT_ASSOCIATED/,
    '同目录无匹配绑定文件必须失败关闭',
  );
});
