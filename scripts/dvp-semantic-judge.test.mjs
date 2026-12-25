// ============================================================================
// scripts/dvp-semantic-judge.test.mjs — 评分端语义等价判定测试
// 只用合成规则/临时目录/假网关；不读真实 .runtime 数据、不打印密钥。
// ============================================================================
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TIMEOUT_MS, PROMPT_VERSION, buildMessages, cacheKeyOf, codeGuard, normalizeFixturePair,
  parseModelContent, summarize, validateBatchOutput, validateJudgmentForPair, sha256Hex,
} from './lib/dvp-semantic-judge/core.mjs';
import { extractPageCandidates } from './lib/dvp-semantic-judge/extract.mjs';
import { buildSemanticIndex } from './lib/dvp-semantic-judge/semantic-pairing.mjs';
import { buildBatches, loadRefKey, normalizeChatCompletionsUrl, resolveGatewayKey, resolveModelRoute } from './dvp-semantic-judge.mjs';

const CLI = fileURLToPath(new URL('./dvp-semantic-judge.mjs', import.meta.url));

const side = (over = {}) => ({
  row: 2, id: 'B1', form: '受试者入组', target: '年龄', ruleType: 'Custom', visit: '筛选期',
  required: '', logic: '受试者是否入组？=是 AND 年龄 >= 18', description: '入组时年龄异常',
  relatedField: '', cells: { Logic: '受试者是否入组？=是 AND 年龄 >= 18' },
  text: '受试者是否入组？=是 AND 年龄 >= 18\n入组时年龄异常',
  ...over,
});
const pairOf = (bOver = {}, gOver = {}, page = 'EditChecks') => normalizeFixturePair({
  page,
  baseline: side(bOver),
  generated: side({ row: 3, id: 'G1', ...gOver }),
});

// ── 1. 负向回归：确定性退化只标 guardFlags 交模型裁定，不再由代码判 L3 ──
test('负向回归：DMDBD-06 EX_02 日期窗口退化为单字段 is not missing → guardFlags 交模型', () => {
  const pair = pairOf(
    { id: 'EX_02', logic: '访视日期 - 知情同意日期 > 30', text: '访视日期 - 知情同意日期 > 30' },
    { logic: '访视日期 is not missing', text: '访视日期 is not missing' },
  );
  assert.deepEqual(codeGuard(pair), { reason: 'CONDITION_SIMPLIFIED_TO_MISSING' });
  assert.ok(pair.guardFlags.some((f) => f.startsWith('condition:')), 'pair 应携带条件简化 guardFlags 留痕');
  const bRule = { ...ruleOf(pair.baseline, 'k1'), row: 2 };
  const gRule = { ...ruleOf(pair.generated, 'k1'), row: 2 };
  const result = extractPageCandidates({
    page: 'EditChecks',
    baselineRules: [bRule],
    generatedRules: [gRule],
    baselineGrid: gridOf('EditChecks', pair.baseline),
    generatedGrid: gridOf('EditChecks', pair.generated),
  });
  assert.equal(result.l0, 0);
  assert.equal(result.items.length, 0, '确定性退化不再产生代码 L3 行');
  assert.equal(result.llmPairs.length, 1, '退化对交模型裁定');
  assert.ok(result.llmPairs[0].guardFlags.some((f) => f.startsWith('condition:')));
});

test('负向回归：relatedFields 变空 / EX_03 阈值 / EX_10 边界运算符 / EG_06-10 族', () => {
  assert.equal(codeGuard(pairOf({ id: 'EX_02', relatedField: '知情同意日期' }, { relatedField: '' }))?.reason, 'RELATED_FIELDS_DROPPED');
  assert.equal(codeGuard(pairOf({ id: 'EX_03', logic: '年龄 >= 18' }, { logic: '年龄 >= 65' }))?.reason, 'THRESHOLD_CHANGED');
  assert.equal(codeGuard(pairOf({ id: 'EX_10', logic: '年龄 <= 65' }, { logic: '年龄 < 65' }))?.reason, 'OPERATOR_CHANGED');
  assert.equal(codeGuard(pairOf({ id: 'EG_06', logic: '年龄 >= 18' }, { logic: '' }))?.reason, 'LOGIC_DROPPED');
  assert.equal(codeGuard(pairOf({ id: 'EG_07', logic: '年龄 is not missing' }, { logic: '年龄 is missing' }))?.reason, 'NEGATION_CHANGED');
  assert.equal(codeGuard(pairOf({ id: 'EG_08', visit: 'W4' }, { visit: 'W8' }))?.reason, 'VISIT_MISMATCH');
  assert.equal(codeGuard(pairOf({ id: 'EG_09', required: 'Yes' }, { required: 'No' }))?.reason, 'REQUIRED_MISMATCH');
  assert.equal(codeGuard(pairOf({ id: 'EG_10', description: '报告描述' }, { description: '' }))?.reason, 'DESCRIPTION_DROPPED');
});

test('负向回归：Dynamic Type 误用与 ManualReview 页义偏移由代码/模型链路抓住', () => {
  const typePair = pairOf({ ruleType: 'Date', logic: '访视日期 > 知情同意日期' }, { ruleType: 'Missing', logic: '访视日期 > 知情同意日期' }, 'Dynamic');
  assert.deepEqual(codeGuard(typePair), { reason: 'RULE_TYPE_MISMATCH' });
  const mrPair = pairOf(
    { description: '报告年龄异常（年龄≥18 与知情同意不一致）', logic: '年龄 >= 18', text: '报告年龄异常 年龄 >= 18' },
    { description: '报告访视超窗（访视日期超出访视窗口）', logic: '年龄 >= 18', text: '报告访视超窗 年龄 >= 18' },
    'ManualReview',
  );
  assert.equal(codeGuard(mrPair), null, '页义偏移需由模型判定，不能被代码误判通过或拦截');
  const bad = validateJudgmentForPair(mrPair, {
    pairId: mrPair.pairId, verdict: 'L3', confidence: 0.9,
    evidence: [{ side: 'baseline', quote: '报告年龄异常' }, { side: 'generated', quote: '报告访视超窗' }],
    reason: '基线为年龄异常说明，生成为访视超窗说明，页义偏移',
  });
  assert.equal(bad.ok, true);
});

// ── 2. 候选配对：L0、covered 未 matched、实体配对、缺失/多余 ───────────
function ruleOf(s, key) {
  return {
    row: s.row, id: s.id, key, ambiguous: Boolean(s.ambiguous), visit: s.visit, required: s.required,
    textPresent: true, entityKey: key, logicKey: s.logic ? sha256Hex(s.logic.trim()) : null,
    page: 'EditChecks', ruleType: s.ruleType,
  };
}
function gridOf(page, s) {
  const header = ['Unique ID (provide by DBD)', 'Visit(s) Applied To', 'Form Name', 'Query Targeted Field',
    'Related Field', 'Query Type (Missing/Date/Range/Derivation/Custom)', 'Discrepancy Text Message', 'Logic'];
  const visitCol = page === 'Dynamic' ? 'Visits Applied To' : 'Visit(s) Applied To';
  const actual = page === 'Dynamic'
    ? ['Unique ID (provide by DBD)', 'CRF Page / Domain Name', 'Field Name', 'Type', 'Visits Applied To', 'Discrepancy Text Message', 'Condition ( For internal use)']
    : header.map((h) => (h === 'Visit(s) Applied To' ? visitCol : h));
  const cells = page === 'Dynamic'
    ? [s.id, s.form, s.target, s.ruleType, s.visit, s.description, s.logic]
    : [s.id, s.visit, s.form, s.target, s.relatedField, s.ruleType, s.description, s.logic];
  return [actual, cells];
}

test('提取配对：L0 精确、同覆盖键候选、跨类型实体配对带 guardFlags 交模型、余下 L3 缺失/多余', () => {
  const exact = { row: 2, id: 'E1', key: 'kExact', ambiguous: false, visit: 'W4', required: '', textPresent: true, entityKey: 'eExact', logicKey: 'L1', page: 'EditChecks', ruleType: 'Date' };
  const bPair = { ...exact, row: 3, id: 'K1', key: 'kCov', logicKey: 'L2', entityKey: 'eCov' };
  const gPair = { ...exact, row: 3, id: 'K1g', key: 'kCov', logicKey: 'L3', entityKey: 'eCov' };
  const bType = { ...exact, row: 4, id: 'T1', key: 'kTypeA', logicKey: 'L4', entityKey: 'eType', ruleType: 'Date' };
  const gType = { ...exact, row: 4, id: 'T1g', key: 'kTypeB', logicKey: 'L4', entityKey: 'eType', ruleType: 'Missing' };
  const bOnly = { ...exact, row: 5, id: 'M1', key: 'kMiss', logicKey: 'L5', entityKey: 'eMiss' };
  const gOnly = { ...exact, row: 5, id: 'X1', key: 'kExtra', logicKey: 'L6', entityKey: 'eExtra' };
  const mkRawGrid = (s) => {
    const g = [[], []];
    return [['Unique ID', 'Logic'], [s.id, s.logic]];
  };
  const gridB = [['Unique ID (provide by DBD)', 'Visit(s) Applied To', 'Form Name', 'Query Targeted Field', 'Related Field',
    'Query Type (Missing/Date/Range/Derivation/Custom)', 'Discrepancy Text Message', 'Logic']];
  const gridG = [...gridB];
  void mkRawGrid;
  // 用网格直接给每行定位：按 rule.row-1 索引，构造空行占位
  const emptyRow = new Array(8).fill('');
  const rowFor = (s, logic) => gridB[0].map((h, i) => (i === 0 ? s.id : i === 1 ? 'W4' : i === 2 ? 'LAB' : i === 3 ? 'AGE'
    : i === 4 ? '' : i === 5 ? s.ruleType : i === 6 ? '描述' : logic));
  const baseGrid = [gridB[0], rowFor(exact, 'a = 1'), rowFor(bPair, '状态 = 是'), rowFor(bType, 'x > 1'), rowFor(bOnly, 'm = 1')];
  const genGrid = [gridB[0], rowFor(exact, 'a = 1'), rowFor(gPair, '状态 = 否'), rowFor(gType, 'x > 1'), rowFor(gOnly, 'e = 1')];
  const out = extractPageCandidates({
    page: 'EditChecks',
    baselineRules: [exact, bPair, bType, bOnly],
    generatedRules: [{ ...exact, id: 'E1g' }, gPair, gType, gOnly],
    baselineGrid: baseGrid,
    generatedGrid: genGrid,
  });
  assert.equal(out.l0, 1);
  assert.equal(out.llmPairs.length, 2, '同键候选与跨类型实体候选都交模型');
  assert.deepEqual(out.llmPairs.map((p) => p.tier).sort(), ['entity', 'key']);
  const entityPair = out.llmPairs.find((p) => p.tier === 'entity');
  assert.ok(entityPair.guardFlags.some((f) => f.startsWith('ruleType:')), '类型错置应以 guardFlags 标注');
  assert.equal(out.items.filter((i) => i.kind === 'pair').length, 0, 'pair 级差异不再由代码出 L3 行');
  assert.equal(out.items.filter((i) => i.kind === 'baseline-only').length, 1);
  assert.equal(out.items.filter((i) => i.kind === 'generated-only').length, 1);
  assert.equal(out.items.find((i) => i.kind === 'baseline-only').verdictSource, 'l0-exact', '结构性单侧判定用 l0-exact（代码确定性结构判定）');
  assert.equal(out.items.find((i) => i.kind === 'generated-only').verdictSource, 'l0-exact');
});

// ── 3. 严格 schema / 证据落点 / fail-closed ─────────────────────────────
test('严格校验：L1 必须有双侧原文证据；缺字段/越级 L0/编造证据/非法 JSON 全部拒绝', () => {
  const pair = pairOf();
  const good = {
    pairId: pair.pairId, verdict: 'L1', confidence: 0.92,
    evidence: [
      { side: 'baseline', quote: '受试者是否入组？=是 AND 年龄 >= 18' },
      { side: 'generated', quote: '年龄 >= 18 AND 受试者是否入组？ = 是' },
    ],
    reason: '同一条件仅交换操作数顺序',
  };
  const positivePair = pairOf(
    { logic: '受试者是否入组？=是 AND 年龄 >= 18', text: '受试者是否入组？=是 AND 年龄 >= 18' },
    { logic: '年龄 >= 18 AND 受试者是否入组？ = 是', text: '年龄 >= 18 AND 受试者是否入组？ = 是' },
  );
  good.pairId = positivePair.pairId;
  assert.equal(codeGuard(positivePair), null);
  assert.deepEqual(validateJudgmentForPair(positivePair, good), { ok: true, errors: [], evidenceGrounded: true });
  assert.equal(validateJudgmentForPair(positivePair, { ...good, verdict: 'L0' }).ok, false);
  assert.equal(validateJudgmentForPair(positivePair, { ...good, evidence: [good.evidence[0]] }).ok, false);
  const ungrounded = validateJudgmentForPair(positivePair, { ...good, evidence: [{ side: 'baseline', quote: '根本不是原文' }, good.evidence[1]] });
  assert.equal(ungrounded.ok, true, '落锚失败不再拒绝（v4 只软标记）');
  assert.equal(ungrounded.evidenceGrounded, false);
  assert.equal(validateJudgmentForPair(positivePair, { ...good, confidence: 1.5 }).ok, false);
  assert.equal(validateJudgmentForPair(positivePair, { ...good, extra: true }).ok, false);
  assert.equal(parseModelContent('not json').ok, false);
  assert.equal(parseModelContent('```json\n{"results":[]}\n```').ok, true);
  const batch = validateBatchOutput({ results: [{ ...good, verdict: 'L0' }] }, [positivePair]);
  assert.equal(batch.ok, false);
  assert.equal(batch.judgments.size, 0);
  void pair;
});

test('确定性差异以 guardFlags 随提示交模型且不强判；缓存键随模型/提示版本/输入变化', () => {
  const pair = pairOf({ logic: '年龄 <= 65', text: '年龄 <= 65' }, { logic: '年龄 < 65', text: '年龄 < 65' });
  assert.ok(Array.isArray(pair.guardFlags) && pair.guardFlags.some((f) => f.startsWith('operator:')), '运算符变化应以 guardFlags 标注');
  assert.ok(buildMessages([pair])[1].content.includes('"guardFlags"'), '提示 payload 应携带 guardFlags 交模型裁定');
  const base = { promptVersion: PROMPT_VERSION, model: 'm1', inputHash: 'h1' };
  assert.notEqual(cacheKeyOf(base), cacheKeyOf({ ...base, model: 'm2' }));
  assert.notEqual(cacheKeyOf(base), cacheKeyOf({ ...base, promptVersion: `${PROMPT_VERSION}-x` }));
  assert.notEqual(cacheKeyOf(base), cacheKeyOf({ ...base, inputHash: 'h2' }));
});

// ── 3b. 证据落锚等价比较：归一后子串包含（基准含 context 展示串），未落锚软标记 ──
test('证据落锚等价比较：全半角/大小写/空白/零宽字符与 context 形态判落锚；改写引用标 evidenceGrounded=false 不拒绝', () => {
  assert.equal(PROMPT_VERSION, 'dvp-semantic-judge-v4');
  const pair = pairOf(
    { logic: '受试者是否入组？=是 AND 年龄 >= 18', text: '受试者是否入组？=是 AND 年龄 >= 18' },
    { logic: '年龄 >= 18 AND 受试者是否入组？ = 是', text: '年龄 >= 18 AND 受试者是否入组？ = 是' },
  );
  const mk = (quoteB, quoteG) => ({
    pairId: pair.pairId, verdict: 'L1', confidence: 0.9,
    evidence: [{ side: 'baseline', quote: quoteB }, { side: 'generated', quote: quoteG }],
    reason: '同一条件仅写法差异',
  });
  // 全角/半角标点差异（原文？、引用?）
  assert.equal(validateJudgmentForPair(pair, mk('受试者是否入组?=是', '年龄 >= 18 AND 受试者是否入组？ = 是')).ok, true);
  // 英文大小写差异（原文 AND、引用 and）
  assert.equal(validateJudgmentForPair(pair, mk('受试者是否入组？=是 and 年龄 >= 18', '年龄 >= 18 AND 受试者是否入组？ = 是')).ok, true);
  // 多余空白差异（引用把原有空格扩成连续空格/换行）
  assert.equal(validateJudgmentForPair(pair, mk('受试者是否入组？=是  AND   年龄  >=  18', '年龄 >= 18 AND\n受试者是否入组？ = 是')).ok, true);
  // 零宽字符差异
  assert.equal(validateJudgmentForPair(pair, mk('受试者是否入组\u200b？=是', '年龄 >= 18 AND 受试者是否入组？ = 是')).ok, true);
  // context 展示形态（key: value 以 " | " 拼接）与校验基准同一视图，可直接落锚
  assert.equal(validateJudgmentForPair(pair, mk('Logic: 受试者是否入组？=是 AND 年龄 >= 18', 'Logic: 年龄 >= 18 AND 受试者是否入组？ = 是')).ok, true);
  // 改写过的引用不再拒绝，只标 evidenceGrounded=false（v4 软标记）
  assert.equal(validateJudgmentForPair(pair, mk('受试者入组且年龄满足要求', '年龄 >= 18 AND 受试者是否入组？ = 是')).evidenceGrounded, false);
  assert.equal(validateJudgmentForPair(pair, mk('受试者是否入组？=是', '年龄不小于18且已入组')).evidenceGrounded, false);
});

test('汇总：unjudged 计入分母且绝不当作 L1；低置信判未判；deferred 标 INCOMPLETE', () => {
  const summary = summarize({
    pages: ['EditChecks'],
    l0ByPage: { EditChecks: 2 },
    minConfidence: 0.8,
    items: [
      { kind: 'pair', pairId: 'a', page: 'EditChecks', tier: 'key', status: 'judged', verdict: 'L1', confidence: 0.6, reason: '等价', baselineRow: 1, generatedRow: 1, normalizedEntity: { label: 'x' } },
      { kind: 'pair', pairId: 'b', page: 'EditChecks', tier: 'key', status: 'unjudged', verdict: null, error: 'GATEWAY_UNAVAILABLE', baselineRow: 2, generatedRow: 2 },
      { kind: 'pair', pairId: 'c', page: 'EditChecks', tier: 'key', status: 'judged', verdict: 'L3', confidence: 0.95, reason: '退化', baselineRow: 3, generatedRow: 3 },
      { kind: 'baseline-only', page: 'EditChecks', kindReason: 'x', baselineRow: 4, generatedRow: null },
    ],
  });
  assert.equal(summary.status, 'FAIL_CLOSED');
  assert.equal(summary.overall.l0, 2);
  assert.equal(summary.overall.l1, 0, '低置信 L1 不计入 l1（判未判）');
  assert.equal(summary.overall.l3, 2);
  assert.equal(summary.overall.unjudged, 2, '低置信计入 unjudged');
  assert.equal(summary.overall.total, 6);
  assert.ok(Math.abs(summary.overall.semanticMatchedRate - 1 / 3) < 1e-6);
  assert.equal(summary.lowConfidence.length, 1);
  assert.equal(summary.lowConfidence[0].reason, 'low_confidence');
  assert.equal(summary.unjudged.length, 2);
  assert.ok(summary.unjudged.some((u) => String(u.error).includes('LOW_CONFIDENCE_UNJUDGED')));
  assert.equal(summary.overall.guardFlagged, 0);
  assert.equal(summary.overall.evidenceUngrounded, 0);
  const flagged = summarize({
    pages: ['EditChecks'], l0ByPage: { EditChecks: 0 },
    items: [{ kind: 'pair', pairId: 'f', page: 'EditChecks', tier: 'key', status: 'judged', verdict: 'L3', confidence: 0.9, guardFlags: ['threshold: 基线=18，生成=65'], evidenceGrounded: false, baselineRow: 1, generatedRow: 1 }],
  });
  assert.equal(flagged.overall.guardFlagged, 1);
  assert.equal(flagged.overall.evidenceUngrounded, 1);
  const partial = summarize({ pages: ['EditChecks'], l0ByPage: { EditChecks: 1 }, items: [{ kind: 'pair', pairId: 'd', page: 'EditChecks', status: 'deferred', baselineRow: 1, generatedRow: 1 }] });
  assert.equal(partial.status, 'INCOMPLETE');
  assert.equal(partial.overall.deferred, 1);
});

// ── 4. CLI 端到端：假网关、缓存幂等、fail-closed、干跑、空输入、xlsx+manifest ──
function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, DVP_SEMANTIC_JUDGE_API_KEY: 'test-key-not-real', GATEWAY_MASTER_KEY: '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function withFakeGateway(handler, fn) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { /* ignore */ }
      calls.push({ url: req.url, auth: req.headers.authorization, parsed });
      const reply = handler(parsed, calls.length);
      if (reply.httpStatus) {
        res.writeHead(reply.httpStatus, { 'Content-Type': 'application/json' });
        res.end(reply.body ?? 'gateway error');
        return;
      }
      const content = typeof reply.content === 'string' ? reply.content : JSON.stringify(reply.content);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn({ url: `http://127.0.0.1:${port}`, calls });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const tempDir = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dvp-semantic-judge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const fixturePairs = () => [
  {
    page: 'EditChecks', tier: 'key',
    baseline: side({ id: 'EX_OK', logic: '受试者是否入组？=是 AND 年龄 >= 18', text: '受试者是否入组？=是 AND 年龄 >= 18' }),
    generated: side({ row: 3, id: 'EX_OK_G', logic: '年龄 >= 18 AND 受试者是否入组？ = 是', text: '年龄 >= 18 AND 受试者是否入组？ = 是' }),
  },
  {
    page: 'EditChecks', tier: 'key',
    baseline: side({ row: 4, id: 'EX_02', logic: '访视日期 - 知情同意日期 > 30', text: '访视日期 - 知情同意日期 > 30', relatedField: '知情同意日期' }),
    generated: side({ row: 5, id: 'EX_02_G', logic: '访视日期 is not missing', text: '访视日期 is not missing', relatedField: '知情同意日期' }),
  },
];

function validReplyFor(pair, verdict = 'L1', confidence = 0.93) {
  const quoteOf = (s) => (s.logic && s.logic.trim().length >= 2 ? s.logic.trim().slice(0, 16) : (s.description || '').trim().slice(0, 16));
  return {
    pairId: pair.pairId, verdict, confidence,
    evidence: [{ side: 'baseline', quote: quoteOf(pair.baseline) }, { side: 'generated', quote: quoteOf(pair.generated) }],
    reason: verdict === 'L1' ? '条件与阈值语义一致，仅写法/顺序不同' : '存在真实差异',
  };
}

test('CLI 假网关：正向等价判 L1、退化对带 guardFlags 交模型判 L3、缓存幂等不重复请求网关', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify({ pairs: fixturePairs() }));
  const outDir = path.join(dir, 'out');
  let mode = 'hit';
  await withFakeGateway((request) => {
    if (mode === 'down') return { httpStatus: 503, body: 'down' };
    const pairs = request.messages[1].content ? JSON.parse(request.messages[1].content).pairs : [];
    return { content: { results: pairs.map((p) => validReplyFor(p, p.baseline.id === 'EX_02' ? 'L3' : 'L1')) } };
  }, async ({ url, calls }) => {
    const first = await runCli(['--fixture', fixturePath, '--out', outDir, '--gateway-url', url, '--model', 'test-model']);
    assert.equal(first.status, 0, first.stderr + first.stdout);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].parsed.messages[1].content.includes('"guardFlags"'), '候选应携带 guardFlags 进提示');
    const full = JSON.parse(readFileSync(path.join(outDir, 'semantic-judgments.json'), 'utf8'));
    assert.equal(full.status, 'COMPLETE');
    assert.equal(full.summary.overall.l0, 0);
    assert.equal(full.summary.overall.l1, 1);
    assert.equal(full.summary.overall.l3, 1);
    assert.equal(full.summary.overall.total, 2);
    assert.equal(full.summary.overall.semanticMatchedRate, 0.5);
    assert.equal(full.summary.overall.unjudged, 0);
    assert.equal(full.summary.overall.guardFlagged, 1, '退化对带 guardFlags 留痕');
    assert.equal(full.summary.overall.evidenceUngrounded, 0);
    const l3 = full.items.find((i) => i.verdict === 'L3');
    assert.equal(l3.verdictSource, 'model');
    assert.equal(l3.codeReason, null);
    assert.ok(Array.isArray(l3.guardFlags) && l3.guardFlags.length >= 1, 'judged 行留痕 guardFlags');
    assert.equal(typeof l3.evidenceGrounded, 'boolean');
    assert.equal(full.model, 'test-model');
    assert.equal(full.promptVersion, PROMPT_VERSION);
    assert.equal(full.summary.lowConfidence.length, 0);
    assert.ok(full.generatedAt);
    const ndjson = readFileSync(path.join(outDir, 'semantic-judgments.ndjson'), 'utf8').trim().split(/\r?\n/);
    assert.equal(ndjson.length, 2);
    assert.ok(readFileSync(path.join(outDir, 'semantic-summary.json'), 'utf8').includes('"semanticMatchedRate"'));
    assert.equal(calls[0].auth, 'Bearer test-key-not-real');
    assert.ok(!first.stdout.includes('test-key-not-real') && !first.stderr.includes('test-key-not-real'));

    // 第二次：同一 out/cache 应全部命中缓存，不再请求网关
    const second = await runCli(['--fixture', fixturePath, '--out', outDir, '--gateway-url', url, '--model', 'test-model']);
    assert.equal(second.status, 0, second.stderr + second.stdout);
    assert.equal(calls.length, 1, '缓存命中后不应再次调用网关');
    const again = JSON.parse(readFileSync(path.join(outDir, 'semantic-judgments.json'), 'utf8'));
    assert.equal(again.cache.hits, 2, '两对候选（含带 guardFlags 的退化对）都应命中缓存');
    assert.equal(again.summary.overall.semanticMatchedRate, 0.5);

    // 网关不可用 → fail-closed：两对候选都变 unjudged，退出码 2，不得伪造通过
    const failOut = path.join(dir, 'out-fail');
    mode = 'down';
    const failed = await runCli(['--fixture', fixturePath, '--out', failOut, '--gateway-url', url, '--model', 'test-model']);
    assert.equal(failed.status, 2, failed.stderr + failed.stdout);
    const failedJson = JSON.parse(readFileSync(path.join(failOut, 'semantic-judgments.json'), 'utf8'));
    assert.equal(failedJson.status, 'FAIL_CLOSED');
    assert.equal(failedJson.summary.overall.unjudged, 2);
    assert.equal(failedJson.summary.overall.l1, 0);
    assert.equal(failedJson.summary.overall.semanticMatchedRate, 0);
  });
});

test('CLI 非法输出/L0 越级 → unjudged 退出码 2；未落锚证据软标记不拒绝；空输入与干跑正常', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify({ pairs: [fixturePairs()[0]] }));
  const badReplies = [
    '这不是 JSON',
    JSON.stringify({ results: [{ pairId: 'x', verdict: 'L1' }] }),
    null,
  ];
  let index = 0;
  await withFakeGateway((request) => {
    const pairs = JSON.parse(request.messages[1].content).pairs;
    if (index === 0) return { content: badReplies[0] };
    if (index === 1) return { content: badReplies[1] };
    if (index === 2) return { content: { results: [{ ...validReplyFor(pairs[0], 'L0'), verdict: 'L0' }] } };
    return { content: { results: [{ ...validReplyFor(pairs[0]), evidence: [{ side: 'baseline', quote: '不存在的原文片段' }, { side: 'generated', quote: '不存在的原文片段' }] }] } };
  }, async ({ url }) => {
    for (let i = 0; i < 3; i += 1) {
      index = i;
      const out = path.join(dir, `bad-${i}`);
      const result = await runCli(['--fixture', fixturePath, '--out', out, '--gateway-url', url, '--model', 'test-model', '--no-cache']);
      assert.equal(result.status, 2, `case ${i}: ${result.stderr}${result.stdout}`);
      const json = JSON.parse(readFileSync(path.join(out, 'semantic-judgments.json'), 'utf8'));
      assert.equal(json.status, 'FAIL_CLOSED');
      assert.equal(json.summary.overall.unjudged, 1);
      assert.equal(json.summary.overall.l1, 0);
      assert.equal(json.summary.overall.semanticMatchedRate, 0);
    }
    // v4：未落锚证据不再拒绝，判定采纳并标 evidenceGrounded=false
    index = 3;
    const softOut = path.join(dir, 'bad-3');
    const soft = await runCli(['--fixture', fixturePath, '--out', softOut, '--gateway-url', url, '--model', 'test-model', '--no-cache']);
    assert.equal(soft.status, 0, soft.stderr + soft.stdout);
    const softJson = JSON.parse(readFileSync(path.join(softOut, 'semantic-judgments.json'), 'utf8'));
    assert.equal(softJson.status, 'COMPLETE');
    assert.equal(softJson.summary.overall.l1, 1);
    assert.equal(softJson.summary.overall.unjudged, 0);
    assert.equal(softJson.summary.overall.evidenceUngrounded, 1);
    const softRow = softJson.items.find((i) => i.status === 'judged');
    assert.equal(softRow.evidenceGrounded, false);
    assert.equal(softRow.verdictSource, 'model');
  });
  // 空输入
  const emptyPath = path.join(dir, 'empty.json');
  writeFileSync(emptyPath, JSON.stringify({ pairs: [] }));
  const emptyOut = path.join(dir, 'empty-out');
  const empty = await runCli(['--fixture', emptyPath, '--out', emptyOut, '--gateway-url', 'http://x', '--model', 'test-model', '--no-cache']);
  assert.equal(empty.status, 0, empty.stderr);
  const emptyJson = JSON.parse(readFileSync(path.join(emptyOut, 'semantic-judgments.json'), 'utf8'));
  assert.equal(emptyJson.summary.overall.total, 0);
  assert.equal(emptyJson.summary.overall.semanticMatchedRate, null);
  // 干跑不需要密钥/网关
  const dryOut = path.join(dir, 'dry-out');
  const dry = await runCli(['--fixture', fixturePath, '--out', dryOut, '--dry-run'], { DVP_SEMANTIC_JUDGE_API_KEY: '', GATEWAY_MASTER_KEY: '' });
  assert.equal(dry.status, 0, dry.stderr);
  const dryJson = JSON.parse(readFileSync(path.join(dryOut, 'semantic-candidates.json'), 'utf8'));
  assert.equal(dryJson.status, 'DRY_RUN');
  assert.equal(dryJson.candidates.length, 1);
  assert.equal(dryJson.candidates[0].page, 'EditChecks');
});

test('CLI --max-pairs 截断标 INCOMPLETE 且不把 deferred 计为通过', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  const twoClean = [
    fixturePairs()[0],
    {
      page: 'EditChecks', tier: 'key',
      baseline: side({ row: 6, id: 'EX_OK2', logic: '状态 = 是', description: '状态异常', text: '状态 = 是 状态异常' }),
      generated: side({ row: 7, id: 'EX_OK2_G', logic: '状态 = 是 ', description: '状态异常', text: '状态 = 是 状态异常' }),
    },
  ];
  writeFileSync(fixturePath, JSON.stringify({ pairs: twoClean }));
  const out = path.join(dir, 'out');
  await withFakeGateway((request) => {
    const pairs = JSON.parse(request.messages[1].content).pairs;
    return { content: { results: pairs.map((p) => validReplyFor(p)) } };
  }, async ({ url }) => {
    const result = await runCli(['--fixture', fixturePath, '--out', out, '--gateway-url', url, '--model', 'test-model', '--max-pairs', '1', '--no-cache']);
    assert.equal(result.status, 0, result.stderr);
    const json = JSON.parse(readFileSync(path.join(out, 'semantic-judgments.json'), 'utf8'));
    assert.equal(json.status, 'INCOMPLETE');
    assert.equal(json.summary.overall.deferred, 1);
    assert.equal(json.items.find((i) => i.status === 'deferred').verdictSource, null, 'deferred 无 verdict，verdictSource 固化为 null');
    assert.equal(json.summary.overall.total, 2);
    assert.equal(json.summary.overall.l1, 1);
    assert.equal(json.summary.overall.semanticMatchedRate, 0.5);
  });
});

// ── 4b. 单对修复重试：首次非法、修复合法 → 判成；两次非法 → fail-closed ────
test('CLI 假网关：被拒单对修复重试一次，修复成功判成并照常写缓存', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify({ pairs: [fixturePairs()[0]] }));
  await withFakeGateway((request, callNo) => {
    const pairs = JSON.parse(request.messages[1].content).pairs;
    if (callNo === 1) {
      // L1 只给 1 条证据 → 结构非法（L1_REQUIRES_TWO_EVIDENCE），触发修复重试
      return { content: { results: [{ ...validReplyFor(pairs[0]), evidence: [{ side: 'baseline', quote: pairs[0].baseline.logic.trim().slice(0, 12) }] }] } };
    }
    return { content: { results: pairs.map((p) => validReplyFor(p)) } };
  }, async ({ url, calls }) => {
    const out = path.join(dir, 'repair-ok');
    const result = await runCli(['--fixture', fixturePath, '--out', out, '--gateway-url', url, '--model', 'test-model']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(calls.length, 2, '被拒单对应恰好修复重试一次');
    assert.equal(calls[1].parsed.messages.length, 3, '修复请求应附校验错误要点消息');
    assert.match(calls[1].parsed.messages[2].content, /L1_REQUIRES_TWO_EVIDENCE/);
    assert.match(calls[1].parsed.messages[2].content, /逐字引用/);
    const json = JSON.parse(readFileSync(path.join(out, 'semantic-judgments.json'), 'utf8'));
    assert.equal(json.summary.overall.l1, 1);
    assert.equal(json.summary.overall.unjudged, 0);
    assert.equal(readdirSync(path.join(out, 'cache')).length, 1, '修复成功的判定照常写缓存');
    // 修复结果入缓存：同参数重跑全部命中，不再请求网关
    const again = await runCli(['--fixture', fixturePath, '--out', out, '--gateway-url', url, '--model', 'test-model']);
    assert.equal(again.status, 0, again.stderr + again.stdout);
    assert.equal(calls.length, 2, '缓存命中后不应再次调用网关');
  });
});

test('CLI 假网关：修复重试仍非法 → fail-closed 记未判，退出码 2', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify({ pairs: [fixturePairs()[0]] }));
  await withFakeGateway(() => ({ content: '这不是 JSON' }), async ({ url, calls }) => {
    const out = path.join(dir, 'repair-fail');
    const result = await runCli(['--fixture', fixturePath, '--out', out, '--gateway-url', url, '--model', 'test-model', '--no-cache']);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    assert.equal(calls.length, 2, '非法 JSON 也应获得一次修复重试');
    const json = JSON.parse(readFileSync(path.join(out, 'semantic-judgments.json'), 'utf8'));
    assert.equal(json.status, 'FAIL_CLOSED');
    assert.equal(json.summary.overall.unjudged, 1);
    const unjudged = json.items.find((i) => i.status === 'unjudged');
    assert.equal(unjudged.verdictSource, 'fail-closed', 'unjudged 行 verdictSource 固化为 fail-closed');
    assert.match(unjudged.error, /INVALID_JSON/);
    assert.match(unjudged.error, /REPAIR_RETRY_FAILED/);
  });
});

test('组批按页拆分：Dynamic/ManualReview 默认每批 4、其余页 8；显式 batch-size 覆盖；超时默认 120000', () => {
  const entry = (page, n) => ({ pair: { pairId: `${page}-${n}`, page } });
  const entries = [];
  for (let i = 0; i < 5; i += 1) entries.push(entry('Dynamic', i));
  for (let i = 0; i < 9; i += 1) entries.push(entry('EditChecks', i));
  for (let i = 0; i < 4; i += 1) entries.push(entry('ManualReview', i));
  const batches = buildBatches(entries, null);
  assert.deepEqual(batches.map((b) => b.length).sort((a, b) => b - a), [8, 4, 4, 1, 1]);
  assert.ok(batches.every((b) => new Set(b.map((e) => e.pair.page)).size === 1), '每批不得跨页');
  const explicit = buildBatches(entries, 3);
  assert.deepEqual(explicit.map((b) => b.length).sort((a, b) => b - a), [3, 3, 3, 3, 3, 2, 1]);
  assert.equal(DEFAULT_TIMEOUT_MS, 120000);
});

// ── 4c. 输出目录护栏：不得位于 .runtime/ai-gateway 内 ─────────────────────
test('输出目录护栏：--out 落在 .runtime/ai-gateway 内 → 退出码 3 OUT_DIR_UNSAFE', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify({ pairs: [] }));
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const unsafeOut = path.join(repoRoot, '.runtime', 'ai-gateway', 'dvp-semantic-judge-guard-test');
  const result = await runCli(['--fixture', fixturePath, '--out', unsafeOut, '--dry-run']);
  assert.equal(result.status, 3);
  assert.match(result.stderr, /OUT_DIR_UNSAFE/);
});

// ── 5. 模型路由接入：URL 归一、--api-key-env、--key-file/--key-ref、兼容旧密钥来源 ──
test('URL 归一与 refs 密钥解析：尾带 /v1 或 /compatible-mode/v1 不重复拼 /v1；仅内存读取不打日志', (t) => {
  assert.equal(normalizeChatCompletionsUrl('http://127.0.0.1:4000'), 'http://127.0.0.1:4000/v1/chat/completions');
  assert.equal(normalizeChatCompletionsUrl('http://127.0.0.1:4000/'), 'http://127.0.0.1:4000/v1/chat/completions');
  assert.equal(normalizeChatCompletionsUrl('http://127.0.0.1:4000/v1'), 'http://127.0.0.1:4000/v1/chat/completions');
  assert.equal(normalizeChatCompletionsUrl('http://127.0.0.1:4000/v1/'), 'http://127.0.0.1:4000/v1/chat/completions');
  assert.equal(
    normalizeChatCompletionsUrl('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'),
    'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions',
  );
  assert.equal(normalizeChatCompletionsUrl('http://x/v1/chat/completions'), 'http://x/v1/chat/completions');

  const dir = tempDir(t);
  const creds = path.join(dir, 'creds.yaml');
  writeFileSync(creds, [
    'version: 1',
    'records:',
    '  demo:',
    '    DEMO_KEY: should-not-be-read',
    'refs:',
    '  QUOTED_KEY: "file-secret-key-0001"',
    '  PLAIN_KEY: plain-key-5678 # trailing comment',
    "  SINGLE_KEY: 'single-key-9012'",
    '  MISSING_ELSEWHERE: end-marker',
    '',
  ].join('\n'));
  assert.equal(loadRefKey(creds, 'QUOTED_KEY'), 'file-secret-key-0001');
  assert.equal(loadRefKey(creds, 'PLAIN_KEY'), 'plain-key-5678');
  assert.equal(loadRefKey(creds, 'SINGLE_KEY'), 'single-key-9012');
  assert.equal(loadRefKey(creds, 'DEMO_KEY'), '', 'records 下的同名键不得被误读为 refs 密钥');
  assert.equal(loadRefKey(creds, 'NO_SUCH_REF'), '');
  assert.equal(loadRefKey(path.join(dir, 'missing.yaml'), 'QUOTED_KEY'), '');
  const dotted = path.join(dir, 'dotted.yaml');
  writeFileSync(dotted, 'refs.DOTTED_KEY: dotted-secret-key-3456\n');
  assert.equal(loadRefKey(dotted, 'DOTTED_KEY'), 'dotted-secret-key-3456');

  assert.deepEqual(resolveGatewayKey({ apiKeyEnv: 'SMOKE_ENV_KEY', env: { SMOKE_ENV_KEY: 'env-secret-key-0002' } }), { apiKey: 'env-secret-key-0002', source: 'env:SMOKE_ENV_KEY' });
  assert.throws(() => resolveGatewayKey({ apiKeyEnv: 'UNSET_KEY', env: {} }), /GATEWAY_KEY_MISSING/);
  assert.throws(() => resolveGatewayKey({ keyFile: creds }), /必须同时提供/);
  assert.throws(() => resolveGatewayKey({ keyRef: 'QUOTED_KEY' }), /必须同时提供/);
  assert.throws(() => resolveGatewayKey({ apiKeyEnv: 'SMOKE_ENV_KEY', keyFile: creds, keyRef: 'QUOTED_KEY', env: { SMOKE_ENV_KEY: 'x' } }), /互斥/);
  assert.throws(() => resolveGatewayKey({ keyFile: creds, keyRef: 'NO_SUCH_REF' }), /GATEWAY_KEY_MISSING/);
  assert.throws(() => resolveGatewayKey({ keyFile: path.join(dir, 'missing.yaml'), keyRef: 'QUOTED_KEY' }), /KEY_FILE_MISSING/);
  assert.deepEqual(
    resolveGatewayKey({ envFile: path.join(dir, 'gateway.env'), env: { DVP_SEMANTIC_JUDGE_API_KEY: 'legacy-key-0003' } }),
    { apiKey: 'legacy-key-0003', source: 'gateway-master' },
  );
});

test('CLI 假网关：--api-key-env 与 --key-file/--key-ref 取密钥、/v1 与 /compatible-mode/v1 归一不双拼、密钥不打印、缺失退出码 3', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify({ pairs: [fixturePairs()[0]] }));
  const creds = path.join(dir, 'creds.yaml');
  writeFileSync(creds, 'version: 1\nrefs:\n  SMOKE_REF: file-secret-key-0001\n');
  await withFakeGateway((request) => {
    const pairs = JSON.parse(request.messages[1].content).pairs;
    return { content: { results: pairs.map((p) => validReplyFor(p)) } };
  }, async ({ url, calls }) => {
    const envOut = path.join(dir, 'out-env');
    const viaEnv = await runCli(
      ['--fixture', fixturePath, '--out', envOut, '--gateway-url', `${url}/v1`, '--model', 'test-model', '--api-key-env', 'MY_SMOKE_KEY'],
      { MY_SMOKE_KEY: 'env-secret-key-0002' },
    );
    assert.equal(viaEnv.status, 0, viaEnv.stderr + viaEnv.stdout);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/v1/chat/completions', '/v1 结尾不得拼成 /v1/v1');
    assert.equal(calls[0].auth, 'Bearer env-secret-key-0002', '--api-key-env 优先级高于默认 DVP_SEMANTIC_JUDGE_API_KEY');
    assert.ok(!viaEnv.stdout.includes('env-secret-key-0002') && !viaEnv.stderr.includes('env-secret-key-0002'));
    const envJson = JSON.parse(readFileSync(path.join(envOut, 'semantic-judgments.json'), 'utf8'));
    assert.equal(envJson.summary.overall.l1, 1);
    assert.ok(Number.isInteger(envJson.latencyMs) && envJson.latencyMs >= 0, 'meta 应记录 latencyMs');

    const refOut = path.join(dir, 'out-ref');
    const viaRef = await runCli(
      ['--fixture', fixturePath, '--out', refOut, '--gateway-url', `${url}/compatible-mode/v1/`, '--model', 'test-model', '--key-file', creds, '--key-ref', 'SMOKE_REF', '--no-cache'],
    );
    assert.equal(viaRef.status, 0, viaRef.stderr + viaRef.stdout);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, '/compatible-mode/v1/chat/completions', '尾带 /compatible-mode/v1 不得重复拼 /v1');
    assert.equal(calls[1].auth, 'Bearer file-secret-key-0001', '--key-file/--key-ref 优先级高于默认环境变量密钥');
    assert.ok(!viaRef.stdout.includes('file-secret-key-0001') && !viaRef.stderr.includes('file-secret-key-0001'));
    assert.ok(!viaRef.stdout.includes('env-secret-key-0002') && !viaRef.stderr.includes('env-secret-key-0002'));

    const missingEnv = await runCli(['--fixture', fixturePath, '--out', path.join(dir, 'out-x'), '--gateway-url', url, '--model', 'test-model', '--api-key-env', 'UNSET_SMOKE_KEY']);
    assert.equal(missingEnv.status, 3);
    assert.match(missingEnv.stderr, /GATEWAY_KEY_MISSING/);
    const missingRef = await runCli(['--fixture', fixturePath, '--out', path.join(dir, 'out-y'), '--gateway-url', url, '--model', 'test-model', '--key-file', creds, '--key-ref', 'NO_SUCH_REF']);
    assert.equal(missingRef.status, 3);
    assert.match(missingRef.stderr, /GATEWAY_KEY_MISSING/);
    assert.ok(!(missingRef.stdout + missingRef.stderr).includes('file-secret-key-0001'), '报错不得泄露密钥值');
    assert.equal(calls.length, 2, '取密钥失败不得请求网关');
  });
});

// ── 5b. 模型路由显式化：不再有默认网关/默认模型 ──────────────────────────
test('模型路由：缺网关/缺模型报配置错退出码 3，环境变量可兜底，dry-run 不要求路由', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify({ pairs: fixturePairs() }));
  // 单元：resolveModelRoute 显式参数与 trim
  assert.deepEqual(
    resolveModelRoute({ values: { 'gateway-url': ' http://route.example/v1 ', model: ' m1 ' } }, {}),
    { gatewayUrl: 'http://route.example/v1', model: 'm1' },
  );
  assert.deepEqual(
    resolveModelRoute({ values: {} }, { DVP_SEMANTIC_JUDGE_GATEWAY_URL: 'http://env.example', DVP_SEMANTIC_JUDGE_MODEL: 'env-model' }),
    { gatewayUrl: 'http://env.example', model: 'env-model' },
  );
  assert.throws(() => resolveModelRoute({ values: {} }, {}), /GATEWAY_URL_REQUIRED/);
  assert.throws(() => resolveModelRoute({ values: { 'gateway-url': 'http://x' } }, {}), /MODEL_REQUIRED/);
  assert.throws(() => resolveModelRoute({ values: {} }, { DVP_SEMANTIC_JUDGE_GATEWAY_URL: 'http://x' }), /MODEL_REQUIRED/);
  // CLI：缺网关 → 退出码 3
  const noUrl = await runCli(['--fixture', fixturePath, '--out', path.join(dir, 'o1'), '--model', 'test-model'],
    { DVP_SEMANTIC_JUDGE_GATEWAY_URL: '' });
  assert.equal(noUrl.status, 3);
  assert.match(noUrl.stderr, /GATEWAY_URL_REQUIRED/);
  // CLI：缺模型 → 退出码 3
  const noModel = await runCli(['--fixture', fixturePath, '--out', path.join(dir, 'o2'), '--gateway-url', 'http://x'],
    { DVP_SEMANTIC_JUDGE_MODEL: '' });
  assert.equal(noModel.status, 3);
  assert.match(noModel.stderr, /MODEL_REQUIRED/);
  // CLI：dry-run 不带路由参数仍可运行
  const dryOut = path.join(dir, 'o3');
  const dry = await runCli(['--fixture', fixturePath, '--out', dryOut, '--dry-run'],
    { DVP_SEMANTIC_JUDGE_GATEWAY_URL: '', DVP_SEMANTIC_JUDGE_MODEL: '' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(dryOut, 'semantic-candidates.json'), 'utf8')).status, 'DRY_RUN');
  // CLI：环境变量兜底走真实解析（假网关）
  await withFakeGateway((request) => {
    const pairs = JSON.parse(request.messages[1].content).pairs;
    return { content: { results: pairs.map((p) => validReplyFor(p)) } };
  }, async ({ url, calls }) => {
    const out = path.join(dir, 'o4');
    const viaEnv = await runCli(
      ['--fixture', fixturePath, '--out', out, '--no-cache'],
      { DVP_SEMANTIC_JUDGE_GATEWAY_URL: url, DVP_SEMANTIC_JUDGE_MODEL: 'env-route-model' },
    );
    assert.equal(viaEnv.status, 0, viaEnv.stderr + viaEnv.stdout);
    const json = JSON.parse(readFileSync(path.join(out, 'semantic-judgments.json'), 'utf8'));
    assert.equal(json.model, 'env-route-model');
    assert.equal(calls.length, 1);
  });
});

test('CLI xlsx 只读评分：--diff-dir 摘要/引擎一致校验、输入不被修改、输出目录护栏', async (t) => {
  const engine = await import('../plugins/dm-dvp/lib/index.js');
  const dir = tempDir(t);
  const header = ['Unique ID (provide by DBD)', 'Visit(s) Applied To', 'Form Name', 'Query Targeted Field',
    'Related Field', 'Query Type (Missing/Date/Range/Derivation/Custom)', 'Discrepancy Text Message', 'Logic'];
  const grid = (rows) => [header, ...rows];
  mkdirSync(path.join(dir, 'inputs'), { recursive: true });
  const baseXlsx = path.join(dir, 'inputs', 'base.xlsx');
  const genXlsx = path.join(dir, 'inputs', 'gen.xlsx');
  const baseRows = [['EX_01', 'W4', 'LAB', 'AGE', '', 'Date', '年龄异常', '年龄 >= 18'], ['EX_02', 'W4', 'LAB', 'BIRTH', '知情同意日期', 'Date', '日期异常', '访视日期 - 知情同意日期 > 30']];
  const genRows = [['EX_01', 'W4', 'LAB', 'AGE', '', 'Date', '年龄异常', '年龄 >= 18'], ['EX_02', 'W4', 'LAB', 'BIRTH', '知情同意日期', 'Date', '日期异常', '访视日期 is not missing']];
  writeFileSync(baseXlsx, engine.writeMinimalXlsx([{ name: 'Edit Checks', rows: grid(baseRows) }]));
  writeFileSync(genXlsx, engine.writeMinimalXlsx([{ name: 'Edit Checks', rows: grid(genRows) }]));
  const diffDir = path.join(dir, 'comparison');
  mkdirSync(diffDir, { recursive: true });
  const shaB = sha256Hex(readFileSync(baseXlsx));
  const shaG = sha256Hex(readFileSync(genXlsx));
  const writeManifest = (matched) => writeFileSync(path.join(diffDir, 'round-R9-diff.json'), JSON.stringify({
    schemaVersion: 1, kind: 'dvp-round-diff', roundId: 'R9', runId: 'test',
    baseline: { path: baseXlsx, sha256: shaB }, generated: { path: genXlsx, sha256: shaG },
    pages: [{ page: 'EditChecks', baselineRows: 2, generatedRows: 2, matched, coverage: { baseline: 2, generated: 2, covered: 1, missing: 1, extra: 1 } }],
  }));
  writeManifest(1);
  const out = path.join(dir, 'out');
  const dry = await runCli(['--diff-dir', diffDir, '--out', out, '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr + dry.stdout);
  assert.equal(sha256Hex(readFileSync(baseXlsx)), shaB, 'baseline 不得被修改');
  assert.equal(sha256Hex(readFileSync(genXlsx)), shaG, '生成件不得被修改');
  const dryJson = JSON.parse(readFileSync(path.join(out, 'semantic-candidates.json'), 'utf8'));
  assert.equal(dryJson.inputs.baseline.sha256, shaB);
  assert.equal(dryJson.codeItems.length, 0, 'pair 级确定性差异不再由代码判 L3');
  assert.equal(dryJson.candidates.length, 1, '退化候选作为候选对交模型');
  assert.ok(Array.isArray(dryJson.candidates[0].guardFlags) && dryJson.candidates[0].guardFlags.length >= 1, '候选应携带 guardFlags 标注');
  void dryJson;

  // 输出目录不得等于输入所在目录（只读评分护栏）
  const unsafe = await runCli(['--diff-dir', diffDir, '--out', path.join(dir, 'inputs'), '--dry-run']);
  assert.equal(unsafe.status, 3);
  assert.match(unsafe.stderr, /OUT_DIR_UNSAFE/);

  // 引擎与 manifest 口径不一致 → stderr 警告留痕但不阻断（判定口径以判定器自身抽取为准）
  writeManifest(0);
  const mismatch = await runCli(['--diff-dir', diffDir, '--out', path.join(dir, 'out2'), '--dry-run']);
  assert.equal(mismatch.status, 0, mismatch.stderr + mismatch.stdout);
  assert.match(mismatch.stderr, /COMPARE_ENGINE_MISMATCH_WARN: EditChecks manifest\.matched=0 computedL0=1/);
  assert.ok(!mismatch.stdout.includes('COMPARE_ENGINE_MISMATCH_WARN'), '口径警告只进 stderr，不进 stdout');
  const mismatchJson = JSON.parse(readFileSync(path.join(dir, 'out2', 'semantic-candidates.json'), 'utf8'));
  assert.deepEqual(mismatchJson.engineConsistency.warnings, ['EditChecks manifest.matched=0 computedL0=1'], '警告须在 meta.engineConsistency 留痕');

  // 篡改生成件 → INPUT_SHA_MISMATCH
  writeManifest(1);
  writeFileSync(genXlsx, engine.writeMinimalXlsx([{ name: 'Edit Checks', rows: grid([...genRows, ['EX_03', 'W4', 'LAB', 'X', '', 'Date', 'x', 'x = 1']]) }]));
  const tampered = await runCli(['--diff-dir', diffDir, '--out', path.join(dir, 'out3'), '--dry-run']);
  assert.equal(tampered.status, 3);
  assert.match(tampered.stderr, /INPUT_SHA_MISMATCH/);
});

// ── 6. 评分侧保守语义配对（字典 + 类型别名 + ManualReview 页义差异） ──────
function semanticIndexFixture() {
  const fec = [
    ['Add/Delete/Update', 'FormOID', 'Form Name', 'FieldOID', 'PreText'],
    ['', 'VS2', '生命体征1', 'WEIGHT', '体重'],
    ['', 'DM', '人口学资料', 'SEX', '性别'],
    ['', 'DM', '人口学资料', 'RACE', '民族'],
    ['', 'AE', '不良事件', 'AESER', '严重程度'],
  ];
  return buildSemanticIndex({ baselineGrids: new Map([['Edit Checks Rave', fec]]) });
}
const ruleFor = (s, { key, entityKey, page, ruleType }) => ({
  row: s.row, id: s.id, key, ambiguous: false, visit: s.visit, required: '',
  textPresent: Boolean((s.logic || s.description || '').trim()),
  entityKey, logicKey: s.logic ? sha256Hex(s.logic) : null, page, ruleType: ruleType ?? page,
});
const dynHeader = ['Unique ID (provide by DBD)', 'Add//Update', 'CRF Page / Domain Name', 'Field Name', 'Type',
  'Visits Applied To', 'Discrepancy Text Message', 'Condition ( For internal use)'];
const dynRow = (s) => [s.id, '', s.form, s.target, s.ruleType, s.visit ?? 'N/A', s.description ?? '触发显示', s.logic ?? ''];

test('语义配对 Dynamic：字段标签↔OID、Type 别名配对，非别名类型错置带 guardFlags 交模型/无映射不硬配', () => {
  const index = semanticIndexFixture();
  const b = [
    { row: 2, id: 'B1', form: '生命体征1', target: '体重', ruleType: 'Dynamic Field', visit: 'N/A', logic: '体重 < 30', key: 'bk1', entityKey: 'be1' },
    { row: 3, id: 'B2', form: '人口学资料', target: '性别', ruleType: 'Dynamic Page', visit: 'N/A', logic: '性别=女', key: 'bk2', entityKey: 'be2' },
    { row: 4, id: 'B3', form: '人口学资料', target: '年龄', ruleType: 'Dynamic Field', visit: 'N/A', logic: '年龄 > 18', key: 'bk3', entityKey: 'be3' },
    { row: 5, id: 'B4', form: '人口学资料', target: '民族', ruleType: 'Dynamic Field', visit: 'N/A', logic: '民族=其他', key: 'bk4', entityKey: 'be4' },
  ];
  const g = [
    { row: 2, id: 'G1', form: '生命体征1', target: 'WEIGHT', ruleType: 'Dynamic Field', visit: 'Cycle 1 Day 1', logic: 'weight < 30', key: 'gk1', entityKey: 'ge1' },
    { row: 3, id: 'G2', form: '人口学资料', target: 'SEX', ruleType: 'Add Event', visit: '筛选期', logic: 'DM.SEX = 2', key: 'gk2', entityKey: 'ge2' },
    { row: 4, id: 'G3', form: '人口学资料', target: 'AGE', ruleType: 'Dynamic Field', visit: '筛选期', logic: 'DM.AGE > 18', key: 'gk3', entityKey: 'ge3' },
    { row: 5, id: 'G4', form: '人口学资料', target: 'RACE', ruleType: 'Add Event', visit: '筛选期', logic: 'DM.RACE = 99', key: 'gk4', entityKey: 'ge4' },
  ];
  const bRules = b.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const gRules = g.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const out = extractPageCandidates({
    page: 'Dynamic', baselineRules: bRules, generatedRules: gRules,
    baselineGrid: [dynHeader, ...b.map(dynRow)], generatedGrid: [dynHeader, ...g.map(dynRow)], semanticIndex: index,
  });
  assert.equal(out.l0, 0);
  const llm = out.llmPairs.map((p) => [p.baseline.row, p.generated.row, p.pairingBasis]);
  assert.deepEqual(llm.map(([br, gr]) => [br, gr]), [[2, 2], [3, 3], [5, 5]]);
  assert.equal(llm[0][2].method, 'dynamic-domain-field-oid');
  assert.equal(llm[0][2].typeMatch, 'exact');
  assert.equal(llm[1][2].typeMatch, 'alias');
  assert.deepEqual(llm[1][2].typeAlias, { baseline: 'Dynamic Page', generated: 'Add Event', canonical: 'dynamic-page|add-event' });
  assert.equal(llm[1][2].visitDiff.baseline, 'N/A');
  // 非别名类型错置：配对有依据，差异以 guardFlags 标注随提示交模型裁定
  const mismatchPair = out.llmPairs.find((p) => p.pairingBasis.typeMatch === 'mismatch');
  assert.ok(mismatchPair, '非别名类型错置仍应配对交模型');
  assert.ok(mismatchPair.guardFlags.some((f) => f.startsWith('ruleType:')), '类型错置应以 guardFlags 标注');
  // 无字典映射（年龄）不硬配，单侧仍 L3
  assert.equal(out.items.filter((i) => i.kind === 'baseline-only').length, 1);
  assert.equal(out.items.filter((i) => i.kind === 'generated-only').length, 1);
  assert.equal(out.pairing.semanticPairs, 3);
  assert.equal(out.pairing.aliasPairs, 1);
  assert.equal(out.pairing.typeMismatchPairs, 1);
  assert.ok(out.pairing.noFieldMapping >= 1);
});

test('语义配对 ManualReview：listing 级↔字段级带页义差异标记，由模型按 pairingBasis 裁定（代码不降级）', () => {
  const index = semanticIndexFixture();
  const mrHeader = ['Unique ID (provided by DBD)', 'Add/Delete/Update', 'Visits Applied To', 'Form Name',
    'Query Targeted Field', 'Report Description', 'Discrepancy Text Message', 'Logic'];
  const bRows = [
    ['LISTING_AE_01', '', 'All', '不良事件', '不良事件 All field', '核查严重不良事件SAE报告时限', 'SAE 报告需核查', 'Raw data'],
  ];
  const gRows = [
    ['MR-001', '', '全部访视（研究期间）', '不良事件', 'AE.AESER', '方案§10.2.2 SAE 获知后24小时报告时限', 'SAE 报告时限需核实', ''],
    ['MR-002', '', '全部访视（研究期间）', '未知表单', 'ZZ.ZZFLD', '无关方案条款', '无关描述', ''],
  ];
  const bRule = ruleFor({ row: 2, id: 'LISTING_AE_01', visit: 'All', logic: 'Raw data', description: '核查严重不良事件SAE报告时限' },
    { key: 'mr-bk', entityKey: 'mr-be', page: 'ManualReview' });
  const gRules = gRows.map((_, i) => ruleFor({ row: i + 2, id: gRows[i][0], visit: '全部访视（研究期间）', logic: '', description: gRows[i][5] },
    { key: `mr-gk-${i}`, entityKey: `mr-ge-${i}`, page: 'ManualReview' }));
  const out = extractPageCandidates({
    page: 'ManualReview', baselineRules: [bRule], generatedRules: gRules,
    baselineGrid: [mrHeader, ...bRows], generatedGrid: [mrHeader, ...gRows], semanticIndex: index,
  });
  assert.equal(out.llmPairs.length, 1);
  const pair = out.llmPairs[0];
  assert.equal(pair.tier, 'semantic');
  assert.equal(pair.pairingBasis.method, 'manual-review-listing-form');
  assert.equal(pair.pairingBasis.scope, 'listing-vs-field');
  assert.equal(pair.pairingBasis.scopeMismatch, true);
  assert.equal(pair.pairingBasis.formOid, 'ae');
  assert.equal(pair.pairingBasis.fieldOid, 'aeser');
  assert.equal(codeGuard(pair), null, '页义差异交模型判定，不能由代码误判通过或拦截');
  assert.ok(Array.isArray(pair.guardFlags) && pair.guardFlags.length === 0, 'scopeMismatch 属 pairingBasis 差异，不属代码护栏，由模型按提示裁定');
  const summary = summarize({
    pages: ['ManualReview'], l0ByPage: { ManualReview: 0 },
    pairingByPage: { ManualReview: out.pairing },
    items: [{ kind: 'pair', pairId: pair.pairId, page: 'ManualReview', tier: pair.tier, status: 'judged', verdict: 'L2', confidence: 0.9, reason: 'listing 级与字段级页义部分等价', baselineRow: 2, generatedRow: 2 }],
  });
  assert.equal(summary.pages[0].pairing.scopeMismatchPairs, 1);
  assert.equal(summary.overall.semanticMatchedRate, 0, 'L2 不计为语义一致（不误通过）');
  assert.equal(summary.overall.pairing.semanticPairs, 1);
  // 无表单映射的字段级规则保持单侧 L3
  const only = out.items.filter((i) => i.kind === 'generated-only');
  assert.equal(only.length, 1);
  assert.equal(only[0].verdict, 'L3');
});

// ── 7. 全字段 listing / 表单+类型 配对（manual-all-field / dynamic-form-type） ──
test('语义配对 ManualReview 全字段：生成 All fields 行按表单与基线全字段 listing 配对', () => {
  const index = semanticIndexFixture();
  const mrHeader = ['Unique ID (provided by DBD)', 'Add/Delete/Update', 'Visits Applied To', 'Form Name',
    'Query Targeted Field', 'Report Description', 'Discrepancy Text Message', 'Logic'];
  const bRows = [
    ['LISTING_AE_01', '', 'All', '不良事件', '不良事件 All field', '核查SAE报告时限', 'SAE 报告需核查', 'Raw data'],
  ];
  const gRows = [
    ['MR-100', '', '全部访视（研究期间）', '不良事件', 'All fields', 'SAE 报告时限核查', 'SAE 报告时限需核实', ''],
  ];
  const bRule = ruleFor({ row: 2, id: 'LISTING_AE_01', visit: 'All', logic: 'Raw data', description: '核查SAE报告时限' },
    { key: 'af-bk', entityKey: 'af-be', page: 'ManualReview' });
  const gRule = ruleFor({ row: 2, id: 'MR-100', visit: '全部访视（研究期间）', logic: '', description: 'SAE 报告时限核查' },
    { key: 'af-gk', entityKey: 'af-ge', page: 'ManualReview' });
  const out = extractPageCandidates({
    page: 'ManualReview', baselineRules: [bRule], generatedRules: [gRule],
    baselineGrid: [mrHeader, ...bRows], generatedGrid: [mrHeader, ...gRows], semanticIndex: index,
  });
  assert.equal(out.l0, 0);
  assert.equal(out.llmPairs.length, 1);
  const pair = out.llmPairs[0];
  assert.equal(pair.tier, 'semantic');
  assert.equal(pair.pairingBasis.method, 'manual-review-all-fields');
  assert.equal(pair.pairingBasis.baselineScope, 'all-fields');
  assert.equal(pair.pairingBasis.generatedScope, 'all-fields');
  assert.equal(pair.pairingBasis.scope, 'listing-vs-listing');
  assert.equal(pair.pairingBasis.scopeMismatch, false);
  assert.equal(out.pairing.manualAllFieldPairs, 1);
  assert.equal(out.pairing.semanticPairs, 1);
  assert.equal(out.items.filter((i) => i.kind === 'baseline-only').length, 0);
  assert.equal(out.items.filter((i) => i.kind === 'generated-only').length, 0);
});

test('语义配对 ManualReview：同一表单多条全字段行全部保留未配对（AMBIGUOUS）', () => {
  const index = semanticIndexFixture();
  const mrHeader = ['Unique ID (provided by DBD)', 'Add/Delete/Update', 'Visits Applied To', 'Form Name',
    'Query Targeted Field', 'Report Description', 'Discrepancy Text Message', 'Logic'];
  const bRows = [
    ['LISTING_AE_01', '', 'All', '不良事件', '不良事件 All field', '核查SAE报告时限', 'SAE 报告需核查', 'Raw data'],
  ];
  const gRows = [
    ['MR-100', '', '全部访视（研究期间）', '不良事件', 'All fields', 'SAE 报告时限核查', 'SAE 报告时限需核实', ''],
    ['MR-101', '', '全部访视（研究期间）', '不良事件', '不良事件 All fields', 'SAE 报告完整性核查', 'SAE 报告完整性需核实', ''],
  ];
  const bRule = ruleFor({ row: 2, id: 'LISTING_AE_01', visit: 'All', logic: 'Raw data', description: '核查SAE报告时限' },
    { key: 'af2-bk', entityKey: 'af2-be', page: 'ManualReview' });
  const gRules = gRows.map((row, i) => ruleFor({ row: i + 2, id: row[0], visit: '全部访视（研究期间）', logic: '', description: row[5] },
    { key: `af2-gk-${i}`, entityKey: `af2-ge-${i}`, page: 'ManualReview' }));
  const out = extractPageCandidates({
    page: 'ManualReview', baselineRules: [bRule], generatedRules: gRules,
    baselineGrid: [mrHeader, ...bRows], generatedGrid: [mrHeader, ...gRows], semanticIndex: index,
  });
  assert.equal(out.llmPairs.length, 0);
  assert.equal(out.pairing.ambiguousMultiplicity, 3);
  assert.equal(out.pairing.manualAllFieldPairs, 0);
  assert.equal(out.items.filter((i) => i.kind === 'baseline-only').length, 1);
  assert.equal(out.items.filter((i) => i.kind === 'generated-only').length, 2);
});

test('语义配对 Dynamic：生成侧 FORM.FIELD OID 与基线侧中文表单+中文字段经字典配上', () => {
  const index = semanticIndexFixture();
  const b = [
    { row: 2, id: 'B1', form: '生命体征1', target: '体重', ruleType: 'Dynamic Field', visit: 'N/A', logic: '体重 < 30', key: 'oid-bk', entityKey: 'oid-be' },
  ];
  const g = [
    { row: 2, id: 'G1', form: '生命体征1', target: 'VS2.WEIGHT', ruleType: 'Dynamic Field', visit: 'N/A', logic: '体重 < 30', key: 'oid-gk', entityKey: 'oid-ge' },
  ];
  const bRules = b.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const gRules = g.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const out = extractPageCandidates({
    page: 'Dynamic', baselineRules: bRules, generatedRules: gRules,
    baselineGrid: [dynHeader, ...b.map(dynRow)], generatedGrid: [dynHeader, ...g.map(dynRow)], semanticIndex: index,
  });
  assert.equal(out.l0, 0);
  assert.equal(out.llmPairs.length, 1);
  assert.equal(out.llmPairs[0].pairingBasis.method, 'dynamic-domain-field-oid');
  assert.equal(out.llmPairs[0].pairingBasis.fieldKey, 'vs2.weight');
  assert.equal(out.llmPairs[0].pairingBasis.typeMatch, 'exact');
  assert.equal(out.pairing.dynamicFieldPairs, 1);
});

test('语义配对 Dynamic Page 级：Field Name=N/A 按表单+Type（含别名）配上', () => {
  const index = semanticIndexFixture();
  const b = [
    { row: 2, id: 'B1', form: '人口学资料', target: 'N/A', ruleType: 'Dynamic Page', visit: 'N/A', logic: '性别 = 女', key: 'fp-bk', entityKey: 'fp-be' },
  ];
  const g = [
    { row: 2, id: 'G1', form: 'DM', target: 'N/A', ruleType: 'Add Event', visit: 'Cycle 1 Day 1', logic: '性别 = 女', key: 'fp-gk', entityKey: 'fp-ge' },
  ];
  const bRules = b.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const gRules = g.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const out = extractPageCandidates({
    page: 'Dynamic', baselineRules: bRules, generatedRules: gRules,
    baselineGrid: [dynHeader, ...b.map(dynRow)], generatedGrid: [dynHeader, ...g.map(dynRow)], semanticIndex: index,
  });
  assert.equal(out.llmPairs.length, 1);
  const pair = out.llmPairs[0];
  assert.equal(pair.pairingBasis.method, 'dynamic-form-type');
  assert.equal(pair.pairingBasis.typeMatch, 'alias');
  assert.deepEqual(pair.pairingBasis.typeAlias, { baseline: 'Dynamic Page', generated: 'Add Event', canonical: 'dynamic-page|add-event' });
  assert.equal(pair.pairingBasis.fieldOid, null);
  assert.equal(codeGuard(pair), null, 'canonical Type 相同不得被代码护栏拦截');
  assert.equal(out.pairing.dynamicFormTypePairs, 1);
});

test('语义配对 Dynamic：同一（表单, Type）多行全部保留未配对（AMBIGUOUS）', () => {
  const index = semanticIndexFixture();
  const b = [
    { row: 2, id: 'B1', form: '人口学资料', target: 'N/A', ruleType: 'Dynamic Visit', visit: 'W4', logic: '性别 = 女', key: 'fv-b1', entityKey: 'fv-be1' },
    { row: 3, id: 'B2', form: '人口学资料', target: 'N/A', ruleType: 'Dynamic Visit', visit: 'W8', logic: '民族 = 其他', key: 'fv-b2', entityKey: 'fv-be2' },
  ];
  const g = [
    { row: 2, id: 'G1', form: '人口学资料', target: 'N/A', ruleType: 'Dynamic Visit', visit: 'W4', logic: '性别 = 女', key: 'fv-g1', entityKey: 'fv-ge1' },
  ];
  const bRules = b.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const gRules = g.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const out = extractPageCandidates({
    page: 'Dynamic', baselineRules: bRules, generatedRules: gRules,
    baselineGrid: [dynHeader, ...b.map(dynRow)], generatedGrid: [dynHeader, ...g.map(dynRow)], semanticIndex: index,
  });
  assert.equal(out.llmPairs.length, 0);
  assert.equal(out.pairing.ambiguousMultiplicity, 3);
  assert.equal(out.pairing.dynamicFormTypePairs, 0);
  assert.equal(out.items.filter((i) => i.kind === 'baseline-only').length, 2);
  assert.equal(out.items.filter((i) => i.kind === 'generated-only').length, 1);
});

// ── 8. pair 记录元数据落盘（Visit/Required/RelatedField/TextPresent） ──
test('阈值差异对交模型带 guardFlags；extract code 行携带 Visit/Required/RelatedField/TextPresent 元数据', () => {
  const header = ['Unique ID', 'Visit(s) Applied To', 'Form Name', 'Query Targeted Field', 'Related Field',
    'Query Type (Missing/Date/Range/Derivation/Custom)', 'Discrepancy Text Message', 'Logic'];
  const gridRow = (id, target, related, logic) => [id, 'W4', 'LAB', target, related, 'Date', '年龄异常', logic];
  const grid = [header, gridRow('B1', 'AGE', '知情同意日期', '年龄 >= 18'), gridRow('B2', 'BIRTH', '', '访视日期 - 知情同意日期 > 30')];
  const genGrid = [header, gridRow('G1', 'AGE', '知情同意日期', '年龄 >= 65')];
  const bRules = [
    { ...ruleFor({ row: 2, id: 'B1', logic: '年龄 >= 18', visit: 'W4' }, { key: 'mt-bk1', entityKey: 'mt-be1', page: 'EditChecks' }), required: 'Yes' },
    { ...ruleFor({ row: 3, id: 'B2', logic: '访视日期 - 知情同意日期 > 30', visit: 'W4' }, { key: 'mt-bk2', entityKey: 'mt-be2', page: 'EditChecks' }), required: 'Yes' },
  ];
  const gRules = [
    { ...ruleFor({ row: 2, id: 'G1', logic: '年龄 >= 65', visit: 'W4' }, { key: 'mt-gk1', entityKey: 'mt-be1', page: 'EditChecks' }), required: 'Yes' },
  ];
  const out = extractPageCandidates({
    page: 'EditChecks', baselineRules: bRules, generatedRules: gRules,
    baselineGrid: grid, generatedGrid: genGrid,
  });
  assert.equal(out.llmPairs.length, 1, '阈值差异对交模型裁定');
  assert.ok(out.llmPairs[0].guardFlags.some((f) => f.startsWith('threshold:')), '阈值差异应以 guardFlags 标注');
  const sideOnly = out.items.find((i) => i.kind === 'baseline-only');
  assert.equal(sideOnly.verdictSource, 'l0-exact', '结构性单侧判定用 l0-exact');
  assert.equal(sideOnly.baselineVisit, 'W4');
  assert.equal(sideOnly.baselineRequired, 'Yes');
  assert.equal(sideOnly.baselineRelatedField, null, 'B2 行 Related Field 为空 → null');
  assert.equal(sideOnly.baselineTextPresent, true);
  assert.equal(sideOnly.generatedVisit, null);
  assert.equal(sideOnly.generatedRequired, null);
  assert.equal(sideOnly.generatedRelatedField, null);
  assert.equal(sideOnly.generatedTextPresent, null);
});

test('CLI ndjson judged 行携带两侧 Visit/Required/RelatedField/TextPresent 元数据', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  const base = { ...side({ id: 'MT_B', logic: '年龄 >= 18', text: '年龄 >= 18' }), visit: 'W4', required: 'Yes', relatedField: '知情同意日期' };
  const gen = { ...side({ row: 3, id: 'MT_G', logic: '年龄 >= 18', text: '年龄 >= 18' }), visit: 'W4', required: 'Yes', relatedField: '知情同意日期' };
  writeFileSync(fixturePath, JSON.stringify({ pairs: [{ page: 'EditChecks', tier: 'key', baseline: base, generated: gen }] }));
  await withFakeGateway((request) => {
    const pairs = JSON.parse(request.messages[1].content).pairs;
    return { content: { results: pairs.map((p) => validReplyFor(p)) } };
  }, async ({ url }) => {
    const out = path.join(dir, 'out');
    const result = await runCli(['--fixture', fixturePath, '--out', out, '--gateway-url', url, '--model', 'test-model', '--no-cache']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    const rows = readFileSync(path.join(out, 'semantic-judgments.ndjson'), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const judged = rows.find((r) => r.status === 'judged');
    assert.ok(judged, '应有 judged pair 行');
    assert.equal(judged.verdict, 'L1');
    assert.equal(judged.baselineVisit, 'W4');
    assert.equal(judged.generatedVisit, 'W4');
    assert.equal(judged.baselineRequired, 'Yes');
    assert.equal(judged.generatedRequired, 'Yes');
    assert.equal(judged.baselineRelatedField, '知情同意日期');
    assert.equal(judged.generatedRelatedField, '知情同意日期');
    assert.equal(judged.baselineTextPresent, true);
    assert.equal(judged.generatedTextPresent, true);
    assert.deepEqual(judged.guardFlags, [], 'judged 行应留痕 guardFlags 数组');
    assert.equal(judged.evidenceGrounded, true, 'judged 行应留痕 evidenceGrounded 布尔');
    assert.equal(judged.verdictSource, 'model');
  });
});

test('CLI 低置信判未判：confidence < min-confidence 计入 unjudged 且不计入 l1', async (t) => {
  const dir = tempDir(t);
  const fixturePath = path.join(dir, 'fixture.json');
  writeFileSync(fixturePath, JSON.stringify({ pairs: [fixturePairs()[0]] }));
  await withFakeGateway((request) => {
    const pairs = JSON.parse(request.messages[1].content).pairs;
    return { content: { results: pairs.map((p) => validReplyFor(p, 'L1', 0.5)) } };
  }, async ({ url }) => {
    const out = path.join(dir, 'out-lowconf');
    const result = await runCli(['--fixture', fixturePath, '--out', out, '--gateway-url', url, '--model', 'test-model', '--min-confidence', '0.75', '--no-cache']);
    assert.equal(result.status, 2, `${result.stderr}${result.stdout}`);
    const json = JSON.parse(readFileSync(path.join(out, 'semantic-judgments.json'), 'utf8'));
    assert.equal(json.status, 'FAIL_CLOSED');
    assert.equal(json.summary.overall.l1, 0, '低置信不计入 l1');
    assert.equal(json.summary.overall.unjudged, 1, '低置信计入 unjudged');
    assert.equal(json.summary.overall.semanticMatchedRate, 0);
    assert.equal(json.summary.lowConfidence.length, 1);
    assert.equal(json.summary.lowConfidence[0].reason, 'low_confidence');
    assert.ok(json.summary.unjudged[0].error.includes('LOW_CONFIDENCE_UNJUDGED'));
    const row = json.items.find((i) => i.pairId === json.summary.lowConfidence[0].pairId);
    assert.equal(row.verdict, 'L1', '模型判定原文留痕');
    assert.equal(row.verdictSource, 'model');
  });
});

// ── 9. Dynamic 配对改进：分号 OID 列表扇出 / 中文标签配对 / 页级类型忽略 N/A 与 OID ──
const dictIndexFixture = (fieldRows) => buildSemanticIndex({
  baselineGrids: new Map([['Edit Checks Rave', [
    ['Add/Delete/Update', 'FormOID', 'Form Name', 'FieldOID', 'PreText'],
    ...fieldRows,
  ]]]),
});

test('语义配对 Dynamic：全角分号 OID 列表扇出后各成员与基线同 OID 行配上，行计数不变', () => {
  const index = dictIndexFixture([
    ['', 'AE', '既往病史', 'ADADAT', '首次给药日期'],
    ['', 'AE', '既往病史', 'ADATIM', '末次给药时间'],
    ['', 'AE', '既往病史', 'ADAYN', '是否给药'],
  ]);
  const b = [
    { row: 2, id: 'B1', form: 'AE', target: 'ADADAT', ruleType: 'Dynamic Field', visit: 'N/A', logic: '', key: 'fo-b1', entityKey: 'fo-be1' },
    { row: 3, id: 'B2', form: 'AE', target: 'ADATIM', ruleType: 'Dynamic Field', visit: 'N/A', logic: '', key: 'fo-b2', entityKey: 'fo-be2' },
    { row: 4, id: 'B3', form: 'AE', target: 'ADAYN', ruleType: 'Dynamic Field', visit: 'N/A', logic: '', key: 'fo-b3', entityKey: 'fo-be3' },
  ];
  const g = [
    { row: 2, id: 'G1', form: 'AE', target: 'ADADAT；ADATIM；ADAYN', ruleType: 'Dynamic Field', visit: 'N/A', logic: '', key: 'fo-g1', entityKey: 'fo-ge1' },
  ];
  const bRules = b.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const gRules = g.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const out = extractPageCandidates({
    page: 'Dynamic', baselineRules: bRules, generatedRules: gRules,
    baselineGrid: [dynHeader, ...b.map(dynRow)], generatedGrid: [dynHeader, ...g.map(dynRow)], semanticIndex: index,
  });
  assert.equal(out.l0, 0);
  assert.equal(out.llmPairs.length, 3);
  assert.deepEqual(out.llmPairs.map((p) => [p.baseline.row, p.generated.row]), [[2, 2], [3, 2], [4, 2]]);
  for (const pair of out.llmPairs) {
    assert.equal(pair.pairingBasis.method, 'dynamic-domain-field-oid');
    assert.equal(pair.pairingBasis.fanOutMember.fieldList, 'ADADAT；ADATIM；ADAYN');
  }
  assert.deepEqual(out.llmPairs.map((p) => p.pairingBasis.fieldKey).sort(), ['ae.adadat', 'ae.adatim', 'ae.adayn']);
  assert.equal(out.pairing.dynamicFieldPairs, 3);
  assert.equal(out.pairing.dynamicFanOutEntries, 3);
  assert.equal(out.pairing.noFieldMapping, 0);
  assert.equal(out.baselineRules, 3);
  assert.equal(out.generatedRules, 1);
  assert.equal(out.items.filter((i) => i.kind === 'baseline-only').length, 0);
  assert.equal(out.items.filter((i) => i.kind === 'generated-only').length, 0);
});

test('语义配对 Dynamic 中文标签：标签在字典里对应多个 OID（冲突置 null）仍按表单+标签文本配上', () => {
  const index = dictIndexFixture([
    ['', 'DM', '人口学资料', 'MHX1V1', '既往/伴随疾病史1'],
    ['', 'DM', '人口学资料', 'MHX1V2', '既往/伴随疾病史1'],
    ['', 'DM', '人口学资料', 'MHX1V3', '既往/伴随疾病史1'],
    ['', 'DM', '人口学资料', 'MHX1V4', '既往/伴随疾病史1'],
  ]);
  const b = [
    { row: 2, id: 'B1', form: '人口学资料', target: '既往/伴随疾病史1', ruleType: 'Dynamic Field', visit: 'N/A', logic: '既往史 = 是', key: 'lb-b1', entityKey: 'lb-be1' },
  ];
  const g = [
    { row: 2, id: 'G1', form: 'DM', target: '既往/伴随疾病史1', ruleType: 'Dynamic Field', visit: 'N/A', logic: '既往史 = 是', key: 'lb-g1', entityKey: 'lb-ge1' },
  ];
  const bRules = b.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const gRules = g.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const out = extractPageCandidates({
    page: 'Dynamic', baselineRules: bRules, generatedRules: gRules,
    baselineGrid: [dynHeader, ...b.map(dynRow)], generatedGrid: [dynHeader, ...g.map(dynRow)], semanticIndex: index,
  });
  assert.equal(out.l0, 0);
  assert.equal(out.llmPairs.length, 1);
  const pair = out.llmPairs[0];
  assert.equal(pair.pairingBasis.method, 'dynamic-field-label');
  assert.equal(pair.pairingBasis.labelKey, 'dm|既往/伴随疾病史1');
  assert.equal(pair.pairingBasis.typeMatch, 'exact');
  assert.equal(pair.pairingBasis.fieldOid, null);
  assert.equal(out.pairing.dynamicLabelPairs, 1);
  assert.equal(out.pairing.dynamicFieldPairs, 0);
  assert.equal(out.pairing.noFieldMapping, 0);
  assert.equal(out.items.filter((i) => i.kind === 'baseline-only').length, 0);
  assert.equal(out.items.filter((i) => i.kind === 'generated-only').length, 0);
});

test('语义配对 Dynamic 中文标签：同表单同标签多条全部保留未配对（AMBIGUOUS）', () => {
  const index = dictIndexFixture([
    ['', 'DM', '人口学资料', 'MHX1V1', '既往/伴随疾病史1'],
    ['', 'DM', '人口学资料', 'MHX1V2', '既往/伴随疾病史1'],
  ]);
  const b = [
    { row: 2, id: 'B1', form: '人口学资料', target: '既往/伴随疾病史1', ruleType: 'Dynamic Field', visit: 'W4', logic: '既往史 = 是', key: 'lb2-b1', entityKey: 'lb2-be1' },
    { row: 3, id: 'B2', form: '人口学资料', target: '既往/伴随疾病史1', ruleType: 'Dynamic Field', visit: 'W8', logic: '既往史 = 否', key: 'lb2-b2', entityKey: 'lb2-be2' },
  ];
  const g = [
    { row: 2, id: 'G1', form: 'DM', target: '既往/伴随疾病史1', ruleType: 'Dynamic Field', visit: 'W4', logic: '既往史 = 是', key: 'lb2-g1', entityKey: 'lb2-ge1' },
  ];
  const bRules = b.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const gRules = g.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const out = extractPageCandidates({
    page: 'Dynamic', baselineRules: bRules, generatedRules: gRules,
    baselineGrid: [dynHeader, ...b.map(dynRow)], generatedGrid: [dynHeader, ...g.map(dynRow)], semanticIndex: index,
  });
  assert.equal(out.llmPairs.length, 0);
  assert.equal(out.pairing.ambiguousMultiplicity, 3);
  assert.equal(out.pairing.dynamicLabelPairs, 0);
  assert.equal(out.items.filter((i) => i.kind === 'baseline-only').length, 2);
  assert.equal(out.items.filter((i) => i.kind === 'generated-only').length, 1);
});

test('语义配对 Dynamic 页级类型：生成侧 Field Name 为 OID 的 Add Event 与基线同表单 N/A 行按表单+Type 配上', () => {
  const index = dictIndexFixture([
    ['', 'DM', '人口学资料', 'SEX', '性别'],
  ]);
  const b = [
    { row: 2, id: 'B1', form: '人口学资料', target: 'N/A', ruleType: 'Add Event', visit: '筛选期', logic: '', key: 'ft-b1', entityKey: 'ft-be1' },
  ];
  const g = [
    { row: 2, id: 'G1', form: 'DM', target: 'DM.RMYN', ruleType: 'Add Event', visit: '筛选期', logic: '', key: 'ft-g1', entityKey: 'ft-ge1' },
  ];
  const bRules = b.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const gRules = g.map((s) => ruleFor(s, { key: s.key, entityKey: s.entityKey, page: 'Dynamic', ruleType: s.ruleType }));
  const out = extractPageCandidates({
    page: 'Dynamic', baselineRules: bRules, generatedRules: gRules,
    baselineGrid: [dynHeader, ...b.map(dynRow)], generatedGrid: [dynHeader, ...g.map(dynRow)], semanticIndex: index,
  });
  assert.equal(out.l0, 0);
  assert.equal(out.llmPairs.length, 1);
  const pair = out.llmPairs[0];
  assert.equal(pair.pairingBasis.method, 'dynamic-form-type');
  assert.equal(pair.pairingBasis.formTypeKey, 'dm|dynamic-page|add-event');
  assert.equal(pair.pairingBasis.typeMatch, 'exact');
  assert.equal(pair.pairingBasis.fieldOid, null);
  assert.equal(pair.pairingBasis.generatedFieldOid, 'rmyn');
  assert.equal(out.pairing.dynamicFormTypePairs, 1);
  assert.equal(out.pairing.dynamicFieldPairs, 0);
  assert.equal(out.pairing.noFieldMapping, 0);
  assert.equal(out.items.filter((i) => i.kind === 'baseline-only').length, 0);
  assert.equal(out.items.filter((i) => i.kind === 'generated-only').length, 0);
});
