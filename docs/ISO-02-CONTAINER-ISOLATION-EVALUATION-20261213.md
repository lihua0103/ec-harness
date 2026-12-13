# ISO-02 容器隔离评估与试点结论

- 日期：2026-12-13
- 需求：ISO-02「隔离执行：容器或等效 OS 级隔离；无可用运行时不得宣称已隔离」
- 结论：**UNVERIFIED（未验证）**。本机无 docker / podman / WSL 发行版，最小试点未执行；
  不安装、不拉镜像、不以「子进程 + 进程树收口」冒充容器沙箱。真实试点仍为 NOT_RUN。

## 1. 本文边界

- 只记录仓库内已实现能力、本机实跑探测结果与后续试点条件。
- 未读取 `.runtime`、真实项目目录、数据库或任何临床正文；不含凭据与项目数据。
- 本文不构成隔离验收通过，也不替代 ISO-01 的实机取证。

## 2. 已实现能力（代码定位）

| 能力 | 位置 | 说明 |
| --- | --- | --- |
| 运行时探测 | `packages/platform-control/src/isolation/container-runtime.ts:49` | 依次试 `docker --version` → `podman --version` → `wsl -l -v`；命令缺失/超时/非零退出按不可用，不抛异常，不安装 |
| 最小试点 | `packages/platform-control/src/isolation/container-pilot.ts:59` | 有运行时才执行：docker/podman 用 `--network none --read-only --user 65534:65534`，WSL 用非 root；只跑 `node -e "console.log(1)"`，输出恰为 `1` 才 PASS |
| 三态落库 | 同上 `CONTAINER_PILOT_EVIDENCE_REF` | 结论按 ISO-01 的 PASS / FAIL / UNVERIFIED 三态写入 `isolation_evidence:container-pilot` |
| HTTP 入口 | `packages/platform-control/src/http.ts:804-808` | `GET /api/isolation/container-probe` 探测；`POST` 跑试点并落库；未授权回 403 |
| 回归用例 | `packages/platform-control/tests/isolation-container.test.ts` | 探测顺序、无命令不抛、无网络/只读/非 root 判据、FAIL 不伪造通过、无运行时 UNVERIFIED、路由鉴权 |

## 3. 本机实跑（2026-12-13）

命令（仓库根）：

```bash
cd packages/platform-control
node node_modules/tsx/dist/cli.mjs -e "import { probeContainerRuntime } from './src/isolation/container-runtime.ts'; import { runContainerPilot } from './src/isolation/container-pilot.ts'; const probe = probeContainerRuntime(); console.log(JSON.stringify({ probe, pilot: runContainerPilot(probe) }, null, 2));"
```

实测输出（原文）：

```json
{
  "probe": {
    "kind": "none",
    "available": false,
    "reason": "本机无容器运行时：docker --version、podman --version、wsl -l -v 均不可用"
  },
  "pilot": {
    "outcome": "UNVERIFIED",
    "detail": "未执行试点：本机无容器运行时：docker --version、podman --version、wsl -l -v 均不可用",
    "evidenceRef": "isolation_evidence:container-pilot"
  }
}
```

环境：Windows 11 x64，Node v24.23.0。结论：**三项探测均不可用，试点未执行，记 UNVERIFIED**。

## 4. 方案评估

| 方案 | 隔离强度 | 本机现状 | 评估 |
| --- | --- | --- | --- |
| Docker（Linux 容器） | 进程/文件系统/网络命名空间 + cgroup；配合非 root、只读、无网络满足执行隔离 | 未安装 | 目标节点首选；需预装运行时与镜像，离线环境不可自动拉取 |
| Podman（rootless） | 同上，rootless 默认更贴近最小权限 | 未安装 | 与 Docker 同口径，可作备选；试点命令已同参数 |
| WSL | **不是容器沙箱**，仅类容器入口；发行版与宿主边界需单独取证 | 无发行版 | 只能作为降级入口，不能宣称容器隔离；判据与容器同为输出 `1`，但结论等级须标注 WSL |
| 子进程 + Job Object / 进程树收口 | **进程收口，不是安全沙箱**（`src/execution-domain.ts:16` 已声明） | 已有（ISO-01 取证） | 不能替代 ISO-02；只能证明终止与回收，不能证明文件/网络隔离 |
| 远程隔离执行域 | 取决于目标环境 | 未接入 | 不在本票范围；接入时须另立 ADR 与真实取证 |

## 5. 试点条件与验收（后续执行）

真实试点须全部满足，缺一即保持 UNVERIFIED：

1. 目标节点安装 docker 或 podman（或登记为 WSL 降级并单独标注），且 `GET /api/isolation/container-probe` 返回 `available: true` 与实际版本。
2. 试点镜像（默认 `node:22-alpine`）已离线预置；试点不自动拉取。
3. `POST` 试点返回 `PASS`，且 `isolation_evidence:container-pilot` 落库可查，带执行时刻与判据原文。
4. 另做反向证据：容器内写只读挂载失败、无网络访问失败、以 root 启动被拒；三项拒绝各留一条实测记录。
5. 记录运行时版本、镜像摘要、宿主 OS 与内核版本；换节点或换运行时须重跑。

命令（目标节点，服务已启动且具备管理员权限）：

```bash
curl -s -X GET  http://127.0.0.1:3096/api/isolation/container-probe
curl -s -X POST http://127.0.0.1:3096/api/isolation/container-probe
```

## 6. 未完成项

- 真实容器试点（本机无运行时）：**NOT_RUN**，不得写成「已隔离」。
- 反向拒绝演练（只读写入失败、无网络、非 root）：未执行。
- 目标节点的运行时/镜像/内核证据：无。
