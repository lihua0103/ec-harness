# STG-10 · 现状布局取证（--layout，2026-12-12）

命令（仓库根）：

```bash
node scripts/store-authority-check.mjs \
  --registry evidence/wp-02/store-authorities.json \
  --layout evidence/wp-02/store-layout-20261212.json
# STORE_AUTHORITY_CHECK_EXIT=1（登记表 R1–R6 全 PASS，布局 L1 2 处 FAIL，L2 PASS）
```

- 输入布局：`evidence/wp-02/store-layout-20261212.json`（每个服务指向哪个物理库 + 可见库文件清单）。
- 输出结果：`evidence/wp-02/store-authorities-layout-20261212.json`（逐条 finding + 结论）。
- 登记表：`evidence/wp-02/store-authorities.json`（R1–R6 全 PASS，无未决）。

## 1. 这份布局是怎么得到的（重要限制）

按任务约束**没有读取 `.runtime`**（不读真实项目目录/数据库/凭据）。布局全部由仓库可见证据推得，
每个服务的 `evidence` 字段写明出处；磁盘上文件是否存在、字节数、数据量**均未核实**。
因此本文件是「仓库口径的现状」，不是「扫盘结果」。

## 2. 现状布局：每个物理库的归属 / 写者 / 恢复路径

| 服务（谁在用） | 指向的库 | 登记归属 | 写者 | 恢复路径 | L1 |
|---|---|---|---|---|---|
| 常驻控制面（端口 3096，`.runtime\start-control.ps1` 的 `--store`） | `.runtime/platform-live/workbench-startup.sqlite` | `control-startup`：authority=false、writable=false（非权威副本） | 常驻控制面服务进程（同 PlatformStore：WAL、busy_timeout=5000、synchronous=FULL、写事务 BEGIN IMMEDIATE） | 未见指向它的备份脚本；backup-cli 恢复只对 `--store` 指向的文件成立 | **FAIL** |
| 知识权威（KnowledgeService 常驻） | `.runtime/dsh-home/platform/knowledge.sqlite` | `knowledge-canonical`：authority=true、writable=true | 知识服务（知识数据唯一写者） | backup.ts（`--knowledge`）+ backup-cli 五步恢复 | PASS |
| 隔离环境（native local/hosted） | `.runtime/dsh-home/platform/native-workbench.sqlite` | `control-native`：authority=false、writable=false（隔离环境自有库） | 隔离环境控制面进程与播种脚本 | backup-cli（`--store` 指向它时适用） | **FAIL**（口径问题，见 §4） |
| 部署生成的控制面（`--out` 默认 `.runtime/workbench`） | `.runtime/workbench/control.sqlite` | `control-canonical`（规范名 control.sqlite，权威） | 该部署拉起的控制面进程 | backup-cli restore（`--store` 指向它时适用） | PASS |
| 部署生成的知识服务 | `.runtime/workbench/knowledge/knowledge.sqlite` | `knowledge-canonical`（同名规范名） | 部署生成的知识服务进程 | backup-cli（`--knowledge`） | PASS |
| 未被任何服务指向 | `.runtime/dsh-home/platform/control.sqlite` | `control-canonical`：authority=true、writable=true（权威，但常驻服务没指向它） | 控制面进程（当它由 `DSH_HOME` 默认路径启动时） | backup-cli restore | 不在 services 里，L1 不评 |
| dm-listing 插件 | `<插件数据目录>/tasks.sqlite` | `plugin-tasks`（插件自管，不在范围） | 插件进程 | 无（不在范围） | 不在 services 里 |

L2：7 个库文件名全部在登记表里，没有登记表之外的库文件。
旧名 `.runtime/platform-live/workbench.sqlite` 是否仍在磁盘上未核实，故**未列入** `storeFiles`（见布局文件的 `notListed`），
避免把未取证的文件当成现状。

## 3. 与 `--layout` 期望的差异（结论）

期望：每个服务按其库文件名匹配到「登记表里 authority===true 且 writable===true」的那一份。

1. **常驻控制面指向非权威副本（真实缺口，未闭环 = STG-10-D3）**：
   服务指向 `workbench-startup.sqlite`，而登记表里权威是 `control.sqlite`。这正是台账 gap 里
   「常驻服务仍在用非权威的 workbench-startup.sqlite」的实测确认——如实判 FAIL，**没有伪造通过**。
   收口建议（已写入登记表 `pendingDecisions` 的 `STG-10-D3.openEvidence`）：
   ① 先停监管（`scripts/supervise-services.ps1:37-38` 会自动重启），② 把启动脚本的 `--store` 改为
   `<DSH_HOME>/platform/control.sqlite`，③ 旧库改名封存（数据不自动合并，可用 `scripts/migrate-control-store.cjs`
   只迁系统配置数据），④ 重跑本命令到 `STORE_AUTHORITY_CHECK_EXIT=0`。
2. 知识侧已收口：常驻与部署两条路径都落到 `knowledge.sqlite` 的权威条目上（L1 PASS）。
3. 隔离环境 `native-workbench.sqlite` 判 FAIL 是**规则口径问题**：架构 `01:112`/`01:584` 认定隔离环境
   自有控制库、独立部署单元、非本控制面权威，但 L1 没有「隔离环境不计入收口」的开关。
   本次不擅自加豁免（那等于伪造通过），如实保留 FAIL，建议登记表与规则增加 `scope: primary|isolated` 标记，
   由负责人确认后落地。

## 4. 本次未核实项

- `.runtime` 下启动脚本的实际内容与实际 `--store` 取值（约束禁止读取）。
- 上述每个库文件在磁盘上是否存在、大小、行数（同上）。
- 旧名 `workbench.sqlite` 是否仍存在。

以上要么由负责人授权读 `.runtime`，要么由运维在停机窗口执行 §3 的收口步骤时一并取证。

## 5. 2026-12-13 收口复核（D3 配置已改）

- 变更：新增仓库内 `scripts/start-control.ps1`（缺省不传 `--store`，落到 `config.ts` 的
  `CONTROL_STORE_FILENAME=control.sqlite`）；`scripts/start-all-services.ps1:69-79` 与
  `scripts/supervise-services.ps1:37` 改为委托该脚本及 `scripts/restart-control-3096.ps1`。
  布局输入 `store-layout-20261212.json` 的常驻控制面条目改为 `.runtime/dsh-home/platform/control.sqlite`。
- 复核命令：`node scripts/store-authority-check.mjs --layout evidence/wp-02/store-layout-20261212.json`
- 原始输出：`evidence/wp-02/store-authorities-layout-20261213.txt`
- 结果：**L1 常驻控制面 PASS**（指向 `control.sqlite` → `control-canonical`，authority=true、writable=true）；
  L2 PASS。整命令仍 `STORE_AUTHORITY_CHECK_EXIT=1`，唯一 FAIL 是隔离环境
  `native-workbench.sqlite` 的规则口径问题（§3.3，需负责人就 `scope: primary|isolated` 拍板），
  **本次没有为它加豁免或改登记表**。
- 运行态未核实：常驻进程 3096 需重启后才实际切到新库；重启后按本文件 §3 步骤 ④ 重跑并留回执。

