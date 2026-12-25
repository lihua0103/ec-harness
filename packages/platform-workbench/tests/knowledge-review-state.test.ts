import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PlatformApiError, WorkbenchApi as Api, type KnowledgeReviewCandidate } from '../src/api.js';
import { t } from '../src/client/i18n.js';
import { type KnowledgeReviewRow } from '../src/client/knowledge-states.js';
import {
  reviewAuditAcceptedEvents,
  reviewAuditReceipts,
  stateDispositionErrorText,
} from '../src/client/knowledge-review.js';

// Phase 0 激活审计/撤回视图：状态处置命令 + 激活审计区（只读展示、二次确认、失败显式报错）。
// 全部合成夹具，不读库、不推断：只断言请求方法 / 路径 / 请求体、失败码如实上抛与只读审计提取。

const fakeFetch = (handler: (url: string, init?: unknown) => { status: number; body: unknown }) =>
  (async (url: string, init?: unknown) => {
    const { status, body } = handler(url, init);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  }) as never;

const stateRow = (over: Partial<KnowledgeReviewCandidate> = {}): KnowledgeReviewCandidate => ({
  candidateId: 'cand-1',
  revision: 3,
  lifecycle: 'CANDIDATE',
  ...over,
});

// --- api 客户端：状态处置命令 ---

test('setKnowledgeReviewCandidateState posts the disposition command body', async () => {
  let seenUrl = '';
  let seenMethod = '';
  let body: Record<string, unknown> | undefined;
  const api = new Api('', fakeFetch((url, init) => {
    seenUrl = url;
    seenMethod = String((init as { method?: string }).method);
    body = JSON.parse(String((init as { body: string }).body));
    return { status: 200, body: { ...stateRow(), lifecycle: 'REVOKED' } };
  }));
  const result = await api.setKnowledgeReviewCandidateState('cand-1', 3, 'REVOKED', '误入库，撤回');
  assert.equal(seenMethod, 'POST');
  assert.equal(seenUrl, '/api/knowledge/review/candidates/state');
  assert.ok(body);
  assert.equal(body['candidateId'], 'cand-1');
  assert.equal(body['expectedRevision'], 3);
  assert.equal(body['state'], 'REVOKED');
  assert.equal(body['reason'], '误入库，撤回');
  assert.equal('code' in body, false);
  assert.equal(result.lifecycle, 'REVOKED');
});

test('setKnowledgeReviewCandidateState forwards the optional code', async () => {
  let body: Record<string, unknown> | undefined;
  const api = new Api('', fakeFetch((_url, init) => {
    body = JSON.parse(String((init as { body: string }).body));
    return { status: 200, body: stateRow() };
  }));
  await api.setKnowledgeReviewCandidateState('cand-2', 1, 'SUPERSEDED', '被替代', 'SUPERSEDED_BY_NEW_REVISION');
  assert.ok(body);
  assert.equal(body['state'], 'SUPERSEDED');
  assert.equal(body['code'], 'SUPERSEDED_BY_NEW_REVISION');
});

test('a state disposition failure surfaces its code on the thrown error (fail-closed)', async () => {
  const api = new Api('', fakeFetch(() => ({
    status: 409,
    body: { ok: false, code: 'KNOWLEDGE_REVIEW_STATE_INVALID', detail: 'only CANDIDATE rows may be retired' },
  })));
  await assert.rejects(
    () => api.setKnowledgeReviewCandidateState('cand-1', 3, 'CONFLICT', 'reason'),
    (error: unknown) =>
      error instanceof PlatformApiError &&
      error.code === 'KNOWLEDGE_REVIEW_STATE_INVALID' &&
      error.status === 409 &&
      /only CANDIDATE rows/.test(error.message),
  );
});

// --- 激活审计提取：只取服务端已记录字段，缺省不猜 ---

test('reviewAudit helpers extract recorded accepted events and receipts only', () => {
  const row: KnowledgeReviewRow = {
    ...stateRow({
      acceptedEvents: [{ acceptedBy: 'operator-a', receiptDigests: ['d'.repeat(64)], at: '2026-12-20T09:00:00.000Z' }],
      receipts: [{ receiptDigest: 'd'.repeat(64), requestId: 'req-1', pluginId: 'dm-dvp', revision: 3, outcome: 'PASSED', appliedAt: '2026-12-20T08:00:00.000Z' }],
    }) as KnowledgeReviewRow,
  };
  const events = reviewAuditAcceptedEvents(row);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.acceptedBy, 'operator-a');
  const receipts = reviewAuditReceipts(row);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]?.outcome, 'PASSED');
});

test('rows without audit extras yield empty audit facts (no inference)', () => {
  const row: KnowledgeReviewRow = { candidateId: 'cand-legacy', revision: 1, lifecycle: 'ACTIVE' };
  assert.deepEqual(reviewAuditAcceptedEvents(row), []);
  assert.deepEqual(reviewAuditReceipts(row), []);
});

// --- 错误呈现：状态处置失败显式报错 ---

test('stateDispositionErrorText keeps the code visible and never returns empty', () => {
  const coded = stateDispositionErrorText(new PlatformApiError('KNOWLEDGE_REVISION_STALE', 409, 'revision moved'));
  assert.ok(coded.includes('KNOWLEDGE_REVISION_STALE'));
  assert.ok(coded.includes('revision moved'));
  const plain = stateDispositionErrorText(new Error('network down'));
  assert.equal(plain, 'network down');
  const unknown = stateDispositionErrorText('boom');
  assert.equal(unknown, 'boom');
});

// --- 词典：二次确认 / 审计 / 引用留痕文案在 zh 与 en 齐备 ---

test('state disposition, audit and refs wordings exist in zh-CN and en-US', () => {
  const zhHint = t('panel.knowledgeReview.state.confirmHint', 'zh-CN');
  assert.ok(zhHint.includes('二次确认'), '确认提示必须声明二次确认');
  assert.ok(zhHint.includes('审计事件'), '确认提示必须声明写入审计事件');
  assert.ok(zhHint.includes('历史保留'), '确认提示必须声明历史保留');
  assert.ok(t('panel.knowledgeReview.state.failed', 'zh-CN').includes('状态处置失败'));
  assert.ok(t('panel.knowledgeReview.audit.title', 'zh-CN').includes('激活审计'));
  assert.ok(t('panel.knowledgeReview.audit.none', 'zh-CN').includes('暂无'));
  assert.ok(t('panel.knowledgeReview.refs.none', 'zh-CN').includes('引用方查询接口未装配'));
  assert.ok(/double confirmation/i.test(t('panel.knowledgeReview.state.confirmHint', 'en-US')));
  assert.ok(/activation audit/i.test(t('panel.knowledgeReview.audit.title', 'en-US')));
});

// --- 组件接线（源文本断言，与既有 knowledge-review 测试同一模式） ---

test('review row wires double-confirm disposition, audit block and panel reload', async () => {
  const source = await readFile(new URL('../src/client/knowledge-review.tsx', import.meta.url), 'utf8');
  // 状态处置：二次确认（confirmHint + 原因输入 + 确认/取消），失败显式 role=alert。
  assert.ok(source.includes('knowledge-review-state-confirm'), 'disposition must render a double-confirm step');
  assert.ok(source.includes('knowledge-review-state-reason'), 'disposition must require a recorded reason');
  assert.ok(source.includes('knowledge-review-state-cancel'), 'disposition must offer an escape from the confirm step');
  assert.ok(source.includes('role="alert"'), 'disposition failures must be announced (role=alert)');
  assert.ok(source.includes('stateDispositionErrorText'), 'disposition failures must keep the error code visible');
  // 审计区与引用留痕：只读展示，服务端未记录时如实标「暂无」。
  assert.ok(source.includes('knowledge-review-audit'), 'row must render the activation audit block');
  assert.ok(source.includes('knowledge-review-refs'), 'row must render the citation/basis trail line');
  // 面板接线：处置成功走既有 reload，不新增第二套拉取。
  assert.ok(source.includes('onStateChange={providedRows === undefined ? reload : undefined}'), 'panel reloads via the existing reload path');
  // 语义合同不变：只读评审面声明、reviewRowView 渲染、无模型自批入口。
  assert.ok(source.includes('只读评审面'));
  assert.ok(source.includes('reviewRowView'));
  assert.ok(!/activate|auto-?approve|self-?approve/.test(source), 'review panel must not render an activation surface');
});
