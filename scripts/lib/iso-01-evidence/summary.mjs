// ISO-01 本机取证的纯函数部分：参数解析、summary 组装、退出码判定、输出目录占用检查。
// 不接触进程环境；入口 scripts/iso-01-real-host-evidence.mjs 负责把 ArgError 与目录冲突转成退出码 2。

/** ArgError：参数不合法（未知参数、--out/--tag 缺值）。入口按退出码 2 处理。 */
export class ArgError extends Error {}

/** 契约：todayStamp(date?) → 当天 yyyyMMdd（本地时区），用作输出目录缺省名的一部分。 */
export function todayStamp(date = new Date()) {
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

// 契约：parseArgs(argv, now?) → { outDir, tag }。argv 形如 ['--out','evidence/s6/x','--tag','rerun']。
// 缺省 outDir 'evidence/s6/iso-01-real-host-<yyyyMMdd>'；--tag 追加为目录名后缀 '-<tag>'
// （重跑换目录，不覆盖）。不认识的参数按 ArgError 拒绝。
export function parseArgs(argv, now = new Date()) {
  let outDir = `evidence/s6/iso-01-real-host-${todayStamp(now)}`;
  let tag = null;
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    const value = argv[index + 1];
    if (name === '--out') {
      if (!value) throw new ArgError('--out 缺少值');
      outDir = value;
      index += 1;
      continue;
    }
    if (name === '--tag') {
      if (!value) throw new ArgError('--tag 缺少值');
      tag = value;
      index += 1;
      continue;
    }
    throw new ArgError(`不认识的参数：${name}`);
  }
  if (tag) outDir = `${outDir}-${tag}`;
  return { outDir, tag };
}

// 契约：checkOutDirUsable({ exists, entryCount }) → { ok: true } 或 { ok: false, reason }。
// 目录已存在且非空时拒绝（防静默覆盖上次证据）；不存在或为空目录都放行。
export function checkOutDirUsable({ exists, entryCount }) {
  if (exists && entryCount > 0) return { ok: false, reason: `输出目录已存在且非空（${entryCount} 项），重跑请换 --tag 或 --out` };
  return { ok: true };
}

// 契约：LIMITATIONS → 本场取证结论的适用边界（至少四条，缺一条 buildSummary 校验就不过）：
// 系统防火墙层的出站白名单、域 SID 的 ACL 因本机域信任故障未生效、没有第二个本机账户跨用户读
// 未实测、Job Object 监督器部署与 STS 短时凭据签发属目标节点。
export const LIMITATIONS = [
  '网络出站白名单要落到系统防火墙层（Windows Firewall），本机未验证这一层',
  '本机对域控的信任链路故障（icacls 按域 SID 加拒绝返回 1789），域 SID 的 NTFS 拒绝未生效，不算证据',
  '没有第二个本机低权账户，跨用户读（其他账户读不到执行痕迹）未实测',
  'Job Object 监督器部署点与 STS 短时凭据签发属目标节点，本机未验证',
];

/** 契约：EVIDENCE_GRADE → 证据等级固定值；本机真实运行，不是目标环境，使用结论时要带注记。 */
export const EVIDENCE_GRADE = 'LOCAL_HOST_REAL_RUN';
export const EVIDENCE_GRADE_NOTE = '本机真实运行的取证，不是目标环境；等级只代表证据来源，不代表生产结论';

/** 契约：buildSummary(input) → summary 对象。input 各字段：
 *   now（Date）、platform { os, release, arch }、testResults（数组，元素 { file, exitCode, summary }，
 *   summary 是 parseNodeTestSummary 的结果或 null）、hostProbes（host-probes.mjs 的运行结果）。
 * 固定字段：evidenceGrade='LOCAL_HOST_REAL_RUN' + 注记、limitations 至少四条。 */
export function buildSummary(input) {
  const missing = ['platform', 'testResults', 'hostProbes'].filter((key) => input[key] === undefined);
  if (missing.length > 0) throw new Error(`buildSummary 缺字段：${missing.join(', ')}`);
  if (!Array.isArray(input.testResults)) throw new Error('buildSummary 需要 testResults 数组');
  if (LIMITATIONS.length < 4) throw new Error('limitations 必须至少四条');
  const files = input.testResults.map((result) => ({
    file: result.file,
    tests: result.summary?.tests ?? null,
    pass: result.summary?.pass ?? null,
    fail: result.summary?.fail ?? null,
    skipped: result.summary?.skipped ?? null,
    exitCode: result.exitCode,
  }));
  const unparsed = files.filter((file) => file.tests === null).length;
  const sum = (key) => (unparsed > 0 ? null : files.reduce((total, file) => total + file[key], 0));
  return {
    capturedAt: (input.now ?? new Date()).toISOString(),
    platform: { os: input.platform.os, release: input.platform.release, arch: input.platform.arch },
    tests: {
      files,
      filesUnparsed: unparsed,
      totals: { files: files.length, tests: sum('tests'), pass: sum('pass'), fail: sum('fail'), skipped: sum('skipped') },
    },
    hostProbes: input.hostProbes,
    evidenceGrade: EVIDENCE_GRADE,
    evidenceGradeNote: EVIDENCE_GRADE_NOTE,
    limitations: [...LIMITATIONS],
  };
}

// 契约：determineExitCode(testResults, hostProbes) → 0 或 1。4 个测试文件全部 exitCode=0 且
// fail=0，并且 NTFS 拒写实测得到 DENIED → 0；任一不满足 → 1（如解析不出汇总行也按不过）。
// 环境/参数错误不走这里，入口直接用退出码 2。
export function determineExitCode(testResults, hostProbes) {
  const allTestsGreen = (testResults ?? []).length > 0
    && testResults.every((result) => result.exitCode === 0 && result.summary?.fail === 0);
  const denyWorked = hostProbes?.ntfsDenyWrite?.writeDenied === true;
  return allTestsGreen && denyWorked ? 0 : 1;
}
