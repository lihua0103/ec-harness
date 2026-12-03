// KT-0h / 架构 §15：读取边界=部署层受控文件清单（IT/执行环境资产），插件工具零判定。
// 本测试只验证边界声明本身：封闭校验、按内容摘要识别（改名不失效）、scope 排除、
// 清单缺失=能力未生效（BOUNDARY_NOT_ENFORCED，不退回拒读）以及部署缺省。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evaluateReadEvidence,
  parseControlledFileManifest,
  parseReadReceipt,
  resolveRunReadScope,
  verifyControlledFile,
} from '../src/controlled-files.js';
import { readDeployment } from '../src/deployment.js';
import { PlatformControlService } from '../src/service.js';
import { PlatformError } from '../src/registry.js';
import type { Principal } from '../src/policy.js';
import { draft } from './helpers.js';

const operator: Principal = { actorId: 'session:read-boundary-test', kind: 'operator' };
const sha = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const masterDigest = sha('master-template-bytes');
const deliverableDigest = sha('deliverable-bytes');

const manifest = () => ({
  files: [
    { logicalName: '母本模板', contentDigest: masterDigest.toUpperCase(), visibleRunScopes: ['*'] },
    { logicalName: '历史交付 DVP', contentDigest: deliverableDigest, visibleRunScopes: ['run-scoring-1'] },
  ],
});
const code = (error: unknown): string | undefined => (error instanceof PlatformError ? error.code : undefined);
/** assert.throws 不返回错误对象：用判定函数取 code。 */
const rejectsWith = (expected: string) => (error: unknown) => code(error) === expected;
const assertThrowsCode = (fn: () => unknown, expected: string) => assert.throws(fn, rejectsWith(expected));

test('KT-0h: 清单封闭校验——未知形状、空列表、空名、非 hex64 摘要、空范围一律拒绝', () => {
  const patches: unknown[] = [
    undefined, null, [], 'files', {}, { files: [] }, { files: 'master' },
    { files: [null] },
    { files: [{ logicalName: '', contentDigest: masterDigest, visibleRunScopes: ['*'] }] },
    { files: [{ logicalName: '母本', contentDigest: 'abc', visibleRunScopes: ['*'] }] },
    { files: [{ logicalName: '母本', contentDigest: masterDigest, visibleRunScopes: [] }] },
    { files: [{ logicalName: '母本', contentDigest: masterDigest, visibleRunScopes: [' '] }] },
  ];
  for (const patch of patches) {
    assertThrowsCode(() => parseControlledFileManifest(patch), 'CONTROLLED_FILES_INVALID');
  }
  // 重复逻辑名不静默合并：同一名称两条声明意味着"哪个摘要算数"没有答案。
  assertThrowsCode(
    () => parseControlledFileManifest({
      files: [
        { logicalName: '母本', contentDigest: masterDigest, visibleRunScopes: ['*'] },
        { logicalName: '母本', contentDigest: deliverableDigest, visibleRunScopes: ['*'] },
      ],
    }),
    'CONTROLLED_FILES_DUPLICATE',
  );
});

test('KT-0h: 清单摘要只取决于规范化条目（大小写/顺序不影响漂移判定）', () => {
  const parsed = parseControlledFileManifest(manifest());
  assert.equal(parsed.digest, parseControlledFileManifest(manifest()).digest);
  const reordered = parseControlledFileManifest({
    files: [
      { logicalName: '历史交付 DVP', contentDigest: deliverableDigest, visibleRunScopes: ['run-scoring-1'] },
      { logicalName: '母本模板', contentDigest: masterDigest, visibleRunScopes: ['*'] },
    ],
  });
  assert.equal(reordered.digest, parsed.digest);
  const drifted = parseControlledFileManifest({
    files: [
      { logicalName: '母本模板', contentDigest: sha('other-bytes'), visibleRunScopes: ['*'] },
      { logicalName: '历史交付 DVP', contentDigest: deliverableDigest, visibleRunScopes: ['run-scoring-1'] },
    ],
  });
  assert.notEqual(drifted.digest, parsed.digest);
});

test('KT-0h: 识别按内容摘要——改名/移动不改变判定，scope 外的文件明确排除', () => {
  const parsed = parseControlledFileManifest(manifest());
  // 生成 Run 看不到历史交付：按 Run 声明排除，而不是按文件名猜。
  const generative = resolveRunReadScope(parsed, 'run-generative-1');
  assert.equal(generative.status, 'DECLARED');
  assert.deepEqual(generative.visible, ['母本模板']);
  assert.deepEqual(generative.excluded, ['历史交付 DVP']);
  const scoring = resolveRunReadScope(parsed, 'run-scoring-1');
  assert.deepEqual(scoring.visible, ['母本模板', '历史交付 DVP']);
  assert.deepEqual(scoring.excluded, []);
  // 内容命中与文件名无关：同名不同内容=不匹配，改名同内容=匹配。
  const bytes = new TextEncoder().encode('master-template-bytes');
  assert.equal(verifyControlledFile(parsed, 'run-generative-1', '母本模板', bytes), 'MATCH');
  assert.equal(verifyControlledFile(parsed, 'run-generative-1', '母本模板', new TextEncoder().encode('edited')), 'MISMATCH');
  assert.equal(verifyControlledFile(parsed, 'run-generative-1', '任意改名', bytes), 'NOT_DECLARED');
  assert.equal(
    verifyControlledFile(parsed, 'run-generative-1', '历史交付 DVP', new TextEncoder().encode('deliverable-bytes')),
    'SCOPE_EXCLUDED',
  );
});

test('KT-0h: 清单缺失=BOUNDARY_NOT_ENFORCED（诚实标注），不退回按名称拒读', () => {
  const scope = resolveRunReadScope(null, 'run-any');
  assert.equal(scope.status, 'BOUNDARY_NOT_ENFORCED');
  assert.equal(scope.manifestDigest, null);
  assert.deepEqual(scope.visible, []);
  assert.deepEqual(scope.excluded, []);
  // 无清单时核对只报"未声明"，插件读取照常（工具层零判定）。
  assert.equal(verifyControlledFile(null, 'run-any', '母本模板', new TextEncoder().encode('x')), 'NOT_DECLARED');
});

test('KT-0h: Run 创建即登记读取面审计；未声明清单同样如实落审计', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-read-boundary-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  try {
    service.registerApp(draft('listing'), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const absent = service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '未声明清单' },
      operator,
    );
    const absentRun = service.createWorkRun(absent.workId, {}, operator);
    assert.equal(service.resolveRunReadScope(absentRun.runId).status, 'BOUNDARY_NOT_ENFORCED');
    const absentAudit = service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'RUN_READ_BOUNDARY_NOT_ENFORCED' && entry.target === absentRun.runId);
    assert.equal(absentAudit.length, 1);

    service.setReadBoundary(parseControlledFileManifest(manifest()));
    const declared = service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '声明清单' },
      operator,
    );
    const declaredRun = service.createWorkRun(declared.workId, {}, operator);
    const scope = service.resolveRunReadScope(declaredRun.runId);
    assert.equal(scope.status, 'DECLARED');
    assert.deepEqual(scope.excluded, ['历史交付 DVP']);
    const declaredAudit = service.audit(0, 100, operator).items
      .filter((entry) => entry.action === 'RUN_READ_BOUNDARY_DECLARED' && entry.target === declaredRun.runId);
    assert.equal(declaredAudit.length, 1);
    assert.deepEqual(declaredAudit[0].details, {
      manifestDigest: parseControlledFileManifest(manifest()).digest,
      visible: 1,
      excluded: 1,
    });

    assertThrowsCode(() => service.resolveRunReadScope('run-absent'), 'RUN_NOT_FOUND');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('KT-0h: 部署缺省 readBoundary=null；损坏的声明拒绝启动而不是静默降级', async () => {  const root = await mkdtemp(join(tmpdir(), 'platform-read-boundary-deploy-'));
  try {
    const app = draft('listing');
    await writeFile(join(root, 'app.json'), JSON.stringify(app));
    const config = {
      worker: { profile: 'synthetic', dshHome: root, workspace: root, runtimeBundleDigest: 'b'.repeat(64), osDomainPolicy: 'development-double' },
      knowledgeStorePath: join(root, 'absent-knowledge.sqlite'),
    };
    const catalog = {
      catalogId: 'synthetic.catalog', runtimeBundleDigest: 'b'.repeat(64), defaultSelectionId: 'synthetic.model',
      entries: [{
        selectionId: 'synthetic.model', provider: 'synthetic', model: 'synthetic', displayName: 'Synthetic',
        adapter: 'synthetic', adapterVersion: '1', enabled: true, verification: 'provider-declared',
        capabilities: { contextWindow: 1000, modalities: ['text'] }, parameters: { maxTokens: true },
      }],
    };
    const write = async (name: string, readBoundary?: unknown) => {
      await writeFile(join(root, name), JSON.stringify({
        config, applications: ['app.json'], catalog,
        ...(readBoundary !== undefined ? { readBoundary } : {}),
      }));
      return readDeployment(join(root, name));
    };
    assert.equal((await write('absent.json')).readBoundary, null);
    const declared = await write('declared.json', manifest());
    assert.equal(declared.readBoundary?.entries.length, 2);
    await assert.rejects(write('broken.json', { files: [{ logicalName: '母本' }] }), rejectsWith('CONTROLLED_FILES_INVALID'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const receipt = (patch: Record<string, unknown> = {}) => ({
  runId: 'run-generative-1',
  tool: 'dm_dvp_read_workbook',
  logicalName: 'template.xlsx',
  contentDigest: masterDigest,
  at: '2026-12-02T08:00:00.000Z',
  ...patch,
});

test('KT-0h: 读取回执封闭校验——未知键/缺字段/非摘要/非时刻一律拒绝', () => {
  const parsed = parseReadReceipt(receipt({ contentDigest: masterDigest.toUpperCase(), at: '2026-12-02T16:00:00+08:00' }));
  assert.equal(parsed.contentDigest, masterDigest);
  assert.equal(parsed.at, '2026-12-02T08:00:00.000Z');
  const patches: unknown[] = [
    undefined, null, [], 'receipt',
    receipt({ extra: true }),
    receipt({ runId: '' }),
    receipt({ tool: '  ' }),
    receipt({ logicalName: 42 }),
    receipt({ contentDigest: 'abc' }),
    receipt({ at: 'not-a-time' }),
  ];
  for (const patch of patches) {
    assertThrowsCode(() => parseReadReceipt(patch), 'READ_RECEIPT_INVALID');
  }
});

test('KT-0h: 取证按内容摘要分档——可见读/排除读/清单外；清单缺失=全部清单外', () => {
  const parsed = parseControlledFileManifest(manifest());
  const evidence = evaluateReadEvidence(parsed, 'run-generative-1', [
    parseReadReceipt(receipt()),
    parseReadReceipt(receipt({ tool: 'util_read', logicalName: '改名后的历史交付', contentDigest: deliverableDigest })),
    parseReadReceipt(receipt({ tool: 'util_read', logicalName: '清单外文件', contentDigest: sha('unknown-bytes') })),
  ]);
  assert.equal(evidence.status, 'DECLARED');
  assert.equal(evidence.manifestDigest, parsed.digest);
  assert.deepEqual(evidence.visibleRead, ['template.xlsx']);
  // 排除读按内容摘要命中：文件名/目录不参与判定。
  assert.deepEqual(evidence.excludedRead, ['改名后的历史交付']);
  assert.deepEqual(evidence.undeclaredRead, ['清单外文件']);
  assert.equal(evidence.receipts, 3);
  const undeclared = evaluateReadEvidence(null, 'run-any', [parseReadReceipt(receipt({ runId: 'run-any' }))]);
  assert.equal(undeclared.status, 'BOUNDARY_NOT_ENFORCED');
  assert.equal(undeclared.manifestDigest, null);
  assert.deepEqual(undeclared.visibleRead, []);
  assert.deepEqual(undeclared.undeclaredRead, ['template.xlsx']);
});

test('KT-0h: 回执落库幂等并留审计；Run 不存在或事实不合法一律拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'platform-read-receipt-'));
  const service = new PlatformControlService(join(root, 'control.sqlite'), null);
  try {
    service.registerApp(draft('listing'), operator);
    service.setDefaultRelease('listing', '1.0.0', { expectedRevision: null }, operator);
    const work = service.createWork(
      { projectId: 'SYN-001', appId: 'listing', appVersion: '1.0.0', title: '回执登记' },
      operator,
    );
    const run = service.createWorkRun(work.workId, {}, operator);
    service.setReadBoundary(parseControlledFileManifest(manifest()));

    const first = service.recordReadReceipt(receipt({ runId: run.runId }));
    assert.deepEqual(first, { recorded: true, duplicate: false });
    const again = service.recordReadReceipt(receipt({ runId: run.runId }));
    assert.deepEqual(again, { recorded: true, duplicate: true });
    assert.equal(
      service.audit(0, 100, operator).items
        .filter((entry) => entry.action === 'RUN_READ_RECEIPT_RECORDED' && entry.target === run.runId).length,
      1,
      '幂等回执只留一条审计',
    );
    const evidence = service.readReceiptEvidence(run.runId);
    assert.deepEqual(evidence.visibleRead, ['template.xlsx']);

    assertThrowsCode(() => service.recordReadReceipt(receipt({ runId: 'run-absent' })), 'RUN_NOT_FOUND');
    assertThrowsCode(() => service.recordReadReceipt({ runId: run.runId }), 'READ_RECEIPT_INVALID');
    assertThrowsCode(() => service.readReceiptEvidence('run-absent'), 'RUN_NOT_FOUND');
  } finally {
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
