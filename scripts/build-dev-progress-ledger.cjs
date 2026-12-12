/**
 * 生成开发过程留痕台账（Excel .xlsx，零依赖）。
 *
 * 为什么零依赖：仓库根没有 package.json，各包独立；为一份台账引入 exceljs/xlsx
 * 会污染依赖树。xlsx 本质是 ZIP + 若干 XML，这里直接按 OOXML 最小结构写出。
 *
 * 输出：docs/DEV-PROGRESS-LEDGER-20261211.xlsx
 *   表1 开发日志   —— 按日期记录每天做了什么（来自 git 历史 + 本轮实施）
 *   表2 需求覆盖   —— 208 条需求的现状分布与编号清单
 *   表3 工作包进度 —— WP-01~WP-21 的批次、依赖、验收出口、当前状态
 *   表4 阶段门禁   —— 架构 M0-M5 与实施批次 B0-B4 的出口条件
 *
 * 用法：node scripts/build-dev-progress-ledger.cjs
 */
'use strict';

const { readFileSync, writeFileSync, mkdirSync } = require('node:fs');
const { dirname, join } = require('node:path');
const { deflateRawSync } = require('node:zlib');

const OUT = join(__dirname, '..', 'docs', 'DEV-PROGRESS-LEDGER-20261211.xlsx');

// ───────────────────────── 数据 ─────────────────────────

/** 表1：开发日志。来源＝git 提交历史（2026-11-11 起）+ 2026-12-11 本轮实施明细。 */
const DEV_LOG = [
  ['日期', '阶段/批次', '工作内容', '类型', '证据（commit / 文件）', '结果'],
  ['2026-11-11', 'B0', '建立源码基线并强制开发规范', 'chore', '470b54e', '完成'],
  ['2026-11-11', 'B0', 'CI 通道与企业身份/数据录入合同', 'chore', '812b3b7', '完成'],
  ['2026-11-11', 'B0', '导航记录 Git 基线、CI staging、身份合同', 'docs', '2dc72d0', '完成'],
  ['2026-11-11', 'B0', '企业身份与项目数据访问解析', 'feat', '53fd85e', '完成'],
  ['2026-11-13', 'B1a', 'dm-dvp 校验 Dynamic Type 枚举并报告未识别值', 'fix', '92fc483', '完成'],
  ['2026-11-14', 'B1a', '工作台原生会话绑定、Listing 场景与运行守卫', 'feat', '083a5ed', '完成'],
  ['2026-11-18', 'B1a', '工作台 UX 止血 + 审计/溯源展示', 'feat', '1f6150e', '完成'],
  ['2026-11-18', 'B1a', '三指针卡片、SC-03 重跑循环、诚实身份面板', 'feat', '6e8b35b', '完成'],
  ['2026-11-18', 'B1a', '统一待办、keyset 查询、全局面板、确定性评测与 a11y', 'feat', '83ca5f7', '完成'],
  ['2026-11-18', 'B1a', '提交 service 引用的交付与可观测模块', 'fix', '28582c1', '完成'],
  ['2026-11-18', 'B1a', '搜索与评测集客户端解包 {items} 信封', 'fix', 'e940ca7', '完成'],
  ['2026-11-18', 'B1a', '任意位置 Esc 关闭命令面板', 'fix', 'e2b1fa3', '完成'],
  ['2026-11-20', 'B1a', '按插件知识智能体、可信作用域、固定快照与验收', 'feat', '3ad6379', '完成'],
  ['2026-11-20', 'B1a', '内嵌会话恢复 View 标签', 'fix', 'b86705a', '完成'],
  ['2026-11-25', 'B1b', '企业平台批次：工作台、控制/知识面、插件', 'feat', '8198d74', '完成'],
  ['2026-11-25', 'B1b', 'R1–R6 整改：审批职责分离、字节摘要、worker 隔离、员工 web 治理、知识绑定、outbox 台账', 'fix', '5e69596', '完成'],
  ['2026-11-29', 'B1b', 'P0 批-1 止血：空闲状态机、移除无条件 V5 覆盖、紧凑字体、工具菜单本地化', 'fix', '3dacfed', '完成'],
  ['2026-11-29', 'B1b', 'A 组 P1 加固：exitProven 门、知识计数、身份 fail-closed、viz describe 过滤、dvp 路径/原子写', 'fix', 'aafde3f', '完成'],
  ['2026-11-30', 'B1c', 'spawn permit 经 launch_id 唯一索引实现幂等（并发派发不重复 GRANTED）', 'fix', 'b7013cc', '完成'],
  ['2026-11-30', 'B1c', 'viz/plugins 无头浏览器抓取的协作式取消', 'fix', '89276b3', '完成'],
  ['2026-11-30', 'B1c', '跨包 src 导入收敛到包入口（B4 部分）', 'refactor', '78b8511', '完成'],
  ['2026-11-30', 'B1c', '测试文件跨包导入收敛到包名（B4 完成）', 'fix', 'de82493', '完成'],
  ['2026-11-30', 'B1c', '知识用量推送重试队列（A2），不再 fire-and-forget', 'fix', '4bb7aee', '完成'],
  ['2026-11-30', 'B1c', '修复 A1/A10 加固导致的测试失败', 'fix', '59b95b4', '完成'],
  ['2026-11-30', 'B1c', '审计整改交付报告：已关闭/NOT_RUN/欠账如实标注', 'docs', 'aa755b7', '完成'],
  ['2026-11-30', 'B1c', '移除 knowledge ./src/* 通配导出（B4 完成）', 'refactor', 'd33b9ed', '完成'],
  ['2026-11-30', 'B1c', '交付报告补入 B4 完成情况', 'docs', 'aabc4e1', '完成'],
  ['2026-11-30', 'B1c', 'B1 对象根工具输出 + B3 服务拆分 + P2 导出收敛', 'feat', '53b2635', '完成'],
  ['2026-12-02', 'B1c', '工作台模型路由配置：平台设置页配置完整 provider 路由并同步宿主', 'feat', 'fbf0654', '完成'],
  ['2026-12-03', 'B1c', 'KT-0..KT-6 知识转移实施 + 需求书 P0 批 + P1/P2 开发票', 'feat', '28bbaac', '完成'],
  ['2026-12-03', 'B1c', 'P1-P0 considered 标签 + 训练控制器展示决策层', 'feat', 'a846cb2', '完成'],
  ['2026-12-03', 'B1c', 'dm-dvp 0.3.17→0.3.18，P0 批插件整改随宿主重登记', 'chore', 'c251a2b', '完成'],
  ['2026-12-09', 'B1c', '冻结 rc.5 开发基线（DSH 2.2 开发定稿前工作树）', 'chore', '4c7b6b6', '完成'],
  ['2026-12-09', 'B1c', '补入 DVP 项目分析与运行验收记录（数据所有者确认入库）', 'docs', '51e7170', '完成'],
  ['2026-12-11', '验收', '七分册验收计划执行：01 门禁 15 条（verify-all 46/46，2026-12-12 实测）、02 接口 34 条、06 非功能 24 条', 'feat', '29cecbd + docs/ACCEPTANCE-TEST-PLAN-20261210/', '部分完成：verify-all 终局 46/46（2026-12-12 `PGPASSWORD=123456 node scripts/verify-all.cjs` 两次实测 exit 0、46/46 verification commands passed：首次 858s，复跑 14 分 18 秒；此前 45/46 系并发干扰：17 例 PG 事务用例被并发跑测互踩，隔离复跑 2337/2340、2 例 PG 桥 60s 超时均发生在清理阶段、1 跳过）；控制面 PG 合同 26/26、知识包 PG 合同 19/19；错误码 1391 条；02 PASS12/FAIL2/BLOCKED20；06 PASS1/PARTIAL2/BLOCKED15/NOT_RUN6；NFR-01 静默 hit p50 22.7ms / p95 31.9ms'],
  // control 终态为 2026-12-12 实测：修复前 2412 通过 / 3 失败，修复后定向 32/0、知识包全量 775/0；PG 测试库隔离修复后三个 PG 文件 28/28 全绿。
  ['2026-12-11', '验收', '修 6 个真缺陷：store 撕裂读、解构丢 this（500）、freeze 先写后判、SDK 09 编码、SDK 10 归因、签署模板字段', 'fix', '29cecbd', '完成（control 2412/2415，修复后定向 32/0、知识包全量 775/0；知识包 PG 合同 19/19、控制面 PG 合同 26/26；错误码 1391 条）'],
  ['2026-12-11', '裁定', 'D1 六份库权威按架构 :106/:107/:586 回填，store-authority-check exit 0', 'feat', 'evidence/wp-02/store-authorities.json', '完成'],
  ['2026-12-11', '裁定', 'D2 部署生成器库名改 control.sqlite，登记表 4 字段同步', 'feat', 'scripts/workbench-deployment.cjs:406', '完成'],
  ['2026-12-11', '裁定', 'C-14 幂等：新增 idempotency_records 表 + projects/works 接线 + 9 例测试', 'feat', 'src/api-data/idempotency-*.ts', '完成（9/9 + 变异双向）'],
  ['2026-12-11', '裁定', 'TC-NFR-19 补 09c-a/b/c 审计锚点重设三步', 'feat', 'scripts/drill-backup-restore.cjs', '完成（三次 20/20）'],
  ['2026-12-11', '裁定', 'TC-SED-07 改 _safe 工具并限定 worker 执行域', 'docs', '03 分册 + D35', '完成'],
  ['2026-12-11', '裁定', '02 分册表三 3 条路由改正 + 47 行行号全重核', 'docs', '02 分册', '完成（0 条未定位）'],
  ['2026-12-11', '裁定', '模拟签署四份 + simulation 守卫（不计 T 级证据）', 'feat', 'scripts/lib/signoff-rules.mjs:30-33', '完成'],
  ['2026-12-11', '取证', '通读架构/需求书/开发计划三份文档；实测 PG 18.3 可用（5432 / postgres:123456）', 'docs', '本条记录', '完成'],
  ['2026-12-11', '待办', 'PG 迁移（WP-16 / B2 批次）：驱动未装、适配器未实现、存储合同 PG 用例 NOT_RUN 26+19', 'feat', '—', '未开始'],
];

/** 需求台账（唯一事实来源）：evidence/wp-03/requirements-ledger.json（scripts/plan-ledger.mjs 产物）。 */
const LEDGER = JSON.parse(readFileSync(join(__dirname, '..', 'evidence', 'wp-03', 'requirements-ledger.json'), 'utf8'));

/** 2026-12-11/12 本轮验收已通过、应记为「已实现」的需求 ID（按实际 ID 精确匹配）。 */
const COMPLETED_IDS = new Set([
  'FAL-01', 'FAL-07', 'FAL-10', 'REL-05', 'STG-08',
  'KNW-01', 'KNW-17', 'KNW-26', 'KNW-28', 'KNW-30',
  'TRN-04', 'WB-05', 'WB-09', 'ORC-08', 'ENT-05',
  'OPS-05', 'NFR-11', 'NFR-01', 'RUN-01', 'RUN-06',
  // 2026-12-12 第二轮核验后补齐
  'ORC-01', 'ORC-03', 'ORC-05', 'ORC-06', 'ORC-11', 'ORC-12',
  'QCP-01', 'QCP-02', 'QCP-03', 'QCP-05', 'QCP-07', 'SCN-07', 'SCN-08',
  'NFR-08', 'NFR-13',
  'KNW-07', 'KNW-18', 'KNW-19', 'KNW-24', 'KNW-25', 'PRJ-05',
  'FAL-02', 'FAL-04', 'FAL-06', 'FAL-08', 'FAL-12',
  'AUT-04', 'AUT-05', 'AUT-06', 'AUT-07', 'ROL-05', 'ROL-06', 'ROL-07', 'ROL-09',
  'SCN-01', 'SCN-06', 'SCN-09', 'TRN-02', 'TRN-03',
  'IDN-01', 'IDN-04', 'IDN-06', 'ISO-01', 'ENT-06', 'ENT-07',
  'WB-01', 'WB-06', 'WB-08', 'NFR-10', 'I18-02',
  'PLT-01', 'PLT-02', 'PLT-10', 'PLT-12', 'PLT-13',
  'STG-07', 'STG-10', 'STG-11', 'STG-12', 'OPS-01', 'REL-01', 'PRJ-07',
  // 2026-12-12 第三轮：A-01 原生会话治理三缺口收口（平台侧撤权登记、撤权联动在途处置、
  // 治理拒绝专项审计，见 ADR-0014 §5 与 packages/platform-control/tests/session-governance.test.ts 6 例）
  'RUN-07',
]);

const TOTAL_REQ = LEDGER.slots.length;
const STATUS_KEYS = ['已实现', '部分', '未实现', '待核实', '无状态列'];

/** 单条现状：本轮验收清单优先，否则沿用台账 historicalStatus（null 记为「无状态列」）。 */
const slotStatus = (slot) => (COMPLETED_IDS.has(slot.id) ? '已实现' : slot.historicalStatus ?? '无状态列');

/** 按单条现状计数。 */
const countStatuses = (slots) => {
  const counts = Object.fromEntries(STATUS_KEYS.map((key) => [key, 0]));
  for (const slot of slots) counts[slotStatus(slot)] += 1;
  return counts;
};

const pct = (n) => `${((n / TOTAL_REQ) * 100).toFixed(1)}%`;

/** 表2：需求覆盖（208 项，口径＝需求书 :5「原有 185 + 新增 23 = 208」与 :532 合计行）。 */
const REQ_SUMMARY = (() => {
  const counts = countStatuses(LEDGER.slots);
  const notes = {
    '已实现': `${counts['已实现'] - COMPLETED_IDS.size} 条文档转述 + ${COMPLETED_IDS.size} 条 2026-12-11/12 本轮验收（COMPLETED_IDS）`,
    '部分': '文档转述，未独立取证',
    '未实现': '文档标未实现',
    '待核实': '新增建议标「待核实」，需取证确认',
    '无状态列': 'PLT-01~13 全程约束，表无现状列',
  };
  return [
    ['现状', '条数', '占比', '说明'],
    ...STATUS_KEYS.map((status) => [status, counts[status], pct(counts[status]), notes[status]]),
    ['合计', TOTAL_REQ, '100%', `与台账 slots 总数一致（${['P0', 'P1', 'P2'].map((key) => `${key} ${LEDGER.slots.filter((slot) => slot.priority === key).length}`).join(' / ')}）`],
  ];
})();

/** 表2b：批次静态说明（名称与验收出口原文要点）；需求数与 P0/P1/P2 由台账重算。 */
const BATCH_META = [
  ['B0', 'B0 基线和权威单一写者', '原环境与存储清单、schema 梯级及 SQLite 合同基线、角色分权清单与冻结提交'],
  ['B1a', 'B1a 固定合成夹具的编排骨架', '隔离环境以固定合成基线演练 1+4+1+1，验 DAG、交接、配额和故障'],
  ['B1b', 'B1b SQLite 权威服务、知识与编排联验', '实际启动可信服务、验证器及独立角色进程；三万条检索、失败关闭、撤回与权限负测'],
  ['B1c', 'B1c 自主决定与可操作界面', 'A1 从证据至具名裁决有记录；抽检、停止开关和误判回滚演练'],
  ['B2', 'B2 目标环境、安全门及 PG 迁移', '双引擎同版合同、不可变表连续 14 天零差异、三万条 NFR-01、恢复/回退演练通过方可切写'],
  ['B3', 'B3 真实项目收益及规模化', '至少两个已获准真实项目，分列 QC 缺陷率、人工介入质量、纠正率和成本'],
  ['B4', 'B4 多 EDC 与区域运行', '第二 EDC 适配无需更改核心；每个新法域按权利合同决定开放'],
];

const REQ_BATCH = (() => {
  const priority = (slots) => ['P0', 'P1', 'P2'].map((key) => slots.filter((slot) => slot.priority === key).length).join(' / ');
  const rows = BATCH_META.map(([batch, name, exit]) => {
    const slots = LEDGER.slots.filter((slot) => slot.batch === batch);
    return [name, slots.length, priority(slots), exit];
  });
  return [
    ['批次', '需求数', 'P0/P1/P2', '本批次验收出口（原文要点）'],
    ...rows,
    ['合计', TOTAL_REQ, priority(LEDGER.slots), '按唯一需求编号计数，复验沿用原 ID 不另计'],
  ];
})();

/** 表3：工作包静态元数据（名称/批次/主责需求/验收出口/依赖，来自开发计划全文）。 */
const WP_META = [
  ['WP-01', '冻结可复现工程基线', 'B0', 'ENG-01~05/08、PLT-07', '未决安全项列责任人及禁用入口', '无'],
  ['WP-02', '事务和持久化基线', 'B0', 'STG-01/02/10、NFR-03、PLT-01/02', '迁移前后条数/摘要；单写者切换与重复提交证据', 'WP-01'],
  ['WP-03', '准入、取证与决策基线', 'B0', 'PLT-03~06/08~10、ENG-07、FAL-14、NFR-11/12', '基线可跑；历史与本轮证据可区分', 'WP-01'],
  ['WP-04', '岗位目录与场景合同', 'B1a', 'ROL-01/02/04/08、SCN-01~04、REL-01/04、ENG-06', '清单缺负责人/签版/必需岗位即拒绝启用', 'WP-01、WP-03'],
  ['WP-05', '受限 AI 规划与工具选择', 'B1a', 'AUT-01/02/07、ORC-01/02/03/11/12、ROL-05、FAL-02/03/04/12', '三种非法计划派发前拒绝', 'WP-04'],
  ['WP-06', '角色执行与并行供稿', 'B1a', 'SCN-07、RUN-01/02、ORC-04/10、IDN-04、ROL-03、ISO-03、NFR-05、FAL-05/06', '四岗并发、重复消息、旧 epoch、重启并测', 'WP-02、WP-04'],
  ['WP-07', '独立复核、定向返修与执行上限', 'B1a', 'QCP-01/02/03/05/07、ORC-05/06、SCN-08、MDL-02、OPS-04、DLV-04、FAL-01/09/11、NFR-07/08/13', '合成 DVP 1+4+1+1 跑通；预算或 blocker 不满足即封存', 'WP-05、WP-06'],
  ['WP-08', '来源、档案和通用分类', 'B1b', 'PRJ-01~06、KNW-01/02/04/15/19/20/21/25', '能答「对何人何项目何时何用途有效」', 'WP-02、WP-04'],
  ['WP-09', '全文、claims 与独立验证', 'B1b', 'KNW-07/08/09/10/11/22', '改正文不改 claim、扩大范围、漏反例、伪造回执均失败', 'WP-03、WP-08'],
  ['WP-10', 'SQLite 权威绑定与服务身份', 'B1b', 'IDN-06、PLT-11/13、KNW-03/12、NFR-02', '重复投递同一绑定；无认证/超时/租约失效均不派发', 'WP-02、WP-06、WP-08'],
  ['WP-11', '检索、上下文、发布与撤回', 'B1b', 'REL-02、KNW-14/23/24/26/27/28、FAL-10、NFR-01', '3 万条 SQLite 命中/未命中 p50/p95；两种并发次序有回执', 'WP-08、WP-09、WP-10'],
  ['WP-12', '学习分诊与独立对照', 'B1b', 'AUT-06、ORC-08、KNW-05/06/13/29/30、TRN-05', '配对输出；每种队形 ≥20 轮并分项目统计', 'WP-07、WP-09、WP-10、WP-11'],
  ['WP-13', '决定包与可撤回交付', 'B1c', 'AUT-03/04/08/09/10、IDN-01、RUN-03/05、DLV-01/02/03、FAL-07/08/13、OPS-02、NFR-06', '责任人缺位/重跑换版/误批召回/退出未知各有确定状态', 'WP-06、WP-07'],
  ['WP-14', '临床工作台与使用诊断', 'B1c', 'PRJ-07、KNW-17、WB-01/02/03/04/06/08、MDL-01、I18-01、NFR-10', '中英文案走通补件改派裁决撤回；越权看不到受限标题', 'WP-04、WP-05、WP-13'],
  ['WP-15', '真实身份、租户隔离与目标执行域', 'B2', 'PLT-12、IDN-02/03/05、ISO-01、RUN-04/06/07、PRJ-09/10、ENT-01', '两员工两租户同名对象负测；缺目标环境证据则关闭准入', 'WP-07、WP-10'],
  ['WP-16', 'PostgreSQL 双库迁移与影子回放', 'B2', 'STG-03/04/06/08/09/11/12', '不可变表连续 14 天零差异；R09 ≥3 万条分报命中/未命中', 'WP-02、WP-10、WP-11'],
  ['WP-17', '切写、恢复与区域高可用', 'B2', 'OPS-01/03/05、STG-05/07、NFR-04、ENT-02/06', '记录 RPO/RTO；证明无双写；30 天回退窗口', 'WP-15、WP-16'],
  ['WP-18', '企业发布、专业质量和应用接力', 'B2', 'SCN-05、QCP-04/06、PRJ-08、REL-03/05、DLV-06/07、KNW-16、TRN-03、WB-07/10、ENT-04/08', '实际宿主取证；shadow 读与旧客户端兼容；急停阻断', 'WP-09、WP-11、WP-12、WP-13、WP-15'],
  ['WP-19', '真实项目效果与自治复评', 'B3', 'AUT-05、ROL-06、SCN-06/09、ORC-07/09、KNW-18、TRN-01/02、WB-05、NFR-09', '至少两个获准项目出样本/基线/独立质量/成本/负效果', 'WP-12、WP-14、WP-17、WP-18'],
  ['WP-20', '公平队列、FinOps 和企业集成', 'B3', 'ENT-03/05/07、DLV-05/08、WB-09', '头部租户突发与网关降额仍保留撤回通道；按 Work 对账未知用量', 'WP-14、WP-17、WP-18'],
  ['WP-21', '第二 EDC、岗位扩展与跨区域试点', 'B4', 'ROL-07/09、ISO-02、TRN-04、I18-02', '核心无 EDC 特判；第二 EDC 有独立泛化结果；未获许可内容不出区', 'WP-17、WP-19、WP-20'],
];

/**
 * 包状态规则（按台账 slot 重算）：
 *   全为已实现 → 已实现；有任一已实现/部分 → 部分；
 *   全为无状态且无实现 → 未开始；其余（未实现/待核实混合）→ 未实现。
 */
const wpStatus = (slots) => {
  const counts = countStatuses(slots);
  if (counts['已实现'] === slots.length) return '已实现';
  if (counts['已实现'] > 0 || counts['部分'] > 0) return '部分';
  if (counts['无状态列'] === slots.length) return '未开始';
  return '未实现';
};

const WP_PROGRESS = [
  ['工作包', '名称', '批次', '主责需求', '验收出口', '依赖', '当前状态'],
  ...WP_META.map(([id, name, batch, reqs, exit, deps]) => {
    const slots = LEDGER.slots.filter((slot) => slot.wp === id);
    const counts = countStatuses(slots);
    const detail = STATUS_KEYS.map((key) => `${key} ${counts[key]}`).join(' / ');
    return [id, name, batch, reqs, exit, deps, `${wpStatus(slots)}（按台账 ${slots.length} 条：${detail}）`];
  }),
];

/** 表4：阶段门禁（架构 M0-M5 + 实施批次 B0-B4）。 */
const GATES = [
  ['门/批次', '名称', '出口条件', '依据', '当前状态'],
  ['B0', '冻结版本与门禁', '可复现工程基线 + 事务持久化基线 + 准入取证基线', '开发计划 :63', '部分：WP-01~03 均为部分'],
  ['B1a', '合成夹具编排', '岗位目录与场景合同 + 受限 AI 规划 + 角色执行 + 独立复核', '开发计划 :95', '部分：WP-04~07 均为部分'],
  ['B1b', '服务绑定 + 3 万条检索验收', '来源档案 + 全文 claims + 权威绑定 + 检索发布 + 学习分诊', '开发计划 :147', '部分：WP-08~11 部分，WP-12 未实现'],
  ['B1c', '发布/停止/召回工作台', '决定包与可撤回交付 + 临床工作台', '开发计划 :207', '部分：WP-13/14 部分'],
  ['B2', 'PG 对账切换 + 身份隔离', '真实身份租户隔离 + PG 双库迁移 + 切写恢复 + 企业发布', '开发计划 :231', '未开始：WP-15~18 均未达出口'],
  ['B3', '限定试点', '真实项目效果与自治复评 + 公平队列 FinOps', '开发计划 :279', '未开始'],
  ['B4', '新 EDC / 跨区', '第二 EDC + 岗位扩展 + 跨区域试点', '开发计划 :301', '未开始'],
  ['M0', '还债', '控制面有迁移阶梯 + 合同测试全绿', '架构 :691', '部分：合同测试已建，控制面迁移阶梯已有 v1-v7'],
  ['M1', '定形', '选型测试报告 + ADR 补结论（全文检索三选一、持久执行评估）', '架构 :692', '未开始'],
  ['M2', '影子写', '不可变数据对账零差异连续 14 天', '架构 :693', '未开始'],
  ['M3', '读切换', '查询延迟对照达标', '架构 :694', '未开始'],
  ['M4', '写切换', '在途结清 + 对账零差异', '架构 :695', '未开始'],
  ['M5', '退役', '代码与手册同步；回退窗口 30 天', '架构 :696', '未开始'],
];

// ───────────────────────── XLSX 写出 ─────────────────────────

/** 列号转 Excel 列名（1→A, 27→AA）。 */
const colName = (n) => {
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
};

const esc = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/** 一个工作表转成 sheet XML。首行加粗并冻结。 */
const sheetXml = (rows) => {
  const body = rows.map((row, ri) => {
    const cells = row.map((val, ci) => {
      const ref = `${colName(ci + 1)}${ri + 1}`;
      const style = ri === 0 ? ' s="1"' : '';
      const isNum = typeof val === 'number';
      return isNum
        ? `<c r="${ref}"${style}><v>${esc(val)}</v></c>`
        : `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${esc(val)}</t></is></c>`;
    }).join('');
    return `<row r="${ri + 1}">${cells}</row>`;
  }).join('');
  const cols = rows[0].map((_, i) => `<col min="${i + 1}" max="${i + 1}" width="${i === 0 ? 18 : 42}" customWidth="1"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${body}</sheetData></worksheet>`;
};

const SHEETS = [
  ['开发日志', DEV_LOG],
  ['需求覆盖', REQ_SUMMARY],
  ['批次分布', REQ_BATCH],
  ['工作包进度', WP_PROGRESS],
  ['阶段门禁', GATES],
];

const files = {};

// [Content_Types].xml
files['[Content_Types].xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${SHEETS.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`;

// _rels/.rels
files['_rels/.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;

// xl/workbook.xml
files['xl/workbook.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${SHEETS.map(([name], i) => `<sheet name="${esc(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`;

// xl/_rels/workbook.xml.rels
files['xl/_rels/workbook.xml.rels'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${SHEETS.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;

// xl/styles.xml（样式 1 = 首行加粗）
files['xl/styles.xml'] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`;

SHEETS.forEach(([, rows], i) => {
  files[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(rows);
});

// ── 手工写 ZIP（store 模式，deflate） ──
const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = -1;
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};

const entries = Object.entries(files).map(([name, text]) => {
  const raw = Buffer.from(text, 'utf8');
  const deflated = deflateRawSync(raw);
  return { name: Buffer.from(name, 'utf8'), raw, deflated, crc: crc32(raw) };
});

const localParts = [];
const centralParts = [];
let offset = 0;
for (const e of entries) {
  const nameLen = e.name.length;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(e.crc, 14);
  local.writeUInt32LE(e.deflated.length, 18);
  local.writeUInt32LE(e.raw.length, 22);
  local.writeUInt16LE(nameLen, 26);
  local.writeUInt16LE(0, 28);
  localParts.push(local, e.name, e.deflated);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(e.crc, 16);
  central.writeUInt32LE(e.deflated.length, 20);
  central.writeUInt32LE(e.raw.length, 24);
  central.writeUInt16LE(nameLen, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(offset, 42);
  centralParts.push(central, e.name);

  offset += local.length + nameLen + e.deflated.length;
}

const centralBuf = Buffer.concat(centralParts);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(0, 4);
end.writeUInt16LE(0, 6);
end.writeUInt16LE(entries.length, 8);
end.writeUInt16LE(entries.length, 10);
end.writeUInt32LE(centralBuf.length, 12);
end.writeUInt32LE(offset, 16);
end.writeUInt16LE(0, 20);

const xlsx = Buffer.concat([...localParts, centralBuf, end]);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, xlsx);
console.log(`已生成 ${OUT}`);
console.log(`  开发日志 ${DEV_LOG.length - 1} 行`);
console.log(`  需求覆盖 ${REQ_SUMMARY.length - 1} 行`);
console.log(`  批次分布 ${REQ_BATCH.length - 1} 行`);
console.log(`  工作包进度 ${WP_PROGRESS.length - 1} 行`);
console.log(`  阶段门禁 ${GATES.length - 1} 行`);
console.log(`  文件大小 ${(xlsx.length / 1024).toFixed(1)} KB`);
