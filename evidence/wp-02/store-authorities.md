# STG-10 · 存储权威登记表（控制面库与知识库）

状态：**已登记，未收口**。本文件只登记现状与收口路径；「哪一份是权威」由项目负责人决定
（见文末「待决定事项」），在决定之前各库的「是否权威 / 是否可写」在
`store-authorities.json` 里留空（null），校验脚本会把这种未决状态如实报为不通过。

## 1. 需求原句与出处

- 需求 **STG-10**，验收原句：「每一服务恰有一个可写权威，控制与知识保有不同写者职责；副本不具备生产写入权或故障兜底资格」。
- 架构依据（`docs/clinical-doc/01-系统架构设计.md`）：
  - `:586`「本机开发环境记录有双库分裂：知识权威库与部署库各一份；控制面 `workbench-startup.sqlite` 与 `workbench.sqlite` 并存。迁移前必须先收口为单库，否则数据源不清。」
  - `:635`「写者：不变：控制面进程写控制库；知识服务是知识数据唯一写者。SQLite 下靠文件锁物理强制……」
  - `:1418`「B0 先建立可重放的 schema 阶梯、SQLite 一类一库、旧库/升级夹具……」
- 开发计划 WP-02 原句：「**不一致的库不自动合并**」。

## 2. 现状一览（每份物理库一行）

| 类别 | 文件 | 路径（来源） | 谁打开（方式） | 写者 | 锁 | 恢复 | 登记状态 |
|---|---|---|---|---|---|---|---|
| 控制 | `control.sqlite` | `<DSH_HOME>/platform/control.sqlite`，`DSH_HOME` 未设时 `.runtime/dsh-home/platform/control.sqlite`（config.ts:669、:663、:671-672） | api-cli.ts:59 可写（`--store` 优先 → 部署配置 `storePath` → 默认路径）；doctor-cli/doctor.ts:131 只读；backup.ts:146 备份（对源只读）；migration.ts:169 只读探测 | 控制面进程（PlatformStore） | WAL、`busy_timeout=5000`、`synchronous=FULL`，写事务 `BEGIN IMMEDIATE`（store.ts:795,797） | backup-cli `restore --backup <dir> --store <target.sqlite>`（五步） | canonical-name；**未决** |
| 控制 | `workbench.sqlite` | `<outDir>/workbench.sqlite`，默认 `.runtime/workbench`（workbench-deployment.cjs:398、:63） | 经部署配置（`PLATFORM_WORKBENCH_DEPLOYMENT`）由 api-cli 打开，可写 | 该部署配置拉起的控制面进程 | 同上 | backup-cli restore（`--store` 指向该文件时适用） | deployment-generated；**未决** |
| 控制 | `workbench-startup.sqlite` | **待核实**（.runtime 下启动脚本在用；start-all-services.ps1:69-79、supervise-services.ps1:37-38 委托的脚本本任务未读） | 常驻控制面服务（3096）可写，方式待核实 | 待核实 | 待核实 | 待核实 | in-use-unverified；**未决** |
| 控制 | `native-workbench.sqlite` | `<home>/platform/native-workbench.sqlite`（native-workbench-start.cjs:118 local、:152 hosted；seed-reports.mjs:23、seed-t12.mjs:23） | api-cli（`--store` 传入）可写；播种脚本可写 | 隔离环境的控制面进程与播种脚本 | 同上 | backup-cli restore（`--store` 指向该文件时适用） | isolated-environment；**未决** |
| 知识 | `knowledge.sqlite` | `<DSH_HOME>/platform/knowledge.sqlite`（cordis.ts:278；bootstrap.ts:245-251） | KnowledgeService（authority-cli.ts:153，`--config <json>` 且 `storePath` 必填；cordis.ts:416）可写；控制面只读绑定快照 | 知识服务（唯一写者） | WAL、`busy_timeout=5000`、`synchronous=FULL`，写事务 `BEGIN IMMEDIATE`（knowledge store.ts:548） | backup.ts 同套备份（`--knowledge`）+ backup-cli（五步） | canonical-name；**未决** |
| 知识 | `knowledge.sqlite`（部署目录） | `<outDir>/knowledge/knowledge.sqlite`，默认 `.runtime/workbench`（workbench-deployment.cjs:389、:180） | 部署生成的常驻知识权威服务，可写 | 部署生成的知识服务进程 | 同上 | backup-cli（`--knowledge`）适用 | deployment-generated；**未决** |
| 插件自管 | `tasks.sqlite` | dm-listing 插件数据目录下（storage.ts:26、:29） | dm-listing 插件进程，可写（storage.ts:29） | 插件自管 | WAL、`busy_timeout=5000`、`synchronous=FULL`（storage.ts:30） | 无（不在范围） | plugin-local；authority=false / writable=false（不在范围） |

> 说明：规范名 `control.sqlite`（config.ts:666-668 注释）：`workbench.sqlite` 曾是 api-cli 的分歧默认名，
> 已被统一取代，**没有自动数据迁移**，手上有旧 `workbench.sqlite` 的运维人员必须自己显式移动文件。
> 部署生成器（workbench-deployment.cjs:398）目前仍产出旧名，未跟上规范名。

## 3. 三类归属说明

1. **控制面类**：按架构「控制面进程写控制库」（01:635）。候选四份（规范名、部署生成、常驻在用、隔离环境），
   哪一份是权威待 D1 决定；未决定前任何一份都不得宣称可写权威。
2. **知识类**：按架构「知识服务是知识数据唯一写者」（01:635）。候选两份（规范名、部署生成），
   控制面对知识库只有只读快照绑定（bootstrap.ts:245-251）。哪一份是权威待 D1 决定。
3. **插件本地类**：`tasks.sqlite` 由 dm-listing 插件自管（storage.ts:29），不属于控制/知识两类，
   **不在 STG-10 收口范围**，登记为 authority=false / writable=false 仅为表意「非候选」。

## 4. 收口步骤（可执行清单，现状未执行）

按顺序执行；任何一步失败即停下评审，不要继续。

1. **停写者**：停常驻控制面（端口 3096）与知识服务写进程。注意 `scripts/supervise-services.ps1:37-38`
   配置的监管会自动重启服务，先停监管再停服务。
2. **备份并记摘要**：用 backup-cli 对拟定为权威的控制库与知识库各备份一份（控制 `--store <权威库>`、
   知识走同一套 `backup.ts` 的 `--knowledge`），记录备份清单里的字节数与 sha256。
3. **改启动脚本指向权威库**（对应 D3，需负责人同意后改 `.runtime` 下脚本，使常驻服务只指向权威库）。
4. **跑校验脚本**：`node scripts/store-authority-check.mjs --layout <现状布局.json>`，直到输出
   `STORE_AUTHORITY_CHECK_EXIT=0`（登记表里权威/可写补齐后才能达到）。
5. **封存其余副本**：把其余副本改名（如 `<原名>.sealed-<日期>.sqlite`），并确认不再被任何启动脚本、
   部署配置指向。

**注明：不一致的库不自动合并**（开发计划 WP-02 原句）。收口只定归属与指向，数据合并另行决策。

## 5. 恢复路径

- 控制面与知识库共用 `packages/platform-control/src/backup.ts` / `backup-cli.ts`：
  `restore --backup <dir> --store <target.sqlite>`（知识走 `--knowledge`），恢复按
  「先校验、清 WAL 侧车、暂存改名、失败回滚」五步（架构 01:610；备份用 `VACUUM INTO` 得到事务一致副本，
  清单记字节数与 sha256，校验时复算摘要并做 `quick_check`、身份 pragma、关键表存在性检查）。
- 演练脚本：`scripts/drill-backup-restore.cjs`、`scripts/backup-cadence.mjs`。
- 文件头自述（架构 01:610）：这是部署能力，不是高可用方案，不承诺 RPO/RTO；
  因此所有副本 `failover=false`，副本不具备故障兜底资格。

## 6. 待决定事项（与 store-authorities.json 的 pendingDecisions 一致）

- **STG-10-D1** 哪一份是控制面权威、哪一份是知识权威？
  建议：以常驻服务当前实际在用的那一份为权威；数据合并不自动做，其余副本改名封存、不再被任何启动脚本指向。
  待项目负责人在 WP-02 收口评审时决定。
- **STG-10-D2** 部署生成器 `workbench-deployment.cjs:398` 是否改回规范名 `control.sqlite`？
  风险：改名后现有部署会指向一个空库（config.ts:666-668：没有自动数据迁移，需要运维先显式移动旧 `workbench.sqlite`）。
  待部署脚本负责人确认迁移提示方案后。
- **STG-10-D3** 常驻服务启动脚本（`.runtime` 下）是否改为只指向权威库？
  需要先读取这些脚本核实 `workbench-startup.sqlite` 的实际路径（本任务未获准读取 `.runtime`）。
  待负责人同意并确认指向方案后。

## 7. 校验脚本用法

```bash
# 校验登记表（默认 evidence/wp-02/store-authorities.json）
node scripts/store-authority-check.mjs

# 指定登记表
node scripts/store-authority-check.mjs --registry <json 路径>

# 追加校验现状布局（{ services:[{name,storePath}], storeFiles:[...] }）
node scripts/store-authority-check.mjs --registry <json> --layout <布局 json>
```

当前登记表全部 authority/writable 留空，校验结果预期是退出码 1 并逐份列出未决库——
这是如实反映「已登记，未收口」的现状，不是脚本缺陷。
