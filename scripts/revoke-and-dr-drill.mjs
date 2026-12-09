#!/usr/bin/env node
// ============================================================================
// scripts/revoke-and-dr-drill.mjs — H07-02「限定试点与撤权灾备」工程演练
//
// 只做工程可执行部分，绝不生成 `PILOT_APPROVED`：
//   1) 撤权即时生效：合成租户 A 建 ACTIVE 知识与发布指针 → readSnapshot 可读；
//      withdrawRelease / setState(REVOKED) 之后立即（同进程 + 新实例）不再返回该条目，
//      且不缓存、不回落活库；
//   2) 坏指针失败关闭：发布指针指向不存在条目 / 摘要不匹配 → readSnapshot 返回 undefined，
//      即便活库仍有 ACTIVE 也不回退；
//   3) 灾备恢复：复用 scripts/drill-backup-restore.cjs（backup→verify→篡改拒绝→restore→对账），
//      在临时目录完整执行并记录退出码与时间线；
//   4) 审计链在恢复后可验证：知识库 VACUUM INTO 一致备份 → 字节级恢复 → 新实例
//      verifyAuditChain 链连续、链头与事件数与备份前一致；快照摘要与检索结果对账。
//
// 数据边界（计划 §12）：仅合成夹具；不读真实临床正文、.runtime 项目内容、生产知识 SQLite、凭据；
// 不启动真实宿主、不改生产 profile、不提交/推送 git。临时目录在 %TEMP% 下，结束即清理。
//
// 用法：
//   node scripts/revoke-and-dr-drill.mjs                  # 全部子项（退出码即结论）
//   node scripts/revoke-and-dr-drill.mjs --skip-drill     # 跳过外部 drill 脚本（只做撤权/坏指针/审计链）
//   node scripts/revoke-and-dr-drill.mjs --evidence <dir> # 指定证据目录（默认 evidence/h07-02）
//
// 退出码：0 = 计入的断言全部通过；1 = 至少一个断言失败或子进程异常。
// ============================================================================

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const argValue = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const EVIDENCE_DIR = resolve(argValue('evidence') ?? join(ROOT, 'evidence', 'h07-02'));
const SKIP_DRILL = flag('skip-drill');

const startedAt = new Date().toISOString();
const subitems = [];
const probes = [];
const findings = [];
const blockers = [];
const failures = [];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function record(id, title, ok, detail) {
  subitems.push({ id, title, status: ok ? 'PASS' : 'FAIL', detail, at: new Date().toISOString() });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}\n`);
  if (!ok) failures.push(`${id} ${title}`);
  return ok;
}
/** 附加探针：结论单独成列（不混入指定子项的 PASS/FAIL，也不影响退出码）。 */
function probe(id, title, ok, detail) {
  probes.push({ id, title, status: ok ? 'PASS' : 'FINDING', detail, at: new Date().toISOString() });
  process.stdout.write(`${ok ? 'PASS' : 'FINDING'} ${id} ${title}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}\n`);
  return ok;
}
function finding(id, severity, detail) {
  findings.push({ id, severity, detail, at: new Date().toISOString() });
  process.stdout.write(`FINDING ${id} [${severity}] ${detail}\n`);
}
function block(area, why, owner) {
  blockers.push({ area, why, needs_signoff_from: owner });
}

const tmpRoots = [];
function tempRoot(prefix) {
  // 保持临时目录名无空格，避免 Windows 路径解析歧义。
  const root = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(root);
  return root;
}
function cleanup() {
  for (const root of tmpRoots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows 句柄未释放时保留在 %TEMP%（不写仓库）；清理失败不影响断言结论。
    }
  }
}

// ── 知识包加载（已构建产物；缺失则如实阻塞） ───────────────────────────────
const libPath = join(ROOT, 'packages', 'platform-knowledge', 'lib', 'index.js');
let knowledge;
if (existsSync(libPath)) {
  knowledge = await import(pathToFileURL(libPath).href);
} else {
  block('platform-knowledge lib 未构建', 'packages/platform-knowledge/lib/index.js 缺失，演练无法加载', '工程（npm run build）');
  failures.push('platform-knowledge lib missing');
}
const {
  KnowledgeService,
  KnowledgeStore,
  createApprovedAbstractionChecker,
  readSnapshot,
  verifySnapshotDigest,
} = knowledge ?? {};

// 固定手写合成白名单（与被测输入、事故与模型输出无关）。
const SAFE_ABSTRACTIONS = Object.freeze({
  generic: {
    applicability: ['Synthetic H07-02 drill records only'],
    method: 'Apply the synthetic H07-02 drill transformation',
    validationStrategy: 'synthetic h07-02 claim',
    limitations: ['Not a real clinical rule'],
    syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
    version: '1.0.0',
  },
});
const checker = knowledge
  ? createApprovedAbstractionChecker(Object.values(SAFE_ABSTRACTIONS).map((abstraction) => ({ abstraction, topics: [] })))
  : undefined;
const safeSeed = (knowledgeId) => ({
  knowledgeId,
  topics: [],
  cardMeta: null,
  abstraction: structuredClone(SAFE_ABSTRACTIONS.generic),
});
const writeContext = (ctx) => ({
  pluginId: ctx.pluginId,
  ...(ctx.orgId !== undefined ? { orgId: ctx.orgId } : {}),
  ...(ctx.region !== undefined ? { region: ctx.region } : {}),
});

const PLUGIN = 'h0702-plugin';
const TENANT = { orgId: 'org-a', region: 'cn' };
const ctx = { pluginId: PLUGIN, orgId: TENANT.orgId, region: TENANT.region };
const manager = { actorId: 'release:h0702-drill', kind: 'operator', orgId: TENANT.orgId, region: TENANT.region };

/** 合成候选 → 独立 Validator 主体激活（不绕过 claims/coverage）。 */
async function activate(service, id, name = 'generic') {
  const captured = service.capture(writeContext(ctx), safeSeed(id));
  service.registerValidator(PLUGIN, {
    id: `suite-${id}`,
    version: '1.0.0',
    knowledgeIds: [id],
    coverage: [{ knowledgeId: id, candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  const validator = { actorId: `exec:${id}`, kind: 'validator', orgId: TENANT.orgId, region: TENANT.region };
  const receipt = await service.validate(ctx, id, captured.revision, `suite-${id}`, validator);
  return { record: service.get(ctx, id, captured.revision), receipt };
}

// ── 1. 撤权即时生效（withdrawRelease） ─────────────────────────────────────
async function revocationByWithdrawal() {
  if (!knowledge) return;
  const root = tempRoot('h0702-revoke-we-');
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path, { safetyChecker: checker });
  try {
    const active = await activate(service, 'h0702.revoke.k1');
    if (active.receipt.state !== 'ACTIVE') {
      record('R-01', '合成知识经独立 Validator 激活', false, `state=${active.receipt.state}`);
      return;
    }
    const published = service.publishRelease(manager, {
      pluginId: PLUGIN,
      audience: `org:${TENANT.orgId}`,
      entries: [{ knowledgeId: active.record.knowledgeId, revision: active.record.revision }],
      expectedVersion: 0,
    });
    const before = readSnapshot(path, ctx);
    const beforeVisible = Boolean(
      before && before.total === 1 &&
      before.records[0].knowledgeId === active.record.knowledgeId &&
      before.records[0].revision === active.record.revision &&
      verifySnapshotDigest(before),
    );
    record('R-01', '发布指针生效：readSnapshot 能看到该 ACTIVE 条目（摘要可复算）', beforeVisible,
      `pointerVersion=${published.pointer.version} total=${before?.total} digest=${before?.snapshotDigest?.slice(0, 12)}`);

    const withdrawn = service.withdrawRelease(manager, published.release.releaseId, 'H07-02 synthetic drill revocation', 'OTHER');
    const after = readSnapshot(path, ctx);
    const afterEmpty = Boolean(after && after.total === 0 && after.records.length === 0);
    record('R-02', 'withdrawRelease 后 readSnapshot 立即不再返回该条目（无缓存）', afterEmpty && withdrawn.entries.length === 1,
      `entries=${withdrawn.entries.length} afterTotal=${after?.total} afterDigest=${after?.snapshotDigest?.slice(0, 12)}`);

    // 活库仍是 ACTIVE：证明快照没有回落到活库（否则 after 会仍是 1 条）
    const liveStillActive = service.search(ctx, { limit: 100 }).items.some((item) => item.knowledgeId === active.record.knowledgeId);
    record('R-03', '撤权后未回落活库：活库 ACTIVE 仍在，但受管快照不再注入', liveStillActive && afterEmpty,
      `liveActive=${liveStillActive} managedSnapshotTotal=${after?.total}`);

    // 新实例（无进程内缓存）读取同一路径同样为空
    const fresh = new KnowledgeService(path, { safetyChecker: checker });
    try {
      const freshSnap = readSnapshot(path, ctx);
      record('R-04', '新服务实例读取同一库同样不再返回（撤销事实落库，非进程内缓存）',
        Boolean(freshSnap && freshSnap.total === 0), `freshTotal=${freshSnap?.total}`);
    } finally {
      fresh.close();
    }

    // 撤回台账逐条留痕，可追溯复算
    const store = new KnowledgeStore(path);
    try {
      const ledger = store.releaseWithdrawal(active.record.knowledgeId, active.record.revision);
      record('R-05', '撤回台账逐条失效并留痕（可追溯复算）',
        Boolean(ledger && ledger.releaseId === published.release.releaseId && ledger.code === 'OTHER'),
        `ledger=${JSON.stringify(ledger)}`);
    } finally {
      store.close();
    }

    // 撤回条目不因重新发布复发
    service.publishRelease(manager, {
      pluginId: PLUGIN,
      audience: `org:${TENANT.orgId}`,
      entries: [{ knowledgeId: active.record.knowledgeId, revision: active.record.revision }],
      expectedVersion: 1,
    });
    const republished = readSnapshot(path, ctx);
    record('R-06', '重新发布不复活撤回正文（撤回台账持续生效）',
      Boolean(republished && republished.total === 0), `total=${republished?.total}`);
  } finally {
    service.close();
  }
}

// ── 2. 撤权即时生效（setState REVOKED） ────────────────────────────────────
async function revocationByState() {
  if (!knowledge) return;
  const root = tempRoot('h0702-revoke-state-');
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path, { safetyChecker: checker });
  try {
    const active = await activate(service, 'h0702.revoke.k2');
    const published = service.publishRelease(manager, {
      pluginId: PLUGIN,
      audience: `org:${TENANT.orgId}`,
      entries: [{ knowledgeId: active.record.knowledgeId, revision: active.record.revision }],
      expectedVersion: 0,
    });
    const before = readSnapshot(path, ctx);
    record('R-07', 'REVOKED 前：发布指针快照包含该条目',
      Boolean(before && before.total === 1 && before.records[0].knowledgeId === active.record.knowledgeId),
      `pointerVersion=${published.pointer.version} total=${before?.total}`);

    service.setState(ctx, active.record.knowledgeId, active.record.revision, 'REVOKED', 'H07-02 synthetic state revocation');
    const after = readSnapshot(path, ctx);
    // 指针仍存在但清单条目全部失效 → 失败关闭（undefined），绝不回活库 ACTIVE。
    const afterBlocked = after === undefined || after.total === 0;
    record('R-08', 'setState(REVOKED) 后 readSnapshot 立即不再返回（无缓存，失败关闭或空快照）',
      afterBlocked, `after=${after === undefined ? 'undefined(失败关闭)' : `total=${after.total}`}`);

    const liveRevoked = service.search(ctx, { states: ['REVOKED'], limit: 100 }).items.some((item) => item.knowledgeId === active.record.knowledgeId);
    record('R-09', 'REVOKED 事实保留在活库（可审计），但受管快照不注入', liveRevoked && afterBlocked,
      `liveRevoked=${liveRevoked}`);
  } finally {
    service.close();
  }
}

// ── 3. 坏指针失败关闭 ──────────────────────────────────────────────────────
async function badPointer() {
  if (!knowledge) return;
  const root = tempRoot('h0702-badptr-');
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path, { safetyChecker: checker });
  try {
    // 活库里先放一条 ACTIVE：若实现回落活库，就会错误返回它。
    const live = await activate(service, 'h0702.badptr.live');
    const before = readSnapshot(path, ctx);
    record('BP-00', '坏指针对照：无指针时活库 ACTIVE 正常可读',
      Boolean(before && before.total === 1 && before.records[0].knowledgeId === live.record.knowledgeId),
      `liveTotal=${before?.total}`);

    const db = new DatabaseSync(path);
    try {
      const insertPointer = db.prepare(
        'INSERT INTO knowledge_release_pointers(plugin_id,org_id,region,release_id,version,updated_at) VALUES(?,?,?,?,1,?)',
      );
      const insertRelease = db.prepare(
        'INSERT INTO knowledge_releases(release_id,plugin_id,org_id,region,audience,entries,manifest_digest,approver,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      );
      // BP-01：指针指向的发布存在，但清单条目是不存在的知识
      insertPointer.run(PLUGIN, TENANT.orgId, TENANT.region, 'release-missing-entry', new Date().toISOString());
      insertRelease.run(
        'release-missing-entry', PLUGIN, TENANT.orgId, TENANT.region, 'review',
        JSON.stringify([{ knowledgeId: 'h0702.never-exists', revision: 1, contentDigest: 'x'.repeat(64) }]),
        'digest-missing-entry', 'operator', 'CURRENT', new Date().toISOString(),
      );
    } finally {
      db.close();
    }
    const missingEntry = readSnapshot(path, ctx);
    record('BP-01', '坏指针（清单条目不存在）→ readSnapshot undefined，不回活库 ACTIVE',
      missingEntry === undefined, `result=${missingEntry === undefined ? 'undefined' : `total=${missingEntry.total} records=${JSON.stringify(missingEntry.records)}`}`);

    // 换成摘要不匹配的指针（仍指向真实存在的活库条目）
    const db2 = new DatabaseSync(path);
    try {
      db2.prepare("UPDATE knowledge_releases SET entries=? WHERE release_id='release-missing-entry'")
        .run(JSON.stringify([{ knowledgeId: live.record.knowledgeId, revision: live.record.revision, contentDigest: 'y'.repeat(64) }]));
    } finally {
      db2.close();
    }
    const digestMismatch = readSnapshot(path, ctx);
    record('BP-02', '坏指针（内容摘要不匹配）→ readSnapshot undefined，不读活库 ACTIVE',
      digestMismatch === undefined, `result=${digestMismatch === undefined ? 'undefined' : `total=${digestMismatch.total}`}`);

    // 额外探针（不计入通过项）：指针存在但 release 行缺失——计划 §10 第 4 点要求“故意损坏指针不能退回 LIVE”。
    const db3 = new DatabaseSync(path);
    try {
      db3.prepare("UPDATE knowledge_release_pointers SET release_id='release-row-absent' WHERE plugin_id=? AND org_id=? AND region=?")
        .run(PLUGIN, TENANT.orgId, TENANT.region);
    } finally {
      db3.close();
    }
    const danglingPointer = readSnapshot(path, ctx);
    if (danglingPointer !== undefined && danglingPointer.total > 0) {
      finding(
        'F-DANGLING-POINTER',
        'ENGINEERING_DEFECT',
        `发布指针行的 release_id 指向缺失的 knowledge_releases 行时，readSnapshot 回落活库 ACTIVE（total=${danglingPointer.total}）。` +
        '这与计划 §10 第 4 点“故意损坏指针不能退回 LIVE”不符；需在 snapshot-readonly 中把“指针存在但 release 缺失”改为失败关闭（null），' +
        '并把该情形纳入回归测试。本探针独立于指定子项，如实记录为 FINDING，不冒充通过。',
      );
      probe('BP-03', '悬空指针（指针行存在、release 行缺失）应失败关闭（附加探针）', false,
        `total=${danglingPointer.total}，回落活库 ACTIVE → F-DANGLING-POINTER`);
    } else {
      probe('BP-03', '悬空指针（指针行存在、release 行缺失）失败关闭（附加探针）', true, 'undefined（失败关闭）');
    }
  } finally {
    service.close();
  }
}

// ── 4. 灾备恢复：复用 scripts/drill-backup-restore.cjs ─────────────────────
function drillScript() {
  if (SKIP_DRILL) {
    record('DR-00', '外部 DR 演练（drill-backup-restore.cjs）', true, 'skipped by --skip-drill');
    return { skipped: true };
  }
  const drillEvidence = join(tempRoot('h0702-drill-evidence-'), 'evidence');
  mkdirSync(drillEvidence, { recursive: true });
  const nodeDir = dirname(process.execPath);
  const env = {
    ...process.env,
    PATH: `${nodeDir}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
  };
  const result = spawnSync(process.execPath, ['scripts/drill-backup-restore.cjs', '--evidence', drillEvidence], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
    timeout: 5 * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const exitCode = result.status ?? 1;
  record('DR-01', '备份→校验→篡改拒绝→恢复→对账演练退出码为 0', exitCode === 0,
    `exit=${exitCode}${result.error ? ` error=${result.error.message}` : ''}`);

  const timelinePath = join(drillEvidence, 'timeline.ndjson');
  const summaryPath = join(drillEvidence, 'summary.json');
  let timeline = [];
  let summary = undefined;
  try {
    timeline = readFileSync(timelinePath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    /* 缺失在下方断言中体现 */
  }
  try {
    summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  } catch {
    /* 同上 */
  }
  const passSteps = timeline.filter((entry) => entry.status === 'PASS');
  const failSteps = timeline.filter((entry) => entry.status === 'FAIL');
  record('DR-02', '演练时间线完整（≥10 个 PASS 步骤、0 个 FAIL、summary.ok=true）',
    Boolean(summary && summary.ok === true && passSteps.length >= 10 && failSteps.length === 0),
    `steps=${timeline.length} pass=${passSteps.length} fail=${failSteps.length} summaryOk=${summary?.ok}`);

  // 把时间线与摘要复制进本票证据目录，保证证据可追溯（原临时目录结束即删）。
  let copiedTimeline = null;
  if (timeline.length) {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    copiedTimeline = join(EVIDENCE_DIR, 'drill-timeline.ndjson');
    writeFileSync(copiedTimeline, timeline.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8');
    if (summary) writeFileSync(join(EVIDENCE_DIR, 'drill-summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
  return {
    exitCode,
    evidenceDir: drillEvidence,
    timelinePath: copiedTimeline ?? timelinePath,
    sourceTimelinePath: timelinePath,
    summary,
    steps: timeline.length,
    pass: passSteps.length,
    fail: failSteps.length,
    tail: output.split(/\r?\n/).filter(Boolean).slice(-4),
  };
}

// ── 5. 审计链在恢复后仍可验证 ──────────────────────────────────────────────
async function auditChainAfterRestore() {
  if (!knowledge) return;
  const root = tempRoot('h0702-audit-');
  const path = join(root, 'knowledge.sqlite');
  const service = new KnowledgeService(path, { safetyChecker: checker });
  let sourceHead;
  let sourceChain;
  let sourceSnapshot;
  try {
    const active = await activate(service, 'h0702.audit.k1');
    const second = await activate(service, 'h0702.audit.k2');
    const published = service.publishRelease(manager, {
      pluginId: PLUGIN,
      audience: `org:${TENANT.orgId}`,
      entries: [
        { knowledgeId: active.record.knowledgeId, revision: active.record.revision },
        { knowledgeId: second.record.knowledgeId, revision: second.record.revision },
      ],
      expectedVersion: 0,
    });
    // 撤回整批，再发布一条新清单——让快照非空且链上有多种操作，恢复后可逐条复算。
    service.withdrawRelease(manager, published.release.releaseId, 'H07-02 synthetic audit revocation');
    const third = await activate(service, 'h0702.audit.k3');
    service.publishRelease(manager, {
      pluginId: PLUGIN,
      audience: `org:${TENANT.orgId}`,
      entries: [{ knowledgeId: third.record.knowledgeId, revision: third.record.revision }],
      expectedVersion: 1,
    });
    service.setState(ctx, active.record.knowledgeId, active.record.revision, 'REVOKED', 'H07-02 synthetic audit state change');

    sourceChain = service.verifyAuditChain();
    sourceHead = service.auditChainHead();
    sourceSnapshot = readSnapshot(path, ctx);
    record('AC-01', '备份前审计链连续（只验不造）', sourceChain.chainValid === true && sourceChain.total > 0 && sourceChain.breaks.length === 0,
      `total=${sourceChain.total} head=${sourceHead.headHash?.slice(0, 12)} legacyRows=${sourceChain.legacyRows} snapshotTotal=${sourceSnapshot?.total}`);

    // 知识库一致备份（生产同款 VACUUM INTO），再字节级恢复。
    const backupPath = join(root, 'backup', 'knowledge.sqlite');
    mkdirSync(dirname(backupPath), { recursive: true });
    service.backup(backupPath);
    const backupBytes = readFileSync(backupPath);
    const restoredPath = join(root, 'restore', 'knowledge.sqlite');
    mkdirSync(dirname(restoredPath), { recursive: true });
    copyFileSync(backupPath, restoredPath);
    record('DR-03', '知识库一致备份与恢复字节级一致（sha256）',
      sha256(backupBytes) === sha256(readFileSync(restoredPath)),
      `backup=${sha256(backupBytes).slice(0, 12)} restored=${sha256(readFileSync(restoredPath)).slice(0, 12)} bytes=${backupBytes.length}`);

    // 恢复副本上用新实例验证审计链与数据。
    const restoredService = new KnowledgeService(restoredPath, { safetyChecker: checker });
    try {
      const restoredChain = restoredService.verifyAuditChain();
      const restoredHead = restoredService.auditChainHead();
      record('AC-02', '恢复后审计链连续且链头一致（事件数/链头 hash/无断点）',
        restoredChain.chainValid === true &&
          restoredChain.breaks.length === 0 &&
          restoredChain.total === sourceChain.total &&
          restoredHead.headHash === sourceHead.headHash &&
          restoredHead.headSequence === sourceHead.headSequence,
        `valid=${restoredChain.chainValid} total=${restoredChain.total}/${sourceChain.total} breaks=${restoredChain.breaks.length} headMatch=${restoredHead.headHash === sourceHead.headHash}`);

      const restoredSnapshot = readSnapshot(restoredPath, ctx);
      record('AC-03', '恢复后知识快照与备份前逐字节一致（摘要相等、条数相等、条目身份相同）',
        Boolean(restoredSnapshot && sourceSnapshot &&
          restoredSnapshot.snapshotDigest === sourceSnapshot.snapshotDigest &&
          restoredSnapshot.total === sourceSnapshot.total &&
          JSON.stringify(restoredSnapshot.records) === JSON.stringify(sourceSnapshot.records)),
        `snapshot=${restoredSnapshot?.snapshotDigest?.slice(0, 12)}/${sourceSnapshot?.snapshotDigest?.slice(0, 12)} total=${restoredSnapshot?.total}/${sourceSnapshot?.total} recordsMatch=${JSON.stringify(restoredSnapshot?.records) === JSON.stringify(sourceSnapshot?.records)}`);

      const restoredLive = restoredService.search(ctx, { states: ['REVOKED'], limit: 100 });
      record('AC-04', '恢复后检索与治理事实一致（REVOKED 可见性可与源库对账）',
        restoredLive.total === service.search(ctx, { states: ['REVOKED'], limit: 100 }).total,
        `revoked=${restoredLive.total}`);
    } finally {
      restoredService.close();
    }

    // 篡改恢复副本一条审计事件的 details（模拟“恢复后被改”），链校验必须检出断点；不改原备份。
    const tamperService = new KnowledgeService(restoredPath, { safetyChecker: checker });
    try {
      const rows = tamperService.auditExport();
      if (rows.length > 0) {
        const target = rows[0];
        const db = new DatabaseSync(restoredPath);
        try {
          db.prepare('UPDATE knowledge_events SET details=? WHERE sequence=?')
            .run(JSON.stringify({ tampered: true }), target.sequence);
        } finally {
          db.close();
        }
        const tamperedChain = tamperService.verifyAuditChain();
        record('AC-05', '恢复后篡改审计事件可被 verifyAuditChain 检出（链校验不是空转）',
          tamperedChain.chainValid === false && tamperedChain.breaks.length >= 1,
          `valid=${tamperedChain.chainValid} breaks=${tamperedChain.breaks.length}`);
      } else {
        record('AC-05', '恢复后篡改审计事件可被 verifyAuditChain 检出（链校验不是空转）', false, 'auditExport 为空，无法构造篡改');
      }
    } finally {
      tamperService.close();
    }
  } finally {
    service.close();
  }
}

// ── 6. 主流程 ──────────────────────────────────────────────────────────────
let headCommit = null;
{
  const rev = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (rev.status === 0) headCommit = rev.stdout.trim();
}

process.stdout.write(`H07-02 撤权与灾备演练 · 基线 ${headCommit ?? 'unknown'} · 证据目录 ${relative(ROOT, EVIDENCE_DIR) || EVIDENCE_DIR}\n`);

await revocationByWithdrawal();
await revocationByState();
await badPointer();
const drill = drillScript();
await auditChainAfterRestore();

// 真实环境 / 真实受众 / 运营窗口的阻塞项（如实列出）
block('RPO / RTO 实测', '本演练只证明合成库可备份、校验、恢复与对账；真实目标的备份周期、恢复时长（RTO）、可接受丢失量（RPO）必须在目标环境实测并由 Ops 记录', 'ops');
block('真实受众撤权', '撤权即时生效以合成租户 org-a/cn 验证；真实试点受众的门禁、租约、在途 Run 与外部副作用核对须在目标域执行', 'pilot_owner / ops');
block('试点退出指标与反馈', '培训记录、反馈渠道、退出/取消/未知结局指标、试点窗口与到期停止须由项目方/QA 签署', 'pilot_owner / qa_authority');
block('真实宿主与版本范围一致性', 'PILOT_APPROVED 必须与 BUSINESS_QC_VERIFIED 同适用范围、同版本、同期间；本演练为合成制品与工作树证据，不是受控冻结版本', 'qa_authority');
block('灾备恢复后的审计留痕归档', '恢复后审计链连续已由合成库证明；真实环境的审计导出、保留期限与受控归档位置须 Ops/QA 登记', 'ops / qa_authority');

// 附加工程缺陷（不冒充通过）：计入 findings，同样列入 blockers 供修复跟踪。
if (findings.length) {
  block('工程缺陷：悬空发布指针回落活库', '指针行的 release_id 指向缺失的 knowledge_releases 行时 readSnapshot 回落活库 ACTIVE（见 findings F-DANGLING-POINTER）；计划 §10 要求故意损坏指针不得退回 LIVE，须修复后纳入回归', '工程');
}

// 证据落盘
mkdirSync(EVIDENCE_DIR, { recursive: true });
const counted = subitems;
const allCountedPass = counted.every((item) => item.status === 'PASS');
const generatedAt = new Date().toISOString();
const evidence = {
  schema: 'dsh.h07-02-revoke-dr-drill/1',
  ticket: 'H07-02',
  title: '限定试点与撤权灾备（工程演练）',
  evidenceLevel: 'ENGINEERING_VERIFIED (synthetic)',
  generatedAt,
  baseline: { commit: headCommit, note: '证据基于当前工作树与合成夹具；受控试点须按冻结制品 digest 另行签署' },
  dataBoundary: '仅合成夹具；未读真实临床正文、.runtime 项目内容、生产知识 SQLite、凭据；未启动真实宿主。',
  subitems,
  probes,
  findings,
  drill,
  signoffs: { pilot_owner: null, qa_authority: null, ops: null },
  blockers,
  engineering_all_pass: allCountedPass,
  exit_code: allCountedPass ? 0 : 1,
};
writeFileSync(join(EVIDENCE_DIR, 'revoke-drill.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

cleanup();

process.stdout.write(`\n== H07-02 revoke & DR drill: ${counted.filter((i) => i.status === 'PASS').length}/${counted.length} subitems PASS · findings ${findings.length} · blockers ${blockers.length} ==\n`);
process.stdout.write(`证据：${relative(ROOT, join(EVIDENCE_DIR, 'revoke-drill.json'))}${drill?.timelinePath ? ` · 时间线 ${relative(ROOT, drill.timelinePath)}` : ''}\n`);
process.stdout.write('签署栏保持 null：pilot_owner / qa_authority / ops（本脚本不生成 PILOT_APPROVED）\n');
if (failures.length) process.stdout.write(`FAILED: ${failures.join('; ')}\n`);
process.exitCode = allCountedPass ? 0 : 1;
