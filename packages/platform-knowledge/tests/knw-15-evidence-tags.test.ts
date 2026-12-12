// KNW-15 回归：证据标签只记去项目化属性组合（EDC 族/分期/研究类型），项目名与编号不得入标签。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertNoProjectIdentity,
  buildEvidenceTags,
  parseEvidenceAttributes,
} from '../src/applicability/evidence-tags.ts';

test('合法属性组合派生出三类标签，值归一为小写连字符', () => {
  const tags = buildEvidenceTags({ edcFamily: 'Rave', phase: 'Phase III', studyType: 'RCT' });
  assert.deepEqual(tags, ['edc-family:rave', 'phase:phase-iii', 'study-type:rct']);
});

test('空缺属性跳过，不产生空标签', () => {
  assert.deepEqual(buildEvidenceTags({}), []);
  assert.deepEqual(buildEvidenceTags({ edcFamily: '   ', phase: 'Phase II' }), ['phase:phase-ii']);
});

test('标签含项目名或项目编号时 assertNoProjectIdentity 拒绝', () => {
  for (const identifier of ['PROJ-123', 'HXN6005', 'Clinical Demo Project']) {
    const tags = buildEvidenceTags({ edcFamily: identifier });
    assert.throws(
      () => assertNoProjectIdentity(tags, [identifier]),
      (error) => (error as { code?: string }).code === 'EVIDENCE_TAG_PROJECT_IDENTITY',
    );
  }
});

test('去项目化标签通过校验，标签前缀只有三类', () => {
  const tags = buildEvidenceTags({ edcFamily: 'Medidata Rave', phase: 'Phase I', studyType: 'Observational' });
  assert.doesNotThrow(() => assertNoProjectIdentity(tags, ['PROJ-123', 'HXN6005']));
  for (const tag of tags) assert.match(tag, /^(?:edc-family|phase|study-type):[a-z0-9-]+$/);
});

test('标签对象不含项目名字段：封闭键只有三类属性', () => {
  const parsed = parseEvidenceAttributes({ edcFamily: 'Rave', phase: 'Phase III', studyType: 'RCT' });
  assert.deepEqual(Object.keys(parsed.attributes).sort(), ['edcFamily', 'phase', 'studyType']);
  assert.deepEqual(parsed.tags, ['edc-family:rave', 'phase:phase-iii', 'study-type:rct']);
  assert.throws(
    () => parseEvidenceAttributes({ projectName: '项目甲' }),
    (error) => (error as { code?: string }).code === 'EVIDENCE_ATTRIBUTES_INVALID:projectName',
  );
});

test('属性值形如项目代号或为空时被拒', () => {
  assert.throws(
    () => parseEvidenceAttributes({ edcFamily: 'PROJ-123' }),
    (error) => (error as { code?: string }).code === 'EVIDENCE_TAG_PROJECT_IDENTITY',
  );
  assert.throws(
    () => parseEvidenceAttributes({ phase: '' }),
    (error) => (error as { code?: string }).code === 'EVIDENCE_ATTRIBUTES_INVALID:phase',
  );
});
