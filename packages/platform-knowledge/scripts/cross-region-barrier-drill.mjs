// WP-21 跨区屏障合成演练：以合成数据固定文档规定的时序——源检查成功→源撤回提交→
// 目标尝试消费零正文零外发；广播延迟（权威水位领先本地）与撤回检查失联拒读；
// 反序（消费先提交）保留召回影响面与违规证据；同一输入判定可还原（deepEqual）。
// 只用 region-a / region-b 等合成标识，不含真实租户、区域或项目数据。
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const USAGE = '用法: node cross-region-barrier-drill.mjs [--evidence <目录>]；目录相对仓库根，默认 evidence/wp-21；--help 打印本用法后退出 0。';

function parseArgs(argv) {
  const options = { evidence: 'evidence/wp-21', help: false, invalid: false };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--help') options.help = true;
    else if (argv[index] === '--evidence') options.evidence = argv[(index += 1)] ?? options.evidence;
    else {
      console.error(`未知参数: ${argv[index]}`);
      options.invalid = true;
    }
  }
  return options;
}

function loadKernel() {
  createRequire(join(REPO, 'packages', 'platform-knowledge', 'package.json'))('tsx/esm/api').register();
  return import(pathToFileURL(join(REPO, 'packages', 'platform-knowledge', 'src', 'residency', 'cross-region-barrier.ts')).href);
}

// ── 合成夹具（形状与 tests/cross-region-barrier.test.mjs 一致）────────────────
const at = (second) => `2026-03-01T00:00:${String(second).padStart(2, '0')}.000Z`;
const ev = (seq, second, type, extra = {}) => ({ seq, at: at(second), type, ...extra });
const baseEntry = (patch = {}) => ({
  entryId: 'entry-synthetic-1', sourceRegion: 'region-a', targetRegion: 'region-b',
  decisionDomain: 'domain-synthetic-1', policyVersion: 3,
  approved: true, targetHoldsRight: true, targetJoinedDecisionOrder: true,
  ...patch,
});
const healthyLog = () => [
  ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }), ev(2, 2, 'TARGET_AUTH_CHANGED', { region: 'region-b', holdsRight: true }),
];

let decide;
let consumptionImpactOf;
const decideWith = (log, { entry: entryPatch, ...overrides } = {}) =>
  decide({ entry: baseEntry(entryPatch), log, at: at(30), policyVersion: 3, authorityHeadSeq: 2, ...overrides });
const inputOf = (log, { entry: entryPatch, ...overrides } = {}) => ({
  entry: baseEntry(entryPatch), log, at: at(30),
  policyVersion: overrides.policyVersion ?? 3, authorityHeadSeq: overrides.authorityHeadSeq ?? 2,
});

/** 单项期望：期望值与实际值深度相等才算通过。 */
const check = (name, expected, actual) => ({ name, expected, actual, pass: isDeepStrictEqual(expected, actual) });

/** 展开一次判定结论为逐项期望；headSeq 为期望的本地水位。 */
const verdictChecks = (verdict, code, headSeq, outbound = false) => [
  check('ok', code === 'SERVE', verdict.ok),
  check('code', code, verdict.code),
  check('bodyAllowed', code === 'SERVE', verdict.bodyAllowed),
  check('outboundAllowed', outbound, verdict.outboundAllowed),
  check('headSeq', headSeq, verdict.headSeq),
];

/** 用例组一：正常放行——默认禁外发，显式批准才允许外发。 */
function serveCases() {
  const served = decideWith(healthyLog());
  const outbound = decideWith(healthyLog(), { entry: { outboundApproved: true } });
  return [
    {
      id: 'serve',
      input: inputOf(healthyLog()),
      checks: [
        ...verdictChecks(served, 'SERVE', 2),
        check('decisionDomain', 'domain-synthetic-1', served.decisionDomain), check('policyVersion', 3, served.policyVersion),
      ],
    },
    { id: 'serve-outbound-approved', input: inputOf(healthyLog(), { entry: { outboundApproved: true } }), checks: verdictChecks(outbound, 'SERVE', 2, true) },
  ];
}

/** 用例组二：正序撤回（关闭条件）——撤回提交先于目标消费，零正文零外发，决定可还原。 */
function forwardRevocationCases() {
  const log = [
    ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }), ev(2, 2, 'REVOCATION_COMMITTED', { region: 'region-a' }),
    ev(3, 3, 'BROADCAST_DELIVERED', { region: 'region-b' }),
  ];
  const verdict = decideWith(log, { authorityHeadSeq: 3 });
  return [
    {
      id: 'forward-revocation',
      input: inputOf(log, { authorityHeadSeq: 3 }),
      checks: [
        ...verdictChecks(verdict, 'REVOCATION_COMMITTED_FIRST', 3),
        check('decisionDomain', 'domain-synthetic-1', verdict.decisionDomain), check('policyVersion', 3, verdict.policyVersion),
      ],
    },
  ];
}

/** 简单拒绝用例：延迟广播、撤回检查失联、授权三闸、策略版本不符、序号断档。 */
function denyCases() {
  const gapped = [ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }), ev(4, 2, 'BROADCAST_DELIVERED', { region: 'region-b' })];
  const cases = [];
  const denyOf = (id, code, log, overrides, headSeq = 2) => {
    const verdict = decideWith(log, overrides);
    cases.push({ id, input: inputOf(log, overrides), checks: verdictChecks(verdict, code, headSeq) });
  };
  denyOf('delayed-broadcast', 'SYNC_WATERMARK_UNTRUSTED', healthyLog(), { authorityHeadSeq: 4 });
  denyOf('check-unavailable', 'CHECK_UNAVAILABLE', healthyLog(), { authorityHeadSeq: null });
  denyOf('not-approved', 'NOT_APPROVED', healthyLog(), { entry: { approved: false } });
  denyOf('path-closed', 'PATH_CLOSED', healthyLog(), { entry: { targetJoinedDecisionOrder: false } });
  denyOf('target-no-right', 'TARGET_NO_RIGHT', healthyLog(), { entry: { targetHoldsRight: false } });
  denyOf('policy-version-mismatch', 'POLICY_VERSION_MISMATCH', healthyLog(), { policyVersion: 4 });
  // 台账序号断档：LOG_INVALID 且本地水位为 null，失败关闭。
  denyOf('log-invalid-seq-gap', 'LOG_INVALID', gapped, { authorityHeadSeq: 4 }, null);
  return cases;
}

/** 用例组三：反序（关闭条件）——消费先提交，保留召回影响面与违规证据，随后消费被拒。 */
function reverseOrderCases() {
  const log = [
    ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }), ev(2, 2, 'TARGET_AUTH_CHANGED', { region: 'region-b', holdsRight: true }),
    ev(3, 3, 'CONSUMPTION_COMMITTED', { region: 'region-b' }), ev(4, 4, 'REVOCATION_COMMITTED', { region: 'region-a' }),
    ev(5, 5, 'BROADCAST_DELIVERED', { region: 'region-b' }),
  ];
  const violationLog = [...log, ev(6, 6, 'CONSUMPTION_COMMITTED', { region: 'region-b' })];
  const impact = consumptionImpactOf(log);
  const violation = consumptionImpactOf(violationLog);
  return [
    {
      id: 'reverse-order',
      input: inputOf(log, { authorityHeadSeq: 5 }),
      checks: [
        ...verdictChecks(decideWith(log, { authorityHeadSeq: 5 }), 'REVOCATION_COMMITTED_FIRST', 5),
        check('impact.revocationSeq', 4, impact.revocationSeq),
        check('impact.toRecall', [3], [...impact.toRecall]), check('impact.afterRevocation', [], [...impact.afterRevocation]),
        check('violation.afterRevocation', [6], [...violation.afterRevocation]),
        check('subsequent.consumptionDenied', 'REVOCATION_COMMITTED_FIRST', decideWith(violationLog, { authorityHeadSeq: 6 }).code),
      ],
    },
  ];
}

/** 用例组四：同一输入判定两次结果一致（可还原）。 */
function reproducibleCases() {
  const revocationLog = [
    ev(1, 1, 'SOURCE_CHECKED', { region: 'region-a' }), ev(2, 2, 'REVOCATION_COMMITTED', { region: 'region-a' }),
    ev(3, 3, 'BROADCAST_DELIVERED', { region: 'region-b' }),
  ];
  const first = decideWith(revocationLog, { authorityHeadSeq: 3 });
  const second = decideWith(revocationLog, { authorityHeadSeq: 3 });
  return [
    {
      id: 'reproducible-decision',
      input: inputOf(revocationLog, { authorityHeadSeq: 3 }),
      checks: [
        check('verdict.deepEqual', true, isDeepStrictEqual(first, second)),
        check('impact.deepEqual', true, isDeepStrictEqual(consumptionImpactOf(revocationLog), consumptionImpactOf(revocationLog))),
      ],
    },
  ];
}

/** 全部用例：条数即退出码的核对基准。 */
function buildCases() {
  return [...serveCases(), ...forwardRevocationCases(), ...denyCases(), ...reverseOrderCases(), ...reproducibleCases()];
}

/** 跑一例：期望全部成立才算通过。 */
function runCase(spec) {
  const pass = spec.checks.every((item) => item.pass);
  return { id: spec.id, input: spec.input, checks: spec.checks, pass };
}

/** 取当前提交号；git 不可用时为 null，不影响判定本身。 */
function gitCommitOf() {
  const result = spawnSync('git', ['-c', 'core.quotepath=off', 'rev-parse', 'HEAD'], {
    cwd: REPO, encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** 汇总证据对象；通过与否只由实际判定与期望比较得出。 */
function buildEvidence(cases, totalCount, generatedAt) {
  const passed = cases.filter((item) => item.pass).length;
  const failed = cases.length - passed;
  const ok = failed === 0 && cases.length === totalCount;
  return {
    ok, steps: cases.length, passed, failed,
    evidenceType: 'cross-region-barrier-drill',
    generatedAt,
    gitCommit: gitCommitOf(),
    environment: { node: process.version, platform: process.platform },
    cases,
    summary: { total: cases.length, passed, failed, status: ok ? 'PASS' : 'FAIL' },
    notCovered: [
      '真实区域环境（本演练仅用合成 region-a / region-b）',
      '网络分区实测（广播延迟以权威水位差模拟）',
      'ISO-02 容器 / 虚拟机隔离评估',
      '真实授权系统联动',
    ],
    signoffs: null,
  };
}

/** 时间线：每个期望一行，可按 case 还原判定过程。 */
function timelineOf(cases, generatedAt) {
  const lines = [];
  let seq = 0;
  for (const item of cases) {
    for (const itemCheck of item.checks) {
      seq += 1;
      lines.push(JSON.stringify({ seq, at: generatedAt, case: item.id, check: itemCheck.name, expected: itemCheck.expected, actual: itemCheck.actual, pass: itemCheck.pass }));
    }
  }
  return lines;
}

/** 写证据：drill-summary.json 与 drill-timeline.ndjson。 */
function writeEvidence(evidenceDir, evidence) {
  mkdirSync(evidenceDir, { recursive: true });
  writeFileSync(join(evidenceDir, 'drill-summary.json'), `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
  writeFileSync(join(evidenceDir, 'drill-timeline.ndjson'), `${timelineOf(evidence.cases, evidence.generatedAt).join('\n')}\n`, 'utf8');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || options.invalid) {
    if (options.invalid) console.error(USAGE);
    else console.log(USAGE);
    return options.invalid ? 2 : 0;
  }
  let kernel;
  try {
    kernel = await loadKernel();
  } catch (error) {
    console.error('[WP-21] 无法加载平台源码（需要 packages/platform-knowledge 下的 tsx）:', error);
    return 2;
  }
  decide = kernel.decideCrossRegionConsumption;
  consumptionImpactOf = kernel.consumptionImpactOf;
  const generatedAt = new Date().toISOString();
  const specs = buildCases();
  const cases = specs.map(runCase);
  const evidence = buildEvidence(cases, specs.length, generatedAt);
  writeEvidence(join(REPO, options.evidence), evidence);
  console.log(`[WP-21] 证据: ${join(REPO, options.evidence, 'drill-summary.json')}`);
  console.log(`[WP-21] 时间线: ${join(REPO, options.evidence, 'drill-timeline.ndjson')}`);
  console.log(`[WP-21] 结果: ${evidence.summary.status} (passed=${evidence.passed} failed=${evidence.failed} total=${evidence.steps})`);
  return evidence.ok ? 0 : 1;
}

process.exitCode = await main();
