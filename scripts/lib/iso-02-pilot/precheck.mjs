// ISO-02 试点演练的容器运行时预检：逐个试 docker / podman / wsl 的版本命令（各 5 秒超时，
// PATH 用本进程继承的），podman 另取服务端版本；再实测一次与端点同款的最小试点命令，记录
// 耗时毫秒与输出。全部只是探测，不安装任何东西；一个运行时都没有时入口按退出码 2 结束。
import { execFile } from 'node:child_process';

const VERSION_TIMEOUT_MS = 5_000;
// 试点命令含镜像拉取（首次可能从远端仓库拉 node:22-alpine），给到 5 分钟。
const PILOT_TIMEOUT_MS = 300_000;

// 与 packages/platform-control/src/isolation/container-pilot.ts 的 docker/podman 分支同一款命令：
// 无网络、只读、非 root（65534=nobody），只执行 node -e "console.log(1)"，输出恰为 1 才算通过。
export const PILOT_COMMAND = {
  file: 'podman',
  args: ['run', '--rm', '--network', 'none', '--read-only', '--user', '65534:65534', 'node:22-alpine', 'node', '-e', 'console.log(1)'],
};

// 契约：runCommand(file, args, timeoutMs) → Promise<{ file, args, ok, exitCode, ms, stdout, stderr, timedOut }>。
// 不抛异常：命令失败、超时都按结果对象如实记录（timedOut=true 时输出是被截断的部分）。
export function runCommand(file, args, timeoutMs) {
  const startedAt = Date.now();
  return new Promise((resolvePromise) => {
    const child = execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const ms = Date.now() - startedAt;
        resolvePromise({
          file,
          args,
          ok: !error,
          exitCode: error && typeof error.code === 'number' ? error.code : error ? null : 0,
          ms,
          stdout: decodeMaybeUtf16(stdout),
          stderr: decodeMaybeUtf16(stderr),
          timedOut: Boolean(error && error.killed),
        });
      },
    );
    // Windows 下超时杀不掉整棵进程树时兜底再杀一次；正常路径 kill 是空操作。
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, timeoutMs + 1_000).unref();
  });
}

/** wsl.exe 的输出常是 UTF-16LE（带 0x00 字节），按内容挑解码；其余按 utf8。 */
function decodeMaybeUtf16(text) {
  if (typeof text === 'string' && (text.match(/\u0000/g) ?? []).length > text.length / 8) {
    return Buffer.from(text, 'utf8').toString('utf16le');
  }
  return String(text ?? '');
}

/** podman version 输出里取 Server 段版本（远程客户端场景客户端与服务端版本可能不同）。 */
export function parsePodmanServerVersion(versionOutput) {
  const serverSection = String(versionOutput).split(/^Server:/m)[1];
  if (!serverSection) return null;
  const match = serverSection.match(/Version:\s*([0-9][^\s\n]*)/);
  return match ? match[1] : null;
}

// 契约：probeRuntimes() → { runtimes, pilotRun }。runtimes 是逐个探测的结果
// [{ kind, available, version?, serverVersion?, reason? }]；podman 可用时再实测一次试点命令，
// 结果放 pilotRun（podman 不可用时为 null）。探测顺序 docker → podman → wsl，与控制面同款。
export async function probeRuntimes() {
  const runtimes = [];
  const docker = await runCommand('docker', ['--version'], VERSION_TIMEOUT_MS);
  runtimes.push({
    kind: 'docker',
    available: docker.ok,
    version: docker.ok ? firstLine(docker.stdout) : undefined,
    reason: docker.ok ? undefined : shorten(docker.stderr || docker.stdout) || `${docker.exitCode ?? '超时'}`,
  });
  const podman = await runCommand('podman', ['--version'], VERSION_TIMEOUT_MS);
  let podmanServerVersion;
  if (podman.ok) {
    const full = await runCommand('podman', ['version'], VERSION_TIMEOUT_MS);
    podmanServerVersion = full.ok ? parsePodmanServerVersion(full.stdout) : null;
  }
  runtimes.push({
    kind: 'podman',
    available: podman.ok,
    version: podman.ok ? firstLine(podman.stdout) : undefined,
    serverVersion: podman.ok ? podmanServerVersion ?? undefined : undefined,
    reason: podman.ok ? undefined : shorten(podman.stderr || podman.stdout) || `${podman.exitCode ?? '超时'}`,
  });
  const wsl = await runCommand('wsl', ['-l', '-v'], VERSION_TIMEOUT_MS);
  const wslAvailable = wsl.ok && !/没有已安装的分发|no installed distributions/i.test(decodeMaybeUtf16(wsl.stdout));
  runtimes.push({
    kind: 'wsl',
    available: wslAvailable,
    version: wsl.ok ? firstLine(decodeMaybeUtf16(wsl.stdout)) : undefined,
    reason: wsl.ok ? undefined : shorten(wsl.stderr || wsl.stdout) || `${wsl.exitCode ?? '超时'}`,
  });
  // 实测试点命令：只有 podman 可用才跑（控制面的 docker/podman 分支在本机只找得到 podman）。
  const podmanRuntime = runtimes.find((item) => item.kind === 'podman');
  const pilotRun = podmanRuntime?.available ? await runCommand(PILOT_COMMAND.file, PILOT_COMMAND.args, PILOT_TIMEOUT_MS) : null;
  return { runtimes, pilotRun };
}

/** 契约：pilotRunOk(pilotRun) → 实测输出恰为一行 1 才算通过（与端点判据同一口径）。 */
export function pilotRunOk(pilotRun) {
  return Boolean(pilotRun) && pilotRun.ok && pilotRun.stdout.trim() === '1';
}

const firstLine = (text) => String(text ?? '').trim().split('\n')[0] ?? '';
const shorten = (text, max = 200) => String(text ?? '').trim().slice(0, max);
