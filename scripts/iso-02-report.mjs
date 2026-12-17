#!/usr/bin/env node
// ISO-02 · 容器/虚拟机隔离评估报告生成器（acceptance：评估报告与试点结论各一）。
//
// 背景：docs/ISO-02-CONTAINER-ISOLATION-EVALUATION-20261213.md 是成文于本机无运行时时的手写
// 快照（记 UNVERIFIED）；其后 scripts/iso-02-container-pilot-drill.mjs 已在本机 podman（iso02
// 远程 VM）上跑通试点并把三态取证落盘到 evidence/s6/iso-02-container-pilot-*/。审计
// （docs/REQUIREMENT-CODE-AUDIT-20261215.md #5）认定「评估报告」缺代码内可复现的交付物。
// 本脚本把评估报告变成落盘证据的派生物：
//   node scripts/iso-02-report.mjs                # 生成 evidence/s6/iso-02-container-isolation-evaluation-<yyyyMMdd>.md
//   node scripts/iso-02-report.mjs --out <path>   # 指定输出路径（已存在即拒绝覆盖，--force 放行）
//   node scripts/iso-02-report.mjs --no-probe     # 跳过生成时版本探测，只用落盘证据
//
// 数据来源：evidence/s6/iso-02-container-pilot-*/（summary.json、runtime-precheck.json、
// isolation-evidence-rows.json、probe.json——其中 isolation-evidence-rows.json 是
// isolation_evidence:container-pilot 行的落盘快照，原表在临时库里、演练收尾即删）
// 加生成时只读版本探测（docker --version / podman --version / wsl -l -v，各 5 秒超时）。
// 不执行容器、不拉镜像、不安装、不连数据库；不读 fixtures、不读临床数据。
//
// 口径：三态判定与判据以 packages/platform-control/src/isolation/container-pilot.ts:59 为准
// （非 root 65534、--network none、--read-only，node -e "console.log(1)" 输出恰为 1 才 PASS）；
// 探测顺序 docker → podman → wsl 以 container-runtime.ts:61 为准；试点 PASS 仅在
// isolation_evidence:container-pilot 行存在且 ok=1 时成立（对齐演练 determineExitCode 口径）。
// 无运行时或无落盘证据不报错——报告如实标 UNVERIFIED 并写明原因，不编造结论。
// 试点结论单独成节（§5）且自含：判据、证据引用、局限齐备，报告与结论各自完整可引用。
// 退出码：报告落盘成功 → 0；参数错误/输出不可写 → 2。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ArgError, todayStamp } from './lib/iso-02-pilot/cli.mjs';
import { runCommand, parsePodmanServerVersion, pilotRunOk } from './lib/iso-02-pilot/precheck.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PILOT_EVIDENCE_BASE = join(REPO, 'evidence', 's6');
const PILOT_DIR_PREFIX = 'iso-02-container-pilot-';
const PROBE_TIMEOUT_MS = 5_000;
const EVALUATION_DOC = 'docs/ISO-02-CONTAINER-ISOLATION-EVALUATION-20261213.md';
const PILOT_JUDGMENT_SOURCE = 'packages/platform-control/src/isolation/container-pilot.ts:59（runContainerPilot）';
const PROBE_SOURCE = 'packages/platform-control/src/isolation/container-runtime.ts:61（probeContainerRuntime）';
const JUDGMENT_CRITERIA =
  '非 root（65534:65534）、无网络（--network none）、只读挂载（--read-only）下执行 node -e "console.log(1)"，输出恰为 1 才算 PASS';

// 试点落盘工件清单：[文件名, run 对象上的槽位名]。缺文件/解析失败如实记进 run.errors，不中断。
const PILOT_RUN_FILES = [
  ['summary.json', 'summary'],
  ['runtime-precheck.json', 'precheck'],
  ['isolation-evidence-rows.json', 'rows'],
  ['probe.json', 'probe'],
];

/** 契约：parseReportArgs(argv, now?) → { out, noProbe, force }。缺省 out 为
 *  evidence/s6/iso-02-container-isolation-evaluation-<yyyyMMdd>.md；不认识的参数按 ArgError 拒绝。 */
function parseReportArgs(argv, now = new Date()) {
  let out = `evidence/s6/iso-02-container-isolation-evaluation-${todayStamp(now)}.md`;
  let noProbe = false;
  let force = false;
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    const value = argv[index + 1];
    if (name === '--out') {
      if (!value) throw new ArgError('--out 缺少值');
      out = value;
      index += 1;
      continue;
    }
    if (name === '--no-probe') {
      noProbe = true;
      continue;
    }
    if (name === '--force') {
      force = true;
      continue;
    }
    throw new ArgError(`不认识的参数：${name}`);
  }
  return { out, noProbe, force };
}

const toPosix = (path) => path.split(/[\\/]/).join('/');
const firstLine = (text) => String(text ?? '').trim().split('\n')[0] ?? '';
const shorten = (text, max = 200) => {
  const value = String(text ?? '').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
};
// Markdown 表格单元格：管道符转义、换行压平、空值显示为破折号。
const cell = (value) => String(value ?? '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const code = (text) => '`' + String(text) + '`';

/** wsl -l -v 的有效发行版行数（跳过表头与空行），与 container-runtime.ts:52 同口径。 */
function wslDistributionCount(output) {
  return String(output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^NAME\s+STATE\s+VERSION$/i.test(line)).length;
}

const probeReason = (run) => shorten(run.stderr || run.stdout) || `${run.exitCode ?? '超时'}`;

/** 契约：probeRuntimeNow() → 生成时只读探测结果 { probedAt, runtimes, effective }。
 *  只跑版本类命令（docker --version / podman --version（可用时另取服务端版本）/ wsl -l -v），
 *  各 5 秒超时；不执行容器、不拉镜像、不安装。effective 按 container-runtime.ts:61 的
 *  命中顺序（docker → podman → wsl）取第一个可用项，全不可用为 null。 */
async function probeRuntimeNow() {
  const runtimes = [];
  const docker = await runCommand('docker', ['--version'], PROBE_TIMEOUT_MS);
  runtimes.push({
    kind: 'docker',
    available: docker.ok,
    version: docker.ok ? firstLine(docker.stdout) : null,
    serverVersion: null,
    reason: docker.ok ? null : probeReason(docker),
  });
  const podman = await runCommand('podman', ['--version'], PROBE_TIMEOUT_MS);
  let podmanServerVersion = null;
  if (podman.ok) {
    const full = await runCommand('podman', ['version'], PROBE_TIMEOUT_MS);
    podmanServerVersion = full.ok ? parsePodmanServerVersion(full.stdout) : null;
  }
  runtimes.push({
    kind: 'podman',
    available: podman.ok,
    version: podman.ok ? firstLine(podman.stdout) : null,
    serverVersion: podman.ok ? podmanServerVersion : null,
    reason: podman.ok ? null : probeReason(podman),
  });
  const wsl = await runCommand('wsl', ['-l', '-v'], PROBE_TIMEOUT_MS);
  const wslText = String(wsl.stdout ?? '');
  const wslCount = wsl.ok ? wslDistributionCount(wslText) : 0;
  const wslAvailable =
    wsl.ok && wslText.trim() !== '' && !/no installed distributions|没有已安装的发行版/i.test(wslText) && wslCount > 0;
  // wsl.exe 实为 UTF-16LE 输出，且中文错误信息（走 stderr）按 utf8 解码后呈 CJK/Hangul 夹杂乱码
  // （drill 的 decodeMaybeUtf16 只按 \u0000 占比兜底，此场景不触发）。乱码只影响 reason 呈现，
  // 不影响判定（退出非零/无发行版 → 不可用）。用双流合并文本的 Hangul 占比识别乱码，识别到就
  // 如实标注并保留原文。
  const wslBothStreams = `${String(wsl.stdout ?? '')}${String(wsl.stderr ?? '')}`;
  const wslGarbled =
    /\u0000/.test(wslBothStreams) ||
    ([...wslBothStreams.matchAll(/[가-힯]/g)].length / Math.max(wslBothStreams.length, 1)) > 0.05;
  let wslReason = wsl.ok ? (wslAvailable ? null : shorten(wslText, 120) || '无有效发行版') : probeReason(wsl);
  if (wslReason !== null && wslGarbled) {
    wslReason = `输出解码异常（wsl.exe 为 UTF-16LE，按 utf8 呈乱码），按不可用处理；原文：${wslReason}`;
  }
  runtimes.push({
    kind: 'wsl',
    available: wslAvailable,
    version: wslAvailable ? `WSL 发行版 ${String(wslCount)} 个` : null,
    serverVersion: null,
    reason: wslReason,
  });
  const effective = runtimes.find((item) => item.available) ?? null;
  return { probedAt: new Date().toISOString(), runtimes, effective };
}

/** 契约：scanPilotRuns() → 落盘试点运行清单（capturedAt 升序）。只扫 evidence/s6/ 下
 *  iso-02-container-pilot-* 目录；summary.json 缺失或解析失败的目录照样收录（errors 进报告）。 */
function scanPilotRuns() {
  if (!existsSync(PILOT_EVIDENCE_BASE)) return [];
  const runs = readdirSync(PILOT_EVIDENCE_BASE, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(PILOT_DIR_PREFIX))
    .map((entry) => readPilotRun(join(PILOT_EVIDENCE_BASE, entry.name)));
  return runs.sort((left, right) =>
    String(left.summary?.capturedAt ?? '').localeCompare(String(right.summary?.capturedAt ?? '')),
  );
}

function readPilotRun(dir) {
  const run = { dir, rel: toPosix(relative(REPO, dir)), summary: null, precheck: null, rows: null, probe: null, errors: [], artifacts: [] };
  for (const [file, slot] of PILOT_RUN_FILES) {
    const path = join(dir, file);
    if (!existsSync(path)) {
      run.errors.push(`${file} 未落盘`);
      continue;
    }
    try {
      const bytes = readFileSync(path);
      run[slot] = JSON.parse(bytes.toString('utf8'));
      run.artifacts.push({
        rel: toPosix(relative(REPO, path)),
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
    } catch (error) {
      run.errors.push(`${file} 解析失败：${error.message}`);
    }
  }
  return run;
}

const pilotEvidenceRow = (run) => (run.rows ?? []).find((item) => item.evidence_name === 'container-pilot') ?? null;

/** 契约：deriveConclusion(runs) → 试点结论 { outcome, basis, row, reason }。取 capturedAt 最新
 *  且带 pilot.outcome 的落盘运行为依据（runs 须已按 capturedAt 升序）；PASS 仅在
 *  isolation_evidence:container-pilot 行 ok=1 时成立（对齐演练 determineExitCode 口径）；
 *  无任何落盘试点证据 → UNVERIFIED 并写明原因。结论只来自落盘工件，不编造。 */
function deriveConclusion(runs) {
  const candidates = runs.filter((run) => run.summary?.pilot?.outcome);
  if (candidates.length === 0) {
    return {
      outcome: 'UNVERIFIED',
      basis: null,
      row: null,
      reason: 'evidence/s6/ 下没有可读的 iso-02-container-pilot-*/summary.json——无落盘试点证据，试点结论无从判定',
    };
  }
  const latest = candidates[candidates.length - 1];
  const row = pilotEvidenceRow(latest);
  const outcome = latest.summary.pilot.outcome;
  if (outcome === 'PASS' && Number(row?.ok) !== 1) {
    return {
      outcome: 'UNVERIFIED',
      basis: latest,
      row,
      reason: `端点试点报告 PASS，但 isolation_evidence:container-pilot 行${row === null ? '缺失' : `ok=${row.ok}`}——落库不一致，按演练退出码口径（determineExitCode）PASS 不成立`,
    };
  }
  return { outcome, basis: latest, row, reason: latest.summary.pilot.detail ?? null };
}

const pilotCommandText = (run) => {
  const pilotRun = run.precheck?.pilotRun ?? null;
  return pilotRun ? `${pilotRun.file} ${pilotRun.args.join(' ')}` : null;
};

/** 契约：precheckCommandCell(run) → 演练预检在脚本侧直跑的同款试点命令的结果（precheck.pilotRun，
 *  300 秒超时）。注意与端点试点结论是不同环节的实测：控制面端点内的容器命令走
 *  EC_CLINICAL_CONTAINER_EXEC_TIMEOUT_MS（缺省 5000ms，container-runtime.ts:20-25），远程运行时
 *  偏慢时会出现「预检直跑通过、端点 FAIL」的分歧（final 那次即如此），报告须分别标明口径。 */
const precheckCommandCell = (run) => {
  const pilotRun = run.precheck?.pilotRun ?? null;
  if (!pilotRun) return '记录未落盘';
  return pilotRunOk(pilotRun) ? '通过（输出恰为 1）' : '未通过';
};

/** 生成时探测的一句摘要（结论速览用）。 */
function probeHeadline(probe) {
  if (!probe) return '跳过（--no-probe）——本机当前运行时状态未知，以 §2.2 落盘证据为准';
  return probe.effective
    ? `本机有可用容器运行时：${probe.effective.kind}${probe.effective.serverVersion ? `（服务端 ${probe.effective.serverVersion}）` : ''}`
    : '本机无可用容器运行时（docker/podman/wsl 三项探测均不可用，明细见 §2.1）';
}

/** 契约：buildReportMd(input) → 评估报告全文（Markdown）。input：{ generatedAt, noProbe, runs,
 *  probe, conclusion }。章节：结论速览 / 1 评估方法 / 2 运行时探测结果 / 3 三态取证逐条 /
 *  4 方案评估 / 5 试点结论（自含节）/ 6 未完成项与适用边界 / 附录（输入工件 sha256）。 */
function buildReportMd(input) {
  const { generatedAt, noProbe, runs, probe, conclusion } = input;
  const dateLabel = `${generatedAt.getFullYear()}-${String(generatedAt.getMonth() + 1).padStart(2, '0')}-${String(generatedAt.getDate()).padStart(2, '0')}`;
  const lines = [];
  const push = (...items) => lines.push(...items);

  push(
    `# ISO-02 容器/虚拟机隔离评估报告（生成于 ${dateLabel}）`,
    '',
    `- 需求：ISO-02「容器或虚拟机隔离评估与试点」（P2 / 批次 B4）；验收：评估报告与试点结论各一。`,
    `- 本报告由 ${code('scripts/iso-02-report.mjs')} 生成：内容派生自落盘试点证据（${code('evidence/s6/iso-02-container-pilot-*/')}）与生成时只读探测；§4 方案评估与 §6 未完成项为静态评估口径（来源已注明），其余段落均由证据数据渲染。`,
    `- 试点结论：**${conclusion.outcome}**（单独成节见 §5，自含可引用）。`,
    '',
    '## 结论速览',
    '',
    `- 试点结论：**${conclusion.outcome}**——${cell(shorten(conclusion.reason, 160))}（§5）`,
    `- 生成时探测：${probeHeadline(probe)}`,
    `- 反向拒绝演练（只读写入失败 / 无网络出站白名单 / root 启动被拒）：落盘证据中无专项记录，未完成（§6）`,
  );
  const unverifiedItems = [];
  if (probe && !probe.effective) unverifiedItems.push('生成时探测无可用容器运行时（无容器环境）');
  if (runs.length === 0) unverifiedItems.push('无落盘试点证据');
  if (conclusion.outcome === 'UNVERIFIED') unverifiedItems.push(`试点结论 UNVERIFIED：${cell(shorten(conclusion.reason, 120))}`);
  push(`- UNVERIFIED 项：${unverifiedItems.length > 0 ? unverifiedItems.join('；') : '无（试点结论有落盘证据支撑，生成时探测有可用运行时）'}`);

  push(
    '',
    '## 1. 评估方法',
    '',
    `- 数据来源：`,
    `  - 落盘试点证据：${code('evidence/s6/iso-02-container-pilot-*/')}（summary.json、runtime-precheck.json、isolation-evidence-rows.json、probe.json；其中 isolation-evidence-rows.json 是 ${code('isolation_evidence:container-pilot')} 行的落盘快照，原表在演练临时库里、收尾即删）。`,
    `  - 生成时只读探测：docker --version / podman --version（可用时另取服务端版本）/ wsl -l -v，各 ${PROBE_TIMEOUT_MS}ms 超时；不执行容器、不拉镜像、不安装、不连数据库。`,
    `- 三态口径：PASS / FAIL / UNVERIFIED 判定与判据以 ${code(PILOT_JUDGMENT_SOURCE)} 为准——${JUDGMENT_CRITERIA}；无运行时不安装、如实记 UNVERIFIED。`,
    `- 运行时探测口径：依次 docker → podman → wsl，命中即用（${code(PROBE_SOURCE)}）；WSL 不是容器沙箱，只能作降级入口并单独标注。`,
    `- 结论成立口径：试点 PASS 仅在 ${code('isolation_evidence:container-pilot')} 行存在且 ok=1 时成立（对齐演练 ${code('scripts/lib/iso-02-pilot/evidence.mjs')} 的 determineExitCode）。`,
    `- 数据边界：本报告只读上述证据工件与版本命令输出；不读 fixtures、不读临床数据、不读生产库。`,
    `- 方案评估口径：沿用 ${code(EVALUATION_DOC)} §4 的评估维度；该文档成文时本机三项探测均不可用（记 UNVERIFIED），本机可用性现状以本报告 §2 为准。`,
    '',
    '## 2. 容器运行时探测结果',
    '',
  );

  if (noProbe) {
    push('### 2.1 生成时探测（跳过）', '', '按 --no-probe 跳过生成时探测；本机当前运行时状态未知，以 §2.2 落盘证据为准。', '');
  } else {
    push(`### 2.1 生成时探测（${probe.probedAt}）`, '', '| 运行时 | 可用 | 版本 | 服务端版本 | 不可用原因 |', '| --- | --- | --- | --- | --- |');
    for (const item of probe.runtimes) {
      push(`| ${cell(item.kind)} | ${item.available ? '是' : '否'} | ${cell(item.version)} | ${cell(item.serverVersion)} | ${cell(item.reason)} |`);
    }
    push('');
    push(
      probe.effective
        ? `生效运行时（docker → podman → wsl 命中顺序）：**${probe.effective.kind}**${probe.effective.serverVersion ? `（服务端 ${probe.effective.serverVersion}）` : ''}。`
        : '生效运行时：**无（kind=none）**——本机无容器环境（明细见上表）。此状态下试点无法执行：如无落盘试点证据，试点结论必须保持 **UNVERIFIED**，不得宣称已隔离。',
    );
    push('');
  }

  push('### 2.2 历次落盘探测与运行时', '');
  const summarized = runs.filter((run) => run.summary !== null);
  if (summarized.length === 0) {
    push(`无落盘试点运行（${code('evidence/s6/')} 下没有 ${code('iso-02-container-pilot-*')} 目录）。`, '');
  } else {
    push('| 落盘目录 | capturedAt | 运行时 | 客户端版本 | 服务端版本 | 连接 |', '| --- | --- | --- | --- | --- | --- |');
    for (const run of summarized) {
      const runtime = run.summary.runtime ?? {};
      push(
        `| ${code(cell(run.rel))} | ${cell(run.summary.capturedAt)} | ${cell(runtime.kind)} | ${cell(runtime.clientVersion)} | ${cell(runtime.serverVersion)} | ${cell(runtime.connection)} |`,
      );
    }
    push('');
  }
  for (const run of runs) {
    if (run.errors.length > 0) push(`- ${code(run.rel)}：工件读取异常（${run.errors.join('；')}）——该目录不参与结论判定，已读工件见附录。`);
  }
  if (runs.some((run) => run.errors.length > 0)) push('');

  push('## 3. 最小试点三态取证逐条', '');
  if (runs.length === 0) {
    push(
      `无落盘试点证据：${code('evidence/s6/')} 下没有 ${code('iso-02-container-pilot-*')} 目录。本节如实记 **UNVERIFIED**——没有可引用的试点取证，不得宣称已隔离。`,
      '',
    );
  } else {
    push('逐条收录（capturedAt 升序，含 FAIL/UNVERIFIED，不挑结果）：', '');
    push(
      '口径说明：「试点结论（三态）」来自控制面端点 POST /api/isolation/container-pilot（容器内执行，命令超时走 EC_CLINICAL_CONTAINER_EXEC_TIMEOUT_MS 缺省 5000ms，见 packages/platform-control/src/isolation/container-runtime.ts:20-25）；「预检直跑命令」是演练预检在脚本侧直跑的同款命令（300 秒超时，scripts/lib/iso-02-pilot/precheck.mjs）。两者是不同环节的实测，远程运行时偏慢时可能分歧（如 final：直跑通过而端点 FAIL）。',
      '',
      '| 落盘目录 | capturedAt | 运行时 | 试点结论（三态） | isolation_evidence 行 ok | 预检直跑命令 | 耗时 ms |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const run of summarized) {
      const row = pilotEvidenceRow(run);
      push(
        `| ${code(cell(run.rel))} | ${cell(run.summary.capturedAt)} | ${cell(run.summary.runtime?.kind)} | **${cell(run.summary.pilot?.outcome)}** | ${row ? cell(row.ok) : '未落盘'} | ${precheckCommandCell(run)} | ${cell(run.summary.pilotCommandMs)} |`,
      );
    }
    push('');
    for (const run of summarized) {
      const row = pilotEvidenceRow(run);
      const command = pilotCommandText(run);
      push(`- ${code(run.rel)}（capturedAt ${run.summary.capturedAt}）——**${run.summary.pilot?.outcome}**：${cell(run.summary.pilot?.detail)}`);
      push(`  - isolation_evidence:container-pilot 行：${row ? `ok=${row.ok}（measured_at ${cell(row.measured_at)}；evidence 原文：${cell(row.evidence)}）` : '未落盘'}`);
      push(`  - 预检直跑命令：${command ? `${code(command)} → ${precheckCommandCell(run)}${run.precheck.pilotRun ? `，耗时 ${run.precheck.pilotRun.ms}ms，stdout=${JSON.stringify(run.precheck.pilotRun.stdout)}` : ''}` : '记录未落盘'}`);
    }
    push('');
  }

  push(
    '## 4. 方案评估',
    '',
    `评估维度沿用 ${code(EVALUATION_DOC)} §4；该文档成文时本机三项探测均不可用，其后 2026-12-13 落盘的试点证据显示 podman 远程运行时可用并跑通试点（见 §2.2、§3）。本机可用性现状以 §2 生成时探测为准。`,
    '',
    '| 方案 | 隔离强度 | 评估 |',
    '| --- | --- | --- |',
    '| Docker（Linux 容器） | 进程/文件系统/网络命名空间 + cgroup；配合非 root、只读、无网络满足执行隔离 | 目标节点首选；需预装运行时与镜像，离线环境不自动拉取（试点判据同款） |',
    '| Podman（rootless） | 同上，rootless 默认更贴近最小权限 | 与 Docker 同口径，可作备选；2026-12-13 落盘试点已在其上跑通（§3） |',
    '| WSL | **不是容器沙箱**，仅类容器入口；发行版与宿主边界需单独取证 | 只能作为降级入口，不能宣称容器隔离；判据与容器同为输出 1，结论等级须标注 WSL |',
    '| 子进程 + Job Object / 进程树收口 | **进程收口，不是安全沙箱**（platform-runtime/src/execution-domain.ts:16 已声明） | 不能替代 ISO-02；只能证明终止与回收，不能证明文件/网络隔离（ISO-01 取证范围） |',
    '| 远程隔离执行域 | 取决于目标环境 | 不在本票范围；接入时须另立 ADR 与真实取证 |',
    '',
    '## 5. 试点结论（自含节，可单独引用）',
    '',
  );

  if (conclusion.basis !== null) {
    const basis = conclusion.basis;
    const runtime = basis.summary.runtime ?? {};
    push(
      `- **结论：${conclusion.outcome}**`,
      `- 判定依据：${code(`${basis.rel}/summary.json`)}（capturedAt ${basis.summary.capturedAt}，为落盘运行中最新）；端点试点 outcome=${basis.summary.pilot?.outcome}，${conclusion.row ? `isolation_evidence:container-pilot 行 ok=${conclusion.row.ok}（measured_at ${conclusion.row.measured_at}）` : 'isolation_evidence:container-pilot 行未落盘'}。`,
      `- 判据原文：${cell(basis.summary.pilot?.detail)}`,
      `- 判据口径：${JUDGMENT_CRITERIA}（${PILOT_JUDGMENT_SOURCE}）。`,
      `- 运行时：${cell(runtime.kind)}（客户端 ${cell(runtime.clientVersion)}；服务端 ${cell(runtime.serverVersion)}；连接：${cell(runtime.connection)}）。`,
    );
    if (conclusion.outcome === 'UNVERIFIED') push(`- 未成立原因：${conclusion.reason}`);
    const limitations = basis.summary.limitations ?? [];
    if (limitations.length > 0) {
      push('- 局限（来自落盘 summary.limitations）：');
      push(...limitations.map((text, index) => `  ${index + 1}. ${text}`));
    }
    push(
      `- 适用声明：本结论仅证明上述最小负载曾在该运行时内执行成功；不宣称生产/目标节点已具备容器隔离（局限第 1 条），反向拒绝演练未做（§6）。`,
    );
  } else {
    push(
      `- **结论：UNVERIFIED**`,
      `- 原因：${conclusion.reason}`,
      `- 判据口径：${JUDGMENT_CRITERIA}（${PILOT_JUDGMENT_SOURCE}）。`,
      `- 生成时探测：${probeHeadline(probe)}。`,
      `- 适用声明：无落盘试点证据（或本机无容器环境且无历史证据）时不得宣称已隔离；在目标节点装好运行时后按 ${code('scripts/iso-02-container-pilot-drill.mjs')} 重跑试点再判定。`,
    );
  }

  const rowsOutsidePilot = runs.flatMap((run) => run.rows ?? []).filter((item) => item.evidence_name !== 'container-pilot');
  const digestRecorded = summarized.some((run) => /digest|sha256/i.test(JSON.stringify(run.summary)));
  push(
    '',
    '## 6. 未完成项与适用边界',
    '',
    rowsOutsidePilot.length === 0
      ? `- 反向拒绝演练（容器内只读挂载写入失败、无网络出站白名单、root 启动被拒）：落盘证据中无专项记录（isolation-evidence-rows.json 仅含 container-pilot 行），${code(EVALUATION_DOC)} §5 所列「三项拒绝各留一条实测记录」未满足。`
      : `- 反向拒绝演练：落盘证据中出现 container-pilot 之外的 ${rowsOutsidePilot.length} 行（${rowsOutsidePilot.map((item) => `${item.evidence_name}=ok${item.ok}`).join('；')}）——是否构成反向判据须另行核对，不自动认定满足。`,
    digestRecorded
      ? '- 镜像摘要：落盘证据含摘要类字段；引用时以对应 summary 原文为准。'
      : `- 镜像摘要：落盘试点证据未记录镜像摘要（summary 只有运行时版本与耗时），${code(EVALUATION_DOC)} §5 所列「记录镜像摘要」未满足。`,
    '- 目标节点（生产/验收环境）的运行时、镜像与内核取证：落盘证据中无——试点运行时是本机 QEMU 虚拟机内的 podman（iso02 连接），换节点或换运行时须重跑试点。',
    '- 红线：无可用运行时不得宣称已隔离；本报告任何 UNVERIFIED 项在补齐证据前保持原状。',
    '',
    '## 附录：输入工件完整性（sha256）',
    '',
  );
  const artifactRows = runs.flatMap((run) => run.artifacts);
  if (artifactRows.length === 0) {
    push('无已读工件（无落盘试点证据）。', '');
  } else {
    push('| 工件 | 字节 | sha256 |', '| --- | --- | --- |');
    for (const artifact of artifactRows) {
      push(`| ${code(cell(artifact.rel))} | ${artifact.size} | ${code(artifact.sha256)} |`);
    }
    push('');
  }

  push(
    '---',
    '',
    `- 生成器：${code('scripts/iso-02-report.mjs')}（node ${process.version}）`,
    `- 生成命令：${code(`node scripts/iso-02-report.mjs${noProbe ? ' --no-probe' : ''}`)}`,
    `- 生成时间：${generatedAt.toISOString()}`,
  );
  return `${lines.join('\n')}\n`;
}

async function main() {
  let options;
  try {
    options = parseReportArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof ArgError) {
      console.error(`参数错误：${error.message}`);
      return 2;
    }
    throw error;
  }
  const outPath = resolve(REPO, options.out);
  // 重跑不覆盖：与演练同哲学，默认拒绝覆盖已生成报告；--force 显式放行（重新生成同一工件）。
  if (existsSync(outPath) && !options.force) {
    console.error(`输出已存在（重跑不覆盖）：${options.out}；换 --out 或加 --force。`);
    return 2;
  }

  const runs = scanPilotRuns();
  const probe = options.noProbe ? null : await probeRuntimeNow();
  const conclusion = deriveConclusion(runs);
  const report = buildReportMd({ generatedAt: new Date(), noProbe: options.noProbe, runs, probe, conclusion });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, report);

  console.log(`[ISO-02] 报告已落盘：${toPosix(relative(REPO, outPath))}`);
  console.log(`[ISO-02] 试点结论：${conclusion.outcome}${conclusion.basis ? `（依据 ${conclusion.basis.rel}）` : '（无落盘试点证据）'}`);
  if (probe) console.log(`[ISO-02] 生成时探测：${probe.effective ? `可用运行时 ${probe.effective.kind}` : '无可用容器运行时'}`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`报告生成异常退出：${error.stack ?? error.message}`);
    process.exit(2);
  });
