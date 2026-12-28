// EL-09/EL-10 真实 PG 用例（REV-DSH r2-H 交付；r3-H 补 CR01-03 反例；r4-H 修 CR01-03 区域/组织隔离与旧版核验；
// 真实 PG 只在自建隔离实例运行，本轮只写例不执行）。
// 覆盖：幂等键同内容返回原编号/异内容拒、重排键重放命中原行、回执幂等、撤回追加与效果重算、
// 重复撤回幂等/异内容拒、错误知识引用拒且不留行（失败回滚）、收件箱重投只应用一次、同键异载荷拒、
// 收件箱应用失败回滚记 REJECTED、经验模式幂等（jsonb 键序规范化）与冲突检查、开关默认关；
// CR01-03：同 org 多 region 同版本异 digest/更高版本独立、org-other 异内容不干扰本组织、
// 缺档/错域/歧义拒、老记录唯一可证明兼容、旧版重放、禁止客户端自授 region。
// 运行（仓库根）：
// node scripts/lib/isolated-pg.cjs node packages/platform-knowledge/scripts/run-tests.mjs tests/decision-evidence-pg.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolatedPgTarget, testPgUrl } from './deferred-drop.mjs';
import { createFixtureDatabase } from '../../platform-control/tests/pg-fixture.ts';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_URL = pathToFileURL(PACKAGE_ROOT).href;
const TSX_LOADER = createRequire(join(PACKAGE_ROOT, 'scripts', 'run-tests.mjs')).resolve('tsx');
const PG = isolatedPgTarget();
const PG_READY = PG !== null;
const env = { ...process.env };

function psqlFile(database, file) {
  const result = spawnSync(PG.psqlBin, ['-X', '-v', 'ON_ERROR_STOP=1', '-d', testPgUrl(database), '-qf', file], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `psql -f ${file} 失败：${result.stderr}`);
}

function ensureLadderDatabase(name) {
  createFixtureDatabase({ prefix: 'ecpknw_', name });
  psqlFile(name, join(PACKAGE_ROOT, 'pg', 'identity.sql'));
  psqlFile(name, join(PACKAGE_ROOT, 'pg', 'schema-ladder.sql'));
}

let childDir;
function runScenario(name, database, gates, scriptBody) {
  const file = join(childDir, `${name}.mjs`);
  writeFileSync(file, `
import { PgKnowledgeStore } from '${PKG_URL}/src/pg/pg-knowledge-store.ts';
try {
  ${scriptBody}
  console.log('RESULT:' + JSON.stringify(out));
} catch (error) {
  console.log('ERROR:' + (error && error.message ? error.message : String(error)));
  process.exit(0);
}
`, 'utf8');
  const childEnv = { ...env, KNOWLEDGE_PG_URL: testPgUrl(database) };
  if (gates) { childEnv.DECISION_EVIDENCE_V1 = '1'; childEnv.EXPERIENCE_PATTERN_V1 = '1'; }
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(TSX_LOADER).href, file], { env: childEnv, encoding: 'utf8' });
  assert.equal(result.status, 0, `子进程失败：${result.stderr}`);
  const line = (result.stdout + result.stderr).split('\n').find((text) => text.startsWith('RESULT:') || text.startsWith('ERROR:'));
  assert.ok(line, `子进程无结果输出：${result.stderr}`);
  return line.startsWith('ERROR:') ? { error: line.slice(6) } : JSON.parse(line.slice(7));
}

const SHA = 'a'.repeat(64);
const DIGEST = 'b'.repeat(64);

const evidenceScenario = `
  // DE-02：独立服务端只读查证端口（可信装配注入），只按 receiptId 反查；请求事实不回显。
  const authorityRecords = new Map();
  const authority = { lookupReceipt: (receiptId) => authorityRecords.get(receiptId) };
  const authOf = (record, receipt, patch = {}) => ({
    receiptId: receipt.receiptId, evidenceId: record.evidenceId, projectId: record.projectId,
    orgId: '', regionId: '', target: record.target, knowledgeRef: record.knowledgeRef,
    runId: 'run-next-' + record.evidenceId, plannedRoundId: receipt.plannedRoundId,
    criterionId: receipt.criterionId, outcome: receipt.outcome, observedAt: receipt.observedAt,
    source: 'next-round-suite', status: 'VALID', ...patch,
  });
  const store = new PgKnowledgeStore({ connectionString: process.env.KNOWLEDGE_PG_URL, nextRoundAuthority: authority });
  const t0 = new Date().toISOString();
  const out = {};
  // 服务端受信入参（roleId 只取此处，不收调用方自报）：CR05 后撤回/重放的 namespace 只由连接侧实例组织决定。
  const submitOptions = { trustedRole: 'dm', trustedProjectId: 'proj-1' };
  const submitEv = (input) => store['decisionEvidenceSubmit'](input, submitOptions);
  const retractEv = (id, input) => store['decisionEvidenceRetract'](id, input, submitOptions);
  // 先落一条真实知识修订：CR02 权威核验引用本库受信版本，不默认通过。
  const draft = {
    knowledgeId: 'kn-1', scope: 'project', kind: 'project_decision', pluginId: 'dm-dvp', projectId: 'proj-1',
    title: 'field mapping decision', problemSignal: 'wrong mapping', cause: 'version drift', method: 'remap fields',
    scenarios: ['sc-1'], edc: ['rave'], topics: ['mapping'], preconditions: [], notApplicable: [],
    counterexamples: [], sources: [],
  };
  const kn = store.insert(draft, 0);
  const base = {
    schemaVersion: 'decision-evidence/v1', idempotencyKey: 'evid-key-1',
    runId: 'run-1', projectId: 'proj-1', scenarioId: 'sc-1',
    target: { objectType: 'rule', businessObjectId: 'rule-1', version: 'v1', revision: 3, sha256: '${SHA}' },
    knowledgeRef: { entryId: 'kn-1', revision: kn.revision, contentDigest: kn.contentDigest, scope: 'project' },
    decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: 'adopt for this exact revision',
    nextRoundCheck: { plannedRoundId: 'round-9', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [{ kind: 'RETRIEVED', eventId: 'evt-1', runId: 'run-1' }, { kind: 'USED', eventId: 'evt-2', runId: 'run-1' }],
    observedAt: t0, sourceEventId: 'src-1', state: 'ACTIVE',
  };
  const first = submitEv({ ...base });
  const second = submitEv({ ...base });
  out.sameIdempotent = first.record.evidenceId === second.record.evidenceId && second.duplicate === true;
  out.oneRow = store.decisionEvidenceQuery({ projectId: 'proj-1' }).length === 1;
  // CR01 同族：重排键重放（对象键序不同、内容相同）必须命中原行原编号。
  const reordered = {
    state: 'ACTIVE', sourceEventId: 'src-1', observedAt: t0,
    usageEvents: [{ runId: 'run-1', eventId: 'evt-1', kind: 'RETRIEVED' }, { runId: 'run-1', eventId: 'evt-2', kind: 'USED' }],
    nextRoundCheck: { status: 'PENDING', criterionId: 'crit-1', plannedRoundId: 'round-9' },
    rationale: base.rationale, reasonCode: 'APPLICABLE', decision: 'ADOPTED',
    knowledgeRef: { scope: 'project', contentDigest: kn.contentDigest, revision: kn.revision, entryId: 'kn-1' },
    target: { sha256: '${SHA}', revision: 3, version: 'v1', businessObjectId: 'rule-1', objectType: 'rule' },
    scenarioId: 'sc-1', projectId: 'proj-1', runId: 'run-1', idempotencyKey: 'evid-key-1',
    schemaVersion: 'decision-evidence/v1',
  };
  const replay = submitEv(reordered);
  out.reorderedKeyReplay = replay.duplicate === true && replay.record.evidenceId === first.record.evidenceId;
  // 同幂等键异内容（同修订不同决策值）拒绝。
  let reused = false;
  try { submitEv({ ...base, decision: 'REJECTED' }); } catch (error) { reused = error.message === 'IDEMPOTENCY_KEY_REUSED'; }
  out.reuseRejected = reused;
  // DE-01 新提交只允许未验证初态 PENDING：自报 PASSED/FAILED/NOT_RUN 拒绝且不留行。
  const rowsBeforeStatus = store.decisionEvidenceQuery({ projectId: 'proj-1' }).length;
  let badStatusRejected = true;
  for (const st of ['PASSED', 'FAILED', 'NOT_RUN']) {
    try {
      submitEv({ ...base, idempotencyKey: 'evid-self-' + st,
        nextRoundCheck: { plannedRoundId: 'round-9', criterionId: 'crit-1', status: st } });
      badStatusRejected = false;
    } catch (error) { if (error.message !== 'DECISION_EVIDENCE_INVALID') badStatusRejected = false; }
  }
  out.selfReportedStatusRejected = badStatusRejected
    && store.decisionEvidenceQuery({ projectId: 'proj-1' }).length === rowsBeforeStatus;
  // DE-01 新提交缺权威知识解析器（直接走存储函数、不注入 resolver）拒绝且不留行。
  const deStore = await import('${PKG_URL}/src/pg/store/decision-evidence.ts');
  let noResolverRejected = false;
  try { deStore.submitEvidence(store.getConnection(), { ...base, idempotencyKey: 'evid-no-resolver' }, submitOptions); }
  catch (error) { noResolverRejected = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.noResolverSubmitRejected = noResolverRejected
    && store.decisionEvidenceQuery({ projectId: 'proj-1' }).length === rowsBeforeStatus;
  // DE-01 历史记录不误伤：直接落旧版 PASSED 行，重放与撤回仍按原存档核验通过。
  const legacyPassed = submitEv({ ...base, idempotencyKey: 'evid-legacy-passed',
    nextRoundCheck: { plannedRoundId: 'round-legacy', criterionId: 'crit-legacy', status: 'PENDING' },
    sourceEventId: 'src-legacy-p' });
  store.getConnection().execute("UPDATE knowledge_decision_evidence SET next_round_status='PASSED' WHERE evidence_id = ?",
    [legacyPassed.record.evidenceId]);
  const legacyPassedReplay = submitEv({ ...base, idempotencyKey: 'evid-legacy-passed',
    nextRoundCheck: { plannedRoundId: 'round-legacy', criterionId: 'crit-legacy', status: 'PASSED' },
    sourceEventId: 'src-legacy-p' });
  out.legacyPassedReplay = legacyPassedReplay.duplicate === true
    && legacyPassedReplay.record.evidenceId === legacyPassed.record.evidenceId
    && legacyPassedReplay.record.nextRoundCheck.status === 'PASSED';
  const legacyPassedRetract = retractEv(legacyPassed.record.evidenceId,
    { idempotencyKey: 'retract-legacy-passed', sourceEventId: 'src-legacy-r', observedAt: new Date().toISOString() });
  out.legacyPassedRetract = legacyPassedRetract.record.state === 'RETRACTED'
    && legacyPassedRetract.record.nextRoundCheck.status === 'PASSED';
  // 错误引用（摘要不符）拒绝且不留行：失败不可虚报成功。
  const beforeRows = store.decisionEvidenceQuery({ projectId: 'proj-1' }).length;
  let badRef = false;
  try {
    submitEv({ ...base, idempotencyKey: 'bad-ref-key',
      knowledgeRef: { entryId: 'kn-1', revision: kn.revision, contentDigest: '${'c'.repeat(64)}', scope: 'project' } });
  } catch (error) { badRef = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.wrongRefRejectedNoRow = badRef && store.decisionEvidenceQuery({ projectId: 'proj-1' }).length === beforeRows;
  // 回执幂等：同内容幂等返回，异内容 IDEMPOTENCY_KEY_REUSED。
  const receipt = { evidenceId: first.record.evidenceId, plannedRoundId: 'round-9', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-1', observedAt: new Date().toISOString() };
  authorityRecords.set('rc-1', authOf(first.record, receipt));
  store.decisionEvidenceReceipt(receipt);
  let receiptReused = false;
  try { store.decisionEvidenceReceipt({ ...receipt, outcome: 'NOT_IMPROVED' }); } catch (error) { receiptReused = error.message === 'IDEMPOTENCY_KEY_REUSED'; }
  out.receiptReuseRejected = receiptReused;
  out.effectImproved = store.decisionEvidenceEffectView({ projectId: 'proj-1' })[0].effect === 'IMPROVED';
  // DE-02：权威来源事后撤回 → 效果读取回退 NOT_PROVEN，重复重放拒写；恢复 VALID 保留既有规则。
  authorityRecords.get('rc-1').status = 'REVOKED';
  out.revokedAuthorityNotProven = store.decisionEvidenceEffectView({ projectId: 'proj-1' })
    .find((item) => item.evidenceId === first.record.evidenceId).effect === 'NOT_PROVEN';
  let revokedReplayRejected = false;
  try { store.decisionEvidenceReceipt(receipt); } catch (error) { revokedReplayRejected = error.message === 'NEXT_ROUND_AUTHORITY_INVALID'; }
  out.revokedAuthorityReplayRejected = revokedReplayRejected;
  authorityRecords.get('rc-1').status = 'VALID';
  // NOT_IMPROVED 反例：ADOPTED + NOT_IMPROVED 回执 → 效果 NOT_IMPROVED，不得虚报 IMPROVED。
  const neg = submitEv({ ...base, idempotencyKey: 'evid-key-2', runId: 'run-2',
    nextRoundCheck: { plannedRoundId: 'round-10', criterionId: 'crit-1', status: 'PENDING' },
    target: { ...base.target, businessObjectId: 'rule-2' }, sourceEventId: 'src-3' });
  const negReceipt = { evidenceId: neg.record.evidenceId, plannedRoundId: 'round-10', criterionId: 'crit-1',
    outcome: 'NOT_IMPROVED', receiptId: 'rc-2', observedAt: new Date().toISOString() };
  authorityRecords.set('rc-2', authOf(neg.record, negReceipt));
  store.decisionEvidenceReceipt(negReceipt);
  const negRow = store.decisionEvidenceEffectView({ projectId: 'proj-1' }).find((item) => item.evidenceId === neg.record.evidenceId);
  out.notImprovedEffect = negRow.effect === 'NOT_IMPROVED' && negRow.effectNotProven === false;
  // CR04：升级知识到 rev2（当前有效修订变更）后分流验证。
  const knUpgraded = store.insert({ ...draft, title: 'field mapping decision v2', method: 'remap fields v2' }, 1);
  const latest = store.get('kn-1');
  out.upgraded = knUpgraded.revision === 2 && latest.revision === 2 && latest.contentDigest !== kn.contentDigest;
  // 新提交不得凭旧修订冒充当前有效：引用 rev1 的新请求拒绝且不留行。
  const beforeStale = store.decisionEvidenceQuery({ projectId: 'proj-1' }).length;
  let stale = false;
  try {
    submitEv({ ...base, idempotencyKey: 'stale-key', rationale: 'cites archived revision' });
  } catch (error) { stale = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.staleRefRejected = stale && store.decisionEvidenceQuery({ projectId: 'proj-1' }).length === beforeStale;
  // 同请求重放：升级后重放原请求（仍引用 rev1）按原已验证存档核实，返回原编号，不按最新修订拒。
  const replayAfterUpgrade = submitEv({ ...base });
  out.replayAfterUpgrade = replayAfterUpgrade.duplicate === true
    && replayAfterUpgrade.record.evidenceId === first.record.evidenceId;
  // 旧版撤回：知识升级后仍可撤回引用 rev1 的证据（按原存档精确核实，不取最新、不跳过校验）。
  const retractInput = { idempotencyKey: 'retract-key-1', sourceEventId: 'src-4',
    observedAt: new Date().toISOString(), rationale: 'wrong version discovered' };
  const retract = retractEv(first.record.evidenceId, retractInput,
    { trustedRole: first.record.roleId, trustedProjectId: 'proj-1' });
  const retractAgain = retractEv(first.record.evidenceId, retractInput,
    { trustedRole: first.record.roleId, trustedProjectId: 'proj-1' });
  out.retractAppended = retract.record.state === 'RETRACTED' && retract.duplicate === false;
  out.retractDuplicate = retractAgain.duplicate === true && retractAgain.record.evidenceId === retract.record.evidenceId;
  let retractReused = false;
  try {
    retractEv(first.record.evidenceId, { ...retractInput, rationale: 'different reason' },
      { trustedRole: first.record.roleId, trustedProjectId: 'proj-1' });
  } catch (error) { retractReused = error.message === 'IDEMPOTENCY_KEY_REUSED'; }
  out.retractConflictRejected = retractReused;
  let badRetractKeys = false;
  try {
    retractEv(first.record.evidenceId,
      { idempotencyKey: 'retract-key-9', sourceEventId: 'src-9', observedAt: new Date().toISOString(), bogus: 1 },
      { trustedRole: first.record.roleId, trustedProjectId: 'proj-1' });
  } catch (error) { badRetractKeys = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.retractUnknownKeyRejected = badRetractKeys;
  const row = store.decisionEvidenceEffectView({ projectId: 'proj-1' }).find((item) => item.evidenceId === first.record.evidenceId);
  out.retractRecompute = row.retracted === true && row.effect === 'NOT_PROVEN' && row.effectNotProven === true;
  // 撤回不恢复使用资格：被撤行未证明效果，其余行（NOT_IMPROVED）不受撤回影响。
  const negAfter = store.decisionEvidenceEffectView({ projectId: 'proj-1' }).find((item) => item.evidenceId === neg.record.evidenceId);
  out.retractNotRestore = negAfter.effect === 'NOT_IMPROVED' && negAfter.retracted === false;
  // CR01/CR05 修正：他组织同名同修订异内容行不得干扰本组织（服务端权威 org 过滤），本组织按原存档
  // 精确核验成功——不再把“被他组织行导致拒绝”当通过；也不误用他组织行。
  const kn2 = store.insert({ ...draft, knowledgeId: 'kn-2', title: 'second entry' }, 0);
  const e2 = submitEv({ ...base, idempotencyKey: 'evid-key-3',
    knowledgeRef: { entryId: 'kn-2', revision: kn2.revision, contentDigest: kn2.contentDigest, scope: 'project' },
    sourceEventId: 'src-5' });
  // DE-02：同轮成功拒写；未接查证端口拒写且效果读取 NOT_PROVEN；存量无来源回执 NOT_PROVEN 且重放拒写。
  const e2Receipt = { evidenceId: e2.record.evidenceId, plannedRoundId: 'round-9', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-e2', observedAt: new Date().toISOString() };
  authorityRecords.set('rc-e2', authOf(e2.record, e2Receipt, { runId: e2.record.runId }));
  let sameRunRejected = false;
  try { store.decisionEvidenceReceipt(e2Receipt); } catch (error) { sameRunRejected = error.message === 'NEXT_ROUND_AUTHORITY_INVALID'; }
  const e2RowSameRun = store.decisionEvidenceEffectView({ projectId: 'proj-1' }).find((item) => item.evidenceId === e2.record.evidenceId);
  out.sameRunReceiptRejected = sameRunRejected && e2RowSameRun.receipt === null && e2RowSameRun.effect === 'NOT_PROVEN';
  const deStore2 = await import('${PKG_URL}/src/pg/store/decision-evidence.ts');
  let unwiredRejected = false;
  try { deStore2.recordNextRoundReceipt(store.getConnection(), e2Receipt); } catch (error) { unwiredRejected = error.message === 'NEXT_ROUND_AUTHORITY_UNWIRED'; }
  out.unwiredReceiptRejected = unwiredRejected;
  const unwiredView = deStore2.effectView(store.getConnection(), { projectId: 'proj-1' });
  out.unwiredEffectNotProven = unwiredView.find((item) => item.evidenceId === neg.record.evidenceId).effect === 'NOT_PROVEN'
    && unwiredView.find((item) => item.evidenceId === first.record.evidenceId).effect === 'NOT_PROVEN';
  const legacyReceipt = { evidenceId: e2.record.evidenceId, plannedRoundId: 'round-9', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-legacy', observedAt: new Date().toISOString() };
  store.getConnection().execute(
    'INSERT INTO knowledge_decision_receipt(evidence_id, planned_round_id, criterion_id, outcome, receipt_id, observed_at) VALUES(?,?,?,?,?,?)',
    [legacyReceipt.evidenceId, legacyReceipt.plannedRoundId, legacyReceipt.criterionId, legacyReceipt.outcome, legacyReceipt.receiptId, legacyReceipt.observedAt]);
  const legacyRow = store.decisionEvidenceEffectView({ projectId: 'proj-1' }).find((item) => item.evidenceId === e2.record.evidenceId);
  // DE04/CR01-03：未绑定旧回执（org_id/region_id=NULL）不可背书，原域效果视图不识别该回执；重放也按域拒绝。
  out.legacyReceiptNotProven = legacyRow.receipt === null
    && legacyRow.effect === 'NOT_PROVEN' && legacyRow.effectNotProven === true;
  let legacyReplayRejected = false;
  try { store.decisionEvidenceReceipt(legacyReceipt); } catch (error) { legacyReplayRejected = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.legacyReceiptReplayRejected = legacyReplayRejected;
  const kn2Other = store.insert({ ...draft, knowledgeId: 'kn-2', title: 'second entry other org', orgId: 'org-other' }, 0);
  const rowsBeforeX = store.decisionEvidenceQuery({ projectId: 'proj-1' }).length;
  const crossOrgRetract = retractEv(e2.record.evidenceId,
    { idempotencyKey: 'retract-key-2', sourceEventId: 'src-6', observedAt: new Date().toISOString() });
  out.otherOrgRowNotMisused = kn2Other.revision === kn2.revision && kn2Other.contentDigest !== kn2.contentDigest
    && crossOrgRetract.record.state === 'RETRACTED'
    && crossOrgRetract.record.knowledgeRef.contentDigest === kn2.contentDigest
    && store.decisionEvidenceQuery({ projectId: 'proj-1' }).length === rowsBeforeX + 1;
  // CR01/CR02：同 org（本用例库未绑定实例组织 → '' 命名空间）不同 region 同版本异 digest 与更高版本各自独立；
  // 受信 region 只取服务端 options.trustedRegion，客户端自报 region 被封闭键校验拒绝。
  const rOpts = (region) => ({ ...submitOptions, trustedRegion: region });
  const submitRegion = (input, region) => store['decisionEvidenceSubmit'](input, rOpts(region));
  const retractRegion = (id, input, region) => store['decisionEvidenceRetract'](id, input, rOpts(region));
  const knRa = store.insert({ ...draft, knowledgeId: 'kn-r', region: 'r-a', title: 'region a rev1' }, 0);
  const knRb1 = store.insert({ ...draft, knowledgeId: 'kn-r', region: 'r-b', title: 'region b rev1' }, 0);
  out.regionSameRevisionDiffDigest = knRa.revision === knRb1.revision && knRa.contentDigest !== knRb1.contentDigest;
  // r-b 有更高版本 rev2，r-a 仍只有 rev1：解析器不得跨区取 r-b 最高版。
  const knRb2 = store.insert({ ...draft, knowledgeId: 'kn-r', region: 'r-b', title: 'region b rev2', method: 'remap fields v2' }, 1);
  const raEv = submitRegion({ ...base, idempotencyKey: 'evid-region-a',
    knowledgeRef: { entryId: 'kn-r', revision: knRa.revision, contentDigest: knRa.contentDigest, scope: 'project' },
    sourceEventId: 'src-r1' }, 'r-a');
  out.regionResolverNoCrossLatest = raEv.duplicate === false && raEv.record.knowledgeRef.revision === 1;
  // 错域拒：r-a 引用 r-b 的 rev2/digest（本区最新是 rev1）→ 拒绝且不留行。
  let wrongRegion = false;
  try {
    submitRegion({ ...base, idempotencyKey: 'evid-region-a-wrong',
      knowledgeRef: { entryId: 'kn-r', revision: knRb2.revision, contentDigest: knRb2.contentDigest, scope: 'project' },
      sourceEventId: 'src-r2' }, 'r-a');
  } catch (error) { wrongRegion = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.regionWrongDomainRejected = wrongRegion && store.decisionEvidenceQuery({ projectId: 'proj-1' }).filter((item) => item.idempotencyKey === 'evid-region-a-wrong').length === 0;
  // 同 org 异区同修订异 digest 行（r-b rev1）不干扰 r-a 撤回：按 (org,r-a) 精确核验成功。
  const raRetract = retractRegion(raEv.record.evidenceId,
    { idempotencyKey: 'retract-region-a', sourceEventId: 'src-r3', observedAt: new Date().toISOString() }, 'r-a');
  out.regionRetractUnaffected = raRetract.record.state === 'RETRACTED'
    && raRetract.record.knowledgeRef.contentDigest === knRa.contentDigest;
  // 错域撤回：r-a 引用的证据在 r-b 受信区域撤回（r-b 同修订 digest 不同）→ 拒绝且不留撤回行。
  const raEv2 = submitRegion({ ...base, idempotencyKey: 'evid-region-a2',
    knowledgeRef: { entryId: 'kn-r', revision: knRa.revision, contentDigest: knRa.contentDigest, scope: 'project' },
    sourceEventId: 'src-r4' }, 'r-a');
  const rowsBeforeWrongRetract = store.decisionEvidenceQuery({ projectId: 'proj-1' }).length;
  let wrongRetractRegion = false;
  try {
    retractRegion(raEv2.record.evidenceId,
      { idempotencyKey: 'retract-region-wrong', sourceEventId: 'src-r5', observedAt: new Date().toISOString() }, 'r-b');
  } catch (error) { wrongRetractRegion = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.regionRetractWrongDomainRejected = wrongRetractRegion
    && store.decisionEvidenceGet(raEv2.record.evidenceId, { trustedRegion: 'r-a' }).state === 'ACTIVE'
    && store.decisionEvidenceGet(raEv2.record.evidenceId, { trustedRegion: 'r-b' }) === undefined
    && store.decisionEvidenceQuery({ projectId: 'proj-1' }).length === rowsBeforeWrongRetract;
  // 缺档/歧义拒：r-c 无行且同组织跨区同修订多候选（r-a、r-b）无法唯一证明 → 拒绝；引用不存在条目 → 拒绝。
  let ambiguousRetract = false;
  try {
    retractRegion(raEv2.record.evidenceId,
      { idempotencyKey: 'retract-region-c', sourceEventId: 'src-r6', observedAt: new Date().toISOString() }, 'r-c');
  } catch (error) { ambiguousRetract = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.regionAmbiguousRejected = ambiguousRetract;
  let missingArchive = false;
  try {
    submitRegion({ ...base, idempotencyKey: 'evid-region-missing',
      knowledgeRef: { entryId: 'kn-missing', revision: 1, contentDigest: '${'d'.repeat(64)}', scope: 'project' },
      sourceEventId: 'src-r7' }, 'r-c');
  } catch (error) { missingArchive = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.missingArchiveRejected = missingArchive;
  // 旧版重放：知识升级后无受信 region 重放原请求（引用旧 rev）按精确存档核实，返回原编号。
  const legacyReplay = submitEv({ ...base, idempotencyKey: 'evid-key-1' });
  out.legacyReplayAfterUpgrade = legacyReplay.duplicate === true
    && legacyReplay.record.evidenceId === first.record.evidenceId;
  // DE04/CR01-03：新写不按当前知识唯一性猜域——无受信 region（'' 域）引用 r-only 归档必须拒绝且不留行；
  // 同区正例：显式受信 region r-only 的新写与撤回按原域精确核验受理。
  const knLegacy = store.insert({ ...draft, knowledgeId: 'kn-legacy', region: 'r-only', title: 'single region entry' }, 0);
  let noGuessNewWrite = false;
  try {
    submitEv({ ...base, idempotencyKey: 'evid-legacy-only-wrong',
      knowledgeRef: { entryId: 'kn-legacy', revision: knLegacy.revision, contentDigest: knLegacy.contentDigest, scope: 'project' },
      sourceEventId: 'src-l0' });
  } catch (error) { noGuessNewWrite = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.regionNoGuessNewWriteRejected = noGuessNewWrite
    && store.decisionEvidenceQuery({ projectId: 'proj-1' }).filter((item) => item.idempotencyKey === 'evid-legacy-only-wrong').length === 0;
  const legacyEv = submitRegion({ ...base, idempotencyKey: 'evid-legacy-only',
    knowledgeRef: { entryId: 'kn-legacy', revision: knLegacy.revision, contentDigest: knLegacy.contentDigest, scope: 'project' },
    sourceEventId: 'src-l1' }, 'r-only');
  const legacyRetract = retractRegion(legacyEv.record.evidenceId,
    { idempotencyKey: 'retract-legacy-only', sourceEventId: 'src-l2', observedAt: new Date().toISOString() }, 'r-only');
  out.sameRegionPositive = legacyRetract.record.state === 'RETRACTED';
  let legacyAmbiguous = false;
  try {
    submitEv({ ...base, idempotencyKey: 'evid-legacy-ambiguous',
      knowledgeRef: { entryId: 'kn-r', revision: knRa.revision, contentDigest: knRa.contentDigest, scope: 'project' },
      sourceEventId: 'src-l3' });
  } catch (error) { legacyAmbiguous = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.legacyAmbiguousRejected = legacyAmbiguous;
  // 禁止客户端自授 region：提交/撤回请求体携带 region 均被封闭键校验拒绝，不影响受信命名空间。
  let selfRegion = false;
  try { submitEv({ ...base, idempotencyKey: 'evid-self-region', region: 'r-a' }); }
  catch (error) { selfRegion = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.clientSelfRegionRejected = selfRegion;
  let selfRetractRegion = false;
  try {
    store['decisionEvidenceRetract'](raEv2.record.evidenceId,
      { idempotencyKey: 'retract-self-region', sourceEventId: 'src-s1', observedAt: new Date().toISOString(), region: 'r-a' },
      rOpts('r-a'));
  } catch (error) { selfRetractRegion = error.message === 'DECISION_EVIDENCE_INVALID'; }
  out.clientRetractSelfRegionRejected = selfRetractRegion;
  // 收件箱：重投只应用一次；同键异载荷拒；瞬时失败原样上抛回滚可重试；受控确定性拒绝持久 REJECTED 且重投不重放；
  // 普通同名异常（非受控类型，如存储异常 message 偶然同名）不得当业务冲突，须回滚且重投可重试。
  const { CorrectionDeterministicRejection } = await import('${PKG_URL}/src/feedback/correction-delivery.ts');
  let applied = 0;
  const delivery = { eventId: 'ev-1', idempotencyKey: 'inbox-key-1', sourceService: 'platform-control', projectId: 'proj-1', payload: { hello: 'world' } };
  const r1 = store.feedbackInboxApply(delivery, () => { applied++; });
  const r2 = store.feedbackInboxApply({ ...delivery }, () => { applied++; });
  out.inboxAppliedOnce = r1.applied === true && r2.duplicate === true && applied === 1;
  const r3 = store.feedbackInboxApply({ eventId: 'ev-2', idempotencyKey: 'inbox-key-1', sourceService: 'platform-control', payload: { changed: true } }, () => { applied++; });
  out.inboxConflict = r3.applied === false && r3.errorCode === 'INBOX_PAYLOAD_CONFLICT';
  // 瞬时失败（非业务冲突）→ 原样上抛、事务回滚（无收件箱行），重投可重试成功。
  const transient = { eventId: 'ev-transient', idempotencyKey: 'inbox-key-transient', sourceService: 'platform-control', payload: { x: 1 } };
  let transientThrew = false;
  try { store.feedbackInboxApply(transient, () => { throw new Error('APPLY_BLOWUP'); }); }
  catch (error) { transientThrew = error.message === 'APPLY_BLOWUP'; }
  out.inboxTransientRetry = transientThrew
    && store.feedbackInboxApply(transient, () => { applied++; }).applied === true && applied === 2;
  // 明确业务冲突（受控确定性拒绝）→ 持久 REJECTED，重投返回同一拒绝码且不再次应用。
  let conflictApplies = 0;
  const conflict = { eventId: 'ev-conflict', idempotencyKey: 'inbox-key-conflict', sourceService: 'platform-control', payload: { y: 2 } };
  const rConflict = store.feedbackInboxApply(conflict, () => {
    conflictApplies++;
    throw new CorrectionDeterministicRejection('CORRECTION_FACT_CONFLICT');
  });
  const rConflict2 = store.feedbackInboxApply(conflict, () => { conflictApplies++; });
  out.inboxConflictPersisted = rConflict.applied === false && rConflict.state === 'REJECTED'
    && rConflict.errorCode === 'CORRECTION_FACT_CONFLICT'
    && rConflict2.applied === false && rConflict2.state === 'REJECTED' && rConflict2.errorCode === 'CORRECTION_FACT_CONFLICT'
    && conflictApplies === 1;
  // 普通同名异常（非受控类型）→ 不得误判业务冲突：原样上抛回滚，重投可重试成功。
  const sameName = { eventId: 'ev-same-name', idempotencyKey: 'inbox-key-same-name', sourceService: 'platform-control', payload: { z: 3 } };
  let sameNameThrew = false;
  try { store.feedbackInboxApply(sameName, () => { throw new Error('CORRECTION_FACT_CONFLICT'); }); }
  catch (error) { sameNameThrew = error.message === 'CORRECTION_FACT_CONFLICT'; }
  out.inboxSameNameRollbackRetry = sameNameThrew
    && store.feedbackInboxApply(sameName, () => { applied++; }).applied === true && applied === 3;
  // 经验模式：同内容幂等（jsonb 键序规范化后比较）、重复引用原行。
  const pattern = {
    schemaVersion: 'experience-pattern/v1', patternId: 'pat-1', revision: 1, sourceCaseIds: ['case-1'],
    scope: { orgId: 'org-1', regionId: 'r-1', projectId: 'proj-1', shared: false, sceneId: 'scene-1', roleScope: ['dm'] },
    riskLevel: 'LOW', condition: { edc: 'rave' }, why: 'holds for this form revision',
    how: 'apply mapping before validation', counterexamples: ['counter example'], invalidWhen: ['version bump'],
    validFrom: t0, expiresAt: new Date(Date.now() + 86400000).toISOString(),
    evidenceRefs: [{ evidenceId: first.record.evidenceId, digest: '${DIGEST}' }],
    conflictsWith: [],
    correctionMapping: { field: 'field-1', from: 'wrong', to: 'right', reasonCode: 'APPLICABLE', evidenceRef: first.record.evidenceId },
    validationStrategy: 'declared suite run', limitations: ['project only'],
    syntheticCases: [{ input: 'input case', expected: 'expected case' }], status: 'CANDIDATE',
  };
  const p1 = store.experiencePatternInsert(pattern);
  // CR01：键序重排的相同内容重放，不得被 jsonb 键序差异误判为异内容。
  const patternReordered = {
    status: 'CANDIDATE', syntheticCases: [{ expected: 'expected case', input: 'input case' }],
    limitations: ['project only'], validationStrategy: 'declared suite run',
    correctionMapping: { evidenceRef: first.record.evidenceId, reasonCode: 'APPLICABLE', to: 'right', from: 'wrong', field: 'field-1' },
    conflictsWith: [], evidenceRefs: [{ digest: '${DIGEST}', evidenceId: first.record.evidenceId }],
    expiresAt: pattern.expiresAt, validFrom: t0, invalidWhen: ['version bump'], counterexamples: ['counter example'],
    how: 'apply mapping before validation', why: 'holds for this form revision', condition: { edc: 'rave' },
    riskLevel: 'LOW', scope: { roleScope: ['dm'], sceneId: 'scene-1', shared: false, projectId: 'proj-1', regionId: 'r-1', orgId: 'org-1' },
    sourceCaseIds: ['case-1'], revision: 1, patternId: 'pat-1', schemaVersion: 'experience-pattern/v1',
  };
  const p2 = store.experiencePatternInsert(patternReordered);
  const p3 = store.experiencePatternInsert(pattern);
  out.patternIdempotent = p1.duplicate === false && p2.duplicate === true && p3.duplicate === true
    && p2.record.patternId === p1.record.patternId;
  out.patternNoConflict = store.experiencePatternConflictCheck(pattern).conflict === false;
`;

test('decision evidence / inbox / pattern on isolated PG', { skip: !PG_READY }, () => {
  childDir = mkdtempSync(join(tmpdir(), 'knw-decision-evidence-'));
  try {
    const database = `ecpknw_dev_ev_${Date.now()}`;
    ensureLadderDatabase(database);
    const out = runScenario('evidence', database, true, evidenceScenario);
    assert.equal(out.error, undefined);
    for (const [key, value] of Object.entries(out)) assert.ok(value === true, `${key} 应为 true，实得 ${JSON.stringify(value)}`);
    // 开关默认关：未设 DECISION_EVIDENCE_V1 时写路径拒绝，不静默落库；读路径保留。
    const gated = runScenario('gate-off', database, false, `
      const store = new PgKnowledgeStore({ connectionString: process.env.KNOWLEDGE_PG_URL });
      const out = {};
      try { store['decisionEvidenceSubmit']({}); } catch (error) { out.gateRejected = error.message === 'DECISION_EVIDENCE_V1_DISABLED'; }
      // DE04/CR01-03：无受信 region 的列表只返回 '' 域已绑定行；12 行中 r-a(3) 与 r-only(2) 按域隔离不泄露，'' 域 7 行。
    out.noRows = store.decisionEvidenceQuery({ projectId: 'proj-1' }).length === 7;
    `);
    assert.equal(gated.error, undefined);
    assert.ok(gated.gateRejected === true, '开关关闭时应抛 DECISION_EVIDENCE_V1_DISABLED');
    assert.ok(gated.noRows === true, '开关关闭时读路径保留且不新增');
  } finally {
    rmSync(childDir, { recursive: true, force: true });
  }
});

const multiRegionScenario = `
  const recs = new Map();
  const authority = { lookupReceipt: (id) => recs.get(id) };
  const store = new PgKnowledgeStore({ connectionString: process.env.KNOWLEDGE_PG_URL, nextRoundAuthority: authority });
  const out = {};
  const t0 = new Date().toISOString();
  const authOf = (r, rc, patch = {}) => ({ receiptId: rc.receiptId, evidenceId: r.evidenceId, projectId: r.projectId,
    orgId: '', regionId: 'r-a', target: r.target, knowledgeRef: r.knowledgeRef, runId: 'next-' + r.evidenceId,
    plannedRoundId: rc.plannedRoundId, criterionId: rc.criterionId, outcome: rc.outcome, observedAt: rc.observedAt,
    source: 'next-round-suite', status: 'VALID', ...patch });
  const draft = { knowledgeId: 'kn-m', scope: 'project', kind: 'project_decision', pluginId: 'dm-dvp', projectId: 'proj-1',
    title: 'multi same', problemSignal: 's', cause: 'c', method: 'm', scenarios: ['sc-1'], edc: ['rave'], topics: ['t'],
    preconditions: [], notApplicable: [], counterexamples: [], sources: [] };
  const knA = store.insert({ ...draft, region: 'r-a' }, 0);
  const knB = store.insert({ ...draft, region: 'r-b' }, 0);
  // 同内容跨区域：contentDigest 覆盖规范化草稿（含租户 region 维度），同修订但摘要不同；域隔离仍按原始域绑定。
  out.sameVersionDistinctRegionDigest = knA.revision === knB.revision && knA.contentDigest !== knB.contentDigest;
  const ro = (region) => ({ trustedRole: 'dm', trustedProjectId: 'proj-1', trustedRegion: region });
  const base = { schemaVersion: 'decision-evidence/v1', idempotencyKey: 'evid-m-a', runId: 'run-1', projectId: 'proj-1',
    scenarioId: 'sc-1', target: { objectType: 'rule', businessObjectId: 'rule-1', version: 'v1', revision: 3, sha256: '${SHA}' },
    knowledgeRef: { entryId: 'kn-m', revision: knA.revision, contentDigest: knA.contentDigest, scope: 'project' },
    decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: 'multi same version',
    nextRoundCheck: { plannedRoundId: 'round-9', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [], observedAt: t0, sourceEventId: 'src-m1', state: 'ACTIVE' };
  const submit = (input) => store['decisionEvidenceSubmit'](input, ro('r-a'));
  const ev1 = submit(base);
  const rc1 = { evidenceId: ev1.record.evidenceId, plannedRoundId: 'round-9', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-m1', observedAt: new Date().toISOString() };
  recs.set('rc-m1', authOf(ev1.record, rc1));
  store.decisionEvidenceReceipt(rc1, { trustedRegion: 'r-a' });
  const view = (region, id) => store.decisionEvidenceEffectView({ projectId: 'proj-1' }, { trustedRegion: region })
    .find((x) => x.evidenceId === id);
  out.multiRegionReceiptAccepted = view('r-a', ev1.record.evidenceId).effect === 'IMPROVED';
  let untrusted = false;
  try { store.decisionEvidenceReceipt(rc1); } catch (e) { untrusted = e.message === 'DECISION_EVIDENCE_INVALID'; }
  // DE04/CR01-03：无受信 region 的列表只含 '' 域；r-a 决策不得出现在 r-b 列表（不泄露），跨区不命中。
  out.untrustedMultiRegionRejected = untrusted
    && store.decisionEvidenceEffectView({ projectId: 'proj-1' }).find((x) => x.evidenceId === ev1.record.evidenceId) === undefined;
  out.crossRegionEffectBlocked = view('r-b', ev1.record.evidenceId) === undefined;
  const ev2 = submit({ ...base, idempotencyKey: 'evid-m-a2', target: { ...base.target, businessObjectId: 'rule-2' }, sourceEventId: 'src-m2' });
  const rc2 = { evidenceId: ev2.record.evidenceId, plannedRoundId: 'round-9', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-m2', observedAt: new Date().toISOString() };
  recs.set('rc-m2', authOf(ev2.record, rc2));
  let cross = false;
  try { store.decisionEvidenceReceipt(rc2, { trustedRegion: 'r-b' }); } catch (e) { cross = e.message === 'DECISION_EVIDENCE_INVALID'; }
  out.crossRegionReplayRejected = cross && view('r-a', ev2.record.evidenceId).receipt === null;
  store.decisionEvidenceReceipt(rc2, { trustedRegion: 'r-a' });
  recs.get('rc-m2').status = 'REVOKED';
  let revoked = false;
  try { store.decisionEvidenceReceipt(rc2, { trustedRegion: 'r-a' }); } catch (e) { revoked = e.message === 'NEXT_ROUND_AUTHORITY_INVALID'; }
  out.revokedAuthorityRejected = revoked && view('r-a', ev2.record.evidenceId).effect === 'NOT_PROVEN';
  recs.get('rc-m2').status = 'VALID';
  store['decisionEvidenceRetract'](ev1.record.evidenceId,
    { idempotencyKey: 'retract-m-a', sourceEventId: 'src-m3', observedAt: new Date().toISOString() }, ro('r-a'));
  let retractedReplay = false;
  try { store.decisionEvidenceReceipt(rc1, { trustedRegion: 'r-a' }); } catch (e) { retractedReplay = e.message === 'DECISION_EVIDENCE_INVALID'; }
  const row1 = view('r-a', ev1.record.evidenceId);
  out.retractedReceiptRejected = retractedReplay && row1.retracted === true && row1.effect === 'NOT_PROVEN';
  let forged = true;
  try { store.decisionEvidenceReceipt({ ...rc2, region: 'r-a' }, { trustedRegion: 'r-a' }); forged = false; }
  catch (e) { if (e.message !== 'DECISION_EVIDENCE_INVALID') forged = false; }
  try { store.decisionEvidenceReceipt(rc2, { trustedRegion: 'r-a', region: 'r-b' }); forged = false; }
  catch (e) { if (e.message !== 'DECISION_EVIDENCE_INVALID') forged = false; }
  try { store.decisionEvidenceEffectView({ projectId: 'proj-1' }, { trustedRegion: 'bad region!' }); forged = false; }
  catch (e) { if (e.message !== 'DECISION_EVIDENCE_INVALID') forged = false; }
  out.clientForgedRegionRejected = forged;
`;

test('decision evidence multi-region same revision trust region', { skip: !PG_READY }, () => {
  childDir = mkdtempSync(join(tmpdir(), 'knw-decision-evidence-multi-'));
  try {
    const database = `ecpknw_dev_ev_multi_${Date.now()}`;
    ensureLadderDatabase(database);
    const out = runScenario('evidence-multi', database, true, multiRegionScenario);
    assert.equal(out.error, undefined);
    for (const [key, value] of Object.entries(out)) assert.ok(value === true, `${key} 应为 true，实得 ${JSON.stringify(value)}`);
  } finally {
    rmSync(childDir, { recursive: true, force: true });
  }
});
const scopeScenario = `
  const recs = new Map();
  const authority = { lookupReceipt: (id) => recs.get(id) };
  const store = new PgKnowledgeStore({ connectionString: process.env.KNOWLEDGE_PG_URL, nextRoundAuthority: authority });
  const out = {};
  const t0 = new Date().toISOString();
  const authOf = (r, rc, region, patch = {}) => ({ receiptId: rc.receiptId, evidenceId: r.evidenceId, projectId: r.projectId,
    orgId: '', regionId: region, target: r.target, knowledgeRef: r.knowledgeRef, runId: 'next-' + r.evidenceId,
    plannedRoundId: rc.plannedRoundId, criterionId: rc.criterionId, outcome: rc.outcome, observedAt: rc.observedAt,
    source: 'next-round-suite', status: 'VALID', ...patch });
  const draft = { knowledgeId: 'kn-s', scope: 'project', kind: 'project_decision', pluginId: 'dm-dvp', projectId: 'proj-1',
    title: 'scope same version', problemSignal: 's', cause: 'c', method: 'm', scenarios: ['sc-1'], edc: ['rave'], topics: ['t'],
    preconditions: [], notApplicable: [], counterexamples: [], sources: [] };
  const knA = store.insert({ ...draft, region: 'r-a' }, 0);
  const knB = store.insert({ ...draft, region: 'r-b' }, 0);
  out.sameVersionDistinctRegionDigest = knA.revision === knB.revision && knA.contentDigest !== knB.contentDigest;
  const ro = (region) => ({ trustedRole: 'dm', trustedProjectId: 'proj-1', trustedRegion: region });
  const base = { schemaVersion: 'decision-evidence/v1', idempotencyKey: 'scope-ev-a', runId: 'run-1', projectId: 'proj-1',
    scenarioId: 'sc-1', target: { objectType: 'rule', businessObjectId: 'rule-1', version: 'v1', revision: 3, sha256: '${SHA}' },
    knowledgeRef: { entryId: 'kn-s', revision: knA.revision, contentDigest: knA.contentDigest, scope: 'project' },
    decision: 'ADOPTED', reasonCode: 'APPLICABLE', rationale: 'scope isolation',
    nextRoundCheck: { plannedRoundId: 'round-9', criterionId: 'crit-1', status: 'PENDING' },
    usageEvents: [], observedAt: t0, sourceEventId: 'src-s1', state: 'ACTIVE' };
  const evA = store['decisionEvidenceSubmit'](base, ro('r-a'));
  const evB = store['decisionEvidenceSubmit']({ ...base, idempotencyKey: 'scope-ev-b',
    target: { ...base.target, businessObjectId: 'rule-2' }, sourceEventId: 'src-s2',
    knowledgeRef: { entryId: 'kn-s', revision: knB.revision, contentDigest: knB.contentDigest, scope: 'project' } }, ro('r-b'));
  out.bothBound = evA.duplicate === false && evB.duplicate === false;
  // 跨区重放：r-a 原键在 r-b（同版本同 digest 存档存在）不得幂等命中，也不泄露原编号或新增行。
  let crossReplay = false;
  try { store['decisionEvidenceSubmit'](base, ro('r-b')); } catch (e) { crossReplay = e.message === 'DECISION_EVIDENCE_INVALID'; }
  out.crossRegionReplayRejected = crossReplay && store.decisionEvidenceQuery({ projectId: 'proj-1' }, { trustedRegion: 'r-b' })
    .filter((item) => item.idempotencyKey === 'scope-ev-a').length === 0;
  // B 区独立合法回执只背书 B 区决定；同版本同 digest 不得给 A 区决定背书。
  const rcB = { evidenceId: evB.record.evidenceId, plannedRoundId: 'round-9', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-scope-b', observedAt: new Date().toISOString() };
  recs.set('rc-scope-b', authOf(evB.record, rcB, 'r-b'));
  store.decisionEvidenceReceipt(rcB, { trustedRegion: 'r-b' });
  out.regionBReceiptAccepted = store.decisionEvidenceEffectView({ projectId: 'proj-1' }, { trustedRegion: 'r-b' })
    .find((x) => x.evidenceId === evB.record.evidenceId).effect === 'IMPROVED';
  const rcAAsB = { evidenceId: evA.record.evidenceId, plannedRoundId: 'round-9', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-scope-a-as-b', observedAt: new Date().toISOString() };
  recs.set('rc-scope-a-as-b', authOf(evA.record, rcAAsB, 'r-b'));
  let bRegionBacksA = false;
  try { store.decisionEvidenceReceipt(rcAAsB, { trustedRegion: 'r-b' }); } catch (e) { bRegionBacksA = e.message === 'DECISION_EVIDENCE_INVALID'; }
  out.regionBCannotBackRegionA = bRegionBacksA
    && store.decisionEvidenceEffectView({ projectId: 'proj-1' }, { trustedRegion: 'r-a' })
      .find((x) => x.evidenceId === evA.record.evidenceId).effect === 'NOT_PROVEN';
  const rcA = { evidenceId: evA.record.evidenceId, plannedRoundId: 'round-9', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-scope-a', observedAt: new Date().toISOString() };
  recs.set('rc-scope-a', authOf(evA.record, rcA, 'r-a'));
  store.decisionEvidenceReceipt(rcA, { trustedRegion: 'r-a' });
  out.regionAReceiptAccepted = store.decisionEvidenceEffectView({ projectId: 'proj-1' }, { trustedRegion: 'r-a' })
    .find((x) => x.evidenceId === evA.record.evidenceId).effect === 'IMPROVED';
  out.listsDoNotLeak = store.decisionEvidenceEffectView({ projectId: 'proj-1' }, { trustedRegion: 'r-a' })
      .every((x) => x.evidenceId !== evB.record.evidenceId)
    && store.decisionEvidenceQuery({ projectId: 'proj-1' }, { trustedRegion: 'r-b' })
      .every((x) => x.evidenceId !== evA.record.evidenceId)
    && store.decisionEvidenceGet(evA.record.evidenceId, { trustedRegion: 'r-b' }) === undefined;
  // 跨区撤回拒绝；同区撤回受理且不影响 B 区决定。
  let crossRetract = false;
  try { store['decisionEvidenceRetract'](evA.record.evidenceId,
    { idempotencyKey: 'scope-retract-wrong', sourceEventId: 'src-s3', observedAt: new Date().toISOString() }, ro('r-b')); }
  catch (e) { crossRetract = e.message === 'DECISION_EVIDENCE_INVALID'; }
  out.crossRegionRetractRejected = crossRetract
    && store.decisionEvidenceGet(evA.record.evidenceId, { trustedRegion: 'r-a' }).state === 'ACTIVE';
  store['decisionEvidenceRetract'](evA.record.evidenceId,
    { idempotencyKey: 'scope-retract-a', sourceEventId: 'src-s4', observedAt: new Date().toISOString() }, ro('r-a'));
  out.sameRegionRetractAccepted = store.decisionEvidenceEffectView({ projectId: 'proj-1' }, { trustedRegion: 'r-a' })
    .find((x) => x.evidenceId === evA.record.evidenceId).effect === 'NOT_PROVEN'
    && store.decisionEvidenceEffectView({ projectId: 'proj-1' }, { trustedRegion: 'r-b' })
      .find((x) => x.evidenceId === evB.record.evidenceId).retracted === false;
  // 未绑定历史（旧行 org_id/region_id=NULL）：不可重放、不可撤回、不可背书，也不出现在任何域列表或按 id 读取。
  const evLegacy = store['decisionEvidenceSubmit']({ ...base, idempotencyKey: 'scope-ev-unbound',
    target: { ...base.target, businessObjectId: 'rule-3' }, sourceEventId: 'src-s5' }, ro('r-a'));
  store.getConnection().execute('UPDATE knowledge_decision_evidence SET org_id=NULL, region_id=NULL WHERE evidence_id = ?',
    [evLegacy.record.evidenceId]);
  let unboundReplay = false;
  try { store['decisionEvidenceSubmit']({ ...base, idempotencyKey: 'scope-ev-unbound',
    target: { ...base.target, businessObjectId: 'rule-3' }, sourceEventId: 'src-s5' }, ro('r-a')); }
  catch (e) { unboundReplay = e.message === 'DECISION_EVIDENCE_INVALID'; }
  let unboundRetract = false;
  try { store['decisionEvidenceRetract'](evLegacy.record.evidenceId,
    { idempotencyKey: 'scope-retract-unbound', sourceEventId: 'src-s6', observedAt: new Date().toISOString() }, ro('r-a')); }
  catch (e) { unboundRetract = e.message === 'DECISION_EVIDENCE_INVALID'; }
  const rcUnbound = { evidenceId: evLegacy.record.evidenceId, plannedRoundId: 'round-9', criterionId: 'crit-1',
    outcome: 'IMPROVED', receiptId: 'rc-scope-unbound', observedAt: new Date().toISOString() };
  recs.set('rc-scope-unbound', authOf(evLegacy.record, rcUnbound, 'r-a'));
  let unboundReceipt = false;
  try { store.decisionEvidenceReceipt(rcUnbound, { trustedRegion: 'r-a' }); }
  catch (e) { unboundReceipt = e.message === 'DECISION_EVIDENCE_INVALID'; }
  out.unboundHistoryBlocked = unboundReplay && unboundRetract && unboundReceipt
    && !store.decisionEvidenceQuery({ projectId: 'proj-1' }, { trustedRegion: 'r-a' }).some((x) => x.evidenceId === evLegacy.record.evidenceId)
    && store.decisionEvidenceGet(evLegacy.record.evidenceId, { trustedRegion: 'r-a' }) === undefined;
  // 同区正例（无区域合法域 ''，与未绑定 NULL 区分）：新写绑定 ''，重放/撤回/列表按 '' 域命中，跨区拒绝。
  const kn0 = store.insert({ ...draft, knowledgeId: 'kn-s0' }, 0);
  const ro0 = { trustedRole: 'dm', trustedProjectId: 'proj-1' };
  const zeroInput = { ...base, idempotencyKey: 'scope-ev-zero', target: { ...base.target, businessObjectId: 'rule-4' },
    knowledgeRef: { entryId: 'kn-s0', revision: kn0.revision, contentDigest: kn0.contentDigest, scope: 'project' }, sourceEventId: 'src-s7' };
  const ev0 = store['decisionEvidenceSubmit'](zeroInput, ro0);
  const ev0Replay = store['decisionEvidenceSubmit'](zeroInput, ro0);
  let zeroCross = false;
  try { store['decisionEvidenceSubmit'](zeroInput, ro('r-b')); } catch (e) { zeroCross = e.message === 'DECISION_EVIDENCE_INVALID'; }
  const ev0Retract = store['decisionEvidenceRetract'](ev0.record.evidenceId,
    { idempotencyKey: 'scope-retract-zero', sourceEventId: 'src-s8', observedAt: new Date().toISOString() }, ro0);
  out.noRegionDomainPositive = ev0.duplicate === false && ev0Replay.duplicate === true
    && ev0Replay.record.evidenceId === ev0.record.evidenceId && zeroCross
    && ev0Retract.record.state === 'RETRACTED'
    && store.decisionEvidenceEffectView({ projectId: 'proj-1' })
      .find((x) => x.evidenceId === ev0.record.evidenceId)?.retracted === true;
  // DE06/CR01-02：撤回查询按可信域限定（evA 撤回落 r-a、evB 在 r-b 未撤回）——缺省只查同组织 '' 无区，不回退非空区。
  out.retractedQueryDomainScoped = store.decisionEvidenceRetracted(evA.record.evidenceId, { trustedRegion: 'r-a' }) === true
    && store.decisionEvidenceRetracted(evA.record.evidenceId, { trustedRegion: 'r-b' }) === false
    && store.decisionEvidenceRetracted(evA.record.evidenceId) === false
    && store.decisionEvidenceRetracted(evB.record.evidenceId, { trustedRegion: 'r-b' }) === false;
  // '' 无区撤回只在本组织无区命中，不向 r-a/r-b 回退。
  out.retractedQueryNoRegionCompat = store.decisionEvidenceRetracted(ev0.record.evidenceId) === true
    && store.decisionEvidenceRetracted(ev0.record.evidenceId, { trustedRegion: 'r-a' }) === false
    && store.decisionEvidenceRetracted(ev0.record.evidenceId, { trustedRegion: 'r-b' }) === false;
  // NULL 误绑定反例：撤回行或目标原行任一 org_id/region_id 为 NULL，缺省与显式域均不得命中。
  const evNull = store['decisionEvidenceSubmit']({ ...zeroInput, idempotencyKey: 'scope-ev-null',
    target: { ...base.target, businessObjectId: 'rule-5' }, sourceEventId: 'src-s9' }, ro0);
  const evNullRetract = store['decisionEvidenceRetract'](evNull.record.evidenceId,
    { idempotencyKey: 'scope-retract-null', sourceEventId: 'src-s10', observedAt: new Date().toISOString() }, ro0);
  const conn = store.getConnection();
  const nullBefore = store.decisionEvidenceRetracted(evNull.record.evidenceId) === true;
  conn.execute('UPDATE knowledge_decision_evidence SET org_id = NULL, region_id = NULL WHERE evidence_id = ?',
    [evNullRetract.record.evidenceId]);
  const nullRetractRowBlocked = store.decisionEvidenceRetracted(evNull.record.evidenceId) === false;
  conn.execute("UPDATE knowledge_decision_evidence SET org_id = '', region_id = '' WHERE evidence_id = ?",
    [evNullRetract.record.evidenceId]);
  conn.execute('UPDATE knowledge_decision_evidence SET org_id = NULL, region_id = NULL WHERE evidence_id = ?',
    [evNull.record.evidenceId]);
  const nullOriginalRowBlocked = store.decisionEvidenceRetracted(evNull.record.evidenceId) === false;
  conn.execute("UPDATE knowledge_decision_evidence SET org_id = '', region_id = '' WHERE evidence_id = ?",
    [evNull.record.evidenceId]);
  out.retractedQueryNullRejected = nullBefore && nullRetractRowBlocked && nullOriginalRowBlocked;
  // 跨域错绑反例：原行在 '' 无区、撤回行被改到 r-b，两域查询均不得命中。
  const evCross = store['decisionEvidenceSubmit']({ ...zeroInput, idempotencyKey: 'scope-ev-crossbind',
    target: { ...base.target, businessObjectId: 'rule-6' }, sourceEventId: 'src-s11' }, ro0);
  const evCrossRetract = store['decisionEvidenceRetract'](evCross.record.evidenceId,
    { idempotencyKey: 'scope-retract-crossbind', sourceEventId: 'src-s12', observedAt: new Date().toISOString() }, ro0);
  conn.execute("UPDATE knowledge_decision_evidence SET org_id = '', region_id = 'r-b' WHERE evidence_id = ?",
    [evCrossRetract.record.evidenceId]);
  out.retractedQueryCrossDomainRejected = store.decisionEvidenceRetracted(evCross.record.evidenceId) === false
    && store.decisionEvidenceRetracted(evCross.record.evidenceId, { trustedRegion: 'r-b' }) === false;
`;

test('decision evidence original domain scope (DE04/CR01-03)', { skip: !PG_READY }, () => {
  childDir = mkdtempSync(join(tmpdir(), 'knw-decision-evidence-scope-'));
  try {
    const database = `ecpknw_dev_ev_scope_${Date.now()}`;
    ensureLadderDatabase(database);
    const out = runScenario('evidence-scope', database, true, scopeScenario);
    assert.equal(out.error, undefined);
    for (const [key, value] of Object.entries(out)) assert.ok(value === true, `${key} 应为 true，实得 ${JSON.stringify(value)}`);
  } finally {
    rmSync(childDir, { recursive: true, force: true });
  }
});
