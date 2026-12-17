// ISO-02 试点演练的控制面子进程管理：spawn api-cli（非部署模式）、轮询 /health 等就绪、
// 停进程（Windows 用 taskkill 杀进程树）并等端口释放。stdout/stderr 各写一个日志文件，
// 进程起不来时入口把日志尾部放进回报。
import { spawn } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';
import http from 'node:http';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { platform } from 'node:os';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CONTROL_DIR = join(REPO, 'packages', 'platform-control');
const READY_TIMEOUT_MS = 120_000;
const HEALTH_INTERVAL_MS = 500;
const STOP_GRACE_MS = 10_000;

// 契约：getHealth(port, timeoutMs) → Promise<{ status }>；连不上或超时 reject，200 resolve。
export function getHealth(port, timeoutMs = 2_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/health', timeout: timeoutMs }, (response) => {
      response.resume();
      resolvePromise({ status: response.statusCode });
    });
    request.on('timeout', () => request.destroy(new Error('health 请求超时')));
    request.on('error', rejectPromise);
  });
}

// 契约：startControlPlane({ port, homeDir, controlDbUrl, knowledgeDbUrl, logDir }) →
// { child, waitReady() }。命令：node node_modules/tsx/dist/cli.mjs src/api-cli.ts --port <port>，
// cwd 固定 packages/platform-control；环境变量 DSH_HOME 指临时目录、EC_CLINICAL_PG_URL /
// KNOWLEDGE_PG_URL 指临时库、EC_CLINICAL_PG_WRITER_LEASE=off、PORT，PATH 原样继承。
// waitReady() 轮询 /health 到 200，最多 120 秒，超时抛错（错误里带日志文件路径）。
export function startControlPlane({ port, homeDir, controlDbUrl, knowledgeDbUrl, logDir }) {
  const stdoutLog = createWriteStream(join(logDir, 'control-plane-stdout.log'));
  const stderrLog = createWriteStream(join(logDir, 'control-plane-stderr.log'));
  const child = spawn(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'src/api-cli.ts', '--port', String(port)],
    {
      cwd: CONTROL_DIR,
      env: {
        ...process.env,
        DSH_HOME: homeDir,
        EC_CLINICAL_PG_URL: controlDbUrl,
        KNOWLEDGE_PG_URL: knowledgeDbUrl,
        EC_CLINICAL_PG_WRITER_LEASE: 'off',
        PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stdout.pipe(stdoutLog);
  child.stderr.pipe(stderrLog);
  const logTail = () => {
    const tailLines = (file) => {
      try {
        const lines = readFileSync(join(logDir, file), 'utf8').trimEnd().split('\n');
        return lines.slice(-30).join('\n');
      } catch {
        return `（${file} 读取失败或为空）`;
      }
    };
    return `control-plane-stdout.log 末 30 行：\n${tailLines('control-plane-stdout.log')}\n`
      + `control-plane-stderr.log 末 30 行：\n${tailLines('control-plane-stderr.log')}`;
  };
  const waitReady = async () => {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let lastError = null;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`控制面进程已退出（code=${child.exitCode} signal=${child.signalCode}）。\n${logTail()}`);
      }
      try {
        const { status } = await getHealth(port);
        if (status === 200) return;
        lastError = new Error(`/health 返回 ${status}`);
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, HEALTH_INTERVAL_MS));
    }
    throw new Error(`控制面 120 秒内未就绪：${lastError?.message}。\n${logTail()}`);
  };
  return { child, waitReady };
}

// 契约：stopControlPlane(child) → 停控制面进程并等它退出。Windows 用 taskkill /PID <pid> /T /F
// （tsx 会派子进程，必须杀整棵树）；其他平台先 SIGTERM，宽限 10 秒后 SIGKILL。
export function stopControlPlane(child) {
  return new Promise((resolvePromise) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolvePromise();
      return;
    }
    const onExit = () => resolvePromise();
    child.once('exit', onExit);
    if (platform() === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, STOP_GRACE_MS).unref();
    }
    // 兜底：宽限期内没等到 exit 也放行，不留悬挂的收尾。
    setTimeout(onExit, STOP_GRACE_MS + 5_000).unref();
  });
}

// 契约：waitForPortRelease(port, timeoutMs?) → 轮询到 /health 连不上（端口已释放）为止，
// 超时抛错。
export async function waitForPortRelease(port, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await getHealth(port, 1_000);
    } catch {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  }
  throw new Error(`端口 ${port} 在 ${timeoutMs}ms 内未释放`);
}
