/** 检索适用性一致合同（KNW-01/PRJ-06/KNW-21 统一口径）：
 *  1) 声明异族（cardMeta.appliesTo）在计入 items/refs/pending 前排除，不占页额、不产空页；
 *  2) 补取页中途凑满时 nextOffset 等于实际扫描位置，不跳过页内未判定候选；
 *  3) 无收窄路径保持旧口径；声明适用性纯函数与批量过滤同口径，单记录统一判定共用同一决策。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { collectNarrowedPage, narrowCandidate } from '../lib/applicability/profile-narrowing.js';
import { declaredEdcVerdict, filterDeclaredEdc } from '../lib/retrieval.js';

const RAVE = { edcFamily: 'Rave' };

/** 声明卡候选：edc 为旧式标签（同族放行），cardMeta.appliesTo 为声明面（声明优先，可异族排除）。 */
const declaredOf = (id, appliesTo) => ({
  knowledgeId: id,
  revision: 1,
  edc: ['Rave'],
  cardMeta: { appliesTo: { edcFamilies: appliesTo } },
});

/** 内存假取页函数：refs 覆盖全量候选（与 store.ftsPage 的 refs 语义一致），calls 记录取页次数。 */
function fakeFetch(flat) {
  let count = 0;
  const refs = flat.map((item) => ({ id: item.knowledgeId, revision: item.revision, digest: `d-${item.knowledgeId}`, state: 'ACTIVE' }));
  return {
    fetch: (offset, limit) => {
      count += 1;
      return { items: flat.slice(offset, offset + limit), total: flat.length, refs };
    },
    calls: () => count,
  };
}

test('声明异族不占页额：limit=1 异族在前同族在后不空页', () => {
  const flat = [declaredOf('zelta-card', ['Zelta']), declaredOf('rave-card', ['Rave'])];
  const { fetch } = fakeFetch(flat);
  const page = collectNarrowedPage(fetch, RAVE, 0, 1);
  assert.deepEqual(page.items.map((i) => i.knowledgeId), ['rave-card'], '异族被排除后取到同族候选，不产空页');
  assert.deepEqual(page.exclusions, [{ knowledgeId: 'zelta-card', revision: 1, reason: 'EDC_NOT_APPLICABLE' }]);
  assert.equal(page.scanned, 2);
  assert.equal(page.nextOffset, 2);
  assert.equal(page.total, 2, 'total 保持原始候选数');
  assert.equal(page.truncated, false);
});

test('补取页中途凑满不跳条：limit=2 时 nextOffset 为实际扫描数', () => {
  const flat = [
    declaredOf('zelta-card', ['Zelta']),
    declaredOf('rave-1', ['Rave']),
    declaredOf('rave-2', ['Rave']),
    declaredOf('rave-3', ['Rave']),
  ];
  const { fetch, calls } = fakeFetch(flat);
  const page = collectNarrowedPage(fetch, RAVE, 0, 2);
  assert.deepEqual(page.items.map((i) => i.knowledgeId), ['rave-1', 'rave-2']);
  assert.deepEqual(page.exclusions, [{ knowledgeId: 'zelta-card', revision: 1, reason: 'EDC_NOT_APPLICABLE' }]);
  assert.equal(page.nextOffset, 3, '第二页扫描到 rave-2 即凑满，nextOffset=3 不跳过 rave-3');
  assert.equal(page.total, 4);
  assert.equal(page.truncated, false);
  assert.equal(page.refs.length, 2, 'refs 与 items 一一对应');
  assert.equal(calls(), 2);
});

test('档案收窄补取页中途凑满不跳条：limit=2 时 nextOffset=3（实际扫描数），rave-3 留给下一页', () => {
  // 独立复现回归：旧实现 scanNarrowingPage 返回整页长度，nextOffset=4 直接跳过 rave-3。
  const flat = [
    { knowledgeId: 'zelta-1', revision: 1, edc: ['zelta'] },
    { knowledgeId: 'rave-1', revision: 1, edc: ['Rave'] },
    { knowledgeId: 'rave-2', revision: 1, edc: ['Rave'] },
    { knowledgeId: 'rave-3', revision: 1, edc: ['Rave'] },
  ];
  const { fetch } = fakeFetch(flat);
  const page = collectNarrowedPage(fetch, RAVE, 0, 2);
  assert.deepEqual(page.items.map((i) => i.knowledgeId), ['rave-1', 'rave-2']);
  assert.deepEqual(page.exclusions, [{ knowledgeId: 'zelta-1', revision: 1, reason: 'EDC_NOT_APPLICABLE' }]);
  assert.equal(page.nextOffset, 3);
  assert.equal(page.total, 4);
  assert.equal(page.scanned, 3);
  assert.equal(page.truncated, false);
});

test('无收窄路径保持旧口径：narrowing=null 只取第一页、不排除', () => {
  const flat = [declaredOf('zelta-card', ['Zelta']), declaredOf('rave-card', ['Rave'])];
  const { fetch, calls } = fakeFetch(flat);
  const page = collectNarrowedPage(fetch, null, 0, 2);
  assert.deepEqual(page.items.map((i) => i.knowledgeId), ['zelta-card', 'rave-card']);
  assert.deepEqual(page.exclusions, []);
  assert.equal(page.refs.length, 2);
  assert.equal(calls(), 1);
});

test('声明适用性纯函数与批量过滤同口径', () => {
  const records = [declaredOf('a', ['Rave']), declaredOf('b', ['Zelta']), declaredOf('c', ['any'])];
  for (const record of records) {
    const single = declaredEdcVerdict(record, RAVE);
    const batch = filterDeclaredEdc([record], RAVE);
    assert.equal(batch.excluded.length, single.applicable ? 0 : 1, record.knowledgeId);
    if (!single.applicable) assert.equal(batch.excluded[0].reason, single.reason);
  }
  // project 为 null（本次检索无 EDC 上下文）时原样放行，行为与未接线前一致。
  assert.deepEqual(declaredEdcVerdict(declaredOf('a', ['Zelta']), null), { applicable: true, status: 'KNOWN_APPLICABLE' });
});

test('ARCH-07: 项目族未知时声明非通配按 UNKNOWN 保留并披露，显式 any/已知异族口径不变', () => {
  const unknownProject = { edcFamily: null };
  assert.deepEqual(declaredEdcVerdict(declaredOf('rave-card', ['Rave']), unknownProject), {
    applicable: true,
    status: 'UNKNOWN',
    reason: 'EDC_UNKNOWN',
    unknownSide: 'project',
  });
  assert.deepEqual(declaredEdcVerdict(declaredOf('any-card', ['any']), unknownProject), {
    applicable: true,
    status: 'KNOWN_APPLICABLE',
  });
  const batch = filterDeclaredEdc([declaredOf('rave-card', ['Rave'])], unknownProject);
  assert.deepEqual(batch.kept.map((record) => record.knowledgeId), ['rave-card']);
  assert.deepEqual(batch.unknown, [
    { record: declaredOf('rave-card', ['Rave']), reason: 'EDC_UNKNOWN', unknownSide: 'project' },
  ]);
  assert.deepEqual(batch.excluded, []);
  const authority = { now: '2026-12-13T00:00:00Z', profile: null };
  const verdict = narrowCandidate(declaredOf('rave-card', ['Rave']), { narrowing: unknownProject, authority });
  assert.equal(verdict.applicable, true);
  assert.equal(verdict.status, 'UNKNOWN');
  assert.equal(verdict.unknown.reason, 'EDC_UNKNOWN');
  assert.equal(verdict.unknown.unknownSide, 'project');
  // 已知项目族下的声明异族仍作为已知不适用排除（CD-07 不跨已知范围兜底）
  const cross = narrowCandidate(declaredOf('zelta-card', ['Zelta']), { narrowing: RAVE, authority });
  assert.equal(cross.applicable, false);
  assert.equal(cross.status, 'KNOWN_INAPPLICABLE');
  assert.equal(cross.exclusion.reason, 'EDC_NOT_APPLICABLE');
});

test('单记录统一判定：声明异族排除；无收窄口径时放行（旧口径）', () => {
  const authority = { now: '2026-12-13T00:00:00Z', profile: null };
  const declared = narrowCandidate(declaredOf('zelta-card', ['Zelta']), { narrowing: RAVE, authority });
  assert.equal(declared.applicable, false);
  assert.equal(declared.status, 'KNOWN_INAPPLICABLE');
  assert.equal(declared.exclusion.reason, 'EDC_NOT_APPLICABLE');
  assert.deepEqual(
    narrowCandidate(declaredOf('rave-card', ['Rave']), { narrowing: RAVE, authority }),
    { applicable: true, status: 'KNOWN_APPLICABLE' },
  );
  assert.deepEqual(
    narrowCandidate(declaredOf('zelta-card', ['Zelta']), { narrowing: null, authority }),
    { applicable: true, status: 'KNOWN_APPLICABLE' },
    '无收窄口径（narrowing=null）时声明判定放行',
  );
});
