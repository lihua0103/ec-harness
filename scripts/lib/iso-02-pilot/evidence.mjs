// ISO-02 试点演练的证据落盘与结论判定（纯函数为主）：summary 组装、退出码判定、JSON 落盘。
// summary 是给 ISO-02 审计看的一眼结论，字段白名单固定；limitations 必须如实列出环境局限，
// 不夸大、不省略。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 契约：LIMITATIONS → 本场演练结论的适用边界（至少三条，缺一条 summary 校验就会不过）：
// podman 跑在本机 QEMU 虚拟机里、不是目标节点；控制面以本地开发主体免鉴权调用端点；
// 未验证系统防火墙层的网络出站白名单。
export const LIMITATIONS = [
  '容器运行时是本机 QEMU 虚拟机内的 podman（iso02 连接），不是生产/目标节点上的运行时',
  '控制面以本地开发主体（dev principal）免请求头调用端点，未经过真实身份与授权链路',
  '未验证系统防火墙层的网络出站白名单，只验证了容器内 --network none 无法出站这一层',
];

// 契约：buildSummary(input) → summary 对象。input 各字段：
//   now（Date）、platform { os, release, arch }、runtime { kind, clientVersion, serverVersion, connection }
//   pilotCommandMs（number|null）、pilot { outcome, detail, evidenceRef }、evidenceRows（数组）、
//   scratchDbs { control, knowledge }、controlPlanePort（number）。
// 固定字段：adminPrivilege=false（演练主体不是管理员身份，只有本地开发主体缺省权限）。
export function buildSummary(input) {
  const missing = ['platform', 'runtime', 'pilot'].filter((key) => input[key] === undefined);
  if (missing.length > 0) throw new Error(`buildSummary 缺字段：${missing.join(', ')}`);
  if (!Array.isArray(input.evidenceRows)) throw new Error('buildSummary 需要 evidenceRows 数组');
  if (LIMITATIONS.length < 3) throw new Error('limitations 必须至少三条');
  return {
    capturedAt: (input.now ?? new Date()).toISOString(),
    platform: { os: input.platform.os, release: input.platform.release, arch: input.platform.arch },
    runtime: {
      kind: input.runtime.kind,
      clientVersion: input.runtime.clientVersion ?? null,
      serverVersion: input.runtime.serverVersion ?? null,
      connection: input.runtime.connection ?? null,
    },
    pilotCommandMs: input.pilotCommandMs ?? null,
    pilot: { outcome: input.pilot.outcome, detail: input.pilot.detail, evidenceRef: input.pilot.evidenceRef },
    evidenceRows: input.evidenceRows,
    scratchDbs: { control: input.scratchDbs.control, knowledge: input.scratchDbs.knowledge },
    controlPlanePort: input.controlPlanePort,
    adminPrivilege: false,
    limitations: [...LIMITATIONS],
  };
}

// 契约：determineExitCode(pilotOutcome, evidenceRows) → 0 或 1。试点 PASS 且库里 container-pilot
// 行 ok=1 → 0；FAIL/UNVERIFIED → 1；库里没有 container-pilot 行同样按 1（装配没落库就不算过）。
// ok 兼容数值 1 与文本 '1'（PG 里该列可能是 text，r5 实测 pg 返回字符串）。
// 环境/参数错误不走这里，入口直接用退出码 2。
export function determineExitCode(pilotOutcome, evidenceRows) {
  if (pilotOutcome !== 'PASS') return 1;
  const row = (evidenceRows ?? []).find((item) => item.evidence_name === 'container-pilot');
  return Number(row?.ok) === 1 ? 0 : 1;
}

// 契约：writeEvidenceFiles(outDir, files) → 把 { 文件名: 对象 } 逐个写成 pretty JSON
// （runtime-precheck.json / probe.json / pilot.json / isolation-evidence-rows.json / summary.json），
// 目录不存在就建。返回写入的绝对路径数组。
export function writeEvidenceFiles(outDir, files) {
  mkdirSync(outDir, { recursive: true });
  return Object.entries(files).map(([name, content]) => {
    const path = join(outDir, name);
    writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`);
    return path;
  });
}
