#!/usr/bin/env node
/** 企业 Harness 全量开发计划 · 验收入口（H 工单）。
 *
 *  用法：
 *    node scripts/accept-enterprise-harness.mjs --case H01-04 --fixture synthetic
 *    node scripts/accept-enterprise-harness.mjs --all --fixture synthetic
 *    node scripts/accept-enterprise-harness.mjs --list
 *
 *  证据等级（计划 §113）：E=ENGINEERING_VERIFIED；T=ENVIRONMENT_VERIFIED；Qᴮ=BUSINESS_QC_VERIFIED；
 *  Pᴬ=PILOT_APPROVED。「E+T 表示两份独立证据」。
 *
 *  分级规则（REG-10。此前 E+T 票只凭工程侧证据就记 PASS，开发角色账号的 stage=development 签署还能把
 *  纯 T/Qᴮ 票直接翻成 PASS——部分覆盖与合成证据被改写成了 PASS）：
 *    - E：本仓库可执行的工程证据（测试/脚本/文档断言/演练），每次运行实际执行；
 *    - T/Qᴮ/Pᴬ：只能由具名主体（非开发角色账号、非 agent:/bot:/model:）以非 development 阶段、声明所证
 *      等级（levels）与对应角色（role）、附证据引用（evidence_ref）签署 evidence/<票>/signoff.json；
 *    - 开发签署（stage=development 或 dev: 账号，仅 synthetic 夹具）只说明「开发流水线已跑到可验证状态」，
 *      **不构成** T/Qᴮ/Pᴬ 证据，也不改变票的状态；
 *    - 票状态：任一等级 FAIL → FAIL；全部等级已取得 → PASS；部分取得 → PARTIAL；一项未取得 → NOT_RUN。
 *  封套给出 levels{等级→{status,expected,actual,command}}、evidenceObtained、missingLevels，
 *  「哪一级证据到了、哪一级还缺」一眼可读。合成内容不冒充临床。
 *
 *  退出码：0 = 无 FAIL（PASS/PARTIAL/NOT_RUN/BLOCKED 均可）；1 = 至少一条 FAIL 或用例异常。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const flag = (name) => args.includes(`--${name}`);
/** 证据夹具：synthetic（默认，开发/合成）或 enterprise/real（真实环境）。 */
const fixture = arg('fixture') ?? 'synthetic';

/** 开发阶段默认角色账号（与 platform-control/src/dev-accounts.ts 对齐）。
 *  只在 synthetic 夹具 + stage=development 时承认为「开发签署」；它不构成 T/Qᴮ/Pᴬ 证据（见文件头）。 */
const DEV_SIGNERS = {
  'H04-03': 'dev:qa',
  'H05-01': 'dev:publisher',
  'H05-02': 'dev:publisher',
  'H06-02': 'dev:admin',
  'H06-03': 'dev:legal',
  'H07-01': 'dev:qc',
  'H07-02': 'dev:pilot',
};

const commit = (() => {
  try { return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim(); }
  catch { return 'unknown'; }
})();

const nodeEnv = () => ({ ...process.env, PATH: `${dirname(process.execPath)}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}` });

/** 跑一个包内测试文件，返回 {status, expected, actual, command}。
 *  knowledge 包测试 import lib/ 构建产物，必须用包内 run-tests.mjs（src-loader 重定向到 src）。 */
function runTests(pkgDir, testFiles, useRunner = false) {
  // pkgDir 支持 'platform-control'（packages/ 下）与 'plugins/dm-dvp'（plugins/ 下）。
  const pkgRoot = pkgDir.includes('/') ? join(ROOT, pkgDir) : join(ROOT, 'packages', pkgDir);
  const command = `${useRunner ? 'node scripts/run-tests.mjs' : 'node tsx/dist/cli.mjs --test'} ${testFiles.join(' ')} (cwd=${pkgDir})`;
  // 文件存在性预检。Node 的 --test 对多个文件中的缺失项只打印 "Could not find" 并
  // exit 0，既不计 pass 也不计 fail——不预检就会把「测试文件不存在」判成 PASS（假绿）。
  const missing = testFiles.filter((file) => !existsSync(join(pkgRoot, 'tests', file)));
  if (missing.length > 0) {
    return {
      status: 'FAIL',
      expected: `${testFiles.join(', ')} 全绿`,
      actual: `TEST_FILE_MISSING: ${missing.join(', ')}（路径 packages|plugins/${pkgDir}/tests/）`,
      command,
    };
  }
  const executable = process.execPath;
  const argv = useRunner
    ? [join(pkgRoot, 'scripts', 'run-tests.mjs'), ...testFiles.map((f) => `tests/${f}`)]
    : [join(pkgRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '--test', ...testFiles.map((f) => join(pkgRoot, 'tests', f))];
  const result = spawnSync(executable, argv, { cwd: pkgRoot, env: nodeEnv(), encoding: 'utf8', timeout: 10 * 60_000 });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const pass = Number(/# pass (\d+)/.exec(out)?.[1] ?? /ℹ pass (\d+)/.exec(out)?.[1] ?? 0);
  const fail = Number(/# fail (\d+)/.exec(out)?.[1] ?? /ℹ fail (\d+)/.exec(out)?.[1] ?? 0);
  // 计数下限 + 完整性判据。空跑/全 skip/半途 exit 0 都不算通过。
  const unresolved = /Could not find/i.test(out);
  const properties = [
    result.status === 0 ? undefined : `exit=${result.status}`,
    result.error ? `error=${result.error.message}` : undefined,
    fail === 0 ? undefined : `fail=${fail}`,
    pass > 0 ? undefined : 'pass=0（没有测试真正执行）',
    unresolved ? '输出含 "Could not find"（有文件或匹配未解析）' : undefined,
    result.signal ? `signal=${result.signal}` : undefined,
  ].filter(Boolean);
  const status = properties.length === 0 ? 'PASS' : 'FAIL';
  return {
    status,
    expected: `${testFiles.join(', ')} 全绿（且 pass>0、无未解析文件）`,
    actual: `pass=${pass} fail=${fail} exit=${result.status}${properties.length ? ` 违反: ${properties.join(' / ')}` : ''}`,
    command,
    ...(status === 'FAIL' ? { tail: out.split('\n').slice(-25).join('\n') } : {}),
  };
}

/** 文档断言：文件存在且包含全部关键词。 */
function docContains(relPath, keywords) {
  const file = join(ROOT, relPath);
  if (!existsSync(file)) return { status: 'FAIL', expected: `${relPath} 存在`, actual: 'missing', command: `test -f ${relPath}` };
  const text = readFileSync(file, 'utf8');
  const missing = keywords.filter((k) => !text.includes(k));
  return missing.length === 0
    ? { status: 'PASS', expected: `${relPath} 含 ${keywords.join('/')}`, actual: 'ok', command: `grep ${keywords.join(' ')} ${relPath}` }
    : { status: 'FAIL', expected: `${relPath} 含 ${keywords.join('/')}`, actual: `missing: ${missing.join(',')}`, command: `grep ${keywords.join(' ')} ${relPath}` };
}

/** 工程侧脚本：退出码 0 且输出含完成标记（防空跑/半途退出/缺脚本）。 */
function runScript(relPath, { marker, expected, timeoutMs = 15 * 60_000 } = {}) {
  const script = join(ROOT, relPath);
  const command = `node ${relPath}`;
  if (!existsSync(script)) return { status: 'FAIL', expected, actual: 'SCRIPT_MISSING', command };
  const result = spawnSync(process.execPath, [script], { cwd: ROOT, env: nodeEnv(), encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const problems = [
    result.status === 0 ? undefined : `exit=${result.status}`,
    result.error ? `error=${result.error.message}` : undefined,
    result.signal ? `signal=${result.signal}` : undefined,
    marker && !marker.test(out) ? '完成标记缺失（脚本可能未跑完）' : undefined,
  ].filter(Boolean);
  return {
    status: problems.length === 0 ? 'PASS' : 'FAIL',
    expected,
    actual: problems.length === 0
      ? `exit=0 · ${out.split('\n').filter(Boolean).slice(-1)[0] ?? ''}`.trim()
      : problems.join(' / '),
    command,
    ...(problems.length ? { tail: out.split('\n').slice(-25).join('\n') } : {}),
  };
}

const notRun = (expected, actual) => ({ status: 'NOT_RUN', expected, actual, command: '(requires approved environment / independent QC / org sign-off)' });

/** 读取并校验签署记录 evidence/<票>/signoff.json。
 *  返回 state：absent（无记录）/ invalid（记录不合规）/ development（开发签署，仅 synthetic）/
 *  real（具名主体签署）。不在这里判定「够不够某一级」——那是 levelEvidence 的事。 */
function readSignoff(ticketId) {
  const signoffPath = join(ROOT, 'evidence', ticketId, 'signoff.json');
  if (!existsSync(signoffPath)) return { state: 'absent' };
  const invalid = (problems) => ({ state: 'invalid', problems });
  let signoff;
  try {
    signoff = JSON.parse(readFileSync(signoffPath, 'utf8'));
  } catch {
    return invalid([`evidence/${ticketId}/signoff.json 无法解析（不是合法 JSON）`]);
  }
  if (!signoff || typeof signoff !== 'object' || Array.isArray(signoff)) return invalid(['签署记录必须是 JSON 对象']);
  const missing = ['decision', 'signer', 'role', 'scope', 'date'].filter((key) => typeof signoff[key] !== 'string' || !signoff[key].trim());
  if (missing.length) return invalid([`签署记录缺字段：${missing.join(',')}（签名不可为空）`]);
  if (signoff.decision !== 'ACCEPTED') return invalid([`签署决定为 ${signoff.decision}，未接受`]);
  if (signoff.ticket !== undefined && signoff.ticket !== ticketId) return invalid([`签署所属票证 ${signoff.ticket} ≠ ${ticketId}`]);
  // 生成者不得自签：AI/代理主体标识一律拒绝。
  if (/^(agent|bot|model|assistant|ai)[:/]/i.test(signoff.signer) || /^(agent|bot|model|assistant|ai)$/i.test(signoff.signer)) {
    return invalid([`签署主体 "${signoff.signer}" 为生成者/自动化主体，不构成独立签署`]);
  }
  const day = String(signoff.date).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) return invalid([`签署日期格式非法：${signoff.date}`]);
  const isDevelopment = signoff.stage === 'development' || String(signoff.signer).startsWith('dev:');
  if (isDevelopment) {
    const expectedDevSigner = DEV_SIGNERS[ticketId];
    if (fixture !== 'synthetic') return invalid([`开发角色账号 "${signoff.signer}" 不能用于 ${fixture} 环境；须具名人工重签`]);
    if (!expectedDevSigner) return invalid([`本票没有开发签署账号；"${signoff.signer}" 不被承认`]);
    if (signoff.stage !== 'development' || signoff.signer !== expectedDevSigner) {
      return invalid([`开发签署须由 ${expectedDevSigner} 以 stage=development 签署；实际为 ${signoff.signer}`]);
    }
    return { state: 'development', signoff };
  }
  // 具名主体签署：阶段必须是真实环境（不得缺省、不得 development），并附所复核证据的引用。
  const problems = [];
  if (typeof signoff.stage !== 'string' || !signoff.stage.trim()) problems.push('缺 stage（须为 qa/enterprise/production/pilot 等非 development 阶段）');
  if (typeof signoff.evidence_ref !== 'string' || !signoff.evidence_ref.trim()) problems.push('缺 evidence_ref（所复核证据的引用）');
  if (signoff.levels !== undefined && (!Array.isArray(signoff.levels) || signoff.levels.length === 0
    || signoff.levels.some((level) => !['T', 'Qᴮ', 'Pᴬ'].includes(level)))) {
    problems.push('levels 须为 T/Qᴮ/Pᴬ 的非空数组');
  }
  return problems.length ? invalid(problems) : { state: 'real', signoff };
}

/** E+T 票的环境级证据按计划 §217「环境由 IT/Ops 独立复核」；七张已登记的票沿用签署登记表的角色。 */
const REGISTERED_ROLES = {
  'H04-03': { T: 'QA_LEAD' },
  'H05-01': { T: 'RELEASE_OWNER' },
  'H05-02': { T: 'AUDIENCE_APPROVER' },
  'H06-02': { T: 'ARCHITECT_OR_SECURITY' },
  'H06-03': { T: 'LEGAL_OR_SUPPLY_CHAIN' },
  'H07-01': { 'Qᴮ': 'BUSINESS_QC' },
  'H07-02': { T: 'PILOT_OWNER', 'Pᴬ': 'PILOT_OWNER' },
};

/** 某一级环境/业务/试点证据是否已取得：只认具名主体的合规签署。 */
function levelEvidence(ticketId, level, def) {
  const role = REGISTERED_ROLES[ticketId]?.[level] ?? 'IT_OPS';
  const what = def.signoff?.[level] ?? '环境级证据';
  const expected = `${level} 级证据：${what}（须 ${role} 角色的具名主体签署 evidence/${ticketId}/signoff.json：stage≠development、levels 含 ${level}、附 evidence_ref）`;
  const read = readSignoff(ticketId);
  if (read.state === 'absent') return notRun(expected, `缺具名签署（evidence/${ticketId}/signoff.json 不存在），见 docs/H-SIGNOFF-REGISTER-20261205.md`);
  if (read.state === 'invalid') return notRun(expected, read.problems.join('；'));
  if (read.state === 'development') {
    return notRun(expected, `仅有开发签署（${read.signoff.signer}，stage=development，fixture=synthetic）：不构成 ${level} 级证据；工程侧结果见 levels.E`);
  }
  const problems = [];
  if (!Array.isArray(read.signoff.levels) || !read.signoff.levels.includes(level)) problems.push(`签署未声明 ${level} 级（levels=${JSON.stringify(read.signoff.levels ?? null)}）`);
  if (read.signoff.role !== role) problems.push(`角色 ${read.signoff.role} ≠ 本票 ${level} 级要求的 ${role}`);
  if (problems.length) return notRun(expected, problems.join('；'));
  return {
    status: 'PASS',
    expected,
    actual: `具名签署 ${read.signoff.signer}（${read.signoff.role}，stage=${read.signoff.stage}，${read.signoff.date}）；证据：${read.signoff.evidence_ref}`,
    command: `(signoff verified via evidence/${ticketId}/signoff.json)`,
  };
}

/** H04-03 工程侧复验：rc-reverify 的工程项全部 ENGINEERING_PASS 才算 E 侧通过。 */
function runRcReverify() {
  const script = join(ROOT, 'scripts', 'rc-reverify.mjs');
  const command = 'node scripts/rc-reverify.mjs';
  const expected = '工程侧复验全绿（R0–R5/A13/A15 工程 ENGINEERING_PASS；R6/A10/A11/A12/A14/A16 如实标注 NEEDS_ENVIRONMENT，交 T 级签署）';
  const result = spawnSync(process.execPath, [script], { cwd: ROOT, env: nodeEnv(), encoding: 'utf8', timeout: 30 * 60_000, maxBuffer: 64 * 1024 * 1024 });
  const out = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  // 生成模式在末尾输出 JSON 汇总（含 engineeringAllPass）与 RC_REVERIFY_ENGINEERING_PASS|FAIL 标记。
  const start = out.indexOf('{');
  const end = out.lastIndexOf('}');
  let parsed = null;
  if (start >= 0 && end > start) {
    try { parsed = JSON.parse(out.slice(start, end + 1)); } catch { parsed = null; }
  }
  const pass = result.status === 0 && parsed?.engineeringAllPass === true && out.includes('RC_REVERIFY_ENGINEERING_PASS');
  return {
    status: pass ? 'PASS' : 'FAIL',
    expected,
    actual: pass
      ? `engineeringAllPass=true；${Object.entries(parsed.counts ?? {}).map(([key, value]) => `${key}=${value}`).join(' ')}`
      : parsed
        ? `engineeringAllPass=false：${(parsed.engineeringFailed ?? []).map((item) => `${item.id}:${item.note || item.status}`).join('；') || out.split('\n').filter(Boolean).slice(-2).join(' ')}`
        : `rc-reverify 未输出汇总（exit=${result.status}）`,
    command,
    ...(pass ? {} : { tail: out.split('\n').slice(-30).join('\n') }),
  };
}

/** H04-02：原子提交组归集与复算（不执行任何 git 写操作）。
 *  两步验收"分组机制"而非"工作树冻结"：先生成当前工作树的真实归属，再立即复算同输入同结果；
 *  另对最近一次提交跑一遍范围模式（REG-11：冻结提交之后分组机制仍可按历史复算）。
 *  工作树随开发变化是正常的；不可复算或存在未归属文件才是失败。 */
function runAtomicGroups() {
  const script = join(ROOT, 'scripts', 'atomic-commit-groups.cjs');
  const outArg = 'evidence/h04/atomic-commit-groups.json';
  const expected = '原子分组可复算（零未归属 + 同输入同摘要；范围模式同样可复算）';
  const command = 'node scripts/atomic-commit-groups.cjs --out … && … --verify [--range HEAD~1..HEAD]';
  const gen = spawnSync(process.execPath, [script, '--out', outArg], { cwd: ROOT, encoding: 'utf8', timeout: 5 * 60_000 });
  const genOut = `${gen.stdout ?? ''}${gen.stderr ?? ''}`;
  const unassigned = /unassigned (\d+)/.exec(genOut)?.[1];
  const verify = spawnSync(process.execPath, [script, '--verify', '--out', outArg], { cwd: ROOT, encoding: 'utf8', timeout: 5 * 60_000 });
  const out = `${verify.stdout ?? ''}${verify.stderr ?? ''}`;
  const treeVerified = verify.status === 0 && out.includes('ATOMIC_GROUPS_VERIFIED') && unassigned === '0';
  const rangeOut = 'evidence/h04/atomic-commit-groups.range.json';
  const rangeArgs = ['--range', 'HEAD~1..HEAD', '--out', rangeOut];
  spawnSync(process.execPath, [script, ...rangeArgs], { cwd: ROOT, encoding: 'utf8', timeout: 5 * 60_000 });
  const rangeVerify = spawnSync(process.execPath, [script, '--verify', ...rangeArgs], { cwd: ROOT, encoding: 'utf8', timeout: 5 * 60_000 });
  const rangeText = `${rangeVerify.stdout ?? ''}${rangeVerify.stderr ?? ''}`;
  const rangeVerified = rangeVerify.status === 0 && rangeText.includes('ATOMIC_GROUPS_VERIFIED');
  const pass = treeVerified && rangeVerified;
  return {
    status: pass ? 'PASS' : 'FAIL',
    expected,
    actual: pass
      ? `ATOMIC_GROUPS_VERIFIED unassigned=0；范围模式 HEAD~1..HEAD 亦可复算`
      : [treeVerified ? null : `工作树：unassigned=${unassigned ?? '?'} ${out.split('\n').filter(Boolean).slice(-1)[0] ?? ''}`,
        rangeVerified ? null : `范围模式：${rangeText.split('\n').filter(Boolean).slice(-1)[0] ?? ''}`].filter(Boolean).join('；'),
    command,
    ...(pass ? {} : { tail: `${genOut}\n${out}\n${rangeText}`.split('\n').slice(-25).join('\n') }),
  };
}

/** H00-02：冻结输入报告由 git 状态派生并可复核（REG-09：此前是手写快照，验收只查文档里有没有 HEAD 字符串）。 */
function runFreezeInputReport() {
  return runScript('scripts/freeze-input-report.mjs', {
    marker: /FREEZE_INPUT_REPORT_VERIFIED/,
    expected: '冻结输入报告与当前 git 状态一致（HEAD、条目清单、未归属清单、上游事实；docs/H00-02-FREEZE-REPORT-20261204.md）',
  });
}

/** H06-03 工程侧：已审 SBOM 与当前依赖树一致（不一致 = 清单过期，法务/供应链审的不是现在的依赖）。 */
function runSbomDrift() {
  const script = join(ROOT, 'scripts', 'sbom-inventory.mjs');
  const storedPath = join(ROOT, 'evidence', 'h06-03', 'sbom.json');
  const expected = 'evidence/h06-03/sbom.json 与当前工作区依赖树一致（组件 name/version/license 逐项相同）';
  const command = 'node scripts/sbom-inventory.mjs（与 evidence/h06-03/sbom.json 比对）';
  if (!existsSync(script)) return { status: 'FAIL', expected, actual: 'SCRIPT_MISSING', command };
  if (!existsSync(storedPath)) return { status: 'FAIL', expected, actual: 'SBOM_MISSING: evidence/h06-03/sbom.json 不存在', command };
  const result = spawnSync(process.execPath, [script], { cwd: ROOT, env: nodeEnv(), encoding: 'utf8', timeout: 5 * 60_000 });
  let current;
  try { current = JSON.parse(result.stdout); } catch { current = null; }
  if (result.status !== 0 || !current?.components) return { status: 'FAIL', expected, actual: `SBOM 生成失败（exit=${result.status}）`, command };
  const stored = JSON.parse(readFileSync(storedPath, 'utf8'));
  const key = (component) => JSON.stringify([component.type, component.name, component.version, component.license ?? null]);
  const before = stored.components.map(key).sort();
  const now = current.components.map(key).sort();
  const added = now.filter((item) => !before.includes(item));
  const removed = before.filter((item) => !now.includes(item));
  const pass = added.length === 0 && removed.length === 0;
  return {
    status: pass ? 'PASS' : 'FAIL',
    expected,
    actual: pass ? `组件 ${now.length} 项与已审清单一致` : `SBOM 过期：+${added.length}（${added.slice(0, 5).join(', ')}…） -${removed.length}（${removed.slice(0, 5).join(', ')}…）——须重新生成并重审`,
    command,
  };
}

const T = (what) => what;
const CASES = {
  'H00-01': { ticket: '架构决策', levels: ['E'], engineering: () => docContains('docs/ARCH-G0-DECISION-REGISTER-20261204.md', ['十二项未决裁决', 'TRAINING_ARM_AUTH_REQUIRED', '候选可见边界']) },
  'H00-02': { ticket: '冻结候选输入', levels: ['E'], engineering: runFreezeInputReport },
  'H01-01': { ticket: '绑定统一', levels: ['E'], engineering: () => runTests('platform-control', ['run-binding-cross-run.test.ts', 'run-binding-acceptance.test.ts']) },
  'H01-02': { ticket: '模板入口', levels: ['E'], engineering: () => runTests('platform-knowledge', ['template-registry.test.mjs'], true) },
  'H01-03': { ticket: '模型路由', levels: ['E'], engineering: () => runTests('platform-control', ['model-default-generation.test.ts']) },
  'H01-03b': { ticket: '模型路由宿主同步', levels: ['E'], engineering: () => runTests('platform-workbench', ['model-route-host.test.ts', 'model-route-sync.test.ts']) },
  'H01-04': { ticket: 'OFF 权限', levels: ['E'], engineering: () => runTests('platform-control', ['off-arm-authorization.test.ts']) },
  'H01-05': { ticket: '退出屏障', levels: ['E'], engineering: () => runTests('platform-control', ['worker-close-proof.test.ts', 'worker-isolation.test.ts']) },
  'H02-01': { ticket: '审计写时链', levels: ['E'], engineering: () => runTests('platform-knowledge', ['audit-chain.test.mjs', 'audit-chain-hardening.test.mjs', 'audit-anchor-external.test.mjs'], true) },
  'H02-02': { ticket: '模板资产与双库归并', levels: ['E', 'T'], engineering: () => runTests('plugins/dm-dvp', ['template-h02-02.test.ts', 'template-registry-migration.test.ts']), signoff: { T: T('领域维护者/运维在真实双库上演练模板迁移、库存对账与回退（单写者、坏摘要拒绝）') } },
  'H02-03': { ticket: '双臂与 outbox', levels: ['E'], engineering: () => runTests('platform-control', ['training.test.ts', 'outbox-claim-fence.test.ts']) },
  'H02-04': { ticket: '范围与坏指针', levels: ['E'], engineering: () => runTests('platform-knowledge', ['scope-and-pointer.test.mjs'], true) },
  'H02-05': { ticket: '受管消费和员工入口', levels: ['E', 'T'], engineering: () => runTests('plugins/dm-listing', ['knowledge-loop.test.ts', 'tool-contract.test.ts'], false), signoff: { T: T('跨 home 真实 DSH 工作台派发与 R01–R12 目标域验证（受管消费必须 runId；无授权直达 Chat/Host 不能执行正式任务）') } },
  'H03-01': { ticket: '拆激活旁路+独立 Validator', levels: ['E', 'T'], engineering: () => runTests('platform-knowledge', ['activation-bypass.test.mjs', 'validation-receipt-identity.test.mjs'], true), signoff: { T: T('真实独立进程/网络/文件隔离与认证回执的宿主证据；故障不拖垮知识服务') } },
  'H03-02': { ticket: '可执行断言与重验', levels: ['E', 'T'], engineering: () => runTests('platform-knowledge', ['executable-claims.test.mjs'], true), signoff: { T: T('各插件批准用例在真实目录策略下的独立判据验证') } },
  'H03-03': { ticket: '项目账本与 A2', levels: ['E', 'T'], engineering: () => runTests('platform-control', ['project-ledger.test.ts']), signoff: { T: T('真实宿主上的杀进程重启/预算触顶/租约过期复验') } },
  'H03-04': { ticket: '审核面与自动验证调度', levels: ['E', 'T'], engineering: () => runTests('platform-workbench', ['knowledge-review.test.ts']), signoff: { T: T('实际宿主截图与回执同一 runId') } },
  'H04-01': { ticket: '自动发布/缩减/撤回', levels: ['E', 'T'], engineering: () => runTests('platform-knowledge', ['release-policy.test.mjs', 'cordis-release-policy-wiring.test.mjs'], true), signoff: { T: T('组织策略下的宿主侧发布/缩减/撤回验证') } },
  'H04-02': { ticket: '原子整合与干净安装', levels: ['E', 'T'], engineering: runAtomicGroups, signoff: { T: T('干净环境锁依赖安装/升级/卸载/再挂载矩阵（受控矩阵）') } },
  'H04-03': { ticket: '独立 RC 复验', levels: ['E', 'T'], engineering: runRcReverify, signoff: { T: T('需 QA 独立复验环境（T）：R0–R6、A10–A16、真实宿主双样本与灾备演练') } },
  'H05-01': { ticket: '限域接 A2/A3', levels: ['E', 'T'], engineering: () => runScript('scripts/autonomy-rollout-drill.mjs', { marker: /\[H05-01\] 结果: PASS/, expected: '分档演练五子项全 PASS（autonomy-rollout-drill 退出码 0）' }), signoff: { T: T('需批准目标域、预算签署与隔离开关（T）') } },
  'H05-02': { ticket: '自动发布分档', levels: ['E', 'T'], engineering: () => runScript('scripts/release-staging-drill.mjs', { marker: /\[H05-02\] 结果: PASS/, expected: '发布分档演练全 PASS（release-staging-drill 退出码 0）' }), signoff: { T: T('需组织受众审批与观测窗口（T）') } },
  'H06-01': { ticket: '参考适配', levels: ['E', 'T'], engineering: () => runTests('platform-control', ['runtime-adapter-contract.test.ts']), signoff: { T: T('原生 DSH 参考实现取消传播及正文清理的实际证据') } },
  'H06-02': { ticket: '第二 Runtime 并行', levels: ['E', 'T'], engineering: () => runTests('platform-control', ['runtime-adapter-parallel.test.ts']), signoff: { T: T('依赖适配器 ADR/许可证/SBOM 签署与真宿主并行证据（T）') } },
  'H06-03': { ticket: '安全复核和升级回退', levels: ['E', 'T'], engineering: runSbomDrift, signoff: { T: T('需 QA/供应链/法务签署（T）') } },
  'H07-01': { ticket: '项目资格与独立 QC', levels: ['E', 'Qᴮ'], engineering: () => runScript('scripts/clinical-qc-readiness.mjs', { marker: /== H07-01 QC readiness: \d+\/\d+ assertions PASS/, expected: 'QC 就绪检查工程项全 PASS（clinical-qc-readiness 退出码 0）' }), signoff: { 'Qᴮ': T('需独立业务 QC 签署与受控验证许可（Qᴮ）') } },
  'H07-02': { ticket: '限定试点与撤权灾备', levels: ['E', 'T', 'Pᴬ'], engineering: () => runScript('scripts/revoke-and-dr-drill.mjs', { marker: /== H07-02 revoke & DR drill: \d+\/\d+ subitems PASS/, expected: '撤权与灾备演练全绿（退出码 0）' }), signoff: { T: T('需试点审批与撤权灾备演练（T）'), 'Pᴬ': T('需试点批准（Pᴬ），且须晚于 H07-01') } },
};

/** 逐等级取证并合成票状态（规则见文件头）。 */
function evaluate(id, def) {
  const levels = {};
  for (const level of def.levels) {
    let result;
    try {
      result = level === 'E' ? def.engineering() : levelEvidence(id, level, def);
    } catch (error) {
      result = { status: 'FAIL', expected: `${level} 级证据取证`, actual: String(error), command: '(harness)' };
    }
    levels[level] = result;
  }
  const order = def.levels;
  const failed = order.filter((level) => levels[level].status === 'FAIL');
  const obtained = order.filter((level) => levels[level].status === 'PASS');
  const blocked = order.filter((level) => levels[level].status === 'BLOCKED');
  const status = failed.length > 0
    ? 'FAIL'
    : obtained.length === order.length
      ? 'PASS'
      : obtained.length > 0
        ? 'PARTIAL'
        : blocked.length > 0 ? 'BLOCKED' : 'NOT_RUN';
  const tails = order.map((level) => levels[level].tail).filter(Boolean);
  return {
    id,
    ticket: def.ticket,
    evidenceLevel: order.join('+'),
    status,
    evidenceObtained: obtained,
    missingLevels: order.filter((level) => levels[level].status !== 'PASS'),
    levels,
    expected: order.map((level) => `[${level}] ${levels[level].expected}`).join(' ∧ '),
    actual: order.map((level) => `[${level}=${levels[level].status}] ${levels[level].actual}`).join('；'),
    command: order.map((level) => `[${level}] ${levels[level].command}`).join(' ; '),
    fixture,
    commit,
    at: new Date().toISOString(),
    ...(tails.length ? { tail: tails.join('\n') } : {}),
  };
}

function main() {
  if (flag('list')) {
    for (const [id, def] of Object.entries(CASES)) console.log(`${id}\t${def.levels.join('+')}\t${def.ticket}`);
    return;
  }
  const only = arg('case');
  const all = flag('all');
  if (!only && !all) {
    console.error('用法：--case <工单ID> | --all | --list（--fixture synthetic）');
    process.exit(2);
  }
  const ids = all ? Object.keys(CASES) : [only];
  const results = [];
  let failed = 0;
  for (const id of ids) {
    const def = CASES[id];
    if (!def) { console.error(`未知工单：${id}`); process.exit(2); }
    const env = evaluate(id, def);
    results.push(env);
    if (env.status === 'FAIL') failed++;
    console.log(JSON.stringify(env, null, 2));
  }
  const count = (status) => results.filter((r) => r.status === status).length;
  const summary = {
    total: results.length,
    pass: count('PASS'),
    partial: count('PARTIAL'),
    fail: count('FAIL'),
    notRun: count('NOT_RUN'),
    blocked: count('BLOCKED'),
  };
  console.log(`\n== accept-enterprise-harness: ${summary.pass} PASS / ${summary.partial} PARTIAL / ${summary.fail} FAIL / ${summary.notRun} NOT_RUN / ${summary.blocked} BLOCKED (共 ${summary.total}) ==`);
  console.log('PARTIAL = 工程侧（E）证据已取得，环境/业务 QC/试点级（T/Qᴮ/Pᴬ）证据仍缺具名签署；不构成放行。');
  process.exit(failed > 0 ? 1 : 0);
}

main();
