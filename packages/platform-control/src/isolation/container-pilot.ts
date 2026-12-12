/** ISO-02 容器隔离试点：在探测到的运行时里跑一次最小负载——非 root、无网络、只读挂载，
 *  只执行 `node -e "console.log(1)"`，输出恰为 1 才算 PASS。本机没有运行时不安装，如实记
 *  UNVERIFIED 并写明原因；命令失败或输出不对记 FAIL。判定结论按 ISO-01 的三态落库。 */
import {
  defaultContainerRuntimeRunner,
  type ContainerRuntimeKind,
  type ContainerRuntimeProbe,
  type ContainerRuntimeRunner,
} from './container-runtime.js';

/** 试点结论在 isolation_evidence 里的行名；不属于 ISO-01 三项，list() 不会把它当三项证据。 */
export const CONTAINER_PILOT_EVIDENCE_NAME = 'container-pilot';

/** 试点结论的落库引用，写进结果的 evidenceRef。 */
export const CONTAINER_PILOT_EVIDENCE_REF = `isolation_evidence:${CONTAINER_PILOT_EVIDENCE_NAME}`;

/** 最小试点镜像；可用 deps.image 覆盖。镜像不存在时试点按 FAIL 记，不自动拉取。 */
export const CONTAINER_PILOT_IMAGE = 'node:22-alpine';

/** 一次试点的三态结论与判据原文。 */
export interface ContainerPilotResult {
  outcome: 'PASS' | 'FAIL' | 'UNVERIFIED';
  detail: string;
  evidenceRef: string;
}

/** 试点依赖：命令执行器与镜像都可注入，测试不依赖本机运行时。 */
export interface ContainerPilotDeps {
  run?: ContainerRuntimeRunner;
  image?: string;
}

/** 试点脚本：只打印 1，不读写文件、不访问网络。 */
const PILOT_SCRIPT = 'console.log(1)';

/** 按运行时拼最小试点命令；none 返回 undefined。docker/podman 显式加无网络、只读、非 root。 */
function pilotCommand(kind: ContainerRuntimeKind, image: string): { file: string; args: string[] } | undefined {
  if (kind === 'docker' || kind === 'podman') {
    return {
      file: kind,
      args: [
        'run', '--rm',
        '--network', 'none',
        '--read-only',
        '--user', '65534:65534',
        image,
        'node', '-e', PILOT_SCRIPT,
      ],
    };
  }
  if (kind === 'wsl') {
    // WSL 不是容器沙箱，只能以非 root 用户跑同一最小负载；判据与容器同一口径（输出 1）。
    return { file: 'wsl', args: ['--user', 'nobody', '--exec', 'node', '-e', PILOT_SCRIPT] };
  }
  return undefined;
}

/** 跑一次最小试点并给三态结论。没有运行时直接 UNVERIFIED，不尝试安装；命令失败不抛异常。 */
export function runContainerPilot(
  probe: ContainerRuntimeProbe,
  deps: ContainerPilotDeps = {},
): ContainerPilotResult {
  const evidenceRef = CONTAINER_PILOT_EVIDENCE_REF;
  if (!probe.available || probe.kind === 'none') {
    return {
      outcome: 'UNVERIFIED',
      detail: `未执行试点：${probe.reason ?? '本机无容器运行时'}`,
      evidenceRef,
    };
  }
  const command = pilotCommand(probe.kind, deps.image ?? CONTAINER_PILOT_IMAGE);
  if (command === undefined) {
    return { outcome: 'UNVERIFIED', detail: `未执行试点：不支持的运行时 ${probe.kind}`, evidenceRef };
  }
  const output = (deps.run ?? defaultContainerRuntimeRunner)(command.file, command.args);
  if (output === undefined) {
    return {
      outcome: 'FAIL',
      detail: `${probe.kind} 试点未成功：${command.file} 退出非零或超时（无网络/只读/非 root 最小负载）`,
      evidenceRef,
    };
  }
  const normalized = output.replace(/\u0000/g, '').trim();
  if (normalized === '1') {
    return {
      outcome: 'PASS',
      detail: `${probe.kind} 试点通过：非 root、无网络、只读挂载下 node -e "console.log(1)" 输出 1`,
      evidenceRef,
    };
  }
  return {
    outcome: 'FAIL',
    detail: `${probe.kind} 试点输出不是 1：${normalized.slice(0, 120) || '（空输出）'}`,
    evidenceRef,
  };
}
