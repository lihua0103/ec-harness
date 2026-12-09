# H06-03 许可证与 SBOM 复核包 · 法务 / 供应链

状态：**待签（PENDING）**。工程侧清单已生成，法务与供应链结论未作出。

- 基线：`c251a2b`（工作树含 2026-12-05 变更；发布前须在冻结制品上重算）
- 生成物：[sbom.json](sbom.json)（CycloneDX 1.5，`2026-12-05T07:28:20.712Z`，39 个组件）
- 生成器：[sbom-inventory.mjs](../../scripts/sbom-inventory.mjs)，命令 `node scripts/sbom-inventory.mjs --out evidence/h06-03/sbom.json`
- 自检：`node scripts/sbom-inventory.mjs --check` → `SBOM_CHECK_PASS components=39`
- 关联：[H-DECISION-H06](H-DECISION-H06-20261205.md)、[H-SIGNOFF-REGISTER](H-SIGNOFF-REGISTER-20261205.md)

**方法边界**：只读本仓 manifest 与**本机已安装依赖**的 `license` 字段；不联网、不查询外部许可证库、不推断未声明许可证。未安装或未声明一律记 `UNDECLARED`。本清单覆盖声明依赖，不含完整传递闭包与文件级哈希，不能替代正式 SCA 工具。

---

## 一、许可证汇总（本次生成）

| 许可证 | 组件数 | 说明 |
|---|---|---|
| MIT | 27 | 第三方依赖，均来自已安装包声明 |
| UNDECLARED | 7 | 本仓 `packages/*` 自身未声明 `license` 字段 |
| UNLICENSED | 4 | 本仓 `plugins/*` 显式声明为 `UNLICENSED`（专有） |
| Apache-2.0 | 1 | `typescript` |
| LGPL / MPL / GPL / AGPL / CDDL / EPL | **0** | 本次解析图中无 copyleft 组件 |

`UNDECLARED` 清单：`@ec-clinical/platform-control`、`platform-identity`、`platform-knowledge`、`platform-runtime`、`platform-viz`、`platform-workbench`、`platform-workbook`。

## 二、点名项复核

### 2.1 libvips（LGPL-3.0-or-later，通常经 `sharp` 引入）

- 本仓全量 `package.json` 无 `sharp`；各包 `node_modules` 无 `sharp`；根目录无 `node_modules`。
- 结论：**当前依赖图不含 libvips / sharp**，LGPL 义务不因现有代码触发。
- 若后续为图像处理重新引入：需在发布前登记动态链接方式、保留 LGPL 文本与源码获取途径、允许替换库版本；不得以静态链接规避。
- 证据：`git grep '"sharp"' -- '**/package.json'` 0 命中；`node scripts/sbom-inventory.mjs` 无 sharp 组件。

### 2.2 libreoffice-kit（MPL-2.0）

- 本仓无 `libreoffice` / `office-kit` 依赖；上游检出中仅存在归档说明文本，未进入本仓依赖图。
- 结论：**当前发布不包含 libreoffice-kit**，MPL 义务不触发。
- 若启用 Office 预览/转换能力：MPL-2.0 为文件级 copyleft，须保留许可证与源码可得性，修改文件需公开；需在启用该能力的适配器 ADR 中单列。
- 证据：`git grep -i "libreoffice\|office-kit"` 仅文档/归档命中；SBOM 无对应组件。

### 2.3 SBOM 自身

- 已生成 CycloneDX 1.5 清单并纳入证据目录；当前为**直接依赖级**清单，版本优先取锁文件解析值，缺失时记声明范围。
- 局限：不含传递依赖、文件哈希与签名；`@ec-clinical/*` 工作区组件按包名去重。
- 发布要求：每次 RC 重新生成并与制品摘要一起归档；若后续接入完整 SCA，需以工具输出替换本清单并保留差异说明。

## 三、签署前必须完成的工程动作

| 动作 | 责任 | 关闭判据 |
|---|---|---|
| 为 7 个 `packages/*` 声明 `license`（专有或内部许可） | 研发 | SBOM 中 UNDECLARED 归零 |
| 确认 4 个插件 `UNLICENSED` 的分发边界（仅内部/随产品） | 法务 + 产品 | 书面结论 |
| 第三方 NOTICE/许可证文本随制品分发 | 供应链 | 发布包内含 NOTICE 与许可证目录 |
| 为 `plugins/dm-viz` 补锁文件，保证依赖可复现 | 研发 | **已完成（2026-12-05）**：`plugins/dm-viz/pnpm-lock.yaml` 已生成并入库 |
| 若启用 Office 预览：单独 ADR + MPL 义务清单 | 架构 + 法务 | ADR 批准 |
| SBOM 与 RC 冻结清单同摘要归档 | 供应链 | 归档记录可复算 |

## 三·补　2026-12-05 更新（ECharts 本地内联 + 范围澄清）

- **ECharts 5.5.1 已改为随包本地内联**：`packages/platform-viz/assets/echarts-5.5.1.min.js`，许可证正文 `ECHARTS-LICENSE.txt`（Apache-2.0）、`ECHARTS-NOTICE.txt` 同目录随包分发；`platform-viz` 的 `files` 已包含 `assets`。生成的图表页不再引用 `cdn.jsdelivr.net`，无第三方脚本出站。
- 因此本仓新增 1 个直接第三方组件：`echarts@5.5.1`（Apache-2.0），但它是**随包静态资产**而非 npm 依赖，`sbom-inventory.mjs` 不解析 `assets/`，SBOM 组件数保持 39；许可证登记以本文件单列。若后续把 echarts 改为 npm 依赖，SBOM 应增至 40。
- **许可证范围澄清**：审计 §9.3 #3/#4 的 LGPL（`@img/sharp-win32-x64`/libvips）与 MPL（`libreoffice-kit`）发生在**上游 DSH 宿主二进制**，不在本仓 `packages/plugins` 的依赖图中；本文件仅对本仓制品作出结论。若发布物捆绑上游宿主，须由法务按上游清单另行对账，不得用本文的「0 copyleft」覆盖。
- 仍未完成：7 个 `packages/*` 的 `license` 字段、4 个插件的专有分发边界、NOTICE 随包归档方式、SBOM 传递依赖覆盖。


## 四、签署栏（法务 / 供应链分别填写）

```json
{
  "ticket": "H06-03",
  "decision": "ACCEPTED",
  "scope": "<产品版本 + 发布范围 + 有效期>",
  "signer": "<法务或供应链具名，不得为 agent:/bot:/model:>",
  "role": "LEGAL_COUNSEL | SUPPLY_CHAIN_LEAD",
  "date": "YYYY-MM-DD",
  "evidence_ref": "evidence/h06-03/sbom.json + 本文件 + NOTICE 归档编号",
  "conditions": []
}
```

字段模板见 `evidence/h06-03/signoff.template.json`；只有实际签署并改名为 `signoff.json` 才会让 H06-03 从 `NOT_RUN` 转 PASS。

## 五、结论口径

- 当前可确认：依赖图中无 LGPL/MPL/GPL 组件，libvips 与 libreoffice-kit 均未被引入。
- 当前不可确认：7 个包许可证未声明、4 个插件专有分发边界、第三方 NOTICE 是否随包、SBOM 是否覆盖传递依赖。
- 因此 H06-03 仍为 `NOT_RUN`；本文件不构成法务意见，也不替代组织签署。
