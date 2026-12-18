// 重建执行与目录摘要：执行一条步骤并保留末 20 行输出；逐步执行步骤表并装配记录条目（含
// --skip-upstream 命中的上游跳过分支）；对目录按固定规则算确定性 sha256 摘要。
// 本模块不知道步骤从哪里来；上游目录的遍历限制由调用方通过不传入相关目录来保证，
// 对上游只做 record.mjs 里那条唯一允许的 git 观测。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readUpstreamPorcelain } from './record.mjs';

const OUTPUT_TAIL_LINES = 20;
const toPosix = (value) => value.split(/[\\/]/).join('/');

// 契约：runStep(step) 在 step.cwd 里执行 step.command（argv 数组），返回 { id, exitCode, durationMs, outputTail }；
// outputTail 只保留 stdout/stderr 合并后的末 20 行；超时或 spawn 失败时 exitCode 为 null 且错误并入 outputTail，绝不抛异常。
export function runStep(step) {
  const startedAt = Date.now();
  if (!Array.isArray(step.command) || step.command.length === 0) {
    return { id: step.id, exitCode: null, durationMs: 0, outputTail: '步骤没有可执行命令' };
  }
  const observed = spawnSync(step.command[0], step.command.slice(1), {
    cwd: step.cwd,
    env: { ...process.env, ...step.env },
    encoding: 'utf8',
    timeout: step.timeoutMs,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  const notes = [];
  if (observed.error) notes.push(`spawn error: ${observed.error.message}`);
  if (observed.signal) notes.push(`被信号 ${observed.signal} 终止（timeout=${step.timeoutMs}ms）`);
  const lines = `${observed.stdout ?? ''}\n${observed.stderr ?? ''}`
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
  return {
    id: step.id,
    exitCode: typeof observed.status === 'number' ? observed.status : null,
    durationMs: Date.now() - startedAt,
    outputTail: [...notes, ...lines.slice(-OUTPUT_TAIL_LINES)].join('\n'),
  };
}

// 契约：isUpstreamStep(step) 判断步骤是否上游构建步骤（id 以 `upstream:` 开头）。
export const isUpstreamStep = (step) => step.id.startsWith('upstream:');

// 执行一条已声明步骤并装配记录条目：产物摘要只对本仓库单元计算（上游目录运行期只允许
// git 观测与两条构建命令，其 outputs 按 meta.upstreamOutputsDigestPolicy 记为 declared-only）。
function runRecordedStep(step, upstreamRoot, repoRoot) {
  const displayCwd = (value) => toPosix(relative(repoRoot, value.cwd)) || '.';
  const outcome = runStep(step);
  const entry = {
    id: step.id,
    command: step.command.join(' '),
    cwd: displayCwd(step),
    status: outcome.exitCode === 0 ? 'ok' : 'failed',
    exitCode: outcome.exitCode,
    durationMs: outcome.durationMs,
    outputTail: outcome.outputTail,
    outputs: [],
  };
  for (const dir of step.outputs) {
    if (isUpstreamStep(step)) {
      entry.outputs.push({ dir, digest: null });
      continue;
    }
    try {
      entry.outputs.push({ dir, digest: directoryDigest(join(step.cwd, dir)) });
    } catch (error) {
      entry.status = 'failed';
      entry.outputs.push({ dir, digest: null, digestError: error.message });
    }
  }
  if (upstreamRoot) {
    const observed = readUpstreamPorcelain(upstreamRoot);
    entry.upstreamPorcelainLines = observed.lines.length;
    if (!observed.ok) {
      entry.status = 'failed';
      entry.upstreamProblem = '上游 git status --porcelain 观测失败';
    } else if (observed.lines.length > 0) {
      entry.status = 'failed';
      entry.upstreamProblem = `上游出现被跟踪改动 ${observed.lines.length} 行：\n${observed.lines.join('\n')}`;
    }
  }
  return entry;
}

// 契约：executeSteps(steps, { repoRoot, skipUpstream }) 逐步执行步骤表：声明跳过步与
// --skip-upstream 命中的上游步只记录不执行；每条执行步之后做上游 porcelain 观测；失败即停。
// 返回 { results, failed }，跳过条目为 { id, status:'skipped', skipReason }，不含 command。
export function executeSteps(steps, { repoRoot, skipUpstream }) {
  const upstreamRoot = skipUpstream ? null : steps.find(isUpstreamStep)?.cwd ?? null;
  const results = [];
  for (const step of steps) {
    if (step.skipReason || (skipUpstream && isUpstreamStep(step))) {
      results.push({ id: step.id, status: 'skipped', skipReason: step.skipReason ?? '指定 --skip-upstream，跳过上游构建步骤' });
      continue;
    }
    console.log(`== ${step.id} ==`);
    const entry = runRecordedStep(step, upstreamRoot, repoRoot);
    results.push(entry);
    if (entry.status !== 'ok') return { results, failed: entry };
  }
  return { results, failed: null };
}

// 契约：directoryDigest(dir) 对目录下全部文件按 POSIX 相对路径升序，逐行 `<相对路径>  <文件 sha256 十六进制>`，
// 各行以换行连接后整体取 sha256 返回；空目录返回空串的 sha256，目录不存在时抛出，由调用方决定如何记录。
export function directoryDigest(dir) {
  const lines = [];
  const sha256File = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else lines.push({ path: toPosix(relative(dir, full)), hash: sha256File(full) });
    }
  };
  walk(dir);
  lines.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const text = lines.map((line) => `${line.path}  ${line.hash}`).join('\n');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
