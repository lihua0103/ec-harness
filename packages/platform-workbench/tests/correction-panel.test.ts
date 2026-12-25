/** EL-11-r1 工作台纠错入口的定点测试：纯函数（请求组装、幂等键、预览/结果呈现）与
 *  api 契约（/api/clinical-corrections/* 的方法、路径、请求体）。合成数据，无真实业务数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { WorkbenchApi as Api } from '../src/api.js';
import {
  artifactOptions,
  confirmIdempotencyKey,
  correctionPreviewRequest,
  CORRECTION_REASON_CODES,
  emptyCorrectionDraft,
  previewViewOf,
  resultViewOf,
} from '../src/client/collaboration/correction-panel.js';

// 与控制面 correction-preview.ts:26 / platform-knowledge learning/clinical-correction.ts:4
// 同一口径的封闭原因码，前端不自造。
test('correction reason codes stay the closed server vocabulary', () => {
  assert.deepEqual([...CORRECTION_REASON_CODES], ['PROTOCOL', 'METADATA', 'MEDICAL_REVIEW', 'QC', 'EXCEPTION']);
});

test('artifactOptions keeps only named artifacts with sha256 digests and lowers the digest', () => {
  const options = artifactOptions([
    { name: 'rules.xlsx', digest: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', bytes: 1 },
    { name: 'notes.md', digest: 'not-a-digest', bytes: 1 },
    { name: '', digest: 'b'.repeat(64), bytes: 1 },
  ] as never);
  assert.deepEqual(options, [{ artifactId: 'rules.xlsx', sha256: 'a'.repeat(64) }]);
});

const DRAFT = {
  ...emptyCorrectionDraft(),
  planVersion: 'plan-2.1', edcVersion: 'edc-3.0', visitId: 'V1', formId: 'F1',
  fieldName: 'AGE', condition: 'AGE >= 18', before: '18', after: '19',
  reasonCode: 'PROTOCOL' as const, evidenceDigest: 'b'.repeat(64),
  artifact: { artifactId: 'rules.xlsx', sha256: 'a'.repeat(64) },
};

test('correctionPreviewRequest pins runId, the read revision and the redacted-by-server target', () => {
  const request = correctionPreviewRequest(DRAFT, 3, 'run1');
  assert.ok(request.ok);
  if (request.ok) {
    assert.deepEqual(request.input, {
      runId: 'run1',
      target: {
        planVersion: 'plan-2.1', edcVersion: 'edc-3.0', visitId: 'V1', formId: 'F1',
        fieldName: 'AGE', condition: 'AGE >= 18',
        artifactId: 'rules.xlsx', sha256: 'a'.repeat(64), revision: 3,
      },
      change: { before: '18', after: '19' },
      reasonCode: 'PROTOCOL',
      evidenceDigest: 'b'.repeat(64),
    });
  }
});

test('correctionPreviewRequest refuses an unknown revision, missing fields, a bad evidence digest and a missing artifact', () => {
  assert.equal(correctionPreviewRequest(DRAFT, null, 'run1').ok, false, 'no revision, no request');
  assert.equal(correctionPreviewRequest(DRAFT, 0, 'run1').ok, false, 'revision 0 is not a real lock');
  assert.equal(correctionPreviewRequest({ ...DRAFT, fieldName: '  ' }, 3, 'run1').ok, false);
  assert.equal(correctionPreviewRequest({ ...DRAFT, evidenceDigest: 'short' }, 3, 'run1').ok, false);
  assert.equal(correctionPreviewRequest({ ...DRAFT, artifact: null }, 3, 'run1').ok, false);
  const refused = correctionPreviewRequest({ ...DRAFT, after: '' }, 3, 'run1');
  assert.ok(!refused.ok && refused.reason.includes('after'));
});

test('confirmIdempotencyKey is deterministic per run+preview so a retry replays the same key', () => {
  assert.equal(confirmIdempotencyKey('run1', 'p1'), confirmIdempotencyKey('run1', 'p1'));
  assert.notEqual(confirmIdempotencyKey('run1', 'p1'), confirmIdempotencyKey('run1', 'p2'));
  assert.notEqual(confirmIdempotencyKey('run1', 'p1'), confirmIdempotencyKey('run2', 'p1'));
});

test('previewViewOf separates READY / PENDING_VERIFICATION and never fakes READY', () => {
  assert.deepEqual(previewViewOf({
    status: 'READY', previewId: 'corr-preview-1', targetRevision: 3, artifactSha256: 'a'.repeat(64),
  }), { kind: 'READY', previewId: 'corr-preview-1', targetRevision: 3, artifactSha256: 'a'.repeat(64) });
  assert.deepEqual(previewViewOf({ status: 'PENDING_VERIFICATION', candidateCount: 2 }), { kind: 'PENDING', candidateCount: 2 });
  assert.equal(previewViewOf({ status: 'READY' }).kind, 'UNKNOWN', 'READY without previewId is not trusted');
  assert.equal(previewViewOf(null).kind, 'UNKNOWN');
});

test('resultViewOf keeps only operation facts and always labels "recorded, improvement not proven"', () => {
  const view = resultViewOf({
    correctionId: 'corr-1', receiptId: 'r1', state: 'CORRECTED', effect: 'NOT_PROVEN',
    effectLabel: '操作已确认、未证明改善', duplicate: false,
  }, 'zh-CN');
  assert.deepEqual(view, {
    correctionId: 'corr-1', receiptId: 'r1', effectLabel: '已记录，未证明改善', duplicate: false,
  });
  assert.equal(resultViewOf({ receiptId: 'r1' }, 'zh-CN'), null, 'no correctionId, no result view');
  // 服务端字段被异常改写也改变不了界面口径：effectLabel 固定取前端封闭文案。
  const tampered = resultViewOf({ correctionId: 'c', effectLabel: '已改善', duplicate: true }, 'zh-CN');
  assert.equal(tampered?.effectLabel, '已记录，未证明改善');
  assert.equal(tampered?.duplicate, true);
});

interface Seen { method: string; url: string; body: unknown }

const capturingApi = (seen: Seen[], respond: (seen: Seen) => { status: number; body: unknown }): Api =>
  new Api('', (async (url: string, init?: { method?: string; body?: string }) => {
    const record: Seen = {
      method: init?.method ?? 'GET',
      url,
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
    };
    seen.push(record);
    const { status, body } = respond(record);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  }) as never);

test('preview and confirm hit the wired /api/clinical-corrections routes with the exact bodies', async () => {
  const seen: Seen[] = [];
  const api = capturingApi(seen, () => ({ status: 200, body: { status: 'READY', previewId: 'p1', targetRevision: 3 } }));
  await api.clinicalCorrectionPreview({
    runId: 'run1',
    target: { planVersion: 'plan-2.1', edcVersion: 'edc-3.0', visitId: 'V1', formId: 'F1', fieldName: 'AGE', condition: 'AGE >= 18', artifactId: 'rules.xlsx', sha256: 'a'.repeat(64), revision: 3 },
    change: { before: '18', after: '19' },
    reasonCode: 'PROTOCOL',
    evidenceDigest: 'b'.repeat(64),
  });
  assert.equal(seen[0]?.method, 'POST');
  assert.equal(seen[0]?.url, '/api/clinical-corrections/preview');
  assert.equal((seen[0]?.body as { runId: string }).runId, 'run1');
  await api.clinicalCorrectionConfirm({ runId: 'run1', previewId: 'p1', idempotencyKey: 'corr-confirm:run1:p1' });
  assert.equal(seen[1]?.method, 'POST');
  assert.equal(seen[1]?.url, '/api/clinical-corrections/confirm');
  assert.deepEqual(seen[1]?.body, { runId: 'run1', previewId: 'p1', idempotencyKey: 'corr-confirm:run1:p1' });
  await api.clinicalCorrectionEffect('P1');
  assert.equal(seen[2]?.method, 'GET');
  assert.equal(seen[2]?.url, '/api/clinical-corrections/effect?projectId=P1');
});

test('the panel clears preview/receipt state per work+run and guards stale reads (anti-串单)', async () => {
  const text = await readFile(new URL('../src/client/collaboration/correction-panel.tsx', import.meta.url), 'utf8');
  // 切工作/切运行：预览、回执、草稿、幂等结果全部清空，旧对象的锁定版本与回执不留新对象。
  for (const cleared of ['setPreview(null)', 'setResult(null)', 'setDraft(emptyCorrectionDraft())', 'setRevision(null)', 'setArtifacts([])']) {
    assert.match(text, new RegExp(cleared.replace(/[()\\[\]]/g, (ch) => `\\${ch}`)), `状态切换必须清空 ${cleared}`);
  }
  // 读取带序号守卫：work/run 切换后旧响应一律丢弃。
  assert.match(text, /const seq = \+\+seqRef\.current/);
  assert.match(text, /if \(seqRef\.current !== seq\) return/);
  // 确认只在预览 READY 后可用；CORRECTION_CONFLICT 清预览要求重新预览，不重放旧预览。
  assert.match(text, /preview\?\.kind !== 'READY'/);
  assert.match(text, /code === 'CORRECTION_CONFLICT'/);
  // correctionId 只证明操作发生：界面恒显固定文案，不渲染任何「已改善」。
  assert.match(text, /correction\.effectLabel/);
});

test('preview/confirm surface HTTP 403 to the mount via onRevoked (immediate collapse, no silent keep-open)', async () => {
  const text = await readFile(new URL('../src/client/collaboration/correction-panel.tsx', import.meta.url), 'utf8');
  // 403 撤权：预览与确认两条路径都要上抛 onRevoked，交给挂载方收起写入口并重读开关事实。
  const branches = text.split('.catch((reason) => {').length - 1;
  assert.equal(branches, 2, 'preview 与 confirm 各自保留显式 catch');
  assert.match(text, /reason instanceof PlatformApiError && reason\.status === 403/);
  assert.equal((text.match(/onRevoked\?\.\(\)/g) ?? []).length, 2, '两条写路径都必须触发撤权回调');
  // CORRECTION_CONFLICT（409）仍清预览要求重新预览，不重放旧预览。
  assert.match(text, /code === 'CORRECTION_CONFLICT'/);
});
