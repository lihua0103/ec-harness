import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { PlatformApiError, WorkbenchApi as Api, type KnowledgeReviewInventorySummary } from '../src/api.js';
import { setPreferences, t } from '../src/client/i18n.js';
import { type KnowledgeReviewRow } from '../src/client/knowledge-states.js';
import {
  CONTROLLED_ERROR_CODE_PATTERN,
  isValidInventorySummary,
  KNOWLEDGE_INVENTORY_STATE_KEYS,
} from '../src/client/knowledge-inventory.js';
import {
  HOLD_REASON_CODES,
  controlledDispositionErrorText,
  isHoldConflictError,
  isValidEvidenceRef,
  KNOWLEDGE_HOLD_CONFLICT_CODES,
  KNOWLEDGE_HOLD_EVIDENCE_REF_PATTERN,
  reviewHoldFacts,
} from '../src/client/knowledge-review.js';

// KG5 r1/r2：审核页独立盘点摘要（只读、授权拒绝/数据异常不伪装为 0、三类修订独立不合并）
// + 有证据的候选暂隔/恢复（可逆隔离态、版本 CAS、证据编号格式对齐后端、防重复）。
// r2（CR-01/CR-03）：版本必须精确为安全非负整数；CAS/修订冲突后保留错误提示、重置确认、
// 刷新行数据且禁自动重提。组件行为用 JSDOM 真渲染 + 点击验证（与 decision-inbox-panel 同一模式）。
// r3：冲突判定改认权威服务真实 409 码（KNOWLEDGE_HOLD_VERSION_STALE / KNOWLEDGE_REVISION_STALE）
// 并结构化识别（跨 bundle 不依赖 instanceof）；失败只呈现受控错误码；盘点声明「仅当前身份租户
// 与区域，不是全库」；暂隔边界声明（不等于裁定/放行）；补完整面板异步重载 v→v+1 与刷新失败
// 防重提联动。r4：确认绑定打开时的版本与 held——新确认流程、取消、成功、冲突及行/版本/held
// 切换一律作废旧输入与理由（不得旧确认配新版本、无新证据不能确认）；错误码仅回显封闭形状
// 受控码（大写/数字/下划线、≤64），其余受控兜底，不直出。全部合成夹具，不读库、不推断。

const fakeFetch = (handler: (url: string, init?: unknown) => { status: number; body: unknown }) =>
  (async (url: string, init?: unknown) => {
    const { status, body } = handler(url, init);
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  }) as never;

const summaryFixture = (over: Partial<KnowledgeReviewInventorySummary> = {}): KnowledgeReviewInventorySummary => ({
  totalRevisions: 9,
  distinctItems: 4,
  latestRevisions: 4,
  historyRevisions: 5,
  byState: { ACTIVE: 2, CANDIDATE: 3, REVOKED: 2, SUPERSEDED: 1, CONFLICT: 1 },
  nonCardRevisions: 1,
  incompleteCardRevisions: 2,
  unparseableRevisions: 1,
  heldCandidates: 2,
  ...over,
});

// --- api 客户端：盘点查询 ---

test('knowledgeReviewInventory GETs the inventory endpoint and returns the summary', async () => {
  let seenUrl = '';
  let seenMethod = '';
  const api = new Api('', fakeFetch((url, init) => {
    seenUrl = url;
    seenMethod = String((init as { method?: string }).method);
    return { status: 200, body: summaryFixture() };
  }));
  const summary = await api.knowledgeReviewInventory();
  assert.equal(seenMethod, 'GET');
  assert.equal(seenUrl, '/api/knowledge/review/inventory');
  assert.equal(summary.totalRevisions, 9);
  assert.equal(summary.incompleteCardRevisions, 2);
  assert.equal(summary.unparseableRevisions, 1);
});

// --- 盘点摘要形状校验：缺字段/非数字/负数/非整数都是异常；0 是合法统计值 ---

test('inventory summary validation accepts a complete non-negative integer summary', () => {
  assert.equal(isValidInventorySummary(summaryFixture()), true);
  // 0 是合法值：零暂隔候选、零历史修订都不算异常。
  assert.equal(isValidInventorySummary(summaryFixture({ heldCandidates: 0, historyRevisions: 0 })), true);
});

test('inventory summary validation rejects anomalies so they are never displayed as 0', () => {
  assert.equal(isValidInventorySummary(null), false);
  assert.equal(isValidInventorySummary('9 revisions'), false);
  assert.equal(isValidInventorySummary({}), false);
  // 必填字段缺失（含 AC2 的 incompleteCardRevisions / unparseableRevisions）→ 异常。
  const { incompleteCardRevisions: _dropIncomplete, unparseableRevisions: _dropUnparseable, ...missing } = summaryFixture();
  assert.equal(isValidInventorySummary(missing), false);
  // 非数字 / NaN / Infinity / 负数 / 非整数 → 异常。
  assert.equal(isValidInventorySummary(summaryFixture({ totalRevisions: '9' as unknown as number })), false);
  assert.equal(isValidInventorySummary(summaryFixture({ distinctItems: Number.NaN })), false);
  assert.equal(isValidInventorySummary(summaryFixture({ latestRevisions: Number.POSITIVE_INFINITY })), false);
  assert.equal(isValidInventorySummary(summaryFixture({ nonCardRevisions: -1 })), false);
  assert.equal(isValidInventorySummary(summaryFixture({ heldCandidates: 1.5 })), false);
  // byState 五态任一缺失或非法 → 异常。
  for (const key of KNOWLEDGE_INVENTORY_STATE_KEYS) {
    const byState = { ACTIVE: 1, CANDIDATE: 1, REVOKED: 0, SUPERSEDED: 0, CONFLICT: 0 };
    delete (byState as Record<string, unknown>)[key];
    assert.equal(isValidInventorySummary(summaryFixture({ byState })), false, `missing byState.${key} must be an anomaly`);
  }
});

// --- api 客户端：暂隔/恢复命令 ---

test('setKnowledgeReviewCandidateHold posts the versioned hold command body', async () => {
  let seenUrl = '';
  let seenMethod = '';
  let body: Record<string, unknown> | undefined;
  const api = new Api('', fakeFetch((url, init) => {
    seenUrl = url;
    seenMethod = String((init as { method?: string }).method);
    body = JSON.parse(String((init as { body: string }).body));
    return { status: 200, body: { held: true, version: 3, changed: true } };
  }));
  const result = await api.setKnowledgeReviewCandidateHold({
    knowledgeId: 'kn-1',
    revision: 3,
    expectedVersion: 2,
    held: true,
    reasonCode: 'TEST_ARTIFACT',
    evidenceRef: 'QA-1234',
  });
  assert.equal(seenMethod, 'POST');
  assert.equal(seenUrl, '/api/knowledge/review/hold');
  assert.ok(body);
  assert.equal(body['knowledgeId'], 'kn-1');
  assert.equal(body['revision'], 3);
  assert.equal(body['expectedVersion'], 2);
  assert.equal(body['held'], true);
  assert.equal(body['reasonCode'], 'TEST_ARTIFACT');
  assert.equal(body['evidenceRef'], 'QA-1234');
  assert.deepEqual(result, { held: true, version: 3, changed: true });
});

// --- 暂隔事实提取：仅 holdVersion 为安全非负整数 + held:boolean 的行可操作 ---

const holdRow = (over: Partial<KnowledgeReviewRow> & Record<string, unknown> = {}): KnowledgeReviewRow =>
  ({ candidateId: 'cand-1', revision: 3, lifecycle: 'CANDIDATE', ...over }) as KnowledgeReviewRow;

test('reviewHoldFacts only operates rows with an explicit safe non-negative integer holdVersion', () => {
  assert.deepEqual(reviewHoldFacts(holdRow({ holdVersion: 2, held: true })), { knowledgeId: 'cand-1', holdVersion: 2, held: true });
  // holdVersion 0 也是合法版本号（首次暂隔前无记录）。
  assert.deepEqual(reviewHoldFacts(holdRow({ holdVersion: 0, held: false })), { knowledgeId: 'cand-1', holdVersion: 0, held: false });
  assert.equal(reviewHoldFacts(holdRow({ holdVersion: Number.MAX_SAFE_INTEGER, held: false }))?.holdVersion, Number.MAX_SAFE_INTEGER);
  // 服务端随行带回 knowledgeId 时优先使用。
  assert.equal(reviewHoldFacts(holdRow({ holdVersion: 1, held: false, knowledgeId: 'kn-9' }))?.knowledgeId, 'kn-9');
  // 缺字段 / 类型不符 / 非有限数 → 不可操作（不猜）。
  assert.equal(reviewHoldFacts(holdRow()), null);
  assert.equal(reviewHoldFacts(holdRow({ holdVersion: 2 })), null);
  assert.equal(reviewHoldFacts(holdRow({ held: true })), null);
  assert.equal(reviewHoldFacts(holdRow({ holdVersion: '2', held: true })), null);
  assert.equal(reviewHoldFacts(holdRow({ holdVersion: Number.NaN, held: true })), null);
  assert.equal(reviewHoldFacts(holdRow({ holdVersion: 2, held: 'yes' })), null);
  // CR-03：负数 / 非整数 / 超出安全整数范围的版本号都不可操作。
  assert.equal(reviewHoldFacts(holdRow({ holdVersion: -1, held: true })), null);
  assert.equal(reviewHoldFacts(holdRow({ holdVersion: 1.5, held: true })), null);
  assert.equal(reviewHoldFacts(holdRow({ holdVersion: Number.MAX_SAFE_INTEGER + 1, held: true })), null);
});

// --- 理由枚举：暂隔四类证据理由；恢复固定 RELEASE_HOLD ---

test('hold reason codes are the four evidence reasons and resume stays RELEASE_HOLD only', () => {
  assert.deepEqual([...HOLD_REASON_CODES], ['TEST_ARTIFACT', 'EMPTY_PAYLOAD', 'VERIFIED_DUPLICATE', 'DISPROVED']);
});

// --- 证据编号格式：与后端同一正则（内部证据编号，禁路径/网址/电邮/正文） ---

test('evidence reference format matches the backend pattern (QA-1234 valid)', () => {
  assert.equal(KNOWLEDGE_HOLD_EVIDENCE_REF_PATTERN.source, '^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$');
  assert.equal(isValidEvidenceRef('QA-1234'), true);
  assert.equal(isValidEvidenceRef('a'), true);
  assert.equal(isValidEvidenceRef('QA_1.2-3'), true);
  assert.equal(isValidEvidenceRef('a'.repeat(96)), true);
  // 禁：空、点/连字符开头、路径、网址、电邮、空白与正文。
  assert.equal(isValidEvidenceRef(''), false);
  assert.equal(isValidEvidenceRef('.hidden'), false);
  assert.equal(isValidEvidenceRef('-lead'), false);
  assert.equal(isValidEvidenceRef('a'.repeat(97)), false);
  assert.equal(isValidEvidenceRef('evidence/run-1'), false);
  assert.equal(isValidEvidenceRef('https://example.internal/qa-1234'), false);
  assert.equal(isValidEvidenceRef('qa@example.internal'), false);
  assert.equal(isValidEvidenceRef('QA-1234 患者主诉正文'), false);
});

// --- CAS/修订冲突判定（CR-01 r3）：只认权威服务真实 409 码，结构化识别、跨 bundle、不误触发 ---

test('conflict codes are exactly the real 409 stale-version codes from the authority service', () => {
  // 与 platform-knowledge/src/http.ts CONFLICT_CODES 对齐：两个真实码都含 STALE、不含 CONFLICT
  // （旧子串判定对它们恒漏）；两者在权威服务都映射 409。
  assert.deepEqual([...KNOWLEDGE_HOLD_CONFLICT_CODES], ['KNOWLEDGE_HOLD_VERSION_STALE', 'KNOWLEDGE_REVISION_STALE']);
});

test('isHoldConflictError matches the real 409 stale-version codes structurally, across bundles (CR-01 r3)', () => {
  // 权威服务真实码（http.ts CONFLICT_CODES → 409）。
  assert.equal(isHoldConflictError(new PlatformApiError('KNOWLEDGE_HOLD_VERSION_STALE', 409, 'stale')), true);
  assert.equal(isHoldConflictError(new PlatformApiError('KNOWLEDGE_REVISION_STALE', 409, 'moved')), true);
  // 跨 bundle：另一模块域构造的同形错误（非 PlatformApiError 实例）也必须识别——不依赖 instanceof。
  class ForeignBundleError extends Error {
    constructor(readonly code: string, readonly status: number) { super(`${code}: stale`) }
  }
  assert.equal(isHoldConflictError(new ForeignBundleError('KNOWLEDGE_HOLD_VERSION_STALE', 409)), true);
  assert.equal(isHoldConflictError({ code: 'KNOWLEDGE_REVISION_STALE', status: 409 }), true);
  // 非版本错误不误触发：其它 409 码、403/503、status 缺失或非 409、无码、非对象。
  assert.equal(isHoldConflictError(new PlatformApiError('KNOWLEDGE_TRANSITION_INVALID', 409, 'bad transition')), false);
  assert.equal(isHoldConflictError(new PlatformApiError('KNOWLEDGE_REVIEW_CANDIDATE_HELD', 403, 'held')), false);
  assert.equal(isHoldConflictError(new PlatformApiError('KNOWLEDGE_SERVICE_UNAVAILABLE', 503, 'not assembled')), false);
  assert.equal(isHoldConflictError({ code: 'KNOWLEDGE_HOLD_VERSION_STALE', status: 500 }), false);
  assert.equal(isHoldConflictError({ code: 'KNOWLEDGE_HOLD_VERSION_STALE' }), false);
  assert.equal(isHoldConflictError(new PlatformApiError(undefined as unknown as string, 500, 'boom')), false);
  assert.equal(isHoldConflictError(new Error('CONFLICT-looking plain error')), false);
  assert.equal(isHoldConflictError(undefined), false);
});

// --- 受控错误呈现（r3/r4）：封闭形状受控码才回显；其余受控兜底，不直出原始正文 ---

test('failure text echoes only closed-shape controlled codes and falls back safely (r3/r4)', () => {
  // 封闭形状：大写字母开头、仅大写字母/数字/下划线、长度 1–64。
  assert.equal(CONTROLLED_ERROR_CODE_PATTERN.source, '^[A-Z][A-Z0-9_]{0,63}$');
  assert.equal(controlledDispositionErrorText(new PlatformApiError('KNOWLEDGE_HOLD_VERSION_STALE', 409, '未脱敏原始正文 detail')), 'KNOWLEDGE_HOLD_VERSION_STALE');
  // 跨 bundle 结构化：非 PlatformApiError 实例同样取码。
  assert.equal(controlledDispositionErrorText({ code: 'KNOWLEDGE_REVISION_STALE', status: 409 }), 'KNOWLEDGE_REVISION_STALE');
  // r4（总监 minor）：结构化 code 是任意字符串——非封闭形状一律兜底，不直出。
  assert.equal(controlledDispositionErrorText({ code: 'lower-case-code', status: 500 }), 'PLATFORM_OPERATION_FAILED');
  assert.equal(controlledDispositionErrorText({ code: '9STARTS_WITH_DIGIT', status: 500 }), 'PLATFORM_OPERATION_FAILED');
  assert.equal(controlledDispositionErrorText({ code: 'HAS SPACE', status: 500 }), 'PLATFORM_OPERATION_FAILED');
  assert.equal(controlledDispositionErrorText({ code: '码_UPPER', status: 500 }), 'PLATFORM_OPERATION_FAILED');
  assert.equal(controlledDispositionErrorText({ code: 'A'.repeat(65), status: 500 }), 'PLATFORM_OPERATION_FAILED');
  assert.equal(controlledDispositionErrorText({ code: '', status: 500 }), 'PLATFORM_OPERATION_FAILED');
  // 无码错误：受控兜底码，不回显 message、不返回空。
  assert.equal(controlledDispositionErrorText(new Error('network down')), 'PLATFORM_OPERATION_FAILED');
  assert.equal(controlledDispositionErrorText('boom'), 'PLATFORM_OPERATION_FAILED');
  assert.equal(controlledDispositionErrorText(undefined), 'PLATFORM_OPERATION_FAILED');
});

// --- i18n：双语词典齐备，授权拒绝点明非权限与本地不能替企业签发 ---

test('inventory copy exists in both locales, denial names local vs enterprise and is not a permission problem', () => {
  for (const locale of ['zh-CN', 'en-US'] as const) {
    assert.ok(t('panel.knowledgeInventory.title', locale).length > 0);
    assert.ok(t('panel.knowledgeInventory.query', locale).length > 0);
    assert.ok(t('panel.knowledgeInventory.anomaly', locale).match(/0/), 'anomaly copy must state it is never shown as 0');
    assert.ok(t('panel.knowledgeInventory.denied', locale).includes('KNOWLEDGE_SERVICE_PRESENTATION_DENIED'));
    assert.ok(t('panel.knowledgeInventory.heldCandidates', locale).length > 0);
  }
  const zhDenied = t('panel.knowledgeInventory.denied', 'zh-CN');
  assert.ok(zhDenied.includes('不是当前账号权限问题'), 'denial must state it is not an account permission problem');
  assert.ok(zhDenied.includes('本地'), 'denial must state the local shape cannot substitute enterprise issuance');
  assert.ok(zhDenied.includes('企业审核'), 'denial must point to the trusted enterprise review entry');
  const zhNote = t('panel.knowledgeInventory.authorityNote', 'zh-CN');
  assert.ok(zhNote.includes('只读盘点不代表审核授权'), 'inventory must declare it is not review authorization');
  assert.ok(/not review authorization/i.test(t('panel.knowledgeInventory.authorityNote', 'en-US')));
  // AC2：三类修订各自独立、均不代表无效，不合并。
  assert.ok(t('panel.knowledgeInventory.nonCardRevisions', 'zh-CN').includes('非卡'));
  assert.ok(t('panel.knowledgeInventory.incompleteCardRevisions', 'zh-CN').includes('不完整'));
  assert.ok(t('panel.knowledgeInventory.unparseableRevisions', 'zh-CN').includes('不可解析'));
});

test('hold copy exists in both locales and evidence hint never asks for business material uploads', () => {
  assert.ok(t('panel.knowledgeReview.hold.title', 'zh-CN').includes('暂隔'));
  assert.ok(t('panel.knowledgeReview.hold.title', 'en-US').includes('Hold'));
  const zhHint = t('panel.knowledgeReview.hold.evidenceHint', 'zh-CN');
  assert.ok(zhHint.includes('QA-1234'));
  assert.ok(zhHint.includes('无需上传'), 'hint must not require business material uploads');
  assert.ok(zhHint.includes('禁路径'), 'hint must forbid paths, URLs, emails and payload content');
  for (const code of HOLD_REASON_CODES) {
    const key = `panel.knowledgeReview.hold.reason.${code}` as const;
    assert.ok(t(key, 'zh-CN').length > 0, `zh copy missing for ${code}`);
    assert.ok(t(key, 'en-US').length > 0, `en copy missing for ${code}`);
  }
  assert.ok(t('panel.knowledgeReview.hold.reasonFixed', 'zh-CN').includes('RELEASE_HOLD'));
  assert.ok(t('panel.knowledgeReview.hold.unchanged', 'zh-CN').includes('防重复'));
});

// --- r3 产品口径（双语）：盘点范围仅当前身份租户与区域；暂隔/解除不等于裁定、放行 ---

test('scope and boundary copy exists bilingually inside the components (r3 product wording)', async () => {
  const inventory = await readFile(new URL('../src/client/knowledge-inventory.tsx', import.meta.url), 'utf8');
  // 清点范围：仅当前登录身份租户（组织）与区域，不是全库；客户端不自报租户（服务端按已认证主体判定）。
  assert.ok(inventory.includes('统计范围仅为当前登录身份所属租户（组织）与区域'), 'zh scope copy names tenant and region');
  assert.ok(inventory.includes('不是全库汇总'), 'zh scope copy: counts are not a whole-library summary');
  assert.ok(inventory.includes('客户端不自报租户'), 'zh scope copy: client never self-reports a tenant');
  assert.ok(inventory.includes('not the whole library'), 'en scope copy: counts are not a whole-library summary');
  assert.ok(inventory.includes('never self-reports a tenant'), 'en scope copy: client never self-reports a tenant');
  // 暂隔边界：临床暂隔/解除不等于裁定、放行。
  const review = await readFile(new URL('../src/client/knowledge-review.tsx', import.meta.url), 'utf8');
  assert.ok(review.includes('不等于业务裁定'), 'zh boundary: hold/resume is not an adjudication');
  assert.ok(review.includes('也不等于验收通过或放行'), 'zh boundary: hold/resume is not acceptance or release');
  assert.ok(/neither a business adjudication nor/.test(review), 'en boundary states the same');
  // 冲突提示：真实 409 后保留提示、禁自动重发、不沿用旧版本。
  assert.ok(review.includes('不会自动重发') && review.includes('也不会沿用旧版本提交'), 'zh conflict hint forbids auto-resend and stale-version reuse');
  assert.ok(/never auto-resends/.test(review) && /never reuses the stale version/.test(review), 'en conflict hint states the same');
});

// --- 组件接线（源文本断言，与既有 knowledge-review 测试同一模式） ---

test('inventory component wires explicit query, denial/anomaly branches and the authority note', async () => {
  const source = await readFile(new URL('../src/client/knowledge-inventory.tsx', import.meta.url), 'utf8');
  // 显式按钮查询（不自动查询）。
  assert.ok(source.includes('knowledge-inventory-query'), 'inventory must be queried by an explicit button');
  assert.ok(!/useEffect/.test(source), 'inventory must not auto-query on mount');
  // 授权拒绝与数据异常显式呈现（role=alert），不伪装为 0。
  assert.ok(source.includes('role="alert"'));
  assert.ok(source.includes('KNOWLEDGE_SERVICE_PRESENTATION_DENIED'));
  assert.ok(source.includes('knowledge-inventory-denied'));
  assert.ok(source.includes('knowledge-inventory-anomaly'));
  assert.ok(source.includes('isValidInventorySummary'));
  // AC1：授权说明恒渲染（独立于错误分支），只读盘点不代表审核授权。
  assert.ok(source.includes('knowledge-inventory-authority-note'));
  assert.ok(source.includes('panel.knowledgeInventory.authorityNote'));
  // r3：范围声明恒渲染（独立于错误分支）——仅当前身份租户与区域，不是全库。
  assert.ok(source.includes('knowledge-inventory-scope-note'), 'inventory must render the tenant/region scope note');
  assert.ok(source.includes('INVENTORY_SCOPE_NOTE'), 'scope note must come from the bilingual inline map');
  // r3/r4：结构化错误码读取（跨 bundle 不依赖 instanceof）；仅封闭形状受控码回显，不直出原始正文。
  assert.ok(source.includes('structuredApiErrorCode(reason)'), 'inventory must extract the error code structurally');
  assert.ok(source.includes('CONTROLLED_ERROR_CODE_PATTERN.test(structured.code)'), 'inventory must gate the echoed code on the closed controlled shape');
  assert.ok(source.includes("error.code ?? 'WORKBENCH_UNAVAILABLE'"), 'inventory error must render the controlled code, not the raw message');
  // AC2：三类修订各自独立渲染，不合并为无效。
  for (const key of ['nonCardRevisions', 'incompleteCardRevisions', 'unparseableRevisions']) {
    assert.ok(source.includes(`knowledge-inventory-${key}`), `three revision categories stay separate: ${key}`);
  }
  assert.ok(source.includes('KNOWLEDGE_INVENTORY_STATE_KEYS'), 'byState renders through the five-state key list');
});

test('review row wires hold/resume with double confirm, evidence format gate and held-state locks', async () => {
  const source = await readFile(new URL('../src/client/knowledge-review.tsx', import.meta.url), 'utf8');
  // 暂隔/恢复：显式按钮 + 二次确认 + 证据编号输入；提交按钮受证据格式约束。
  assert.ok(source.includes('knowledge-review-hold-hold'), 'hold must be an explicit button');
  assert.ok(source.includes('knowledge-review-hold-resume'), 'resume must be an explicit button');
  assert.ok(source.includes('knowledge-review-hold-confirm'), 'hold/resume must render a double-confirm step');
  assert.ok(source.includes('knowledge-review-hold-evidence'), 'hold/resume must require an evidence reference');
  assert.ok(source.includes('isValidEvidenceRef(evidenceRef.trim())'), 'submit must be gated on the evidence format');
  assert.ok(source.includes('knowledge-review-hold-evidence-invalid'), 'invalid evidence format must be shown');
  assert.ok(source.includes('role="alert"'));
  // 语义合同：暂隔理由枚举四类；恢复固定 RELEASE_HOLD；错误码保留（不静默）。
  assert.ok(source.includes("'TEST_ARTIFACT'") && source.includes("'EMPTY_PAYLOAD'")
    && source.includes("'VERIFIED_DUPLICATE'") && source.includes("'DISPROVED'"));
  assert.ok(source.includes("RESUME_REASON_CODE: KnowledgeReviewHoldReasonCode = 'RELEASE_HOLD'"));
  assert.ok(source.includes('controlledDispositionErrorText'), 'failures render the controlled code only (no raw payload text)');
  // r4（总监 minor）：错误码仅封闭形状受控码回显，任意字符串不直出。
  assert.ok(source.includes('CONTROLLED_ERROR_CODE_PATTERN.test(structured.code)'), 'displayed codes must pass the closed controlled pattern');
  // CR-01 r3：真实 409 码 + 结构化识别；冲突走重置+刷新路径（行为测试另测）。
  assert.ok(source.includes("KNOWLEDGE_HOLD_CONFLICT_CODES = ['KNOWLEDGE_HOLD_VERSION_STALE', 'KNOWLEDGE_REVISION_STALE']"), 'conflict codes must be the real service codes');
  assert.ok(source.includes('isHoldConflictError(reason_)'), 'conflict must trigger the reset-and-refresh path');
  // 旧实现按子串猜测错误码（对 STALE 码恒漏）；r3 改为结构化判定：明确码集合 + 409。
  const conflictFn = source.slice(
    source.indexOf('export function isHoldConflictError'),
    source.indexOf('/** KG5 r3 面板内联双语映射'),
  );
  assert.ok(conflictFn.includes('structuredApiErrorCode') && conflictFn.includes('status !== 409'),
    'conflict detection must be structural (explicit code set + 409 status), not a substring guess');
  // r3：暂隔边界声明与冲突提示接线。
  assert.ok(source.includes('knowledge-review-hold-boundary'), 'hold control must render the clinical boundary note');
  assert.ok(source.includes('knowledge-review-hold-conflict'), 'conflict hint must render after a real 409');
  // r4：确认绑定打开时的版本与 held——行/版本/held 切换即作废旧确认与旧输入（不得旧确认配新版本）。
  assert.ok(source.includes('pendingFor'), 'open confirm must be bound to the version/held it was opened against');
  assert.ok(source.includes("pendingFor.holdVersion !== facts.holdVersion || pendingFor.held !== facts.held"),
    'a version/held change must invalidate the open confirm');
  // 隔离态禁验收和终态：held === true 时验收与状态处置都不渲染。
  assert.ok(source.includes('!clinical && onAccept && holdFacts?.held !== true'), 'held rows must not render the accept button');
  assert.ok(source.includes('api && !clinical && holdFacts?.held !== true'), 'held rows must not render terminal state disposition');
  assert.ok(source.includes('knowledge-review-hold-state'), 'held badge must be rendered on held rows');
  // 仅可操作行渲染（reviewHoldFacts 判定）；盘点组件挂载在审核面。
  assert.ok(source.includes('reviewHoldFacts(row)'));
  assert.ok(source.includes('KnowledgeReviewHoldControl'));
  assert.ok(source.includes('<KnowledgeInventoryPanel api={api} />'));
  // 语义合同不变：只读评审面声明、无模型自批入口。
  assert.ok(source.includes('只读评审面'));
  assert.ok(!/activate|auto-?approve|self-?approve/.test(source), 'review panel must not render an activation surface');
  // 无自动改状态：submit 只能由确认按钮触发，无 useEffect 自动提交暂隔命令。
  const holdControl = source.slice(
    source.indexOf('export function KnowledgeReviewHoldControl'),
    source.indexOf('/** 一行候选的激活审计区'),
  );
  assert.ok(holdControl.length > 0, 'hold control source slice must be found');
  assert.ok(!/useEffect/.test(holdControl), 'hold control must not auto-submit');
});

// --- 组件行为测试（CR-01/CR-03/r3/r4）：JSDOM 真渲染 + 点击，非仅源码断言 ---

const here = dirname(fileURLToPath(import.meta.url));
const HOST_STORE = join(here, '..', '..', '..', 'upstream', 'deepseek-harness-git', 'node_modules', '.pnpm');

const hostPackage = (prefix: string): string => {
  const dir = readdirSync(HOST_STORE).filter((name) => name.startsWith(`${prefix}@`)).sort().pop();
  assert.ok(dir, `missing ${prefix} in the host dependency store`);
  return join(HOST_STORE, dir as string, 'node_modules', prefix);
};

interface HoldHarness {
  createRoot(container: Element): { render(node: unknown): void; unmount(): void }
  act(run: () => Promise<void> | void): Promise<void>
  createElement(type: unknown, props: unknown): unknown
  KnowledgeReviewHoldControl: unknown
  KnowledgeReviewPanel: unknown
  JSDOM: new (html: string) => { window: Window & { close(): void } }
}

const tempDir = mkdtempSync(join(tmpdir(), 'knowledge-hold-render-'));
// 进程退出时清理（不在 after() 里删：迟到的异步加载仍会打开 render.mjs，删早了触发 ENOENT）。
process.on('exit', () => { try { rmSync(tempDir, { recursive: true, force: true }) } catch { /* best effort */ } });

class ShimPort {
  peer: ShimPort | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  postMessage(data: unknown): void {
    const peer = this.peer
    setImmediate(() => peer?.onmessage?.({ data }))
  }
  start(): void {}
  close(): void {}
  addEventListener(_type: string, listener: (event: { data: unknown }) => void): void { this.onmessage = listener }
  removeEventListener(): void {}
}
class ShimChannel {
  port1 = new ShimPort()
  port2 = new ShimPort()
  constructor() {
    this.port1.peer = this.port2
    this.port2.peer = this.port1
  }
}
;(globalThis as Record<string, unknown>).MessageChannel = ShimChannel

const holdHarness = await (async (): Promise<HoldHarness> => {
  const react = hostPackage('react')
  const reactDom = hostPackage('react-dom')
  const jsdom = hostPackage('jsdom')
  const bundle = await build({
    stdin: {
      contents: [
        "export { KnowledgeReviewHoldControl, KnowledgeReviewPanel } from './src/client/knowledge-review.js'",
        // 组件内的结构化错误判定不依赖 instanceof；错误夹具可用任意模块域的对象构造，
        // 组件的冲突分支按 code+status 结构识别（跨 bundle 正向场景），非版本错误不误触发（反向）。
        "export { PlatformApiError } from './src/api.js'",
        "export { createRoot } from 'react-dom/client'",
        "export { act, createElement } from 'react'",
      ].join('\n'),
      resolveDir: join(here, '..'),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    jsx: 'automatic',
    target: 'es2022',
    alias: { react, 'react-dom': reactDom },
    logLevel: 'silent',
  })
  const file = join(tempDir, 'render.mjs')
  writeFileSync(file, bundle.outputFiles[0].text)
  const dom = (await import(pathToFileURL(join(jsdom, 'lib/api.js')).href)) as {
    JSDOM: HoldHarness['JSDOM']
  }
  const mod = (await import(pathToFileURL(file).href)) as Omit<HoldHarness, 'JSDOM'>
  return { ...mod, JSDOM: dom.JSDOM }
})()

/** 渲染一个知识评审组件并返回操作句柄（合成 api 与回调由用例注入）。 */
const renderUi = async (component: unknown, props: Record<string, unknown>) => {
  setPreferences({ locale: 'zh-CN', timeZone: '' })
  const dom = new holdHarness.JSDOM('<!doctype html><div id="root"></div>')
  const { window } = dom
  const globals = globalThis as Record<string, unknown>
  globals.window = window
  globals.document = window.document
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
  globals.IS_REACT_ACT_ENVIRONMENT = true
  const container = window.document.getElementById('root') as unknown as Element
  const root = holdHarness.createRoot(container)
  const flush = async () => { for (let i = 0; i < 6; i += 1) await holdHarness.act(async () => {}) }
  await holdHarness.act(async () => {
    root.render(holdHarness.createElement(component, { ...props }))
  })
  await flush()
  const htmlNow = (): string => (container as unknown as { innerHTML: string }).innerHTML
  const click = async (testId: string) => {
    const button = window.document.querySelector(`[data-testid="${testId}"]`) as unknown as
      | { dispatchEvent(event: unknown): void }
      | null
    assert.ok(button, `button ${testId} must render`)
    const MouseEventCtor = (window as unknown as {
      MouseEvent: new (type: string, init?: { bubbles?: boolean }) => unknown
    }).MouseEvent
    await holdHarness.act(async () => {
      button.dispatchEvent(new MouseEventCtor('click', { bubbles: true }))
    })
    await flush()
  }
  const typeEvidence = async (value: string) => {
    const input = window.document.querySelector('[data-testid="knowledge-review-hold-evidence"]') as unknown as
      | { value: string; dispatchEvent(event: unknown): void }
      | null
    assert.ok(input, 'evidence input must render')
    const proto = (window as unknown as { HTMLInputElement: { prototype: Record<string, unknown> } }).HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set as ((v: string) => void) | undefined
    assert.ok(setter, 'value setter must exist')
    setter.call(input, value)
    // 本测试环境（esbuild 打包 + JSDOM）下，派发的原生 input 事件不触发 React 的 onChange 桥接
    // （原生监听已证实事件可达、DOM 值已改，但根监听未路由）；改为直接调用该节点 fiber 上的
    // 同一 onChange 处理器 —— 与真实事件最终调用的是同一个处理器，行为等价。
    const inputEl = input as unknown as Record<string, unknown>
    const fiberKey = Object.keys(inputEl).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'))
    assert.ok(fiberKey, 'react fiber must exist on the evidence input')
    const props = (inputEl[fiberKey] as { memoizedProps?: { onChange?: (event: unknown) => void } } | null)?.memoizedProps
    assert.ok(typeof props?.onChange === 'function', 'input onChange must exist')
    await holdHarness.act(async () => { props.onChange?.({ target: input, currentTarget: input }) })
    await flush()
  }
  const inputValue = (): string => {
    const input = window.document.querySelector('[data-testid="knowledge-review-hold-evidence"]') as unknown as
      | { value?: string }
      | null
    return input?.value ?? ''
  }
  return {
    htmlNow,
    flush,
    click,
    typeEvidence,
    inputValue,
    // r4：以新 props 重渲染同一根（模拟后台刷新把行换新），验证打开中的确认被作废。
    rerender: async (nextProps: Record<string, unknown>) => {
      await holdHarness.act(async () => {
        root.render(holdHarness.createElement(component, { ...nextProps }))
      })
      await flush()
    },
    close: async () => {
      await holdHarness.act(async () => root.unmount())
      window.close()
    },
  }
}

const renderHoldControl = (props: { api: unknown; row: KnowledgeReviewRow; onStateChange?: () => void }) =>
  renderUi(holdHarness.KnowledgeReviewHoldControl, props as Record<string, unknown>)

const renderPanel = (props: { api: unknown }) => renderUi(holdHarness.KnowledgeReviewPanel, props as Record<string, unknown>)

const submitIsDisabled = (html: string): boolean =>
  html.includes('data-testid="knowledge-review-hold-submit"')
  && new RegExp('data-testid="knowledge-review-hold-submit"[^>]*disabled').test(html)

test('hold control on a real 409 stale-version conflict keeps the error, resets and refreshes, never auto-resends', async () => {
  let calls = 0
  let seenExpectedVersion: number | null = null
  let refreshes = 0
  const api = {
    setKnowledgeReviewCandidateHold: async (input: { expectedVersion: number }) => {
      calls += 1
      seenExpectedVersion = input.expectedVersion
      // 权威服务真实冲突码 + 跨 bundle 同形错误对象（非 PlatformApiError 实例）：
      // 旧子串判定对 STALE 码恒漏，instanceof 跨 bundle 恒 false；结构化识别必须命中。
      throw { code: 'KNOWLEDGE_HOLD_VERSION_STALE', status: 409 }
    },
  }
  const ui = await renderHoldControl({
    api,
    row: holdRow({ holdVersion: 2, held: false }),
    onStateChange: () => { refreshes += 1 },
  })
  try {
    await ui.click('knowledge-review-hold-hold')
    assert.ok(ui.htmlNow().includes('knowledge-review-hold-submit'), 'confirm step must appear')
    await ui.typeEvidence('QA-1234')
    await ui.click('knowledge-review-hold-submit')
    // CR-01 r3：真实码原样保留（受控文本只含错误码，不回显原始正文），冲突提示渲染。
    assert.ok(ui.htmlNow().includes('KNOWLEDGE_HOLD_VERSION_STALE'), 'real conflict code must stay visible');
    assert.ok(ui.htmlNow().includes('knowledge-review-hold-conflict'), 'conflict hint must render');
    assert.ok(ui.htmlNow().includes('不会自动重发'), 'conflict hint must promise no auto-resend');
    // 确认态已重置：暂隔按钮重新出现，提交按钮消失。
    assert.ok(ui.htmlNow().includes('data-testid="knowledge-review-hold-hold"'), 'confirmation must reset back to the explicit button');
    assert.ok(!ui.htmlNow().includes('knowledge-review-hold-submit'), 'confirm step must be gone after conflict');
    // r4：冲突作废旧证据——重新打开确认时输入必须为空、提交禁用（不得沿用 QA-1234）。
    await ui.click('knowledge-review-hold-hold')
    assert.equal(ui.inputValue(), '', 'reopened confirm must start with an empty evidence input');
    assert.ok(submitIsDisabled(ui.htmlNow()), 'submit must stay disabled until fresh evidence is typed');
    // 冲突触发行刷新（onStateChange → 面板 reload），且命令确实用旧版本 2 发出过一次。
    assert.equal(refreshes, 1, 'conflict must refresh the row via onStateChange');
    assert.equal(calls, 1, 'exactly one command must have been sent');
    assert.equal(seenExpectedVersion, 2, 'the stale version from the row must be used');
    // 禁自动重提：再多跑若干轮事件，不发第二次命令。
    for (let i = 0; i < 3; i += 1) await ui.flush();
    assert.equal(calls, 1, 'no auto resubmit after conflict');
  } finally {
    await ui.close()
  }
});

test('hold control renders nothing for negative, fractional or unsafe hold versions (CR-03)', async () => {
  for (const holdVersion of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const ui = await renderHoldControl({ api: {}, row: holdRow({ holdVersion, held: false }) })
    try {
      assert.ok(!ui.htmlNow().includes('knowledge-review-hold-hold'), `hold must not render for holdVersion ${holdVersion}`);
    } finally {
      await ui.close()
    }
  }
});

test('hold control happy path posts once with the row version and shows the done notice', async () => {
  const calls: Array<Record<string, unknown>> = [];
  const api = {
    setKnowledgeReviewCandidateHold: async (input: Record<string, unknown>) => {
      calls.push(input);
      return { held: true, version: 3, changed: true };
    },
  };
  const ui = await renderHoldControl({ api, row: holdRow({ holdVersion: 2, held: false }) });
  try {
    await ui.click('knowledge-review-hold-hold');
    await ui.typeEvidence('QA-1234');
    await ui.click('knowledge-review-hold-submit');
    assert.equal(calls.length, 1, 'happy path sends exactly one command');
    assert.equal(calls[0]?.['expectedVersion'], 2);
    assert.equal(calls[0]?.['reasonCode'], 'TEST_ARTIFACT');
    assert.equal(calls[0]?.['evidenceRef'], 'QA-1234');
    assert.ok(ui.htmlNow().includes('knowledge-review-hold-done'), 'success notice must render');
    assert.ok(!ui.htmlNow().includes('KNOWLEDGE_HOLD_VERSION_STALE'));
  } finally {
    await ui.close()
  }
});

// --- r4：确认打开中行/版本/held 切换（如后台刷新）作废旧确认与旧输入，禁自动重发 ---

test('a version/held change while the confirm is open invalidates the stale inputs (r4)', async () => {
  let calls = 0
  const api = {
    setKnowledgeReviewCandidateHold: async () => {
      calls += 1
      return { held: true, version: 3, changed: true }
    },
  }
  const ui = await renderHoldControl({ api, row: holdRow({ holdVersion: 2, held: false }) })
  try {
    await ui.click('knowledge-review-hold-hold')
    await ui.typeEvidence('QA-1234')
    assert.ok(ui.htmlNow().includes('knowledge-review-hold-submit'), 'confirm is open with typed evidence');
    // 确认打开中，后台刷新使版本前进（v2→v3）。
    await ui.rerender({ api, row: holdRow({ holdVersion: 3, held: false }) })
    // 旧确认作废：确认表单关闭、回到显式按钮、无自动提交。
    assert.ok(!ui.htmlNow().includes('knowledge-review-hold-submit'), 'stale confirm must close on a version change');
    assert.ok(ui.htmlNow().includes('data-testid="knowledge-review-hold-hold"'), 'must be back to the explicit hold button');
    for (let i = 0; i < 3; i += 1) await ui.flush();
    assert.equal(calls, 0, 'no command may fire from the stale confirmation');
    // 重新打开：输入为空、提交禁用，必须重新输入新证据。
    await ui.click('knowledge-review-hold-hold')
    assert.equal(ui.inputValue(), '', 'fresh confirm must start with an empty evidence input');
    assert.ok(submitIsDisabled(ui.htmlNow()), 'submit disabled until fresh evidence');
    // held 翻转（v3 已暂隔）同样作废打开中的确认，且只渲染恢复。
    await ui.rerender({ api, row: holdRow({ holdVersion: 3, held: true }) })
    assert.ok(!ui.htmlNow().includes('knowledge-review-hold-submit'), 'confirm must close when held flips');
    assert.ok(ui.htmlNow().includes('knowledge-review-hold-resume'), 'held row renders resume only');
  } finally {
    await ui.close()
  }
});

// --- r4 完整面板回归：409→重载 held→恢复确认必须空输入/禁提交，新凭据后可操作 ---

test('after a 409 the refreshed held row opens resume with empty evidence and submit disabled (r4 panel)', async () => {
  let candidateFetches = 0
  let holdCalls = 0
  const seen: Array<{ expectedVersion: number; evidenceRef: string }> = []
  const api = {
    knowledgeReviewCandidates: async () => {
      candidateFetches += 1
      // 第一次：v2 未暂隔；冲突后的重载：v3 已暂隔。
      return { items: [holdRow({ holdVersion: candidateFetches === 1 ? 2 : 3, held: candidateFetches !== 1 })] }
    },
    setKnowledgeReviewCandidateHold: async (input: { expectedVersion: number; evidenceRef: string }) => {
      holdCalls += 1
      seen.push({ expectedVersion: input.expectedVersion, evidenceRef: input.evidenceRef })
      throw { code: 'KNOWLEDGE_HOLD_VERSION_STALE', status: 409 }
    },
  }
  const ui = await renderPanel({ api })
  try {
    await ui.flush()
    await ui.click('knowledge-review-hold-hold')
    await ui.typeEvidence('QA-1234')
    await ui.click('knowledge-review-hold-submit')
    // 409 → 冲突提示保留，行异步重载为 held=true（v3）。
    assert.ok(ui.htmlNow().includes('knowledge-review-hold-conflict'), 'conflict hint stays visible');
    assert.ok(ui.htmlNow().includes('knowledge-review-hold-resume'), 'refreshed held row renders resume');
    assert.equal(holdCalls, 1, 'exactly one command so far');
    // 打开恢复确认：r4 核心回归——输入必须为空、提交禁用，旧证据 QA-1234 不得沿用。
    await ui.click('knowledge-review-hold-resume')
    assert.ok(ui.htmlNow().includes('data-testid="knowledge-review-hold-submit"'), 'resume confirm renders the submit button');
    assert.ok(submitIsDisabled(ui.htmlNow()), 'submit must be disabled without fresh evidence');
    assert.equal(ui.inputValue(), '', 'resume evidence input must be empty, not the stale QA-1234');
    for (let i = 0; i < 3; i += 1) await ui.flush();
    assert.equal(holdCalls, 1, 'no auto resubmit while resume confirm sits empty');
    // 重新输入新凭据后可操作：新版本 3 + 新证据配对提交。
    await ui.typeEvidence('QA-999')
    assert.ok(!submitIsDisabled(ui.htmlNow()), 'submit enabled after fresh evidence');
    await ui.click('knowledge-review-hold-submit')
    assert.deepEqual(seen, [
      { expectedVersion: 2, evidenceRef: 'QA-1234' },
      { expectedVersion: 3, evidenceRef: 'QA-999' },
    ], 'resume must pair the refreshed version with the fresh evidence');
  } finally {
    await ui.close()
  }
});

// --- r3 完整面板联动：异步重载 v→v+1、刷新失败防重提 ---

test('panel async reload moves the row v to v+1 after a hold and never auto-resends (r3 linkage)', async () => {
  let candidateFetches = 0
  let holdCalls = 0
  const seenVersions: Array<number> = []
  const api = {
    knowledgeReviewCandidates: async () => {
      candidateFetches += 1
      // 第一次拉取：v2 未暂隔；提交成功后的重载：v3 已暂隔（holdVersion 更新到 v+1）。
      return { items: [holdRow({ holdVersion: candidateFetches === 1 ? 2 : 3, held: candidateFetches !== 1 })] }
    },
    setKnowledgeReviewCandidateHold: async (input: { expectedVersion: number }) => {
      holdCalls += 1
      seenVersions.push(input.expectedVersion)
      return { held: true, version: 3, changed: true }
    },
  }
  const ui = await renderPanel({ api })
  try {
    await ui.flush()
    assert.ok(ui.htmlNow().includes('data-testid="knowledge-review-hold-hold"'), 'initial row renders the hold button (v=2, not held)');
    assert.ok(!ui.htmlNow().includes('knowledge-review-hold-state'), 'initial row is not held');
    await ui.click('knowledge-review-hold-hold')
    await ui.typeEvidence('QA-1234')
    await ui.click('knowledge-review-hold-submit')
    // 命令只发一次，且用的是行上旧版本 2；成功后 onStateChange → 面板既有 reload（异步重载）。
    assert.deepEqual(seenVersions, [2], 'exactly one command, sent with the stale row version');
    // 重载后的行带 holdVersion 3 + held：held 徽标与恢复按钮出现，暂隔按钮消失。
    assert.ok(ui.htmlNow().includes('knowledge-review-hold-state'), 'refreshed row must show the held badge');
    assert.ok(ui.htmlNow().includes('knowledge-review-hold-resume'), 'refreshed held row must render resume');
    assert.ok(!ui.htmlNow().includes('data-testid="knowledge-review-hold-hold"'), 'hold button must be gone for held rows');
    assert.ok(candidateFetches >= 2, 'panel must reload candidates asynchronously after the hold');
    // 禁自动重发：再多跑若干轮事件，不发第二次命令。
    for (let i = 0; i < 3; i += 1) await ui.flush();
    assert.equal(holdCalls, 1, 'no auto resubmit after reload');
  } finally {
    await ui.close()
  }
});

test('refresh failure after a hold shows the load error, drops stale rows and prevents resubmit (r3)', async () => {
  let candidateFetches = 0
  let holdCalls = 0
  const api = {
    knowledgeReviewCandidates: async () => {
      candidateFetches += 1
      if (candidateFetches === 1) return { items: [holdRow({ holdVersion: 2, held: false })] }
      // 重载失败：跨 bundle 同形错误对象（非 PlatformApiError 实例）——结构化取码必须命中，
      // 面板显式呈现受控错误码（不回显原始正文），旧行（stale holdVersion）不再可操作。
      throw { code: 'KNOWLEDGE_SERVICE_UNAVAILABLE', status: 503 }
    },
    setKnowledgeReviewCandidateHold: async () => {
      holdCalls += 1
      return { held: true, version: 3, changed: true }
    },
  }
  const ui = await renderPanel({ api })
  try {
    await ui.flush()
    await ui.click('knowledge-review-hold-hold')
    await ui.typeEvidence('QA-1234')
    await ui.click('knowledge-review-hold-submit')
    // 提交成功 → reload 失败：面板显式呈现结构化错误码（role=alert）。
    assert.ok(ui.htmlNow().includes('knowledge-review-load-error'), 'refresh failure must render the load error');
    assert.ok(ui.htmlNow().includes('KNOWLEDGE_SERVICE_UNAVAILABLE'), 'structured error code must stay visible');
    assert.ok(!ui.htmlNow().includes('data-testid="knowledge-review-hold-hold"'), 'stale rows must not stay actionable after refresh failure');
    // 防重提：旧版本已不可操作，再多跑若干轮事件也不发第二次命令。
    for (let i = 0; i < 3; i += 1) await ui.flush();
    assert.equal(holdCalls, 1, 'refresh failure must prevent any resubmit of the stale version');
  } finally {
    await ui.close()
  }
});
