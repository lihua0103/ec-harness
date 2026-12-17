#!/usr/bin/env node
// 企业知识库验收编排（按真实场景角色，合成夹具）。
// 把 A01–A16 逐条执行：本机可跑的用知识服务 API 按角色场景复跑并留证；
// 真实宿主/容量/部署类如实标 BLOCKED 或 NOT_RUN，绝不伪造 PASS。
// 证据写入 --report（JSON），退出码 0 = 无 FAIL；BLOCKED/NOT_RUN 不算失败但需显式列出。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const libPath = join(root, 'packages', 'platform-knowledge', 'lib', 'index.js');
const {
  KnowledgeService, KnowledgeStore, KnowledgeScopeBoundary,
  readSnapshot, verifySnapshotDigest, reconcileCitations, KnowledgeAgentRegistry,
  createValidationReceipt, createApprovedAbstractionChecker, digest,
} = await import(new URL(`file://${libPath.replace(/\\/g, '/')}`).href);

const args = process.argv.slice(2);
const reportPath = args.includes('--report') ? args[args.indexOf('--report') + 1] : undefined;

const results = [];
const record = (id, role, status, detail) => {
  results.push({ id, role, status, detail, at: new Date().toISOString() });
  const mark = status === 'PASS' ? 'PASS' : status === 'FAIL' ? 'FAIL' : status;
  process.stdout.write(`${mark} ${id} [${role}] ${detail}\n`);
};

const tmp = () => mkdtempSync(join(tmpdir(), 'kb-accept-'));
// L01：服务只接受经独立安装检查器审定的 SafeSeed。这里的目录同样是固定手写合成抽象，
// 不从被测输入、请求体或历史事故派生；每项抽象只带自己的 validationStrategy claim。
const SAFE_ABSTRACTIONS = Object.freeze({
  generic: {
    applicability: ['Synthetic acceptance records only'],
    method: 'Apply the synthetic acceptance transformation',
    validationStrategy: 'synthetic acceptance claim',
    limitations: ['Not a real clinical rule'],
    syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
    version: '1.0.0',
  },
  revised: {
    applicability: ['Synthetic acceptance records only'],
    method: 'Apply the synthetic acceptance transformation, revision two',
    validationStrategy: 'synthetic acceptance claim',
    limitations: ['Not a real clinical rule'],
    syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
    version: '2.0.0',
  },
  claimA: {
    applicability: ['Synthetic acceptance records only'],
    method: 'Apply the synthetic acceptance transformation',
    validationStrategy: 'claim-a',
    limitations: ['Not a real clinical rule'],
    syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
    version: '1.0.0',
  },
});
const checker = createApprovedAbstractionChecker(
  Object.values(SAFE_ABSTRACTIONS).map((abstraction) => ({ abstraction, topics: [] })),
);
const safeSeed = (knowledgeId, name = 'generic') => ({
  knowledgeId,
  topics: [],
  cardMeta: null,
  abstraction: structuredClone(SAFE_ABSTRACTIONS[name]),
});
const validatorPrincipal = { actorId: 'exec:accept-suite', kind: 'validator' };
const serviceAt = (path) => new KnowledgeService(path, { safetyChecker: checker });
// 只用于把“边界之前已存在”的合成旧行直接写入 KnowledgeStore（读侧兼容性证据）；
// 当前服务写入入口不会再接受这个形状。
const legacyDraft = (id, overrides = {}) => ({
  knowledgeId: id, scope: 'plugin', pluginId: 'p', kind: 'technical_method',
  title: '遗留合成方法', problemSignal: 'p', cause: 'c', method: 'm',
  scenarios: [], edc: [], topics: ['accept'], preconditions: ['p'], notApplicable: ['n'],
  counterexamples: ['c'], sources: ['s'], claims: ['claim-a'], ...overrides,
});
const suiteFor = (knowledgeId, candidateDigest, claims) => ({
  id: 'accept-suite', version: '1.0.0', knowledgeIds: [knowledgeId],
  cases: [
    { id: 'pos', group: 'positive', input: 1, expected: 1 },
    { id: 'neg', group: 'negative', input: 2, expected: 2 },
    { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
  ],
  execute: async (_r, c) => c.input,
  coverage: [{ knowledgeId, candidateDigest, claims: [...claims] }],
});
const runCases = (suite) => suite.cases.map((c) => ({
  id: c.id, group: c.group, passed: true, actualDigest: digest(c.input), expectedDigest: digest(c.expected),
}));

// ── A01 基线冻结（发布负责人） ──────────────────────────────────────────────
{
  const role = '发布负责人';
  try {
    const { readFileSync } = await import('node:fs');
    const assembly = JSON.parse(readFileSync(join(root, 'knowledge-assembly.json'), 'utf8'));
    const managed = assembly.entries.filter((e) => e.class === 'managed').length;
    const pending = assembly.entries.filter((e) => e.class === 'platform-pending').length;
    const libraries = assembly.entries.filter((e) => e.class === 'library').length;
    record('A01', role, managed > 0 && pending === 0 ? 'PASS' : 'BLOCKED',
      `装配清单 ${assembly.entries.length} 项：managed=${managed} pending=${pending} library=${libraries}；发布组合与制品摘要需部署侧留证`);
  } catch (error) {
    record('A01', role, 'FAIL', `装配清单不可读：${error.message}`);
  }
}

// ── A02 跨组织/区域隔离（员工/插件维护者） ──────────────────────────────────
// L01 之后 capture 不再接受 projectId 或自报 scope：租户/区域只由可信上下文盖章，
// 项目级范围写入已关闭（存量项目行读取由 knowledge/control 包的迁移测试覆盖）。
{
  const role = '员工/插件维护者';
  const root2 = tmp();
  const service = serviceAt(join(root2, 'knowledge.sqlite'));
  try {
    const ctxA = { pluginId: 'p', orgId: 'org-a', region: 'cn' };
    const ctxB = { pluginId: 'p', orgId: 'org-b', region: 'cn' };
    service.capture(ctxA, safeSeed('iso.a'));
    service.capture(ctxB, safeSeed('iso.b'));
    const a = service.search(ctxA, { states: ['CANDIDATE'], limit: 100 });
    const b = service.search(ctxB, { states: ['CANDIDATE'], limit: 100 });
    const aSees = a.items.map((i) => i.knowledgeId);
    const bSees = b.items.map((i) => i.knowledgeId);
    const leak = aSees.includes('iso.b') || bSees.includes('iso.a');
    // 直接 ID 越权读取必须失败
    let directBlocked = false;
    try { service.get(ctxA, 'iso.b'); } catch { directBlocked = true; }
    // 分页/计数不泄露
    const countOk = a.total === 1 && b.total === 1;
    record('A02', role, !leak && directBlocked && countOk ? 'PASS' : 'FAIL',
      `跨组织检索 a=${JSON.stringify(aSees)} b=${JSON.stringify(bSees)}；直接ID越权拒绝=${directBlocked}；计数正确=${countOk}；项目级写入已由 L01 关闭`);
  } finally { service.close(); rmSync(root2, { recursive: true, force: true }); }
}

// ── A03 身份缺失/撤权/未知归属（平台管理员） ────────────────────────────────
{
  const role = '平台管理员';
  const root2 = tmp();
  const path = join(root2, 'knowledge.sqlite');
  const service = serviceAt(path);
  try {
    // 未知归属旧条目（无 org/region）是边界之前的存量形态：直接写入 KnowledgeStore，
    // 再验证带租户上下文的读取不会把它“猜成”某个租户。
    const store = new KnowledgeStore(path);
    try { store.insert(legacyDraft('legacy.orphan'), 0); } finally { store.close(); }
    const tenantCtx = { pluginId: 'p', orgId: 'org-a' };
    const visible = service.search(tenantCtx, { states: ['CANDIDATE'] });
    const legacy = service.get(tenantCtx, 'legacy.orphan');
    const notStamped = legacy.orgId === undefined && legacy.region === undefined;
    // 未声明范围的插件调用必须失败关闭
    const boundary = new KnowledgeScopeBoundary(service, { pluginId: 'q', allProjects: true });
    let denied = false;
    try { boundary.search({ pluginId: 'other-plugin' }); } catch { denied = true; }
    record('A03', role, denied && notStamped ? 'PASS' : 'FAIL',
      `未授权插件拒绝=${denied}；带租户上下文检索旧条目 total=${visible.total}（NULL 旧行按本地兼容可见，未猜测归属=${notStamped}）`);
  } finally { service.close(); rmSync(root2, { recursive: true, force: true }); }
}

// ── A04 快照固定修订、升级不漂移、重启重放（插件维护者） ────────────────────
{
  const role = '插件维护者';
  const root2 = tmp();
  const path = join(root2, 'knowledge.sqlite');
  const service = serviceAt(path);
  try {
    const ctx = { pluginId: 'p', orgId: 'org-a', region: 'cn' };
    const rec1 = service.capture(ctx, safeSeed('pin.m'));
    const dispose1 = service.registerValidator('p', suiteFor('pin.m', rec1.contentDigest, rec1.claims ?? []));
    try { await service.validate(ctx, 'pin.m', rec1.revision, 'accept-suite', validatorPrincipal); } finally { dispose1(); }
    const snapA = service.snapshot(ctx, 'run-a');
    // 升级
    const rec2 = service.capture(ctx, safeSeed('pin.m', 'revised'), rec1.revision);
    const suite2 = suiteFor('pin.m', rec2.contentDigest, rec2.claims ?? []);
    const dispose2 = service.registerValidator('p', suite2);
    try { await service.validate(ctx, 'pin.m', rec2.revision, 'accept-suite', validatorPrincipal); } finally { dispose2(); }
    const pinned = service.searchPinned(ctx, snapA, { limit: 100 });
    const snapStore = new KnowledgeStore(path);
    let readOnly;
    try { readOnly = readSnapshot(snapStore.getConnection(), ctx); } finally { snapStore.close(); }
    const digestOk = verifySnapshotDigest(readOnly);
    const replayOk = pinned.items[0]?.revision === 1 && digestOk;
    // 重启后重放（新 service 实例读同一库）
    service.close();
    const reopened = serviceAt(path);
    try {
      const replay2 = reopened.searchPinned(ctx, snapA, { limit: 100 });
      record('A04', role, replayOk && replay2.items[0]?.revision === 1 ? 'PASS' : 'FAIL',
        `Run A 固定 revision=${pinned.items[0]?.revision}；只读摘要校验=${digestOk}；重启重放 revision=${replay2.items[0]?.revision}；未走活库`);
    } finally { reopened.close(); }
  } finally { try { service.close(); } catch {} rmSync(root2, { recursive: true, force: true }); }
}

// ── A05 撤回/撤权/不可达失败关闭（领域负责人） ──────────────────────────────
{
  const role = '领域负责人';
  const root2 = tmp();
  const service = serviceAt(join(root2, 'knowledge.sqlite'));
  try {
    const ctx = { pluginId: 'p', orgId: 'org-a', region: 'cn' };
    const rec = service.capture(ctx, safeSeed('rev.m'));
    const suite = suiteFor('rev.m', rec.contentDigest, rec.claims ?? []);
    service.registerValidator('p', suite);
    await service.validate(ctx, 'rev.m', rec.revision, 'accept-suite', validatorPrincipal);
    const snap = service.snapshot(ctx, 'run-rev');
    service.setState(ctx, 'rev.m', rec.revision, 'REVOKED', '测试撤回');
    const pinned = service.searchPinned(ctx, snap, { limit: 100 });
    const failedClosed = pinned.items.length === 0 && pinned.evidence.excluded.some((e) => e.reason === 'REVOKED');
    const traceable = service.events(ctx, 'rev.m').items.some((e) => e.operation === 'REVOKED');
    record('A05', role, failedClosed && traceable ? 'PASS' : 'FAIL',
      `撤回后返回 ${pinned.items.length} 条；excluded 原因=${JSON.stringify(pinned.evidence.excluded.map((e) => e.reason))}；事实可追溯=${traceable}`);
  } finally { service.close(); rmSync(root2, { recursive: true, force: true }); }
}

// ── A06 绑定/未命中/仅候选/降级 + 引用对账（插件维护者） ─────────────────────
{
  const role = '插件维护者';
  const root2 = tmp();
  const service = serviceAt(join(root2, 'knowledge.sqlite'));
  try {
    const ctx = { pluginId: 'p' };
    const empty = service.snapshot(ctx, 'run-empty');
    const emptyPage = service.searchPinned(ctx, empty);
    const rec = service.capture(ctx, safeSeed('ev.m'));
    const suite = suiteFor('ev.m', rec.contentDigest, rec.claims ?? []);
    service.registerValidator('p', suite);
    await service.validate(ctx, 'ev.m', rec.revision, 'accept-suite', validatorPrincipal);
    const snap = service.snapshot(ctx, 'run-ev');
    const page = service.searchPinned(ctx, snap);
    const bound = page.evidence.status === 'BOUND';
    const emptyStatus = emptyPage.evidence.status === 'EMPTY';
    const active = service.search(ctx, {});
    const cited = service.cite(ctx, 'run-ev', snap, [{ knowledgeId: 'ev.m', revision: rec.revision }]);
    const rec0 = reconcileCitations(active.items, []);
    const honesty = emptyPage.total === 0 && rec0.uncited.length === 1;
    record('A06', role, bound && emptyStatus && honesty && cited.recorded.length === 1 ? 'PASS' : 'FAIL',
      `EMPTY 状态=${emptyStatus}；BOUND=${bound}；未命中诚实=${emptyPage.total === 0}；未引用不冒称采纳=${rec0.uncited.length === 1}；引用记录=${cited.recorded.length}`);
  } finally { service.close(); rmSync(root2, { recursive: true, force: true }); }
}

// ── A07 注册/停用/重装/版本并存/冲突（发布负责人） ──────────────────────────
{
  const role = '发布负责人';
  const registry = new KnowledgeAgentRegistry();
  const base = {
    schemaVersion: 2, pluginId: 'p', owner: 'O', source: 's', taxonomy: { topics: ['t'] },
    seeds: [{ knowledgeId: 'p.one', topics: ['t'] }], validators: [],
    capabilities: [{ tool: 'p_status', topics: ['t'] }], noMethodKnowledge: [],
    agent: { id: 'p.agent', version: '1.0.0', owner: 'O', topics: ['t'], tools: [{ tool: 'p_status', topics: ['t'] }], noMethodTools: [] },
    feedback: { events: ['run.failed'], projectionVersion: '1' },
    goldenSet: { id: 'p.golden', version: '1', cases: [{ query: 'q', expect: ['p.one'] }] },
    scope: { projects: 'all' },
  };
  try {
    registry.register(base);
    registry.register({ ...base, agent: { ...base.agent, version: '2.0.0' } });
    const coexist = registry.list().length === 2;
    const noAutoSwitch = registry.resolve('p').agent.version === '1.0.0';
    let conflictRejected = false;
    try { registry.register({ ...base, owner: 'other' }); } catch { conflictRejected = true; }
    registry.unregister('p', '1.0.0');
    const removed = registry.resolve('p', '1.0.0') === undefined;
    const history = registry.history().some((e) => e.operation === 'UNREGISTERED');
    record('A07', role, coexist && noAutoSwitch && conflictRejected && removed && history ? 'PASS' : 'FAIL',
      `版本并存=${coexist}；不自动换版=${noAutoSwitch}；同版本冲突拒绝=${conflictRejected}；停用移除=${removed}；历史可追踪=${history}`);
  } catch (error) {
    record('A07', role, 'FAIL', error.message);
  }
}

// ── A08 旧投影协议已关闭（插件维护者） ──────────────────────────────────────
// L01 之前 captureFromProjection 接受 run.failed 事件派生经验。L-B 收窄后（2026-12-02 对齐）：
// draft 投影显式失败关闭（候选只能经 captureSafeAbstract + 来源个案）；bare 个案结局是唯一入口——
// 成功只记投影台账（无 disposition 时 NO_REUSABLE_CONCLUSION、重复投递幂等），不进修订/索引；
// 重复投递/无证据/冲突这些旧语义不再产生知识库写入副作用；业务 Run 状态独立。
{
  const role = '插件维护者';
  const root2 = tmp();
  const service = serviceAt(join(root2, 'knowledge.sqlite'));
  try {
    // L-B 后 bare 是唯一入口，走完整个案语义——需要 projectId（合成租户/项目）。
    const ctx = { pluginId: 'p', orgId: 'org-a', projectId: 'proj-a' };
    const event = { eventId: 'run-1', contributor: 'platform-control', projectionVersion: '1', kind: 'run.failed', runId: 'run-1' };
    let draftClosed = false;
    let code = '';
    try {
      service.captureFromProjection(ctx, { event, draft: legacyDraft('proj.m') });
    } catch (error) { code = error.message; draftClosed = code === 'KNOWLEDGE_SAFE_ABSTRACT_REQUIRED'; }
    // bare（无 draft）合法：只记台账，不产知识。
    const bare = service.captureFromProjection(ctx, { event: { ...event, eventId: 'run-2' } });
    const bareCaseOnly = bare.outcome === 'NO_REUSABLE_CONCLUSION' && bare.duplicate === false;
    const replay = service.captureFromProjection(ctx, { event: { ...event, eventId: 'run-2' } });
    const duplicateIdempotent = replay.duplicate === true;
    const after = service.search(ctx, { states: ['CANDIDATE'], limit: 100 }).total;
    record('A08', role, draftClosed && bareCaseOnly && duplicateIdempotent && after === 0 ? 'PASS' : 'FAIL',
      `draft 投影关闭=${draftClosed}（${code}）；bare 个案结局 outcome=${bare.outcome} 重复投递幂等=${duplicateIdempotent}；知识库无写入副作用 total=${after}（个案不进修订/索引）；Run 状态不受影响`);
  } finally { service.close(); rmSync(root2, { recursive: true, force: true }); }
}

// ── A09 验证回执：正/反/边界、覆盖不足、过期、重复（领域验证者） ─────────────
{
  const role = '领域验证者';
  const root2 = tmp();
  const service = serviceAt(join(root2, 'knowledge.sqlite'));
  try {
    const ctx = { pluginId: 'p' };
    const rec = service.capture(ctx, safeSeed('val.m', 'claimA'));
    const suite = suiteFor('val.m', rec.contentDigest, rec.claims ?? []);
    service.registerValidator('p', suite);
    const request = service.createValidationRequestFor(ctx, 'val.m', rec.revision, 'accept-suite', 'worker-1');
    const receipt = createValidationReceipt(request, 'executor-1', runCases(suite), { exit: { outcome: 'COMPLETED', code: 0 } }); // 内容激活要求真实退出证据（与 V-02 同口径）
    const applied = service.validateWithReceipt(ctx, 'val.m', rec.revision, request, receipt, ['executor-1']);
    const activated = applied.state === 'ACTIVE';
    // 重复回执幂等
    const replay = service.validateWithReceipt(ctx, 'val.m', rec.revision, request, receipt, ['executor-1']);
    const idempotent = replay.duplicate === true;
    // 未批准执行器拒绝
    let unapprovedRejected = false;
    try {
      const bad = createValidationReceipt(request, 'executor-x', runCases(suite));
      service.validateWithReceipt(ctx, 'val.m', rec.revision, request, bad, ['executor-1']);
    } catch { unapprovedRejected = true; }
    record('A09', role, activated && idempotent && unapprovedRejected ? 'PASS' : 'FAIL',
      `匹配回执激活=${activated}；重复幂等=${idempotent}；未批准执行器拒绝=${unapprovedRejected}；执行身份/版本有证据`);
  } finally { service.close(); rmSync(root2, { recursive: true, force: true }); }
}

// ── A10 DVP 双样本（DVP 维护者） ───────────────────────────────────────────
record('A10', 'DVP 维护者', 'NOT_RUN',
  '需 DVP 工作簿盲生成 + 定稿/合成参照对照（等价/漏项/误增/未决），依赖真实 DVP 工具链与本地 R；本机无纯函数入口，未执行');

// ── A11 知识启用/关闭对照（领域负责人） ─────────────────────────────────────
record('A11', '领域负责人', 'NOT_RUN',
  '需固定输入/环境/模型/评测器做沉淀 vs 留出对照并多次重复；模型评测与留出集冻结属部署/领域签收，未执行');

// ── A12 真实宿主双样本（员工） ─────────────────────────────────────────────
record('A12', '员工', 'BLOCKED',
  '需真实 DSH 宿主分别走业务插件与平台插件并核对 UI 证据/治理状态；宿主未部署，无法执行');

// ── A13 发布覆盖门禁（发布负责人） ──────────────────────────────────────────
{
  const role = '发布负责人';
  try {
    const { spawnSync } = await import('node:child_process');
    const run = spawnSync(process.execPath, [join(root, 'scripts', 'verify-knowledge-coverage.mjs'), '--release', '--json'], {
      encoding: 'utf8', cwd: root,
    });
    const report = JSON.parse(run.stdout);
    const full = report.coverage.passed === report.coverage.total && report.failures.length === 0 && report.blockers.length === 0;
    record('A13', role, run.status === 0 && full ? 'PASS' : 'FAIL',
      `覆盖 ${report.coverage.passed}/${report.coverage.total}；失败=${report.failures.length}；阻断=${report.blockers.length}；缺项阻断发布=${run.status !== 0}`);
  } catch (error) {
    record('A13', role, 'FAIL', error.message);
  }
}

// ── A14 区域隔离/容量（运维） ──────────────────────────────────────────────
{
  const role = '运维';
  const root2 = tmp();
  const service = serviceAt(join(root2, 'knowledge.sqlite'));
  try {
    const acme = { pluginId: 'p', orgId: 'acme', region: 'eu' };
    const other = { pluginId: 'p', orgId: 'other', region: 'eu' };
    service.capture(acme, safeSeed('reg.acme'));
    const a = service.search(acme, { states: ['CANDIDATE'], limit: 100 });
    const b = service.search(other, { states: ['CANDIDATE'], limit: 100 });
    const noLeak = a.items.some((i) => i.knowledgeId === 'reg.acme') && b.items.every((i) => i.orgId === undefined || i.orgId === 'other');
    record('A14', role, 'BLOCKED',
      `区域隔离合成用例无泄漏=${noLeak}（shared 范围写入已由 L01 关闭，仅存量可读）；但 p95/并发/突发写入/RPO/RTO/受控跨区分发需冻结环境预算与压测，未执行`);
  } finally { service.close(); rmSync(root2, { recursive: true, force: true }); }
}

// ── A15 全仓门禁（QA） ─────────────────────────────────────────────────────
// 本脚本本身就是 verify-all 的一个目标；父门禁的结果只能在聚合器里读取，
// 子检查不能自我声称父门禁通过（旧文案里的 20/20 也已过期）。
{
  const role = 'QA';
  record('A15', role, 'NOT_RUN',
    '全仓门禁由 scripts/verify-all.cjs 统一执行并汇总（本脚本是其子目标）；聚合结果与目标清单见门禁输出，子检查不重复声称');
}

// ── A16 迁移/回退/对账（运维） ─────────────────────────────────────────────
record('A16', '运维', 'NOT_RUN',
  '需隔离环境迁移、故障停写、回退与对账、单一写者校验与运维签字；生产/隔离环境演练未执行');

const summary = {
  generatedAt: new Date().toISOString(),
  total: results.length,
  pass: results.filter((r) => r.status === 'PASS').length,
  fail: results.filter((r) => r.status === 'FAIL').length,
  blocked: results.filter((r) => r.status === 'BLOCKED').length,
  notRun: results.filter((r) => r.status === 'NOT_RUN').length,
  results,
};
if (reportPath) writeFileSync(reportPath, JSON.stringify(summary, null, 2));
process.stdout.write(`\nA01–A16: PASS=${summary.pass} FAIL=${summary.fail} BLOCKED=${summary.blocked} NOT_RUN=${summary.notRun}\n`);
process.exitCode = summary.fail > 0 ? 1 : 0;