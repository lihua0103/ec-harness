/** ISO-02 容器运行时探测：依次试 docker → podman → wsl，只回答「本机有没有可用的容器运行时」，
 *  不安装、不拉镜像、不改系统配置。命令不存在、超时或非零退出都按不可用处理，探测本身不抛异常。
 *  WSL 不是容器沙箱，但它是本机可用的类容器隔离入口，因此单独记为 kind='wsl'，由试点层给判据。 */
import { execFileSync } from 'node:child_process';

/** 探测到的运行时类型；none 表示三种都不可用。 */
export type ContainerRuntimeKind = 'docker' | 'podman' | 'wsl' | 'none';

/** 命令执行器：成功返回 stdout，失败返回 undefined。探测把「命令不可用」当正常结果，不当异常。 */
export type ContainerRuntimeRunner = (file: string, args: readonly string[]) => string | undefined;

/** 一次探测结论：可用时带 kind 与 version，不可用时 kind='none' 并在 reason 里写明试过哪些命令。 */
export interface ContainerRuntimeProbe {
  kind: ContainerRuntimeKind;
  available: boolean;
  version?: string;
  reason?: string;
}

/** 契约：每次调用现场读 EC_CLINICAL_CONTAINER_EXEC_TIMEOUT_MS（不在模块加载期读死），解析为整数且 ≥1000 才生效；缺省、非数字、<1000 一律回落 5000。 */
function resolveContainerExecTimeoutMs(): number {
  const raw = process.env.EC_CLINICAL_CONTAINER_EXEC_TIMEOUT_MS;
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 1000 ? parsed : 5_000;
}

/** 默认执行器：超时取 resolveContainerExecTimeoutMs()（缺省 5s）、隐藏窗口、stdin 关闭；失败（ENOENT/超时/非零退出）一律返回 undefined。 */
export function defaultContainerRuntimeRunner(file: string, args: readonly string[]): string | undefined {
  const timeoutMs = resolveContainerExecTimeoutMs();
  try {
    return execFileSync(file, [...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    // 超时失败行为不变（仍返回 undefined）：错误类型/码不动，只在消息里补实际超时毫秒与环境变量名，便于排查调参。
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
      error.message = `${error.message}（容器命令 ${file} 在 ${String(timeoutMs)}ms 超时被掐断；远程运行时偏慢可调大环境变量 EC_CLINICAL_CONTAINER_EXEC_TIMEOUT_MS）`;
    }
    return undefined;
  }
}

/** wsl.exe 在 Windows 上按 UTF-16LE 输出，按 utf8 读会夹空字符；统一剥掉空字符再判断。 */
function sanitizeWslOutput(output: string): string {
  return output.replace(/\u0000/g, '').trim();
}

/** wsl -l -v 的有效发行版行数：跳过表头（NAME STATE VERSION）与空行。 */
function wslDistributionCount(output: string): number {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^NAME\s+STATE\s+VERSION$/i.test(line)).length;
}

/** 探测本机容器运行时。顺序固定 docker → podman → wsl，命中即返回；全不可用返回 none。
 *  纯探测，不启动容器；run 可注入，测试不依赖本机真实命令。 */
export function probeContainerRuntime(run: ContainerRuntimeRunner = defaultContainerRuntimeRunner): ContainerRuntimeProbe {
  const docker = run('docker', ['--version']);
  if (docker !== undefined && docker.trim() !== '') {
    return { kind: 'docker', available: true, version: docker.trim() };
  }
  const podman = run('podman', ['--version']);
  if (podman !== undefined && podman.trim() !== '') {
    return { kind: 'podman', available: true, version: podman.trim() };
  }
  const wsl = run('wsl', ['-l', '-v']);
  const wslText = wsl === undefined ? '' : sanitizeWslOutput(wsl);
  if (wslText !== '' && !/no installed distributions|没有已安装的发行版/i.test(wslText)) {
    const distributions = wslDistributionCount(wslText);
    if (distributions > 0) {
      return { kind: 'wsl', available: true, version: `WSL 发行版 ${String(distributions)} 个` };
    }
  }
  return {
    kind: 'none',
    available: false,
    reason: '本机无容器运行时：docker --version、podman --version、wsl -l -v 均不可用',
  };
}
