// KNW-15 回归：修订侧去项目化属性（EDC 族/分期/研究类型）写入后可读、可按属性区分、项目代号被拒。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../lib/store.js';

const draft = (over = {}) => ({
  knowledgeId: 'knw-ea',
  scope: 'shared',
  kind: 'technical_method',
  title: '标题',
  problemSignal: '信号',
  cause: '原因',
  method: '方法',
  scenarios: [],
  edc: [],
  topics: [],
  preconditions: [],
  notApplicable: [],
  counterexamples: [],
  sources: [],
  ...over,
});

const withStore = (fn) => {
  const root = mkdtempSync(join(tmpdir(), 'pk-evidence-attributes-'));
  const path = join(root, 'knowledge.sqlite');
  const store = new KnowledgeStore(path);
  try {
    fn(store, path);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
};

test('属性写入后可读：原值保留，标签按属性派生', () => {
  withStore((store) => {
    const inserted = store.insert(draft({ evidenceAttributes: { edcFamily: 'Rave', phase: 'Phase III', studyType: 'RCT' } }), 0);
    assert.deepEqual(inserted.evidenceAttributes, { edcFamily: 'Rave', phase: 'Phase III', studyType: 'RCT' });
    assert.deepEqual(inserted.evidenceTags, ['edc-family:rave', 'phase:phase-iii', 'study-type:rct']);
    const read = store.get('knw-ea', 1);
    assert.deepEqual(read.evidenceAttributes, inserted.evidenceAttributes, '读取路径还原属性');
    assert.deepEqual(read.evidenceTags, inserted.evidenceTags, '读取路径还原派生标签');
  });
});

test('不同 EDC 族/分期可按属性列区分', () => {
  withStore((store, path) => {
    store.insert(draft({ knowledgeId: 'knw-rave', evidenceAttributes: { edcFamily: 'Rave', phase: 'Phase II' } }), 0);
    store.insert(draft({ knowledgeId: 'knw-taimei', evidenceAttributes: { edcFamily: 'Taimei', phase: 'Phase III' } }), 0);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT id FROM knowledge_revisions WHERE edc_family=? AND phase=? ORDER BY id")
        .all('Rave', 'Phase II');
      assert.deepEqual(rows.map((row) => String(row.id)), ['knw-rave']);
      const any = db.prepare('SELECT COUNT(*) AS n FROM knowledge_revisions WHERE edc_family IS NOT NULL').get();
      assert.equal(Number(any.n), 2, '属性列随写入同步');
    } finally {
      db.close();
    }
  });
});

test('属性值像项目代号即拒（EVIDENCE_TAG_PROJECT_IDENTITY）', () => {
  withStore((store) => {
    assert.throws(
      () => store.insert(draft({ evidenceAttributes: { studyType: 'PROJ-2026-001 Retrospective' } }), 0),
      (error) => error.code === 'EVIDENCE_TAG_PROJECT_IDENTITY',
    );
  });
});

test('未知键与空值被拒；空属性块不落键', () => {
  withStore((store) => {
    assert.throws(
      () => store.insert(draft({ evidenceAttributes: { projectName: 'X' } }), 0),
      (error) => error.code === 'EVIDENCE_ATTRIBUTES_INVALID:projectName',
    );
    assert.throws(
      () => store.insert(draft({ evidenceAttributes: { phase: '  ' } }), 0),
      (error) => error.code === 'EVIDENCE_ATTRIBUTES_INVALID:phase',
    );
    const record = store.insert(draft({ knowledgeId: 'knw-empty', evidenceAttributes: {} }), 0);
    assert.equal('evidenceAttributes' in record, false, '空属性块不写入记录体');
    assert.equal('evidenceTags' in record, false);
  });
});
