# D29 知识库训练验收交付报告

日期：2026-12-03 · 分支 feat/enterprise-platform-20261125 · 基线 HEAD c251a2b

## 1. 交付摘要

本报告记录 FR-004 / D29 双臂对照与独立评分端验收的实施结果。所有改动均为合成夹具上的可机械验收证据；真实模型 B/K 对照评测仍为 NOT_RUN（未启动模型、未消耗评测预算、无收益结论）。

## 2. 变更文件清单

| 文件 | 变更 |
|---|---|
| packages/platform-control/src/training.ts | RunArm 新增 modelSelectionId/modelRuntimeBundleDigest/scorerVersion 冻结字段；armPlan 接受冻结项；armBind 增加 OFF 臂空快照强制与模型/评分器等价校验 |
| packages/platform-control/tests/training.test.ts | 新增 3 例：OFF 臂禁止非空快照、冻结项等价校验、OFF 臂空快照绑定 |
| packages/platform-control/src/service.ts | createWorkRun 新增 knowledgeMode 选项；OFF 臂强制空知识记录（declaration='declared-none', records=[]）；retryRun 继承 OFF 模式；审计带 knowledgeMode/knowledgeAnnotation |
| packages/platform-control/src/worker.ts | dispatchReserved 增加 OFF 臂 knowledge.records 空数组校验（WORKER_KNOWLEDGE_OFF_ARM_INVALID）；workerPrompt 对 OFF 臂注入结构化禁用说明 |
| packages/platform-control/src/child-worker.ts | launchReserved 增加 OFF 臂 knowledge.records 空数组校验（同 worker.ts） |
| packages/platform-control/src/http.ts | POST /works/:id/runs 接受 knowledgeMode 请求体字段 |
| scripts/dvp-eval-90.mjs | scoreLayer 改为 correct 必须显式 true；hasEvidence 要求每条引用带 contentDigest；DEFAULT_FIXTURE 全部行改为带摘要 JSON 证据；selftest 新增 13 条正负例与根 verify 门（73/73） |
| scripts/verify-all.cjs | 新增 dvp-eval-90.mjs --selftest 为根 verify 门 |
| scripts/verify-all.test.cjs | fixture 补 dvp-eval-90.mjs；计数 9→10/10→11/13→14；过滤器兼容 --selftest |
| scripts/dvp-arm-comparison.mjs | 新增：用 s1-pilot 合成材料构造 OFF/ON 两臂 Run 记录并评分，verifyAll=true |

## 3. 验收命令实际输出

### 3.1 platform-control verify
```
npm run verify → typecheck 0 错 + 445 pass / 0 fail / 1 skip + build 成功
```

### 3.2 dvp-eval-90 selftest
```
node scripts/dvp-eval-90.mjs --selftest → PASS 73/73 checks passed
```

### 3.3 s1-pilot 夹具校验
```
node fixtures/s1-pilot/verify.mjs → RESULT: PASS (42 项检查全绿)
```

### 3.4 双臂对照合成验收
```
node scripts/dvp-arm-comparison.mjs → verifyAll: true
  OFF 臂：snapshotDigest='', total=0, declaration='declared-none', score={tp:2,fp:0,fn:2,precision:1/1,recall:1/2}
  ON  臂：snapshotDigest='ccc...', total=1, declaration='consumes', score={tp:4,fp:0,fn:0,precision:1/1,recall:1/1}
  delta：precision=0, recall=0.5
```

### 3.5 开发规范检查
```
node scripts/check-development-standard.mjs → DEVELOPMENT STANDARD CHECK PASSED
```

### 3.6 verify-all
```
node scripts/verify-all.cjs → 24/24 verification commands passed
```

## 4. FR-004 合同落实对照

| FR-004 要求 | 落实位置 | 验收事实 |
|---|---|---|
| OFF 臂结构化禁用（非静默） | service.ts createWorkRun knowledgeMode='OFF' → declaration='declared-none', records=[] | 双臂对照 verify.offArmEmptySnapshot=true |
| ON 臂正常绑定发布后快照 | service.ts 缺省路径 planRunKnowledge | 双臂对照 verify.onArmBoundSnapshot=true |
| 两臂同输入/同模型/同预算/同评分器 | training.ts armBind 等价校验 + armPlan 冻结字段 | 双臂对照 verify.sameInput/sameModel/sameScorer=true |
| 快照 digest/inputManifest/taskBookHash 入台账 | training.ts RunArm 字段 + service.ts 审计 | training.test.ts 11/11 绿 |
| 比较表落台账目录 | armDelta 方法 + 双臂对照 JSON 输出 | 双臂对照 verifyAll=true |

## 5. 独立评分端（dvp-eval-90.mjs）落实对照

| 要求 | 落实 | 验收事实 |
|---|---|---|
| correct 缺省绝不计正确 | scoreLayer: `g.correct === true` | 负例1: correct 缺省 => tp=0 |
| 证据引用带精确产物/规则摘要 | hasEvidence: 每条引用 JSON.parse 后必须有 contentDigest | 负例3: 证据无 contentDigest => tp=0 |
| 未知/缺证/未裁定绝不计正确 | correct 非 true + 无证据 => FP | 负例1/2/3/4 全过 |
| 防止跨臂复用 | 母本键索引 + 行集匹配 | 负例5: 跨臂复用 => tp=0 |
| 正负例 | selftest 61-72 条 | 73/73 全过 |
| 根 verify 门 | verify-all.cjs 新增 dvp-eval-90 --selftest | verify-all 24/24 绿 |

## 6. 未验证项（诚实标注）

| 项 | 状态 | 原因 |
|---|---|---|
| 真实模型 B/K 对照评测 | NOT_RUN | 未启动模型、未消耗评测预算；无收益结论 |
| 目标环境/试点账号撤回演练 | NOT_RUN | 本票不启动服务、不做部署验收 |
| 宿主 UI 交互验收 | NOT_RUN | 需真实宿主；合成测试只证明机制在夹具上成立 |
| D07 业务阈值签署 | 待签 | TH-xx 留空；脚本只出数、判定不预填 |
| KT-0e 实际宿主段 | 未做 | 宿主已起、待真实 UI 派发 Run 取证 |

## 7. 数据边界登记

- 只读面：源码、docs、fixtures/s1-pilot 合成夹具、OS 临时目录自建测试库。
- 合成面：全部测试数据为合成（SYN-* 标识、虚构规则/访视/场景族）。
- 禁读面：未读真实临床正文、.runtime 真实项目库、生产知识库 SQLite、凭据。
- 写入面：仅写 OS 临时目录测试库（mkdtempSync），测试结束删除；未向任何真实知识库写入。

## 8. 回滚方式

每文件单 commit 可独立 revert；无数据迁移；训练台账 JSON 格式向后兼容（新增可选字段）。