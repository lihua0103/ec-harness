/** EL-13-r2 终稿回执/协作摘要侧栏的定点测试：collab-view 门控纯函数（fail-closed、两开关独立）、
 *  GET /api/runs/:id/collab-view 契约、formatCollabSummary 六段摘要消费与挂载口径。
 *  合成数据，无真实业务数据。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PlatformApiError, WorkbenchApi as Api } from '../src/api.js';
import { collabGateOf, CLOSED_COLLAB_GATE } from '../src/client/collaboration/receipt-panel.js';
import { collabCopy, formatCollabSummary, type CollabViewLike } from '../src/client/collaboration/collab-copy.js';

const VIEW: CollabViewLike = {
  allowed: true,
  runId: 'run1',
  versionTag: 'collab-view-v1',
  opinions: [{
    roleId: 'clinical.qc', trustedSource: 'server', citedRevision: 2, citedSha256: 'c'.repeat(64),
    citationMatches: true, at: '2026-12-22T00:00:00Z', disposition: 'accept',
  }],
  integration: { total: 1, accepted: 1, rejected: 0, deferred: 0 },
  chain: [{ stage: 'opinions', present: true, status: 'ok' }, { stage: 'qc', present: false, status: 'missing' }],
  final: {
    artifactId: 'final.xlsx', revision: 3, sha256: 'a'.repeat(64), revisionState: 'ACTIVE',
    finalReceipt: { receiptId: 'R1', state: 'ACTIVE', revision: 3, matchesRevision: true },
    receiptStatus: 'ACTIVE', status: 'PASSED', passed: true,
  },
  qc: { qcId: 'QC1', revision: 3, sha256: 'a'.repeat(64), outcome: 'APPROVED', approved: true },
  learning: { status: 'CANDIDATE' },
  partialDraft: {
    state: 'PARTIAL_DRAFT', derived: true, readonly: true, releasable: false, nonQc: true,
    missingItems: ['QC 结果', '终稿回执'],
  },
  actions: [],
};

const RESPONSE = { runId: 'run1', workId: 'work1', canCorrect: false, collabEnabled: true, summary: VIEW };

test('collabGateOf keeps a well-formed enabled response and does not invent correction rights', () => {
  const gate = collabGateOf(RESPONSE, 'run1', 'work1');
  assert.deepEqual(gate, { known: true, canCorrect: false, collabEnabled: true, summary: VIEW });
});

// 反证「开关联动」：collabEnabled（WORKBENCH_COLLAB_VIEW）关闭时 canCorrect 仍独立成立，
// 纠错入口不依赖协作摘要；collabEnabled 开也不隐含纠错权。
test('the two flags stay independent: view off does not revoke correction, view on does not grant it', () => {
  const viewOff = collabGateOf({ runId: 'run1', workId: 'work1', canCorrect: true, collabEnabled: false, summary: null }, 'run1', 'work1');
  assert.deepEqual(viewOff, { known: true, canCorrect: true, collabEnabled: false, summary: null });
  const viewOn = collabGateOf({ runId: 'run1', workId: 'work1', canCorrect: false, collabEnabled: true, summary: VIEW }, 'run1', 'work1');
  assert.equal(viewOn.canCorrect, false, 'summary visible does not imply correction allowed');
  assert.equal(viewOn.known, true);
});

test('collabGateOf fails closed on unknown shapes, cross-run/cross-work responses and contract violations', () => {
  const closed = (value: unknown): void => assert.deepEqual(collabGateOf(value, 'run1', 'work1'), CLOSED_COLLAB_GATE);
  closed(null);
  closed(undefined);
  closed({});
  // 防乱序跨 work/run：响应 runId 与请求不符、workId 与当前工作不符一律按串单丢弃。
  closed({ ...RESPONSE, runId: 'run2' });
  closed({ ...RESPONSE, workId: 'work2' });
  closed({ ...RESPONSE, workId: 7 });
  // 布尔缺省=未知，不默认放行。
  closed({ runId: 'run1', workId: 'work1', collabEnabled: true, summary: VIEW });
  closed({ runId: 'run1', workId: 'work1', canCorrect: true, summary: null });
  // collabEnabled=true 必须携带 summary；collabEnabled=false 时 summary 必须为 null。
  closed({ runId: 'run1', workId: 'work1', canCorrect: true, collabEnabled: true, summary: null });
  closed({ runId: 'run1', workId: 'work1', canCorrect: true, collabEnabled: false, summary: VIEW });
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

test('runCollabView does a real GET on /api/runs/:id/collab-view and surfaces failures as errors', async () => {
  const seen: Seen[] = [];
  const api = capturingApi(seen, () => ({ status: 200, body: RESPONSE }));
  const value = await api.runCollabView('run1');
  assert.equal(seen[0]?.method, 'GET');
  assert.equal(seen[0]?.url, '/api/runs/run1/collab-view');
  assert.deepEqual(value, RESPONSE);
  const encodedSeen: Seen[] = [];
  const encoded = capturingApi(encodedSeen, () => ({ status: 200, body: RESPONSE }));
  await encoded.runCollabView('run/with space');
  assert.equal(encodedSeen[0]?.url, '/api/runs/run%2Fwith%20space/collab-view');
  const seen2: Seen[] = [];
  const api2 = capturingApi(seen2, () => ({ status: 404, body: { code: 'NOT_FOUND' } }));
  await assert.rejects(() => api2.runCollabView('runX'), (reason: unknown) => reason instanceof PlatformApiError && reason.status === 404);
  assert.equal(seen2[0]?.url, '/api/runs/runX/collab-view');
});

test('formatCollabSummary renders the six-stage chain, partial draft missing items and never fakes PASSED', () => {
  const summary = formatCollabSummary(VIEW, 'zh-CN');
  assert.deepEqual(summary.chain.map((stage) => stage.stage), ['opinions', 'revision', 'integration', 'qc', 'finalReceipt', 'learning']);
  const qcStage = summary.chain.find((stage) => stage.stage === 'qc');
  assert.equal(qcStage?.present, false, '缺 QC 的段按缺项呈现，只诊断不判通过');
  const partialField = summary.fields.find((field) => field.key === 'partialDraft');
  assert.ok(partialField && partialField.value.includes('QC 结果') && partialField.value.includes('终稿回执'), '部分稿缺项清单进入摘要');
  assert.ok(summary.partial?.visible && summary.partial.notice.includes('不可放行'), '部分稿明确不可放行');
  const receiptField = summary.fields.find((field) => field.key === 'finalReceipt');
  assert.ok(receiptField && receiptField.value.includes('R1'), '终稿回执进入摘要');
  const revoked = formatCollabSummary({ ...VIEW, partialDraft: null, final: { ...VIEW.final, revisionState: 'REVOKED', status: 'REVOKED', passed: false } }, 'zh-CN');
  assert.ok(revoked.notice?.includes('已撤回'), '旧版本撤回后标注且不可作为终稿');
  const notPassed = formatCollabSummary({
    ...VIEW, partialDraft: null, final: { ...VIEW.final, finalReceipt: null, receiptStatus: 'NO_FINAL_RECEIPT', status: 'NOT_PASSED', passed: false },
  }, 'zh-CN');
  // 无回执/未通过只在终稿回执与学习状态两段呈现，不冒充通过；QC 段只陈述其自身事实。
  const notPassedFinal = notPassed.fields.find((field) => field.key === 'finalReceipt')?.value ?? '';
  assert.ok(notPassedFinal.includes('未通过'));
  assert.ok(!notPassedFinal.includes('已通过'), '无回执/未通过不显示已通过');
  assert.ok(!(notPassed.fields.find((field) => field.key === 'learning')?.value ?? '').includes('已激活'), '学习状态不显示已激活');
  const denied = formatCollabSummary({ ...VIEW, allowed: false }, 'zh-CN');
  assert.equal(denied.allowed, false, '无权账号不展开摘要');
});

test('new receipt copy keys exist in both locales', () => {
  for (const locale of ['zh-CN', 'en-US'] as const) {
    assert.ok(collabCopy('receipt.disabled', locale).includes('WORKBENCH_COLLAB_VIEW'), `${locale} receipt.disabled`);
    assert.notEqual(collabCopy('chain.missing', locale), 'chain.missing', `${locale} chain.missing`);
  }
});

test('the sidebar mounts the correction entry only when known&&canCorrect and resets on switch (anti-串单)', async () => {
  const text = await readFile(new URL('../src/client/collaboration/receipt-panel.tsx', import.meta.url), 'utf8');
  // 写入口唯一挂载条件：known && canCorrect；key=runId 防跨 run 复用面板状态。
  assert.match(text, /gate\.known && gate\.canCorrect\s*\n\s*\?\s*<WorkCorrectionPanel key=\{runId\}/);
  // seq 守卫 + 切换即回关闭态：无权/失败/未知/切换一律不挂写操作，不回退开放。
  assert.match(text, /const seq = \+\+seqRef\.current/);
  assert.match(text, /if \(seqRef\.current !== seq\) return/);
  assert.match(text, /setGate\(CLOSED_COLLAB_GATE\)/);
  // 403 撤权即时收起：onRevoked 收 canCorrect 并重读服务端事实。
  assert.match(text, /onRevoked/);
  assert.match(text, /canCorrect: false/);
  // 侧栏只读：不渲染协作动作按钮（写入口只有受控纠错面板）。
  assert.doesNotMatch(text, /collabCopy\('action\./);
  // 摘要只在 collabEnabled 时经 formatCollabSummary 渲染；关闭只显示诊断提示。
  assert.match(text, /formatCollabSummary\(gate\.summary, locale\)/);
  assert.match(text, /receipt\.disabled/);
});

test('the correction panel revokes on HTTP 403 and the page mounts the sidebar instead of the bare panel', async () => {
  const panel = await readFile(new URL('../src/client/collaboration/correction-panel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /onRevoked\?: \(\) => void/);
  assert.match(panel, /reason instanceof PlatformApiError && reason\.status === 403/);
  assert.match(panel, /onRevoked\?\.\(\)/);
  const page = await readFile(new URL('../src/client/WorkbenchPage.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /WorkCorrectionPanel/, '页面不再常挂纠错面板，写入口统一由侧栏门控');
  assert.match(page, /<WorkReceiptPanel api=\{api\} workId=\{workId\} runId=\{selectedRun\.runId\} token=\{token\} \/>/);
});
