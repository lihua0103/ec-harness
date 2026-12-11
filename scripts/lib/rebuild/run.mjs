// 重建执行与目录摘要：执行一条步骤并保留末 20 行输出；对目录按固定规则算确定性 sha256 摘要。
// 本模块是纯执行器，不知道步骤从哪里来；上游目录的遍历限制由调用方通过不传入相关目录来保证。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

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
