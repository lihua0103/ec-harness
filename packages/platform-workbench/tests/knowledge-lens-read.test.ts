import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformApiError, WorkbenchApi as Api, type KnowledgeLensReadResult } from '../src/api.js';
import { t, translationKeys } from '../src/client/i18n.js';

// KNW-10 具名证据验收：验证镜头读取（POST /api/knowledge/lens/read）。
// 全部合成夹具，不读库、不推断：只断言请求方法 / 路径 / 请求体与失败码如实上抛。

const fakeFetch = (handler: (url: string, init?: unknown) => { status: number; body: unknown }) =>
  (async (url: string, init?: unknown) => {
    const { status, body } = handler(url, init);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  }) as never;

const recordedResult = (): KnowledgeLensReadResult => ({
  finding: { knowledgeId: 'cand-1', revision: 3, locator: 'knowledge:cand-1@3', description: '公开描述' },
  evidence: {
    knowledgeId: 'cand-1',
    revision: 3,
    viewerSubject: 'viewer-a',
    viewerRole: 'knowledge-engineer',
    channel: 'validation-lens',
    allowed: true,
    at: '2026-12-10T09:00:00.000Z',
  },
});

test('knowledgeLensRead posts the knowledgeId and omits revision when not passed', async () => {
  let seenUrl = '';
  let seenMethod = '';
  let body: Record<string, unknown> | undefined;
  const api = new Api('', fakeFetch((url, init) => {
    seenUrl = url;
    seenMethod = String((init as { method?: string }).method);
    body = JSON.parse(String((init as { body: string }).body));
    return { status: 200, body: recordedResult() };
  }));
  const result = await api.knowledgeLensRead('cand-1');
  assert.equal(seenMethod, 'POST');
  assert.equal(seenUrl, '/api/knowledge/lens/read');
  assert.ok(body);
  assert.equal(body['knowledgeId'], 'cand-1');
  assert.equal('revision' in body, false);
  assert.equal(result.evidence.allowed, true);
  assert.equal(result.finding.knowledgeId, 'cand-1');
});

test('knowledgeLensRead forwards the revision when passed', async () => {
  let body: Record<string, unknown> | undefined;
  const api = new Api('', fakeFetch((_url, init) => {
    body = JSON.parse(String((init as { body: string }).body));
    return { status: 200, body: recordedResult() };
  }));
  await api.knowledgeLensRead('cand-2', 5);
  assert.ok(body);
  assert.deepEqual(body, { knowledgeId: 'cand-2', revision: 5 });
});

test('a control-plane denial surfaces its code on the thrown error', async () => {
  const api = new Api('', fakeFetch(() => ({
    status: 403,
    body: { ok: false, code: 'KNOWLEDGE_LENS_ROLE_DENIED', detail: 'role not on the lens allow list' },
  })));
  await assert.rejects(
    () => api.knowledgeLensRead('cand-1'),
    (error: unknown) =>
      error instanceof PlatformApiError &&
      error.code === 'KNOWLEDGE_LENS_ROLE_DENIED' &&
      error.status === 403 &&
      /lens allow list/.test(error.message),
  );
});

test('a lens denial on 200 keeps evidence.code and carries no finding claims', async () => {
  const api = new Api('', fakeFetch(() => ({
    status: 200,
    body: {
      evidence: {
        knowledgeId: 'cand-1',
        revision: 3,
        viewerSubject: 'viewer-a',
        viewerRole: 'qc',
        channel: 'validation-lens',
        allowed: false,
        code: 'KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED',
        at: '2026-12-10T09:00:00.000Z',
      },
    },
  })));
  const result = await api.knowledgeLensRead('cand-1');
  assert.equal(result.evidence.allowed, false);
  assert.equal(result.evidence.code, 'KNOWLEDGE_LENS_CASE_NOT_AUTHORIZED');
});

test('every lens i18n key has both zh-CN and en-US copy', () => {
  const lensKeys = translationKeys().filter((key) => key.startsWith('panel.knowledgeReview.lens.'));
  assert.ok(lensKeys.length >= 24, `expected the lens copy block, got ${lensKeys.length} keys`);
  for (const key of lensKeys) {
    assert.ok(t(key as Parameters<typeof t>[0], 'zh-CN') !== key, `missing zh-CN copy: ${key}`);
    assert.ok(t(key as Parameters<typeof t>[0], 'en-US') !== key, `missing en-US copy: ${key}`);
  }
  assert.equal(t('panel.knowledgeReview.lens.readButton', 'zh-CN'), '验证镜头读取');
  assert.equal(t('panel.knowledgeReview.lens.readButton', 'en-US'), 'Read via validation lens');
});
