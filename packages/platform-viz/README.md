# @ec-clinical/platform-viz

图表管线纯核心包：把"规格/目录/选项/样式/布局 → 渲染 → 结构验收 → 设计稿配对 → 交付封存"
的通用部分收拢为一个公共包，供多个业务插件复用；不含宿主工具注册、页面业务与临床领域策略。
按 `docs/DM-VIZ-PLUGIN-DESIGN.md` §5.1，在第二个消费插件出现时由 dm-viz 平移而来（2026-11-16）。

## 模块

| 模块 | 内容 |
| --- | --- |
| `errors` | `VizError`（code+detail JSON 契约）、`fail` |
| `spec` | `Dataset` / `ChartSpec` / `Layout` / `Bundle`、校验、稳定序列化与摘要 |
| `catalog` | 内置图表类型目录（不可运行时注册） |
| `option` | 槽位 + 数据集 → ECharts option（数据驱动 builder） |
| `style` | 样式键应用 |
| `plan` | 选型与缺口诊断 |
| `render` | 渲染模型与自包含 HTML 壳（24 列 × 36px 网格）；默认内联随包 ECharts 5.5.1（本地、无 CDN） |
| `accept` | 配置级结构验收（逐项，`pending` 不算通过） |
| `design` | 无头 Chrome CDP 设计稿运行态提取、选项语义比对、逐图配对 |
| `design-compile` | 提取结果 → baked 规格 + 布局 |
| `design-notes` | 卡片说明文字（question/caption/note/evidence）画布内重绘 |
| `store` | 会话级配置存储（数据集/规格/布局整体事务写入） |
| `artifacts` | 服务端会话/执行/attempt 工件目录：独立 attempt、暂存校验后发布、仅供宿主/测试注入的进程内能力 |
| `xlsx` | 工作表 → Dataset（只读 platform-workbook 公开导出） |
| `deliver` | 交付封存（snapshot + 主页面 + acceptance + manifest）、`verifyDelivery` |
| `text` | 粗排文字宽度估算 |

## 工件与封存边界

- 路径由服务端随机会话/执行 ID 和 `mkdtemp` attempt 组成；`pageId` 只作为内容元数据，不参与目录构造，模型参数不能伪造 `ArtifactSession`/`ArtifactExecution`。
- 每次写入使用独占文件名（`wx`）并核对回读字节；文件先写入同文件系统的私有 `.staging`，校验完整后通过一次 `rename` 发布。已发布目录不覆盖，重复交付保留独立历史。
- 失败/取消后的暂存目录**故意保留**用于诊断，本包不自动删除。回收属于部署运维策略：只能按可信服务自有根目录和明确保留期限清理，不得按页面 ID 或扫描结果删除正在被其他运行使用的 attempt；插件不得删除非本次构造的目录。
- `verifyDelivery` 只接受 `published` 目录并校验 manifest、全部文件摘要和 metadata 一致性；它是完整性一致性检查，不是签名或 WORM 存储。
- `0700/0600` 是 POSIX 权限提示，不建立 Windows ACL 隔离；部署必须为服务自有根目录配置访问控制。祖先目录的 junction/符号链接替换和断电持久性不由本包承诺。

## 消费方式

仓库约定：消费插件以相对路径引入 `packages/platform-viz/src/index.js`，esbuild 打包时内联；
不声明对本包的运行时依赖。插件之间禁止互相引用源码——共享逻辑一律收进本包。

## 验证

```
npm run verify
```

（typecheck 含 tests；设计稿提取测试为条件测试，未设 `DM_VIZ_CHROME` 时显式 skipped。）
