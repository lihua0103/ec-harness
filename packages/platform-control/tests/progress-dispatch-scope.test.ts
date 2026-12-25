/** EL-06 M9 CR13 派发 scope 创建前守门（非 PG）：缺 projectId 不造默认租户/项目；ref 与
 *  持久可信绑定不符拒绝；异 scope 创建前零写入。真实工厂正例见 knowledge-curation-dispatch.test.ts（PG 门禁）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateDispatchRequest } from '../src/learning/review-dispatch.js';
import { reviewCaseArtifact, type ReviewCaseRef } from '../src/learning/review-job.js';
import { KNOWLEDGE_REVIEW_PATCH_YAML } from '../src/scenarios/knowledge-review.js';

const reqOf = (ref: Partial<ReviewCaseRef> & { caseId: string; orgId: string; projectId?: string }) => {
  const full = { pluginId: 'dm-dvp', region: 'test', sourceEvent: { eventId: 'e1', kind: 'run.failed', runId: 'r0' }, ...ref } as ReviewCaseRef;
  const { file, patchYaml } = reviewCaseArtifact(full, '2026-12-22T00:00:00.000Z');
  return { launchId: `kreview:${ref.caseId}:1`, case: full, patchYaml, contextPath: '', contextFile: file };
};

test('CR13：review 派发缺 projectId 创建前拒绝（不造默认项目）；合法 projectId 通过校验', () => {
  assert.throws(
    () => validateDispatchRequest(reqOf({ caseId: 'c1', orgId: 'org-a' })),
    (error: unknown) => (error as { code?: string }).code === 'KNOWLEDGE_REVIEW_CASE_INVALID',
  );
  assert.doesNotThrow(() => validateDispatchRequest(reqOf({ caseId: 'c2', orgId: 'org-a', projectId: 'p1' })));
});

test('CR13：ref 与持久可信绑定异 scope 拒绝（org/project 任一不符或绑定缺失），同 scope 通过', async () => {
  const refShape = { caseId: 'c1', pluginId: 'dm-dvp', orgId: 'org-a', projectId: 'p1', region: 'test',
    sourceEvent: { eventId: 'e1', kind: 'run.failed', runId: 'r0' } };
  const makeBinding = (over: Record<string, string> = {}) => resolveTrustedCaseBinding(
    { ...refShape, ...over }, async () => ({ ...refShape, ...over }), 'kreview:c:1',
  );
  const binding = await makeBinding();
  assert.doesNotThrow(() => assertTrustedCaseReplay({ internalTrustedCaseBinding: binding }, binding, 'kreview:c:1'));
  const wrongOrg = await makeBinding({ orgId: 'org-b' });
  const wrongProject = await makeBinding({ projectId: 'p9' });
  for (const record of [{}, { internalTrustedCaseBinding: wrongOrg }, { internalTrustedCaseBinding: wrongProject }]) {
    assert.throws(
      () => assertTrustedCaseReplay(record, binding, 'kreview:c:1'),
      (error: unknown) => (error as { code?: string }).code === 'TRUSTED_CASE_REPLAY_MISMATCH',
    );
  }
  assert.equal(KNOWLEDGE_REVIEW_PATCH_YAML.includes('reviewTools'), true);
});

import {
  assertTrustedCaseReplay,
  resolveTrustedCaseBinding,
  trustedCaseBindingOfRun,
  verifyTrustedCaseRecord,
  withInternalTrustedCaseBinding,
} from '../src/learning/trusted-case-binding.js';
import { runScopeOf } from '../src/scheduling/progress-reconciliation.js';

const ref = { caseId: 'c1', pluginId: 'dm-dvp', orgId: 'org-a', projectId: 'proj-1', region: 'test',
  sourceEvent: { eventId: 'e1', kind: 'run.failed', runId: 'r0' } };
const trusted = { ...ref };

test('M11 CR13：仅受信记录逐字段一致才放行；缺端口/查无/跨 scope/sourceEvent 不符零创建（拒绝）', async () => {
  await assert.rejects(
    () => resolveTrustedCaseBinding(ref, undefined, 'kreview:c1:1'),
    (e: unknown) => (e as { code?: string }).code === 'TRUSTED_CASE_PORT_MISSING',
  );
  await assert.rejects(
    () => resolveTrustedCaseBinding(ref, async () => undefined, 'kreview:c1:1'),
    (e: unknown) => (e as { code?: string }).code === 'TRUSTED_CASE_NOT_FOUND',
  );
  for (const bad of [
    { ...trusted, orgId: 'org-b' },
    { ...trusted, projectId: 'proj-2' },
    { ...trusted, pluginId: 'other' },
    { ...trusted, sourceEvent: { eventId: 'e2', kind: 'run.failed', runId: 'r0' } },
  ]) {
    await assert.rejects(
      () => resolveTrustedCaseBinding(ref, async () => bad, 'kreview:c1:1'),
      (e: unknown) => (e as { code?: string }).code === 'TRUSTED_CASE_SCOPE_MISMATCH',
    );
  }
  const binding = await resolveTrustedCaseBinding(ref, async () => trusted, 'kreview:c1:1');
  assert.equal(binding.bindingDigest.length, 64);
  assert.equal(binding.orgId, 'org-a');
  assert.equal(binding.projectId, 'proj-1');
  assert.throws(() => verifyTrustedCaseRecord({ ...ref, projectId: '' }, trusted, 'x'),
    (e: unknown) => (e as { code?: string }).code === 'TRUSTED_CASE_SCOPE_MISMATCH');
});

test('M11：绑定只进服务端内部字段；拒绝调用方伪造键；重放摘要不符拒绝；恢复优先读受信绑定', async () => {
  const binding = await resolveTrustedCaseBinding(ref, async () => trusted, 'kreview:c1:1');
  const internal = withInternalTrustedCaseBinding({ goal: 'g' }, binding);
  assert.equal(trustedCaseBindingOfRun({ internalTrustedCaseBinding: internal.internalTrustedCaseBinding }), binding
    ?? undefined);
  assert.deepEqual(trustedCaseBindingOfRun({ internalTrustedCaseBinding: binding }), binding);
  assert.throws(() => withInternalTrustedCaseBinding({ internalTrustedCaseBinding: { forged: true } }, binding),
    (e: unknown) => (e as { code?: string }).code === 'TRUSTED_CASE_BINDING_INJECTED');
  assert.throws(() => assertTrustedCaseReplay({}, binding, 'kreview:c1:1'),
    (e: unknown) => (e as { code?: string }).code === 'TRUSTED_CASE_REPLAY_MISMATCH');
  assert.doesNotThrow(() => assertTrustedCaseReplay({ internalTrustedCaseBinding: binding }, binding, 'kreview:c1:1'));
  // deferred 场景：Run 的 knowledge/workspace 为空，但持久内部受信绑定仍给出真实 scope。
  const deferredRun = { runId: 'r1', snapshot: { state: 'QUEUED' }, internalTrustedCaseBinding: binding };
  assert.deepEqual(runScopeOf(deferredRun as never), { tenantId: 'org-a', projectId: 'proj-1' });
  assert.equal(trustedCaseBindingOfRun({ internalTrustedCaseBinding: { ...binding, bindingDigest: 'x'.repeat(64) } }), undefined);
});
