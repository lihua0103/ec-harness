/** KNW-08（02:216）：无套件可起草正反边界及扰动用例，具名独立批准并签版本后才入批准目录。
 *
 *  验收要点：改正文而 claims 未变、缺反例/漏覆盖、换套件、旧回执重放均不得激活（这里覆盖草稿侧的
 *  版本签名与摘要绑定）；期望有扰动例；作者自批被拒；已具名独立批准的套件才可入目录。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  draftSuite,
  approveSuite,
  admitToCatalogue,
  computeSuiteDigest,
  assertFullCoverage,
} from '../src/validation/suite-drafting.ts';

const candidate = (over = {}) => ({
  knowledgeId: 'k.dvp.edc-tagging',
  revision: 3,
  body: 'Synthetic EDC tagging method body.',
  claims: [
    { claimId: 'c-1', claim: 'edc tags come from the binding only', claimDigest: 'a'.repeat(64) },
    { claimId: 'c-2', claim: 'empty binding yields empty tags', claimDigest: 'b'.repeat(64) },
  ],
  ...over,
});

const draft = (over = {}) => draftSuite(candidate(over), 'author:one');

test('draftSuite: 正/反/边界各至少一条，且含扰动用例', () => {
  const suite = draft();
  const groups = new Set(suite.cases.map((c) => c.group));
  assert.ok(groups.has('positive') && groups.has('negative') && groups.has('boundary'));
  assert.equal(suite.cases.filter((c) => c.group === 'positive' && !c.perturbed).length, 2, '每条 claim 一条正例');
  assert.ok(suite.cases.filter((c) => c.perturbed).length >= 1, '至少一条扰动例');
  assert.equal(suite.cases.some((c) => c.perturbed && c.expectMatch === false), true, '扰动后不匹配的反例');
  assert.equal(computeSuiteDigest(suite), suite.suiteDigest, '摘要可复算');
});

test('draftSuite: 无 claims 拒绝起草（coverage 必须逐项绑定）', () => {
  assert.throws(() => draft({ claims: [] }), /SUITE_CLAIM_COVERAGE_MISSING/);
});

test('approveSuite: 作者自批被拒（必须具名独立批准）', () => {
  assert.throws(() => approveSuite(draft(), { approverId: 'author:one' }), /SUITE_APPROVAL_NOT_INDEPENDENT/);
});

test('approveSuite: 独立批准人签版本，签名绑定套件摘要与批准时间', () => {
  const suite = draft();
  const approved = approveSuite(suite, { approverId: 'reviewer:two', approvedAt: '2026-12-11T00:00:00.000Z' });
  assert.equal(approved.approval.approverId, 'reviewer:two');
  assert.equal(approved.approval.version, suite.version);
  assert.equal(approved.approval.suiteDigest, suite.suiteDigest);
  assert.ok(approved.approval.signature.length > 0);
});

test('approveSuite: 套件摘要被篡改时拒绝批准', () => {
  const suite = { ...draft(), version: '9.9.9' }; // 改版本不改摘要 → 摘要失配
  assert.throws(() => approveSuite(suite, { approverId: 'reviewer:two' }), /SUITE_DIGEST_MISMATCH/);
});

test('admitToCatalogue: 未批准不得入目录', () => {
  assert.throws(() => admitToCatalogue(draft()), /SUITE_NOT_APPROVED/);
});

test('admitToCatalogue: 已独立批准可入目录，签名与摘要一致', () => {
  const approved = approveSuite(draft(), { approverId: 'reviewer:two', approvedAt: '2026-12-11T00:00:00.000Z' });
  const admission = admitToCatalogue(approved, '2026-12-11T01:00:00.000Z');
  assert.equal(admission.knowledgeId, 'k.dvp.edc-tagging');
  assert.equal(admission.suiteDigest, approved.suiteDigest);
  assert.equal(admission.approverId, 'reviewer:two');
  assert.equal(admission.version, approved.version);
});

test('admitToCatalogue: 批准后改正文 → 版本签名不符拒绝入目录', () => {
  const approved = approveSuite(draft(), { approverId: 'reviewer:two', approvedAt: '2026-12-11T00:00:00.000Z' });
  // 改了 body 而 claims 未变：contentDigest 与 suiteDigest 都会变，旧批准失效。
  const tampered = draft({ body: 'Tampered body that differs.' });
  const replayed = { ...tampered, approval: approved.approval };
  assert.throws(() => admitToCatalogue(replayed), /SUITE_VERSION_SIGNATURE_MISMATCH|SUITE_DIGEST_MISMATCH/);
});

test('assertFullCoverage: 漏覆盖一条 claim 拒绝', () => {
  const suite = draft();
  const missing = candidate({ claims: [...candidate().claims, { claimId: 'c-3', claim: 'x', claimDigest: 'c'.repeat(64) }] });
  assert.throws(() => assertFullCoverage(suite, missing), /SUITE_CLAIM_COVERAGE_MISSING/);
});
