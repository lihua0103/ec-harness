#!/usr/bin/env node
// ============================================================================
// scripts/clinical-qc-readiness.mjs — H07-01「项目资格与独立 QC」工程就绪包
//
// 这个脚本只做**工程可执行部分**，绝不生成 `BUSINESS_QC_VERIFIED`：
//   1) 盘点并实跑仓库内已有的 QC/验证/回归/评分能力，逐个记录退出码与关键输出行；
//   2) 生成 QC 验证矩阵骨架（KQF / 锁定测试与金标 / 失败定义与可追溯复算 / 待签栏位）；
//   3) 生成 qc-readiness.json（工具清单、工程证据、签署栏 null、阻塞项如实列出）；
//   4) 用合成夹具以断言验证隔离能力：跨租户/跨项目检索与快照返回空、
//      evidence 模块对未授权引用给出结构化拒绝；
//   5) 全部工程断言通过退出 0，任一失败退出 1。
//
// 数据边界（计划 §12）：
//   - 只读仓库源码/脚本/合成夹具；不读真实临床正文、.runtime 项目内容、生产知识库、凭据；
//   - 不启动真实宿主、不改生产 profile、不提交/推送 git；
//   - 合成数据只存在于 mkdtemp 临时目录并在结束时删除。
//
// 用法：
//   PG_BIN=... node scripts/linux-pg-drill.mjs qc  # Linux 工程演练专用，单独证据，不签署
//   node scripts/lib/isolated-pg.cjs node scripts/clinical-qc-readiness.mjs                # 实跑全部工具 + 生成证据（退出码即结论）
//   node scripts/lib/isolated-pg.cjs node scripts/clinical-qc-readiness.mjs --skip-tools   # 跳过外部工具实跑（只做隔离断言与证据骨架）
//   node scripts/clinical-qc-readiness.mjs --list-tools   # 只列出可复用工具清单（不运行）
//   node scripts/lib/isolated-pg.cjs node scripts/clinical-qc-readiness.mjs --evidence <dir>  # 指定证据目录（默认 evidence/h07-01）
// ============================================================================

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { requireDrillPg } from './lib/clinical-drill-pg.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const argValue = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const EVIDENCE_DIR = resolve(argValue('evidence') ?? join(ROOT, 'evidence', 'h07-01'));
const SKIP_TOOLS = flag('skip-tools');
const LIST_ONLY = flag('list-tools');
const LINUX_DRILL = flag('linux-drill');

// ── 0. 可复用 QC 工具清单（逐项实跑，记录退出码与关键行） ───────────────────
// selftest/只读优先：不使用会产生业务副作用或读取真实证据的入口。
const TOOLS = [
  {
    id: 'verify-all',
    role: '根验证聚合门（包 verify / 脚本门 / 原型 verify）',
    command: ['node', ['scripts/verify-all.cjs']],
    mode: 'full-gate',
    keyLine: /verification commands passed/,
    caveat: '聚合门耗时长（每个包完整 verify + 测试）；本轮以子工具单独实跑为主，不重复跑整门。',
    runsInReadiness: false,
  },
  {
    id: 'verify-knowledge-golden',
    role: '知识金标召回（KA15 golden：种子导入后按 query/facet 召回、no-hit 诚实、跨插件隔离）',
    command: ['node', ['scripts/verify-knowledge-golden.mjs', ...(LINUX_DRILL ? ['--linux-drill'] : [])]],
    mode: 'readonly',
    keyLine: /tests (\d+)/,
  },
  {
    id: 'accept-knowledge-roles',
    role: 'A01–A16 按真实角色场景的合成验收入口（PASS/FAIL/BLOCKED/NOT_RUN 分列）',
    command: ['node', ['scripts/accept-knowledge-roles.mjs']],
    mode: 'synthetic',
    keyLine: /A01–A16: PASS=/,
  },
  {
    id: 'dvp-eval-90',
    role: 'DVP 独立评分协议（评分端母本隔离、行键匹配、精确分数、阈值只占位）',
    command: ['node', ['scripts/dvp-eval-90.mjs', '--selftest']],
    mode: 'selftest',
    keyLine: /selftest — \d+\/\d+ checks passed/,
  },
  {
    id: 'dvp-column-regression-harness',
    role: 'KT-5 列回归 harness（写回栅栏：只统计当批摘要匹配的回执）',
    command: ['node', ['scripts/dvp-column-regression-harness.mjs', '--selftest']],
    mode: 'selftest',
    keyLine: /PASS \d+\/\d+ checks/,
  },
  {
    id: 'dvp-arm-comparison',
    role: 'FR-004 双臂对照（OFF 空快照 / ON 绑定快照 / 同输入同模型同评分器 / 独立评分）',
    command: ['node', ['scripts/dvp-arm-comparison.mjs']],
    mode: 'synthetic',
    keyLine: /"verifyAll": true/,
  },
  {
    id: 'dvp-round-comparison',
    role: 'DVP 轮末三口径比对器（差异集合与守护线）',
    command: ['node', ['scripts/dvp-round-comparison.mjs', '--selftest']],
    mode: 'selftest',
    keyLine: /round-comparison selftest passed/,
  },
  {
    id: 'dvp-training-cleanup',
    role: 'DVP 轮末清理与归档序列（先归档后清理）',
    command: ['node', ['scripts/dvp-training-cleanup.mjs', '--selftest']],
    mode: 'selftest',
    keyLine: /cleanup selftest/,
  },
  {
    id: 'verify-applications',
    role: '插件 application.json → 控制面登记 → 回读 ACTIVE（合成控制面临时库）',
    command: ['node', ['scripts/verify-applications.mjs']],
    mode: 'synthetic',
    keyLine: /applications registered/,
  },
  {
    id: 'verify-knowledge-coverage',
    role: '知识智能体发布覆盖门禁（managed 插件分母全覆盖，pending 发布阻断）',
    command: ['node', ['scripts/verify-knowledge-coverage.mjs']],
    mode: 'readonly',
    keyLine: /coverage \d+\/\d+ managed plugins/,
  },
  {
    id: 'check-development-standard',
    role: '开发标准检查（跨插件互引、包边界、绕过 exports、ratchet 基线）',
    command: ['node', ['scripts/check-development-standard.mjs']],
    mode: 'readonly',
    keyLine: /DEVELOPMENT STANDARD CHECK (PASSED|FAILED)/,
  },
  {
    id: 'check-development-standard-selftest',
    role: '开发标准检查器的自测（检出能力本身可信）',
    command: ['node', ['scripts/check-development-standard.mjs', '--self-test']],
    mode: 'selftest',
    keyLine: /SELF-TEST PASSED/,
  },
  {
    id: 'fixtures-s1-qc-verify',
    role: 'D19 独立 QC 评分模板与程序资产（模板留空、三态不计通过、D13 摘要绑定）',
    command: ['node', ['fixtures/s1-qc/verify.mjs']],
    mode: 'readonly',
    keyLine: /RESULT: PASS/,
  },
  {
    id: 'fixtures-s1-pilot-verify',
    role: 'D13 冻结夹具（DVP/Listing 期望、盲测答案分离、摘要冻结）',
    command: ['node', ['fixtures/s1-pilot/verify.mjs']],
    mode: 'readonly',
    keyLine: /RESULT: PASS/,
  },
  {
    id: 'fixtures-s1-rehearsal-verify',
    role: 'D24 稽查轨迹彩排夹具（程序问题记录与盲访问记录完整性）',
    command: ['node', ['fixtures/s1-rehearsal/verify.mjs']],
    mode: 'readonly',
    keyLine: /RESULT: PASS/,
  },
  {
    id: 'fixtures-s1-listing-rerun-verify',
    role: 'Listing 换批复跑夹具（候选摘要与实装套件的绑定校验）',
    command: ['node', [LINUX_DRILL ? 'scripts/verify-listing-linux.mjs' : 'fixtures/s1-listing-rerun/verify.mjs']],
    mode: 'readonly',
    keyLine: /RESULT: (PASS|FAIL)/,
  },
  // drill-backup-restore 备份恢复演练已随 SQLite 退役批删除（2026-12-13）；
  // H07-02 复用同一演练，恢复验证由 PG 备份演练承担：scripts/pg-dump-backup.mjs
  // （pg_dump 备份 + 文件/内容双摘要校验，篡改拒绝见 pg-dump-backup.test.mjs）；
  // 其 --verify 需连接 PG 且依赖既有备份目录，不在本包离线执行范围，落点见 H07-02 票。
  // ── 已声明但不在本包执行的工具（相邻票 / 需要真实环境）────────────────────
  // 列出来是为了让 QC 看到完整覆盖面与缺口，避免"没列=没要求"的误读。
  {
    id: 'rc-reverify',
    role: 'H04-03 独立 RC 复验的工程部分（依赖闭包、制品摘要复算、R0–R6/A10–A16 三态分类）',
    command: ['node', ['scripts/rc-reverify.mjs', '--verify']],
    mode: 'adjacent-ticket',
    keyLine: /VERIFY/,
    declarativeOnly: true,
    reason: '写入 evidence/h04-03 并整跑 freeze-rc-manifest（含全包 verify，约 45 分钟）；属 H04-03 票，不叠加到本包。',
  },
  {
    id: 'freeze-rc-manifest',
    role: 'D32 RC 冻结清单生成与复算（制品目录摘要、上游版本、冻结时间）',
    command: ['node', ['scripts/freeze-rc-manifest.cjs', '--verify']],
    mode: 'adjacent-ticket',
    keyLine: /VERIFY OK/,
    declarativeOnly: true,
    reason: '复算会重跑全仓 verify 与四包测试；属 RC 冻结活动，须在受控冻结窗口执行，不在 QC 就绪包里重复。',
  },
  {
    id: 'accept-enterprise-harness',
    role: 'H 工单验收入口（证据封套与 PASS/FAIL/BLOCKED/NOT_RUN 分列）',
    command: ['node', ['scripts/accept-enterprise-harness.mjs', '--case', 'H07-01', '--fixture', 'synthetic']],
    mode: 'adjacent-ticket',
    keyLine: /accept-enterprise-harness:/,
    declarativeOnly: true,
    reason: '只读本票签署状态；H07-01 在签署完成前固定 NOT_RUN（本包不改变该判定）。',
  },
  {
    id: 'live-e2e-suite',
    role: '需要真实宿主的端到端验证（workbench-live-e2e / ui-live-verify / platform-worker-e2e / dsh-smoke / sdk-minimal-e2e）',
    command: ['node', ['scripts/workbench-live-e2e.mjs']],
    mode: 'needs-environment',
    keyLine: /PASS|FAIL/,
    declarativeOnly: true,
    reason: '需已部署宿主、凭据与真实项目域；计划 §12 禁止在本包启动真实宿主，故只声明不执行。',
  },
  {
    id: 'rc-drills-adjacent',
    role: 'H05-01/H05-02 限域与发布分档演练（autonomy-rollout-drill / release-staging-drill）',
    command: ['node', ['scripts/release-staging-drill.mjs']],
    mode: 'adjacent-ticket',
    keyLine: /ok|PASS/,
    declarativeOnly: true,
    reason: '属 H05 票的发布策略/受众演练；其结论由 H05 证据承担，本包不重复也不代签。',
  },
];

if (LIST_ONLY) {
  for (const tool of TOOLS) {
    process.stdout.write(`${tool.id}\t${tool.mode}\t${tool.command[0]} ${tool.command[1].join(' ')}\t${tool.role}\n`);
  }
  process.exit(0);
}

// ── 1. 结果收集与输出辅助 ──────────────────────────────────────────────────
let databaseMode;
let linux;
function checkDatabase() {
  if (LINUX_DRILL) {
    const identity = linux.requireLinuxDrillPg();
    if (identity.operation !== (SKIP_TOOLS ? 'qc-isolation' : 'qc')) throw new Error('Wrong engineering task');
    return identity.mode;
  }
  if (process.env.CLINICAL_DRILL_OUT !== undefined || process.env.CLINICAL_DRILL_LEASE_ID !== undefined)
    throw new Error('Missing explicit engineering mode');
  return requireDrillPg();
}
try {
  if (LINUX_DRILL) {
    linux = {
      ...await import('./lib/linux-drill-pg.mjs'),
      ...await import('./lib/clinical-qc-linux.mjs'),
    };
  }
  databaseMode = checkDatabase();
  if (LINUX_DRILL) linux.createLinuxQcDirectory(ROOT, process.env.CLINICAL_DRILL_OUT, EVIDENCE_DIR);
}
catch {
  console.error('CLINICAL_DRILL_ISOLATED_PG_REQUIRED');
  process.exit(2);
}
const startedAt = new Date().toISOString();
const checks = [];      // 断言级结果（隔离能力）
const toolRuns = [];    // 外部工具实跑结果
const engineeringEvidence = [];
const findings = [];    // 工具级核查发现，失败仍阻断退出
const blockers = [];
const failures = [];

function recordCheck(id, title, ok, detail) {
  checks.push({ id, title, status: ok ? 'PASS' : 'FAIL', detail, at: new Date().toISOString() });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${id} ${title}${detail ? ` — ${detail}` : ''}\n`);
  if (!ok) failures.push(`${id} ${title}`);
  return ok;
}
function recordEvidence(id, kind, detail) {
  engineeringEvidence.push({ id, kind, detail, at: new Date().toISOString() });
}
function finding(id, severity, detail) {
  findings.push({ id, severity, detail, at: new Date().toISOString() });
  process.stdout.write(`FINDING ${id} [${severity}] ${detail}\n`);
}
function block(area, why, owner) {
  blockers.push({ area, why, needs_signoff_from: owner });
}

const childEnv = (() => {
  const env = { ...process.env };
  // 保证子进程 node 与当前解释器一致（Windows PATH 引号问题由调用方 shell 处理）。
  const nodeDir = dirname(process.execPath);
  env.PATH = `${nodeDir}${process.platform === 'win32' ? ';' : ':'}${env.PATH ?? ''}`;
  return env;
})();

function runTool(tool) {
  if (tool.id === 'verify-all') {
    return { skipped: true, reason: tool.caveat };
  }
  if (tool.declarativeOnly) {
    return { skipped: true, reason: tool.reason, declarativeOnly: true };
  }
  const [executable, toolArgs] = tool.command;
  const started = Date.now();
  if (LINUX_DRILL) {
    try { checkDatabase(); }
    catch { return { exitCode: 2, durationMs: 0, keyOutputLines: [], tailLines: ['Linux drill identity expired.'] }; }
  }
  const result = spawnSync(executable === 'node' ? process.execPath : executable, toolArgs, {
    cwd: ROOT,
    encoding: 'utf8',
    env: childEnv,
    timeout: 10 * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const lines = output.split(/\r?\n/).filter(Boolean);
  const keyLines = lines.filter((line) => tool.keyLine?.test(line)).slice(0, 3);
  const complete = !LINUX_DRILL ||
    ((tool.id !== 'fixtures-s1-listing-rerun-verify' || linux.validD31Output(lines)) &&
     (tool.id !== 'verify-knowledge-golden' || linux.validGoldenOutput(lines)));
  return {
    // 信号退出时 status 为空。不可将中断作通过，也不能把所有夹具异常都归为摘要漂移。
    exitCode: (result.status === 0 && (!complete || result.error)) ? 1 : result.status ?? 1,
    ...(LINUX_DRILL ? { processExit: result.status, outputComplete: complete } : {}),
    ...(result.signal ? { signal: result.signal } : {}),
    ...(tool.id === 'fixtures-s1-listing-rerun-verify' &&
      lines.some(line => line.includes('[FAIL] 引擎模块摘要不符')) ? { moduleDigestMismatch: true } : {}),
    durationMs: Date.now() - started,
    keyOutputLines: keyLines,
    tailLines: lines.slice(-3),
    error: result.error ? String(result.error.message ?? result.error) : undefined,
    command: `node ${toolArgs.join(' ')}`,
    cwd: 'repository root',
  };
}

// ── 2. 隔离能力断言（合成数据） ──────────────────────────────────────────────
// 动态导入已构建的知识包产物；若尚未构建（lib 缺失）则如实记为阻塞，不伪造 PASS。
const libPath = join(ROOT, 'packages', 'platform-knowledge', 'lib', 'index.js');
const canImportLib = existsSync(libPath);
let knowledge = undefined;
if (canImportLib) {
  knowledge = await import(pathToFileURL(libPath).href);
} else {
  block('platform-knowledge lib 未构建', 'packages/platform-knowledge/lib/index.js 缺失，隔离断言无法加载', '工程（npm run build）');
  failures.push('platform-knowledge lib missing');
}

// 固定合成白名单：与包内测试同款的手写合成抽象，不从被测输入派生。
const SAFE_ABSTRACTIONS = Object.freeze({
  generic: {
    applicability: ['Synthetic H07-01 records only'],
    method: 'Apply the synthetic H07-01 transformation',
    validationStrategy: 'synthetic h07-01 claim',
    limitations: ['Not a real clinical rule'],
    syntheticCases: [{ input: 'alpha', expected: 'alpha' }],
    version: '1.0.0',
  },
  second: {
    applicability: ['Synthetic H07-01 records only'],
    method: 'Apply the synthetic H07-01 transformation, second variant',
    validationStrategy: 'synthetic h07-01 claim two',
    limitations: ['Not a real clinical rule'],
    syntheticCases: [{ input: 'beta', expected: 'beta' }],
    version: '1.0.1',
  },
});

function syntheticHarness() {
  if (!knowledge) return undefined;
  const {
    KnowledgeService, KnowledgeStore,
    createApprovedAbstractionChecker,
    readSnapshot,
    verifySnapshotDigest,
    reconcileCitations,
    digest,
  } = knowledge;
  const checker = createApprovedAbstractionChecker(
    Object.values(SAFE_ABSTRACTIONS).map((abstraction) => ({ abstraction, topics: [] })),
  );
  const safeSeed = (knowledgeId, name = 'generic') => ({
    knowledgeId,
    topics: [],
    cardMeta: null,
    abstraction: structuredClone(SAFE_ABSTRACTIONS[name]),
  });
  return { KnowledgeService, KnowledgeStore, createApprovedAbstractionChecker, readSnapshot, verifySnapshotDigest, reconcileCitations, digest, checker, safeSeed };
}

const tmpRoots = [];
function tempRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(root);
  return root;
}
const cleanup = () => {
  for (const root of tmpRoots) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // Windows 上仍被句柄占用时保留临时目录（只在 %TEMP% 下；不写仓库），不把清理失败当断言失败。
    }
  }
};

/** 激活一条受限合成抽象：capture → registerValidator → validate(kind=validator)。
 *  写入上下文只含可信租户字段（pluginId/orgId/region），projectId 只出现在读取/快照上下文。 */
async function activate(h, service, ctx, id, name) {
  const writeContext = { pluginId: ctx.pluginId };
  if (ctx.orgId !== undefined) writeContext.orgId = ctx.orgId;
  if (ctx.region !== undefined) writeContext.region = ctx.region;
  const captured = service.capture(writeContext, h.safeSeed(id, name));
  service.registerValidator(ctx.pluginId, {
    id: `suite-${id}`,
    version: '1',
    knowledgeIds: [id],
    coverage: [{ knowledgeId: id, candidateDigest: captured.contentDigest, claims: [...captured.claims] }],
    cases: [
      { id: 'pos', group: 'positive', input: 1, expected: 1 },
      { id: 'neg', group: 'negative', input: 2, expected: 2 },
      { id: 'bnd', group: 'boundary', input: 3, expected: 3 },
    ],
    execute: async (_record, testCase) => testCase.input,
  });
  const validator = { actorId: `exec:${id}`, kind: 'validator', orgId: ctx.orgId, region: ctx.region };
  return service.validate(ctx, id, captured.revision, `suite-${id}`, validator);
}

async function isolationAssertions() {
  const h = syntheticHarness();
  if (!h) return;
  const { KnowledgeService, KnowledgeStore, readSnapshot, verifySnapshotDigest, reconcileCitations, checker, digest } = h;

  // ── A. 跨租户 / 跨项目检索返回空 ─────────────────────────────────────────
  {
    const path = join(tempRoot('h0701-iso-'), 'knowledge');
    const service = new KnowledgeService(path, { safetyChecker: checker });
    try {
      const orgA = { pluginId: 'h0701-plugin', orgId: 'org-a', region: 'cn' };
      const orgB = { pluginId: 'h0701-plugin', orgId: 'org-b', region: 'cn' };
      const actA = await activate(h, service, orgA, 'h0701.neighbor-org');
      const actB = await activate(h, service, orgB, 'h0701.other-org');
      const listA = service.search(orgA, { limit: 100 });
      const listB = service.search(orgB, { limit: 100 });
      const idsA = listA.items.map((item) => item.knowledgeId);
      const idsB = listB.items.map((item) => item.knowledgeId);
      recordCheck(
        'ISO-01',
        '跨租户检索不泄漏（org-a 不见 org-b 的 ACTIVE 知识，反之亦然）',
        !idsA.includes('h0701.other-org') && !idsB.includes('h0701.neighbor-org') && listA.total === 1 && listB.total === 1,
        `org-a=${JSON.stringify(idsA)} org-b=${JSON.stringify(idsB)} total(a/b)=${listA.total}/${listB.total} 激活=${actA.state}/${actB.state}`,
      );

      // 直接 ID 越权：必须 KNOWLEDGE_NOT_FOUND（结构化拒绝，不返回正文）
      let directBlocked = false;
      let directCode = '';
      try {
        service.get(orgA, 'h0701.other-org');
      } catch (error) {
        directBlocked = true;
        directCode = error instanceof Error ? error.message : String(error);
      }
      recordCheck('ISO-02', '跨租户直接 ID 读取失败关闭（返回 KNOWLEDGE_NOT_FOUND，不掩蔽为成功）', directBlocked && directCode === 'KNOWLEDGE_NOT_FOUND', `code=${directCode}`);

      // 跨租户快照：org-a 快照只含自己的条目；独立 PG 连接 readSnapshot 也是租户过滤后的集合
      const snapA = service.snapshot(orgA, 'run-iso-a');
      const snapB = service.snapshot(orgB, 'run-iso-b');
      const snapStore = new KnowledgeStore(path);
      let diskSnapA, diskSnapB;
      try {
        diskSnapA = readSnapshot(snapStore.getConnection(), orgA);
        diskSnapB = readSnapshot(snapStore.getConnection(), orgB);
      } finally { snapStore.close(); }
      recordCheck(
        'ISO-03',
        '跨租户快照互不包含（service 与只读 readSnapshot 两条入口一致）',
        snapA.records.length === 1 && snapB.records.length === 1 &&
          snapA.records[0].knowledgeId === 'h0701.neighbor-org' &&
          snapB.records[0].knowledgeId === 'h0701.other-org' &&
          diskSnapA.total === 1 && diskSnapB.total === 1 &&
          verifySnapshotDigest(diskSnapA) && verifySnapshotDigest(diskSnapB),
        `snapA=${snapA.records.map((r) => r.knowledgeId)} snapB=${snapB.records.map((r) => r.knowledgeId)} digestOk=${verifySnapshotDigest(diskSnapA)}/${verifySnapshotDigest(diskSnapB)}`,
      );
      recordEvidence('ISO-01..03', 'isolation', {
        method: 'KnowledgeService.capture+validate 合成激活 → search/get/snapshot 跨租户断言',
        result: '跨租户列表/直接读取/快照均不互见',
      });

      // ── B. 跨项目：plugin 域知识对任意项目可见是设计语义，项目域知识按 projectId 隔离。
      // 用 KnowledgeStore 直接写入“边界前存量”项目行（与包内隔离测试同一手法），验证读侧隔离。
      const storePath = join(tempRoot('h0701-proj-'), 'knowledge');
      const service2 = new KnowledgeService(storePath, { safetyChecker: checker });
      try {
        const store = new knowledge.KnowledgeStore(storePath);
        try {
          const legacyProjectDraft = (id, projectId, orgId) => ({
            knowledgeId: id, scope: 'project', pluginId: 'h0701-plugin', projectId, orgId, region: 'cn',
            kind: 'technical_method', title: 'Synthetic project method', problemSignal: 'p', cause: 'c', method: 'm',
            scenarios: [], edc: [], topics: ['h0701'], preconditions: ['p'], notApplicable: ['n'],
            counterexamples: ['c'], sources: ['s'], claims: ['synthetic h07-01 claim'],
          });
          for (const [id, project] of [['h0701.proj-p1', 'P-1'], ['h0701.proj-p2', 'P-2']]) {
            const record = store.insert(legacyProjectDraft(id, project, 'org-a'), 0);
            store.setState(record.knowledgeId, record.revision, 'ACTIVE', { seeded: true });
          }
        } finally {
          store.close();
        }
        // 让 service2 重新读取（store 连接已关闭，同一文件对新实例可见）
        const p1 = { pluginId: 'h0701-plugin', projectId: 'P-1', orgId: 'org-a', region: 'cn' };
        const p2 = { pluginId: 'h0701-plugin', projectId: 'P-2', orgId: 'org-a', region: 'cn' };
        const searchP1 = service2.search(p1, { limit: 100 });
        const searchP2 = service2.search(p2, { limit: 100 });
        const idsP1 = searchP1.items.map((item) => item.knowledgeId);
        const idsP2 = searchP2.items.map((item) => item.knowledgeId);
        const snapStore = new KnowledgeStore(storePath);
        let snapP1, snapP2;
        try {
          snapP1 = readSnapshot(snapStore.getConnection(), p1);
          snapP2 = readSnapshot(snapStore.getConnection(), p2);
        } finally { snapStore.close(); }
        recordCheck(
          'ISO-04',
          '跨项目隔离：P-1 上下文看不到 P-2 的项目知识（检索与快照两条路径）',
          !idsP1.includes('h0701.proj-p2') && !idsP2.includes('h0701.proj-p1') &&
            snapP1.total === 1 && snapP2.total === 1 &&
            snapP1.records[0].knowledgeId === 'h0701.proj-p1' &&
            snapP2.records[0].knowledgeId === 'h0701.proj-p2',
          `searchP1=${JSON.stringify(idsP1)} searchP2=${JSON.stringify(idsP2)} snapP1=${snapP1.records.map((r) => r.knowledgeId)} snapP2=${snapP2.records.map((r) => r.knowledgeId)}`,
        );
        recordEvidence('ISO-04', 'isolation', {
          method: '存量项目行写入临时库（KnowledgeStore）→ search/readSnapshot 跨项目断言',
          result: '项目域知识只对所属 projectId 上下文可见',
        });
      } finally {
        service2.close();
      }
    } finally {
      service.close();
    }
  }

  // ── C. evidence 模块：未授权引用返回结构化拒绝，而不是记成「采纳」 ─────────
  {
    const path = join(tempRoot('h0701-evidence-'), 'knowledge');
    const service = new KnowledgeService(path, { safetyChecker: checker });
    try {
      const ctx = { pluginId: 'h0701-plugin', projectId: 'P-E', orgId: 'org-a', region: 'cn' };
      await activate(h, service, ctx, 'h0701.cited');
      await activate(h, service, ctx, 'h0701.uncited');
      const snapshot = service.snapshot(ctx, 'run-evidence');
      const refs = Object.fromEntries(snapshot.records.map((ref) => [ref.knowledgeId, ref]));

      // 引用「不在本次快照」的知识 → rejected: NOT_IN_SNAPSHOT（结构化，不抛异常、不记成采纳）
      const citeResult = service.cite(ctx, 'run-evidence', snapshot, [
        { knowledgeId: refs['h0701.cited'].knowledgeId, revision: refs['h0701.cited'].revision, contentDigest: refs['h0701.cited'].contentDigest },
        { knowledgeId: 'h0701.not-in-snapshot', revision: 1 },
      ]);
      const recorded = citeResult.recorded.map((ref) => ref.knowledgeId);
      const rejected = citeResult.rejected;
      const persisted = () => service.citations(ctx, 'run-evidence');
      const beforeRetry = persisted().length;
      const { knowledgeId, revision, contentDigest } = refs['h0701.cited'];
      const retry = () => service.cite(ctx, 'run-evidence', snapshot, [{ knowledgeId, revision, contentDigest }]);
      const valid = retry();
      const duplicate = retry();
      const ledger = persisted();
      recordCheck(
        'EV-01',
        '混合批次整批拒绝，重提合法引用只记一次，重复提交可核对',
        recorded.length === 0 && beforeRetry === 0 && rejected.length === 2 &&
          rejected.some(ref => ref.knowledgeId === 'h0701.not-in-snapshot' && ref.reason === 'NOT_IN_SNAPSHOT') &&
          rejected.some(ref => ref.knowledgeId === knowledgeId && ref.reason === 'BATCH_REJECTED') &&
          valid.recorded.length === 1 && valid.recorded[0].knowledgeId === knowledgeId && !valid.rejected.length &&
          !duplicate.recorded.length && !duplicate.rejected.length && duplicate.existing.length === 1 &&
          duplicate.existing[0].knowledgeId === knowledgeId && ledger.length === 1 && ledger[0].knowledgeId === knowledgeId,
        `recorded=${JSON.stringify(recorded)} rejected=${JSON.stringify(rejected)} beforeRetry=${beforeRetry} retry=${valid.recorded.length} existing=${duplicate.existing.length} persisted=${ledger.length}`,
      );

      // 摘要不匹配 → DIGEST_MISMATCH（同一条知识也不能用错误摘要冒充）
      const wrongDigest = service.cite(ctx, 'run-evidence-2', snapshot, [
        { knowledgeId: refs['h0701.cited'].knowledgeId, revision: refs['h0701.cited'].revision, contentDigest: 'f'.repeat(64) },
      ]);
      recordCheck(
        'EV-02',
        'cite 对摘要不匹配的引用拒绝（DIGEST_MISMATCH），不写引用台账',
        wrongDigest.recorded.length === 0 && wrongDigest.rejected.length === 1 && wrongDigest.rejected[0].reason === 'DIGEST_MISMATCH',
        `recorded=${wrongDigest.recorded.length} rejected=${JSON.stringify(wrongDigest.rejected)}`,
      );

      // reconcileCitations：实际返回 vs 最终引用对账，未知引用单列、未引用单列
      const returnedRefs = snapshot.records.map(({ knowledgeId, revision, contentDigest }) => ({ knowledgeId, revision, contentDigest }));
      const fakeRef = { knowledgeId: 'h0701.fabricated', revision: 9, contentDigest: digest('fabricated') };
      const reconciled = reconcileCitations(returnedRefs, [refs['h0701.cited'], fakeRef]);
      recordCheck(
        'EV-03',
        'reconcileCitations 把未出现在实际返回中的引用归入 unknown（不冒称采纳）',
        reconciled.cited.length === 1 && reconciled.cited[0].knowledgeId === 'h0701.cited' &&
          reconciled.unknown.length === 1 && reconciled.unknown[0].knowledgeId === 'h0701.fabricated' &&
          reconciled.uncited.length === 1 && reconciled.uncited[0].knowledgeId === 'h0701.uncited',
        `cited=${reconciled.cited.map((r) => r.knowledgeId)} unknown=${reconciled.unknown.map((r) => r.knowledgeId)} uncited=${reconciled.uncited.map((r) => r.knowledgeId)}`,
      );

      // 跨租户快照冒用：boundSnapshot 拒绝与调用方上下文不一致的快照
      let mismatchBlocked = false;
      let mismatchCode = '';
      try {
        service.cite({ ...ctx, orgId: 'org-b' }, 'run-evidence', snapshot, [refs['h0701.cited']]);
      } catch (error) {
        mismatchBlocked = true;
        mismatchCode = error instanceof Error ? error.message : String(error);
      }
      recordCheck(
        'EV-04',
        '跨租户复用他人快照被拒绝（KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH）',
        mismatchBlocked && mismatchCode === 'KNOWLEDGE_SNAPSHOT_CONTEXT_MISMATCH',
        `code=${mismatchCode}`,
      );
      recordEvidence('EV-01..04', 'evidence', {
        method: 'cite/reconcileCitations 对未授权与跨租户引用断言',
        result: '未授权引用进入 rejected/unknown，绝不写成采纳',
      });

      // searchPinned evidence：撤回/不可见条目进入 evidence.excluded，status 不再是 BOUND
      const pinned = service.searchPinned(ctx, snapshot, { limit: 100 });
      recordCheck(
        'EV-05',
        'searchPinned 的 evidence 结构可区分 BOUND/DEGRADED（returned 与 excluded 分列，摘要带快照 digest）',
        pinned.evidence.status === 'BOUND' && pinned.evidence.returned.length === 2 &&
          pinned.evidence.snapshot.digest === snapshot.snapshotDigest && pinned.evidence.excluded.length === 0,
        `status=${pinned.evidence.status} returned=${pinned.evidence.returned.length} excluded=${pinned.evidence.excluded.length} digest=${pinned.evidence.snapshot.digest.slice(0, 12)}`,
      );
    } finally {
      service.close();
    }
  }
}

// ── 3. QC 矩阵骨架（markdown） ──────────────────────────────────────────────
function buildQcMatrix({ toolResults, isolationResults }) {
  const toolRows = TOOLS.filter((tool) => tool.id !== 'verify-all')
    .map((tool) => {
      const run = toolResults.find((entry) => entry.id === tool.id);
      const status = run
        ? run.registryStatus === 'STALE_FIXTURE_FINDING'
          ? `exit=${run.exitCode} (FINDING: 需受控再冻结)`
          : run.declarativeOnly
            ? `declared-only（${tool.mode}）`
            : run.skipped
              ? 'skipped'
              : `exit=${run.exitCode}`
        : 'not-run';
      const key = run?.keyOutputLines?.[0] ? run.keyOutputLines[0].trim().slice(0, 120) : (run?.reason ?? '—');
      return `| \`${tool.command[1].join(' ')}\` | ${tool.role} | ${tool.mode} | ${status} | ${key.replace(/\|/g, '/').slice(0, 120)} |`;
    })
    .join('\n');

  const assertionRows = isolationResults
    .map((check) => `| ${check.id} | ${check.title} | ${check.status} | ${String(check.detail).replace(/\|/g, '/').slice(0, 140)} |`)
    .join('\n');

  return `# H07-01 · QA 验证矩阵骨架（QC 就绪包，待独立 QC 填写）

> **性质**：本文件是**工程生成的骨架**，不是已批准的质量文件、验证报告或放行依据。
> 所有 \`____\` 必须由具名独立主体（与生成者分离）从受控来源填写并签署；工程侧不得代填。
> 编号与口径来源：计划 §10（关键质量因素 / 锁定测试 / 金标留出 / 失败定义 / 偏差 / 审计轨迹 / 可追溯复算）、
> \`docs/DEV-D06-QA-TRACEABILITY.md\`（CQF-DVP-* / CQF-LST-* / TH-xx）、\`docs/DEV-D19-QC-PROGRAM.md\`（QC-01/02/03）。
> 生成时间：${startedAt} · 基线提交：${headCommit ?? 'unknown'} · 数据边界：仅合成夹具，无真实临床正文/真实项目库/生产知识库。

## 0. 签署栏（每行独立签署；不得合并为一次签）

| 栏位 | 值 |
|---|---|
| qc_owner | \`____\` |
| independent_reviewer | \`____\` |
| date | \`____\` |
| scope（项目 / 用途 / 版本 / 期间） | \`____\` |
| 签名依据（受控文件编号/版本） | \`____\` |

## 1. 关键质量因素（KQF）— 待 QC 按项目适用法规与 SOP 裁剪

| KQF ID | 质量因素 | 失效影响 | 适用性（项目/地区） | 来源（CTL/RQ） | qc_owner | independent_reviewer | date |
|---|---|---|---|---|---|---|---|
| KQF-01 | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| KQF-02 | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| KQF-03 | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| KQF-04 | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| KQF-05 | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |

> 候选 KQF 清单（工程建议，QC 可采纳或改写；采纳后必须落到上表并签名）：
> CQF-DVP-01 来源可追溯 · CQF-DVP-02 条件一致性 · CQF-DVP-03 单位与阈值 · CQF-DVP-04 边界与例外 ·
> CQF-DVP-05 条目覆盖可对账 · CQF-DVP-07 未知显式化 · CQF-DVP-10 输入批次身份 ·
> CQF-LST-01 批次身份 · CQF-LST-02 关键业务键 · CQF-LST-03 规则命中可复现 · CQF-LST-04 空结果与边界 ·
> CQF-LST-05 独立复跑一致 · CQF-LST-06 输出覆盖与行数 · CQF-LST-07 旧批次不覆盖。详见 DEV-D06 §3。

## 2. 锁定测试 / 金标 / 留出集

| 层 | 锁定测试（不可变工具，含 digest） | 金标 / 留出集（冻结夹具或受控样本） | 阈值登记（TH-xx，留空待签） | 证据位置 | qc_owner | independent_reviewer | date |
|---|---|---|---|---|---|---|---|
| DVP 规则 | \`____\` | \`fixtures/s1-pilot\`（合成冻结）→ 真实金标须 QC 另行登记 \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| Listing 换批 | \`____\` | \`fixtures/s1-listing-rerun\`（合成）→ 真实留出须 QC 另行登记 \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| 独立复算 | \`____\`（QC-02 独立 R 复跑） | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| 独立评分 | \`scripts/dvp-eval-90.mjs\` 母本隔离自测 \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| 盲测 | \`____\`（期间禁读 blind/） | \`fixtures/s1-pilot/blind\`（合成） | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |

## 3. 失败定义 / 偏差记录 / 可追溯复算

| 项 | 定义（待 QC 签署） | 记录方式 | 复算方法（命令 + 输入 digest + 期望值） | qc_owner | independent_reviewer | date |
|---|---|---|---|---|---|---|
| 关键遗漏（critical miss） | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| 虚构（fabrication） | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| 欠证（缺证据引用） | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| 偏差（deviation） | \`____\` | 偏差台账编号 \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| 审计轨迹 | \`____\` | \`verifyAuditChain\` 链断点 \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| 可追溯复算 | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| QC-01（DVP 逐条） | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| QC-02（Listing 独立复跑） | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |
| QC-03（换版不继承） | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` | \`____\` |

## 4. 可复用 QC 工具清单（本次实跑结果，工程证据，不等于 QC 结论）

| 命令 | 覆盖能力 | 模式 | 本次退出码 | 关键输出行 |
|---|---|---|---|---|
${toolRows}

> \`scripts/verify-all.cjs\` 为完整聚合门（各包 verify + 脚本门 + 原型 verify），耗时较长，本轮不重复整跑；
> 其子工具在上表逐个实跑。\`scripts/accept-enterprise-harness.mjs\` 中 H07-01/H07-02 仍为 NOT_RUN：
> 本文件与同目录 JSON 只把「工程侧证据已前置」，签署完成前不得改判 PASS。

## 5. 隔离与证据能力断言（合成数据，工程验证）

| 断言 | 内容 | 结果 | 详情 |
|---|---|---|---|
${assertionRows}

## 5.1 已知欠账（FINDING，不冒充通过）

${findings.length
    ? findings.map((entry) => `- **${entry.id}** [${entry.severity}]：${entry.detail}`).join('\n')
    : '- 未检测到引擎摘要漂移。工具执行情况以实跑记录为准。'}

## 6. 仍缺项（必须由真实环境 / 真实项目 / 独立人员提供，工程侧无法代替）

${blockers.map((entry, index) => `${index + 1}. **${entry.area}**：${entry.why}（需签署/提供方：${entry.needs_signoff_from}）`).join('\n') || '（见下方 blockers 列表）'}

## 7. 签署后处理（与 docs/H-SIGNOFF-REGISTER-20261205.md §四 一致）

1. 签署人在 \`evidence/h07-01/\` 下新增 \`signoff.json\`：\`{ ticket: 'H07-01', decision: 'ACCEPTED', scope, signer, role, date, evidence_ref }\`。
2. 将 \`scripts/accept-enterprise-harness.mjs\` 中 H07-01 的 \`run\` 改为读取该文件并校验 \`decision === 'ACCEPTED'\`、\`signer\` 非空且非生成者。
3. 重跑 \`node scripts/accept-enterprise-harness.mjs --case H07-01 --fixture synthetic\` 才可转 PASS。
   在此之前 H07-01 **保持 NOT_RUN**（计划的强制要求，不是遗漏）。
`;
}

// ── 4. 主流程 ──────────────────────────────────────────────────────────────
let headCommit = null;
{
  const rev = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  if (rev.status === 0) headCommit = rev.stdout.trim();
}

process.stdout.write(`H07-01 QC 就绪包 · 基线 ${headCommit ?? 'unknown'} · 证据目录 ${relative(ROOT, EVIDENCE_DIR) || EVIDENCE_DIR}\n`);

if (!SKIP_TOOLS) {
  for (const tool of TOOLS) {
    const run = runTool(tool);
    const entry = { id: tool.id, role: tool.role, mode: tool.mode, command: `${tool.command[0]} ${tool.command[1].join(' ')}`, ...run };
    toolRuns.push(entry);
    if (run.skipped) {
      process.stdout.write(`SKIP ${tool.id} — ${run.reason}\n`);
      continue;
    }
    const ok = entry.exitCode === 0;
    if (!ok && entry.moduleDigestMismatch) {
      // 冻结夹具与引擎模块摘要不一致：这是「受控再冻结欠账」，如实记为 FINDING，不冒充 PASS。
      entry.registryStatus = 'STALE_FIXTURE_FINDING';
      finding('F-LISTING-DIGEST', 'FIXTURE_RECONTROL_DEBT',
        '已检测到引擎摘要不一致，须按变更流程复核。其余错误独立核查。');
    }
    process.stdout.write(`${ok ? 'PASS' : 'FAIL'} TOOL ${tool.id} exit=${entry.exitCode} ${entry.durationMs}ms — ${entry.keyOutputLines[0]?.trim() ?? entry.tailLines[0]?.trim() ?? ''}\n`);
    if (!ok) failures.push(`tool ${tool.id} exit=${entry.exitCode}`);
  }
} else {
  process.stdout.write('SKIP all external tools (--skip-tools)\n');
}

try {
  if (LINUX_DRILL) checkDatabase();
  await isolationAssertions();
  if (LINUX_DRILL) checkDatabase();
} catch {
  recordCheck('ISO-RUNTIME', '隔离断言执行异常，未完成的检查不得视为通过', false, 'ISOLATION_EXECUTION_FAILED');
  block('隔离验证未完整执行', '检查临时数据库、知识库构建和隔离断言的运行环境', '工程');
}

// 工程侧工具失败 → 阻塞项（不冒充通过）
if (toolRuns.some((run) => !run.skipped && run.exitCode !== 0)) {
  block('可复用 QC 工具实跑失败', '至少一个仓库内验证/评分工具非零退出；需工程修复后重跑本包', '工程');
}
if (findings.length) {
  block(
    '冻结夹具受控再冻结欠账',
    'fixtures/s1-listing-rerun 的引擎模块摘要与当前 plugins/dm-listing/src 不一致；须按夹具变更控制流程重算摘要、更新 MANIFEST 并复核，之后才能作为 QC 证据。',
    '工程（夹具维护者）+ business_qc（复核）',
  );
}

// 真实环境 / 真实项目 / 独立人员的阻塞项（如实列出，不猜测）
block('真实项目资格与适用法规/SOP', 'QA 须按项目设计核对适用地区 GCP、ICH E6(R3) 与公司获准 SOP/WI，并登记附件适用性；仓库无受控 SOP 来源', 'qa_authority');
block('真实金标 / 留出集 / 盲测样本', '现有金标与评分模板均为合成冻结夹具（fixtures/s1-pilot、s1-qc）；真实项目金标、留出与盲测样本必须由项目方/QC 提供并冻结', 'business_qc');
block('独立人员复算（QC-01/02/03）', '独立复算要求与生成者分离的具名人员、真实输入与受控环境；工程侧只能提供可复跑工具与合成演练', 'business_qc / independent_reviewer');
block('真实制品 digest 与不可变工件', 'BUSINESS_QC_VERIFIED 须按固定制品 digest 签署；本轮证据基于工作树（有未提交改动），不是受控冻结制品', 'qa_authority');
block('受控验证许可与签署记录', '§10 要求 QC 使用不可变工件、独立人员、合成/真实两套证据与 QA 认可的签署记录；签署主体与受控文件编号未登记', 'qa_authority');

const isolationChecks = checks;
const isolationPassed = checks.length === 9 && checks.every(check => check.status === 'PASS');
const toolsPassed = !SKIP_TOOLS && toolRuns.some(run => !run.skipped)
  && (!LINUX_DRILL || new Set(toolRuns.filter(run => !run.skipped).map(run => run.id)).size === 15)
  && toolRuns.every(run => run.skipped || run.exitCode === 0);
const engineeringAllPass = failures.length === 0 && isolationPassed && toolsPassed;
// --skip-tools 只报告隔离检查，退出 0 不代表执行了全部工具。
const exitCode = failures.length === 0 && isolationPassed && (toolsPassed || SKIP_TOOLS) ? 0 : 1;

// ── 5. 写证据 ──────────────────────────────────────────────────────────────
if (!LINUX_DRILL) mkdirSync(EVIDENCE_DIR, { recursive: true });
const generatedAt = new Date().toISOString();
const readiness = {
  schema: LINUX_DRILL ? 'dsh.linux-engineering.qc-readiness/1' : 'dsh.h07-01-qc-readiness/1',
  ticket: 'H07-01',
  title: '项目资格与独立 QC（工程就绪包）',
  evidenceLevel: engineeringAllPass ? 'ENGINEERING_VERIFIED (synthetic)'
    : exitCode ? 'ENGINEERING_FAILED (synthetic)' : 'ISOLATION_ONLY (synthetic)',
  databaseMode,
  productionReady: false,
  generatedAt,
  baseline: { commit: headCommit, worktreeDirty: null, note: '证据基于当前工作树；受控冻结制品须以 digest 单独签署' },
  reusable_tools: TOOLS.map((tool) => ({
    id: tool.id,
    role: tool.role,
    mode: tool.mode,
    command: `node ${tool.command[1].join(' ')}`,
    ...(tool.borrowedBy ? { borrowedBy: tool.borrowedBy } : {}),
    runsInReadiness: tool.id !== 'verify-all' && !tool.declarativeOnly,
    ...(tool.caveat ? { caveat: tool.caveat } : {}),
    ...(tool.declarativeOnly ? { declarativeOnly: true, reason: tool.reason } : {}),
    lastRun: toolRuns.find((run) => run.id === tool.id) ?? null,
  })),
  engineering_evidence: [
    ...engineeringEvidence,
    {
      id: 'TOOLS',
      kind: 'tooling',
      detail: {
        executed: toolRuns.filter((run) => !run.skipped).map((run) => ({
          id: run.id,
          exitCode: run.exitCode,
          durationMs: run.durationMs,
          ...(run.registryStatus ? { registryStatus: run.registryStatus } : {}),
        })),
        skipped: toolRuns.filter((run) => run.skipped).map((run) => run.id),
        allPassed: toolsPassed,
      },
    },
    {
      id: 'ISOLATION',
      kind: 'assertions',
      detail: { checks: isolationChecks, allPassed: isolationPassed },
    },
  ],
  findings,
  signoffs: { business_qc: null, qa_authority: null },
  blockers,
  engineering_all_pass: engineeringAllPass,
  exit_code: exitCode,
};
function saveEvidence(name, contents) {
  if (!LINUX_DRILL) return writeFileSync(join(EVIDENCE_DIR, name), contents, 'utf8');
  linux.writeLinuxEvidence(ROOT, process.env.CLINICAL_DRILL_OUT, EVIDENCE_DIR, name, contents);
}
saveEvidence('qc-readiness.json', JSON.stringify(readiness, null, 2) + '\n');
const matrix = buildQcMatrix({ toolResults: toolRuns, isolationResults: isolationChecks });
saveEvidence('qc-matrix.md', LINUX_DRILL
  ? '# Linux 合成工程复验（不可用作正式验收或签署）\n\n' + matrix.split('## 7. 签署后处理')[0]
  : matrix);

// 工具原始输出样本（可追溯复算：保留每工具的关键行与尾部，不抄全文）
const toolLog = {
  schema: LINUX_DRILL ? 'dsh.linux-engineering.tool-runs/1' : 'dsh.h07-01-tool-runs/1',
  ...(LINUX_DRILL ? { databaseMode, productionReady: false } : {}),
  generatedAt,
  runs: toolRuns,
};
saveEvidence('tool-runs.json', JSON.stringify(toolLog, null, 2) + '\n');

cleanup();


process.stdout.write(`\n== H07-01 QC readiness: ${checks.filter((c) => c.status === 'PASS').length}/${checks.length} assertions PASS · tools ${toolRuns.filter((r) => !r.skipped && r.exitCode === 0).length}/${toolRuns.filter((r) => !r.skipped).length} exit=0 · blockers ${blockers.length} ==\n`);
process.stdout.write(`证据：${relative(ROOT, join(EVIDENCE_DIR, 'qc-readiness.json'))} · ${relative(ROOT, join(EVIDENCE_DIR, 'qc-matrix.md'))} · ${relative(ROOT, join(EVIDENCE_DIR, 'tool-runs.json'))}\n`);
process.stdout.write(`签署栏保持 null：business_qc / qa_authority（本脚本不生成任何通过签署）\n`);
if (failures.length) {
  process.stdout.write(`FAILED: ${failures.join('; ')}\n`);
}
process.exitCode = exitCode;
