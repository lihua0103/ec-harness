# ISO-02 容器/虚拟机隔离评估报告（生成于 2026-12-15）

- 需求：ISO-02「容器或虚拟机隔离评估与试点」（P2 / 批次 B4）；验收：评估报告与试点结论各一。
- 本报告由 `scripts/iso-02-report.mjs` 生成：内容派生自落盘试点证据（`evidence/s6/iso-02-container-pilot-*/`）与生成时只读探测；§4 方案评估与 §6 未完成项为静态评估口径（来源已注明），其余段落均由证据数据渲染。
- 试点结论：**PASS**（单独成节见 §5，自含可引用）。

## 结论速览

- 试点结论：**PASS**——podman 试点通过：非 root、无网络、只读挂载下 node -e "console.log(1)" 输出 1（§5）
- 生成时探测：本机无可用容器运行时（docker/podman/wsl 三项探测均不可用，明细见 §2.1）
- 反向拒绝演练（只读写入失败 / 无网络出站白名单 / root 启动被拒）：落盘证据中无专项记录，未完成（§6）
- UNVERIFIED 项：生成时探测无可用容器运行时（无容器环境）

## 1. 评估方法

- 数据来源：
  - 落盘试点证据：`evidence/s6/iso-02-container-pilot-*/`（summary.json、runtime-precheck.json、isolation-evidence-rows.json、probe.json；其中 isolation-evidence-rows.json 是 `isolation_evidence:container-pilot` 行的落盘快照，原表在演练临时库里、收尾即删）。
  - 生成时只读探测：docker --version / podman --version（可用时另取服务端版本）/ wsl -l -v，各 5000ms 超时；不执行容器、不拉镜像、不安装、不连数据库。
- 三态口径：PASS / FAIL / UNVERIFIED 判定与判据以 `packages/platform-control/src/isolation/container-pilot.ts:59（runContainerPilot）` 为准——非 root（65534:65534）、无网络（--network none）、只读挂载（--read-only）下执行 node -e "console.log(1)"，输出恰为 1 才算 PASS；无运行时不安装、如实记 UNVERIFIED。
- 运行时探测口径：依次 docker → podman → wsl，命中即用（`packages/platform-control/src/isolation/container-runtime.ts:61（probeContainerRuntime）`）；WSL 不是容器沙箱，只能作降级入口并单独标注。
- 结论成立口径：试点 PASS 仅在 `isolation_evidence:container-pilot` 行存在且 ok=1 时成立（对齐演练 `scripts/lib/iso-02-pilot/evidence.mjs` 的 determineExitCode）。
- 数据边界：本报告只读上述证据工件与版本命令输出；不读 fixtures、不读临床数据、不读生产库。
- 方案评估口径：沿用 `docs/ISO-02-CONTAINER-ISOLATION-EVALUATION-20261213.md` §4 的评估维度；该文档成文时本机三项探测均不可用（记 UNVERIFIED），本机可用性现状以本报告 §2 为准。

## 2. 容器运行时探测结果

### 2.1 生成时探测（2026-12-15T06:14:49.260Z）

| 运行时 | 可用 | 版本 | 服务端版本 | 不可用原因 |
| --- | --- | --- | --- | --- |
| docker | 否 | — | — | 超时 |
| podman | 否 | — | — | 超时 |
| wsl | 否 | — | — | 输出解码异常（wsl.exe 为 UTF-16LE，按 utf8 呈乱码），按不可用处理；原文：未뿯宽装붿用뿯亽 Linux 뿯皽 Windows 子뿯粽뿯纽。뿯厽붿过运붿 “wsl.exe --install” 进붿뿯宽装。 有关뿯붿붿潏ౠ뿯붿뿯붿뿯붿 https://aka.ms/wslinstall |

生效运行时：**无（kind=none）**——本机无容器环境（明细见上表）。此状态下试点无法执行：如无落盘试点证据，试点结论必须保持 **UNVERIFIED**，不得宣称已隔离。

### 2.2 历次落盘探测与运行时

| 落盘目录 | capturedAt | 运行时 | 客户端版本 | 服务端版本 | 连接 |
| --- | --- | --- | --- | --- | --- |
| `evidence/s6/iso-02-container-pilot-20261213-r5` | 2026-12-13T04:41:54.688Z | podman | podman version 5.4.2 | 5.4.2 | podman 远程客户端默认连接 iso02 → 本机 QEMU 虚拟机内的 podman 服务 |
| `evidence/s6/iso-02-container-pilot-20261213-final` | 2026-12-13T04:44:48.883Z | podman | podman version 5.4.2 | — | podman 远程客户端默认连接 iso02 → 本机 QEMU 虚拟机内的 podman 服务 |
| `evidence/s6/iso-02-container-pilot-20261213-final2` | 2026-12-13T04:47:36.700Z | podman | podman version 5.4.2 | 5.4.2 | podman 远程客户端默认连接 iso02 → 本机 QEMU 虚拟机内的 podman 服务 |

## 3. 最小试点三态取证逐条

逐条收录（capturedAt 升序，含 FAIL/UNVERIFIED，不挑结果）：

口径说明：「试点结论（三态）」来自控制面端点 POST /api/isolation/container-pilot（容器内执行，命令超时走 EC_CLINICAL_CONTAINER_EXEC_TIMEOUT_MS 缺省 5000ms，见 packages/platform-control/src/isolation/container-runtime.ts:20-25）；「预检直跑命令」是演练预检在脚本侧直跑的同款命令（300 秒超时，scripts/lib/iso-02-pilot/precheck.mjs）。两者是不同环节的实测，远程运行时偏慢时可能分歧（如 final：直跑通过而端点 FAIL）。

| 落盘目录 | capturedAt | 运行时 | 试点结论（三态） | isolation_evidence 行 ok | 预检直跑命令 | 耗时 ms |
| --- | --- | --- | --- | --- | --- | --- |
| `evidence/s6/iso-02-container-pilot-20261213-r5` | 2026-12-13T04:41:54.688Z | podman | **PASS** | 1 | 通过（输出恰为 1） | 1375 |
| `evidence/s6/iso-02-container-pilot-20261213-final` | 2026-12-13T04:44:48.883Z | podman | **FAIL** | 0 | 通过（输出恰为 1） | 9049 |
| `evidence/s6/iso-02-container-pilot-20261213-final2` | 2026-12-13T04:47:36.700Z | podman | **PASS** | 1 | 通过（输出恰为 1） | 1479 |

- `evidence/s6/iso-02-container-pilot-20261213-r5`（capturedAt 2026-12-13T04:41:54.688Z）——**PASS**：podman 试点通过：非 root、无网络、只读挂载下 node -e "console.log(1)" 输出 1
  - isolation_evidence:container-pilot 行：ok=1（measured_at 2026-12-13T04:41:54.450Z；evidence 原文：podman 试点通过：非 root、无网络、只读挂载下 node -e "console.log(1)" 输出 1）
  - 预检直跑命令：`podman run --rm --network none --read-only --user 65534:65534 node:22-alpine node -e console.log(1)` → 通过（输出恰为 1），耗时 1375ms，stdout="1\n"
- `evidence/s6/iso-02-container-pilot-20261213-final`（capturedAt 2026-12-13T04:44:48.883Z）——**FAIL**：podman 试点未成功：podman 退出非零或超时（无网络/只读/非 root 最小负载）
  - isolation_evidence:container-pilot 行：ok=0（measured_at 2026-12-13T04:44:48.387Z；evidence 原文：podman 试点未成功：podman 退出非零或超时（无网络/只读/非 root 最小负载））
  - 预检直跑命令：`podman run --rm --network none --read-only --user 65534:65534 node:22-alpine node -e console.log(1)` → 通过（输出恰为 1），耗时 9049ms，stdout="1\n"
- `evidence/s6/iso-02-container-pilot-20261213-final2`（capturedAt 2026-12-13T04:47:36.700Z）——**PASS**：podman 试点通过：非 root、无网络、只读挂载下 node -e "console.log(1)" 输出 1
  - isolation_evidence:container-pilot 行：ok=1（measured_at 2026-12-13T04:47:36.583Z；evidence 原文：podman 试点通过：非 root、无网络、只读挂载下 node -e "console.log(1)" 输出 1）
  - 预检直跑命令：`podman run --rm --network none --read-only --user 65534:65534 node:22-alpine node -e console.log(1)` → 通过（输出恰为 1），耗时 1479ms，stdout="1\n"

## 4. 方案评估

评估维度沿用 `docs/ISO-02-CONTAINER-ISOLATION-EVALUATION-20261213.md` §4；该文档成文时本机三项探测均不可用，其后 2026-12-13 落盘的试点证据显示 podman 远程运行时可用并跑通试点（见 §2.2、§3）。本机可用性现状以 §2 生成时探测为准。

| 方案 | 隔离强度 | 评估 |
| --- | --- | --- |
| Docker（Linux 容器） | 进程/文件系统/网络命名空间 + cgroup；配合非 root、只读、无网络满足执行隔离 | 目标节点首选；需预装运行时与镜像，离线环境不自动拉取（试点判据同款） |
| Podman（rootless） | 同上，rootless 默认更贴近最小权限 | 与 Docker 同口径，可作备选；2026-12-13 落盘试点已在其上跑通（§3） |
| WSL | **不是容器沙箱**，仅类容器入口；发行版与宿主边界需单独取证 | 只能作为降级入口，不能宣称容器隔离；判据与容器同为输出 1，结论等级须标注 WSL |
| 子进程 + Job Object / 进程树收口 | **进程收口，不是安全沙箱**（platform-runtime/src/execution-domain.ts:16 已声明） | 不能替代 ISO-02；只能证明终止与回收，不能证明文件/网络隔离（ISO-01 取证范围） |
| 远程隔离执行域 | 取决于目标环境 | 不在本票范围；接入时须另立 ADR 与真实取证 |

## 5. 试点结论（自含节，可单独引用）

- **结论：PASS**
- 判定依据：`evidence/s6/iso-02-container-pilot-20261213-final2/summary.json`（capturedAt 2026-12-13T04:47:36.700Z，为落盘运行中最新）；端点试点 outcome=PASS，isolation_evidence:container-pilot 行 ok=1（measured_at 2026-12-13T04:47:36.583Z）。
- 判据原文：podman 试点通过：非 root、无网络、只读挂载下 node -e "console.log(1)" 输出 1
- 判据口径：非 root（65534:65534）、无网络（--network none）、只读挂载（--read-only）下执行 node -e "console.log(1)"，输出恰为 1 才算 PASS（packages/platform-control/src/isolation/container-pilot.ts:59（runContainerPilot））。
- 运行时：podman（客户端 podman version 5.4.2；服务端 5.4.2；连接：podman 远程客户端默认连接 iso02 → 本机 QEMU 虚拟机内的 podman 服务）。
- 局限（来自落盘 summary.limitations）：
  1. 容器运行时是本机 QEMU 虚拟机内的 podman（iso02 连接），不是生产/目标节点上的运行时
  2. 控制面以本地开发主体（dev principal）免请求头调用端点，未经过真实身份与授权链路
  3. 未验证系统防火墙层的网络出站白名单，只验证了容器内 --network none 无法出站这一层
- 适用声明：本结论仅证明上述最小负载曾在该运行时内执行成功；不宣称生产/目标节点已具备容器隔离（局限第 1 条），反向拒绝演练未做（§6）。

## 6. 未完成项与适用边界

- 反向拒绝演练（容器内只读挂载写入失败、无网络出站白名单、root 启动被拒）：落盘证据中无专项记录（isolation-evidence-rows.json 仅含 container-pilot 行），`docs/ISO-02-CONTAINER-ISOLATION-EVALUATION-20261213.md` §5 所列「三项拒绝各留一条实测记录」未满足。
- 镜像摘要：落盘试点证据未记录镜像摘要（summary 只有运行时版本与耗时），`docs/ISO-02-CONTAINER-ISOLATION-EVALUATION-20261213.md` §5 所列「记录镜像摘要」未满足。
- 目标节点（生产/验收环境）的运行时、镜像与内核取证：落盘证据中无——试点运行时是本机 QEMU 虚拟机内的 podman（iso02 连接），换节点或换运行时须重跑试点。
- 红线：无可用运行时不得宣称已隔离；本报告任何 UNVERIFIED 项在补齐证据前保持原状。

## 附录：输入工件完整性（sha256）

| 工件 | 字节 | sha256 |
| --- | --- | --- |
| `evidence/s6/iso-02-container-pilot-20261213-r5/summary.json` | 1387 | `3433f2b7849873dfaed88952cb24d4fe432cd54fc098a349edd0c83428b6b99b` |
| `evidence/s6/iso-02-container-pilot-20261213-r5/runtime-precheck.json` | 940 | `47ebb009e345e71f03330769e87c438f4aa9f9422c8207e12b20db3cb9f9a56f` |
| `evidence/s6/iso-02-container-pilot-20261213-r5/isolation-evidence-rows.json` | 229 | `2889e22626c42f871c314f18b52466ccc1aff245c8b8170bdce0aeee46943c14` |
| `evidence/s6/iso-02-container-pilot-20261213-r5/probe.json` | 134 | `8374828231f5e1f61669321eb2f4d6f612f90c8ffdb3ddbb7cf01aeaaa2ea2c1` |
| `evidence/s6/iso-02-container-pilot-20261213-final/summary.json` | 1386 | `955869b6adedec315cd14bfa34cd74b7c76c2950f4a2483298bb1bc2e06bc2b6` |
| `evidence/s6/iso-02-container-pilot-20261213-final/runtime-precheck.json` | 908 | `236f75225b3f2f5ec71c9c6cda1c0183be108afd7cb2369e2c6708c503a2d1b0` |
| `evidence/s6/iso-02-container-pilot-20261213-final/isolation-evidence-rows.json` | 230 | `656d9ea614ba095f9e88a549cc8a07da634b441ea727ad95d42f786de36ea7f0` |
| `evidence/s6/iso-02-container-pilot-20261213-final/probe.json` | 134 | `2944f734f503ec80b5720570727cbff72272f749bdd0c148d8f3f8a29599d2df` |
| `evidence/s6/iso-02-container-pilot-20261213-final2/summary.json` | 1387 | `7a1c334d2b3d13461db078c49f7e26d3f85805321599e1984598bb658f441b8d` |
| `evidence/s6/iso-02-container-pilot-20261213-final2/runtime-precheck.json` | 940 | `b4d19fd015c1f82b44e46518442e243d5767674c5fe3f47d299f9f607421df96` |
| `evidence/s6/iso-02-container-pilot-20261213-final2/isolation-evidence-rows.json` | 229 | `519decc0ce588ecaae9dea43d285316442c603edd22dee89ba03e30d7e085eab` |
| `evidence/s6/iso-02-container-pilot-20261213-final2/probe.json` | 133 | `55f90bb5ff4a21db43cde10247ff6b4b50fd71c6433a346662fee7c822f5ac82` |

---

- 生成器：`scripts/iso-02-report.mjs`（node v24.23.0）
- 生成命令：`node scripts/iso-02-report.mjs`
- 生成时间：2026-12-15T06:14:49.261Z
