/** 异常处置目录（FAL-01）：把已登记的异常码逐条编目到「类别 → 处置动作 → 重试策略 →
 *  超时出口 → 打破机制 → 责任角色」。目录即合同：未编目的码在查询时返回 undefined，
 *  调用方须把它当作合同缺失，不得静默放过。
 *  码值全部取自 packages/platform-control/src 下已登记的 PlatformError / code 属性
 *  （证据清单 evidence/wp-03/reason-codes.json，扫描器 scripts/lib/reason-codes/scan.mjs），
 *  不新造码；本文件只做编目与查询，不接线运行链。 */
import type { PgConnection } from '../pg/pg-connection.js';

/** 异常结局的六类封闭枚举，与 auto-disposition-recorder 的失败/死信/阻塞/拒绝/过期/挂起对齐。 */
export type FaultCategory = 'failure' | 'dead-letter' | 'blocked' | 'rejected' | 'expired' | 'suspended';

/** 六类结局的封闭清单，供遍历与校验。 */
export const FAULT_CATEGORIES: readonly FaultCategory[] = [
  'failure', 'dead-letter', 'blocked', 'rejected', 'expired', 'suspended',
];

/** 重试策略的封闭枚举：重试一次、不重试、修复后重放、只对账。 */
export type FaultRetryPolicy = 'retry-once' | 'no-retry' | 'replay-after-fix' | 'reconcile-only';

/** 一条编目：码、类别、处置动作、重试策略、超时出口（毫秒，null 表示无超时）、打破机制与责任角色。 */
export interface FaultCatalogEntry {
  readonly faultCode: string;
  readonly category: FaultCategory;
  readonly disposition: string;
  readonly retryPolicy: FaultRetryPolicy;
  readonly timeoutMs: number | null;
  readonly breakMechanism: string;
  readonly ownerRole: string;
}

/** 查询返回的处置视图：不含码本身，便于调用方按键取值。 */
export interface FaultDisposition {
  readonly category: FaultCategory;
  readonly disposition: string;
  readonly retryPolicy: FaultRetryPolicy;
  readonly timeoutMs: number | null;
  readonly breakMechanism: string;
  readonly ownerRole: string;
}

/** 用途：取当前时刻的 ISO 文本，作为编目行的 created_at。
 *  返回：UTC ISO 8601 字符串。 */
const nowIso = (): string => new Date().toISOString();

/** 编目清单（FAL-01 初版）：按类别把已有真实码逐条落到处置与出口。同码同类别只出现一次。 */
export const FAULT_CATALOG_V1: readonly FaultCatalogEntry[] = Object.freeze([
  // 失败：执行期错误，按「先重试一次、再按降级表」处理。
  { faultCode: 'BACKUP_VERIFY_FAILED', category: 'failure', disposition: '备份校验失败即拒绝启用该备份，报告缺失工件', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '回退上一份可用备份并重跑校验', ownerRole: 'data-manager' },
  { faultCode: 'DELIVERY_SEAL_FAILED', category: 'failure', disposition: '交付封签失败，不得放行', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '重新封签；仍失败转人工复核', ownerRole: 'clinical.qc' },
  { faultCode: 'DISPATCH_FAILED', category: 'failure', disposition: '派发失败，按尝试次数重试', retryPolicy: 'retry-once', timeoutMs: 60_000, breakMechanism: '超过一次仍失败则转死信或降级', ownerRole: 'data-manager' },
  { faultCode: 'KNOWLEDGE_DELIVERY_FAILED', category: 'failure', disposition: '知识投递失败，重试一次后进死信', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '死信重放或人工核对', ownerRole: 'data-manager' },
  { faultCode: 'PLATFORM_OPERATION_FAILED', category: 'failure', disposition: '平台操作失败，先重试一次', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '仍失败按降级角色表处理', ownerRole: 'data-manager' },
  { faultCode: 'RUN_ARTIFACT_SEAL_FAILED', category: 'failure', disposition: '工件封签失败，候选不放行', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '重新生成工件并封签；仍失败标记未过 QC', ownerRole: 'clinical.qc' },
  { faultCode: 'WORKER_DOMAIN_SUPERVISOR_SPAWN_FAILED', category: 'failure', disposition: '监督进程启动失败，重试一次', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '仍失败转死信并回收执行域', ownerRole: 'data-manager' },
  { faultCode: 'WORKER_PROFILE_LINK_FAILED', category: 'failure', disposition: '画像链接失败，重试一次', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '仍失败按降级角色处理', ownerRole: 'data-manager' },
  { faultCode: 'WORKER_SPAWN_FAILED', category: 'failure', disposition: '工作进程启动失败，重试一次', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: 'OS 证明未起进程才可判终态；否则保持 UNKNOWN 待对账', ownerRole: 'data-manager' },
  { faultCode: 'RUN_RETRY_NOT_TERMINAL_FAILURE', category: 'failure', disposition: '非法重试：非终态失败才允许重试', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '拒绝该重试请求并回报原因', ownerRole: 'data-manager' },
  // 死信：重放是唯一出口。
  { faultCode: 'RUN_DISPATCH_DEAD_LETTERED', category: 'dead-letter', disposition: '派发进死信，停止自动重试', retryPolicy: 'replay-after-fix', timeoutMs: null, breakMechanism: '修复后按死信重放重新派发', ownerRole: 'data-manager' },
  // 阻塞：等人或等外部条件解除。
  { faultCode: 'IDENTITY_BLOCKERS_OPEN', category: 'blocked', disposition: '身份阻塞未解除，运行不放行', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '收集阻塞证据并升级 A1 决定包', ownerRole: 'a1' },
  { faultCode: 'IDENTITY_BLOCKER_EVIDENCE_MISSING', category: 'blocked', disposition: '阻塞缺证据，不得自行解除', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '补齐证据后重新判定', ownerRole: 'a1' },
  { faultCode: 'IDENTITY_BLOCKER_UNKNOWN', category: 'blocked', disposition: '未知阻塞类型，保守挂起', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '按人工裁定归类后复查', ownerRole: 'a1' },
  { faultCode: 'RUN_DISPATCH_BLOCKED_BY_GLOBAL_STOP', category: 'blocked', disposition: '全局停止挡下派发', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '解除全局停止后重新武装派发', ownerRole: 'data-manager' },
  { faultCode: 'SUBJECT_DATA_BLOCKED', category: 'blocked', disposition: '受试者数据受限，禁止使用', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '按数据权限裁定后解除或永久拒绝', ownerRole: 'a1' },
  // 拒绝：确定性拒绝，不重试。
  { faultCode: 'IDENTITY_LOCAL_FALLBACK_REJECTED', category: 'rejected', disposition: '身份本地回退被拒', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '改走受支持的身份通道', ownerRole: 'data-manager' },
  { faultCode: 'RUN_DISPATCH_FENCE_REJECTED', category: 'rejected', disposition: '围栏令牌失配，拒绝派发', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '以新围栏令牌重新认领后派发', ownerRole: 'data-manager' },
  // 过期：到期即关闭，重放需重新获批。
  { faultCode: 'APP_RELEASE_APPROVAL_EXPIRED', category: 'expired', disposition: '应用发布批准过期，发布不放行', retryPolicy: 'replay-after-fix', timeoutMs: null, breakMechanism: '重新提交审批', ownerRole: 'a1' },
  { faultCode: 'DECISION_PACKAGE_EXPIRED', category: 'expired', disposition: '决定包过期，按未决处理', retryPolicy: 'replay-after-fix', timeoutMs: 15_000, breakMechanism: '幂等重开决定包或升级 A1', ownerRole: 'a1' },
  { faultCode: 'IDENTITY_ASSERTION_EXPIRED', category: 'expired', disposition: '身份断言过期，拒绝沿用', retryPolicy: 'replay-after-fix', timeoutMs: null, breakMechanism: '重新签发断言', ownerRole: 'data-manager' },
  { faultCode: 'MODEL_APPROVAL_EXPIRED', category: 'expired', disposition: '模型审批过期，运行被拒', retryPolicy: 'replay-after-fix', timeoutMs: null, breakMechanism: '审批人重新审批或撤回选择', ownerRole: 'a1' },
  { faultCode: 'RUN_EXPIRED_LAUNCH_RECONCILED', category: 'expired', disposition: '过期启动已对账收口', retryPolicy: 'reconcile-only', timeoutMs: null, breakMechanism: '按对账结论终态结算', ownerRole: 'data-manager' },
  { faultCode: 'RUN_KNOWLEDGE_BINDING_EXPIRED', category: 'expired', disposition: '知识绑定过期，禁止派发', retryPolicy: 'replay-after-fix', timeoutMs: null, breakMechanism: '重新绑定有效知识快照', ownerRole: 'clinical.dm' },
  { faultCode: 'WORKER_CREDENTIAL_EXPIRED', category: 'expired', disposition: '工作凭据过期，拒绝启动', retryPolicy: 'replay-after-fix', timeoutMs: null, breakMechanism: '换发新凭据后重启', ownerRole: 'data-manager' },
  // 挂起：等人裁决，有超时出口。
  { faultCode: 'RUN_DECISION_PARKED', category: 'suspended', disposition: '运行挂起，等待决定包裁决', retryPolicy: 'no-retry', timeoutMs: 15_000, breakMechanism: '到期前不重复派发；升级 A1 包或按超时策略放行/终止', ownerRole: 'a1' },
  { faultCode: 'TRAINING_PROJECT_SUSPENDED', category: 'suspended', disposition: '训练项目挂起', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '负责人恢复项目或终止', ownerRole: 'data-manager' },
  // ── §12 补齐（FAL-01 六类四十条）：按架构 X 项逐条补编目；已有真实码优先复用，缺口才新造码。 ──
  // 一、模型行为（X-01 至 X-08）
  { faultCode: 'MODEL_EMPTY_REPLY', category: 'failure', disposition: '探测到空回复或截断即记 FAILED 并带原因码，按新 Run 重试一次并缩小输入或分段', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '连续 3 个 Run 同类失败升级运维；写可读交接供新 Run 续跑', ownerRole: 'data-manager' },
  { faultCode: 'WORKER_LOOP_DEVIATION', category: 'failure', disposition: '探测到同工具同参数连续 3 次、步数/时长超限或产物不增长即纠偏一次', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '仍偏则终止该角色步骤，主笔用已完成部分继续并标注偏离', ownerRole: 'data-manager' },
  { faultCode: 'RUN_INPUT_TOO_LARGE', category: 'rejected', disposition: '探测到单文件超角色上下文预算或单行超阈值即强制分段或改抽取工具', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '仍不可处理则标「不可处理」，其余输入照常处理', ownerRole: 'data-manager' },
  { faultCode: 'CONTEXT_SUMMARY_INCOMPLETE', category: 'failure', disposition: '探测到 token 超阈值或发生压缩即把角色卡、约束与待办移入保留区，每步结果先落盘', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '压缩后从盘上检查点恢复；仍丢约束则新 Run 并记压缩次数', ownerRole: 'data-manager' },
  { faultCode: 'CITATION_INVALID', category: 'rejected', disposition: '探测到引用标识不在输入清单/知识绑定或摘要不符即判不合格，退回自修新 Run', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '两轮自修仍不合格则候选不交付并告知用户', ownerRole: 'clinical.qc' },
  { faultCode: 'WORKER_PROMPT_INJECTION_DETECTED', category: 'blocked', disposition: '探测到注入片段或越权工具调用即把输入当数据、隔离标注，越权调用由控制面拒绝并审计', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '命中且已产生影响则开 A1 决定包并告安全；Run 继续但留痕', ownerRole: 'a1' },
  { faultCode: 'MODEL_GATEWAY_UNAVAILABLE', category: 'failure', disposition: '探测到网关错误码、超时或健康探测不可用即退避重试；不静默换模型', retryPolicy: 'retry-once', timeoutMs: 60_000, breakMechanism: '连续失败升级运维；备选模型只由计划或用户显式指定并走新 Run', ownerRole: 'data-manager' },
  { faultCode: 'EVALUATION_BELOW_THRESHOLD', category: 'failure', disposition: '探测到评测集通过率下降即让该「角色 × 场景」回初始档重评，路由回退上一版本', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '评测负责人裁定档位重评结论后再路由', ownerRole: 'a1' },
  // 二、多角色编排（X-10 至 X-18）
  { faultCode: 'WORKER_STEP_FAILED', category: 'failure', disposition: '探测到步骤失败、超时或预算耗尽即重试一次（新 Run）', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '仍失败按可降级角色表降级；复核失败候选不放行；裁决失败升级', ownerRole: 'data-manager' },
  { faultCode: 'HANDOFF_REVISION_STALE', category: 'rejected', disposition: '探测到交接件 schema 失败或来源修订号与当前候选不一致即控制面拒收', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '主笔重发；复核结论对应修订已过期则结论作废并重跑复核', ownerRole: 'clinical.qc' },
  { faultCode: 'WORKER_CONTRIBUTIONS_CONFLICT', category: 'blocked', disposition: '探测到两份供稿件对同一处结论相反即由数据管理负责人取保守口径并标注', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '方案层问题转 A1 决定包；两条意见都留痕，不静默择一', ownerRole: 'a1' },
  { faultCode: 'REVIEW_DEADLOCK', category: 'blocked', disposition: '探测到自修轮次到上限、同一发现反复或申辩误报即停止循环，换模型族仲裁 Run 只裁该发现', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '仲裁仍不定则开 A1 决定包带双方证据，候选标未通过 QC 不交付', ownerRole: 'a1' },
  { faultCode: 'RUN_CANCEL_REQUESTED', category: 'suspended', disposition: '探测到已授权用户取消/替换输入/改范围/改派即与派发、放行定序并停止在途', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '显式替换建新代隔离旧结果；已受理外发按回执对账；已花预算不退', ownerRole: 'data-manager' },
  { faultCode: 'BUDGET_EXHAUSTED', category: 'failure', disposition: '探测到预算预留失败即按降级顺序收口：先停会诊角色，再停第二轮自修，再停可降级供稿岗', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '交付物标注未做项；复核未跑不放行', ownerRole: 'data-manager' },
  { faultCode: 'PLAN_DEPENDENCY_CYCLE', category: 'rejected', disposition: '探测到计划合约成环或步骤等待超时即拒绝计划，编排者重出', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '两次不合约则用应用默认队形并标注；队形不启动', ownerRole: 'data-manager' },
  { faultCode: 'ORCHESTRATION_PLAN_INVALID', category: 'failure', disposition: '探测到规划输出不成计划或场景匹配不上即回落应用默认队形', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '标注「计划未采用」后队形照常执行', ownerRole: 'data-manager' },
  // 三、知识（X-20 至 X-24）
  { faultCode: 'MISSING_KNOWLEDGE', category: 'blocked', disposition: '探测到授权域内合格集合为空即返回零与授权范围原因；必要依据缺失只出缺口清单或草稿', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '业务依据缺项目负责人补证；补证后新绑定或新 Work 修订', ownerRole: 'clinical.dm' },
  { faultCode: 'KNOWLEDGE_CLAUSE_CONFLICT', category: 'blocked', disposition: '探测到同一用途出现不兼容前提或结论即用批准权威策略；无法裁定则阻断该项', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '列双方来源与时效，交业务负责人及 QA 具名裁定签版后重评', ownerRole: 'a1' },
  { faultCode: 'KNOWLEDGE_WITHDRAWN', category: 'blocked', disposition: '探测到权威撤回或权利失效即阻断后续消费与放行，隔离已读输出', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '按影响表取消或重评；旧事实保留，新 Run 复验；外发按项目通知', ownerRole: 'a1' },
  { faultCode: 'KNOWLEDGE_POISONING_DETECTED', category: 'blocked', disposition: '探测到注入命中、抽检或下游复核重复发现同一来源即撤回该条', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '按影响面查受影响 Run 与交付物，来源个案封存并出级联处置清单', ownerRole: 'a1' },
  { faultCode: 'RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE', category: 'failure', disposition: '探测到异步绑定或派发前复验失败即保留已创建本地 Run，有限重试后失败关闭', retryPolicy: 'retry-once', timeoutMs: 30_000, breakMechanism: '不回落文件或实时检索；对账后新 Run，失败码保留本码', ownerRole: 'data-manager' },
  { faultCode: 'RUN_KNOWLEDGE_RETRIEVAL_MISSING', category: 'failure', disposition: '生成类 Run 完成前未发现任何知识检索记录，知识检索门禁不满足即失败收口', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '重新执行并完成知识检索后重试；仍无记录则人工核对检索链路', ownerRole: 'clinical.dm' },
  { faultCode: 'RUN_KNOWLEDGE_RETRIEVAL_UNVERIFIED', category: 'failure', disposition: '知识检索记录查询失败，无法核验完成前检索门禁即失败收口', retryPolicy: 'retry-once', timeoutMs: 30_000, breakMechanism: '恢复知识服务后重查检索记录再放行完成', ownerRole: 'data-manager' },
  { faultCode: 'RUN_KNOWLEDGE_CAPTURE_MISSING', category: 'failure', disposition: '学习类供稿 Run 完成前未发现任何沉淀成功（PROPOSED）的知识个案回执，知识沉淀门禁不满足即失败收口', retryPolicy: 'retry-once', timeoutMs: null, breakMechanism: '重新执行并完成知识沉淀后重试；仍无回执则人工核对沉淀链路', ownerRole: 'clinical.dm' },
  { faultCode: 'RUN_KNOWLEDGE_CAPTURE_UNVERIFIED', category: 'failure', disposition: '学习个案回执查询失败，无法核验完成前沉淀门禁即失败收口', retryPolicy: 'retry-once', timeoutMs: 30_000, breakMechanism: '恢复知识服务后重查个案回执再放行完成', ownerRole: 'data-manager' },
  // 四、输入与数据（X-30 至 X-34）
  { faultCode: 'INPUT_RELEASE_BLOCKED', category: 'blocked', disposition: '探测到必需输入类型缺失或档案版本与输入不符即不猜，向用户要缺的输入（澄清非审批）', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '能做的部分先做并标注；Run 带标注继续或等待补件', ownerRole: 'data-manager' },
  { faultCode: 'INPUT_FILE_UNREADABLE', category: 'rejected', disposition: '探测到读取失败即列出不可读文件，其余照常；不对受控文件做识别猜测', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '该输入标「未读取」，不阻断其它输入', ownerRole: 'data-manager' },
  { faultCode: 'KNOWLEDGE_EVIDENCE_INCOMPLETE', category: 'blocked', disposition: '探测到抽取失败、低置信或出处缺失即把所涉条件记为未知，仅明确可通用条目有资格', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '必需证据缺口阻断相关结论；补证并冻结新档案版后复评', ownerRole: 'clinical.dm' },
  { faultCode: 'INPUT_CHANGE_GENERATION_STALE', category: 'blocked', disposition: '探测到上游资料新增修订但未替换 Work 指定输入即保留冻结输入与版本', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '替换转取消/新代；强制失效立即围堵追踪；分开记录来源更新与撤权', ownerRole: 'data-manager' },
  // 五、平台与基础设施（X-40 至 X-47）
  { faultCode: 'NETWORK_PARTITION_UNCONFIRMED', category: 'blocked', disposition: '探测到服务或撤回确认不可用即有界重试；无法确认权利或撤回状态即停受影响用途', retryPolicy: 'retry-once', timeoutMs: 30_000, breakMechanism: '区域运维重连后对账至最新撤回序列，逐项复核再解封', ownerRole: 'a1' },
  { faultCode: 'RELEASE_METRICS_REGRESSED', category: 'rejected', disposition: '探测到升级后评测集回归不通过即不升级，保持锁定装配', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '回退到锁定版本；版本基线不变，平台负责人确认', ownerRole: 'a1' },
  // 六、业务与组织（X-50 至 X-54）
  { faultCode: 'RECALL_DEFECT_REFERENCE_REQUIRED', category: 'blocked', disposition: '探测到人的纠正或复核回溯发现缺陷即按来源清单反查同知识/模板/模型版本的其它交付物', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '列受影响清单逐个复核；交付包撤回或替代；反馈账记纠正', ownerRole: 'a1' },
  { faultCode: 'SIGNING_ROLE_ABSENT', category: 'blocked', disposition: '探测到期限临近无人签即自动化保持不开，由组织指定代理签署人，系统不指派', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '平台负责人指定代理；对应能力保持 BLOCKED', ownerRole: 'a1' },
  { faultCode: 'DECISION_POLICY_INVALID', category: 'rejected', disposition: '探测到策略保存校验越界即拒绝保存；已生效错误策略由抽检发现后回滚', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '平台负责人回滚并留审计', ownerRole: 'a1' },
  { faultCode: 'AUTONOMY_DECISION_ERRONEOUS', category: 'blocked', disposition: '探测到抽检、申诉或下游重复发现误放行/误激活/误升档即挂起下游并回滚该决定', retryPolicy: 'no-retry', timeoutMs: null, breakMechanism: '生成 A1 决定包、降一档；根因进学习个案，对应岗位的人裁定', ownerRole: 'a1' },
  { faultCode: 'AUTONOMY_DECISION_UNAUDITED', category: 'failure', disposition: '探测到审计只有普通写操作记录即补记自动放行/激活/升档/降级的专门审计事件，带依据与证据引用', retryPolicy: 'reconcile-only', timeoutMs: null, breakMechanism: '按决定类型检索复核；缺口不静默当作已审计', ownerRole: 'a1' },
]);

/** §12 六类四十条与目录码的对照（FAL-01）：每条架构异常至少对应一条已编目码；
 *  一个码也可同时服务多条异常（如 X-45 的凭据/撤权族）。 */
export interface FaultCatalogSection12Coverage {
  readonly sectionItem: string;
  readonly faultCodes: readonly string[];
}

/** 架构 §12 的六类四十条，逐条指向处置目录里的码；测试据此核对覆盖与码是否存在。 */
export const FAULT_CATALOG_SECTION12: readonly FaultCatalogSection12Coverage[] = Object.freeze([
  { sectionItem: 'X-01', faultCodes: ['MODEL_EMPTY_REPLY'] },
  { sectionItem: 'X-02', faultCodes: ['WORKER_LOOP_DEVIATION'] },
  { sectionItem: 'X-03', faultCodes: ['RUN_INPUT_TOO_LARGE'] },
  { sectionItem: 'X-04', faultCodes: ['CONTEXT_SUMMARY_INCOMPLETE'] },
  { sectionItem: 'X-05', faultCodes: ['CITATION_INVALID'] },
  { sectionItem: 'X-06', faultCodes: ['WORKER_PROMPT_INJECTION_DETECTED'] },
  { sectionItem: 'X-07', faultCodes: ['MODEL_GATEWAY_UNAVAILABLE'] },
  { sectionItem: 'X-08', faultCodes: ['EVALUATION_BELOW_THRESHOLD'] },
  { sectionItem: 'X-10', faultCodes: ['WORKER_STEP_FAILED', 'RUN_RETRY_NOT_TERMINAL_FAILURE', 'RUN_DISPATCH_DEAD_LETTERED'] },
  { sectionItem: 'X-11', faultCodes: ['HANDOFF_REVISION_STALE'] },
  { sectionItem: 'X-12', faultCodes: ['WORKER_CONTRIBUTIONS_CONFLICT'] },
  { sectionItem: 'X-13', faultCodes: ['REVIEW_DEADLOCK'] },
  { sectionItem: 'X-14', faultCodes: ['DECISION_PACKAGE_EXPIRED', 'RUN_DECISION_PARKED'] },
  { sectionItem: 'X-15', faultCodes: ['RUN_CANCEL_REQUESTED'] },
  { sectionItem: 'X-16', faultCodes: ['BUDGET_EXHAUSTED'] },
  { sectionItem: 'X-17', faultCodes: ['PLAN_DEPENDENCY_CYCLE'] },
  { sectionItem: 'X-18', faultCodes: ['ORCHESTRATION_PLAN_INVALID'] },
  { sectionItem: 'X-20', faultCodes: ['MISSING_KNOWLEDGE'] },
  { sectionItem: 'X-21', faultCodes: ['KNOWLEDGE_CLAUSE_CONFLICT'] },
  { sectionItem: 'X-22', faultCodes: ['KNOWLEDGE_WITHDRAWN', 'RUN_KNOWLEDGE_BINDING_EXPIRED'] },
  { sectionItem: 'X-23', faultCodes: ['RUN_KNOWLEDGE_BINDING_SERVICE_UNAVAILABLE', 'KNOWLEDGE_DELIVERY_FAILED'] },
  { sectionItem: 'X-24', faultCodes: ['KNOWLEDGE_POISONING_DETECTED'] },
  { sectionItem: 'X-30', faultCodes: ['INPUT_RELEASE_BLOCKED'] },
  { sectionItem: 'X-31', faultCodes: ['INPUT_FILE_UNREADABLE'] },
  { sectionItem: 'X-32', faultCodes: ['SUBJECT_DATA_BLOCKED'] },
  { sectionItem: 'X-33', faultCodes: ['KNOWLEDGE_EVIDENCE_INCOMPLETE'] },
  { sectionItem: 'X-34', faultCodes: ['INPUT_CHANGE_GENERATION_STALE'] },
  { sectionItem: 'X-40', faultCodes: ['RUN_EXPIRED_LAUNCH_RECONCILED', 'PLATFORM_OPERATION_FAILED'] },
  { sectionItem: 'X-41', faultCodes: ['RUN_DISPATCH_FENCE_REJECTED', 'DISPATCH_FAILED'] },
  { sectionItem: 'X-42', faultCodes: ['WORKER_SPAWN_FAILED', 'WORKER_DOMAIN_SUPERVISOR_SPAWN_FAILED', 'WORKER_PROFILE_LINK_FAILED'] },
  { sectionItem: 'X-43', faultCodes: ['BACKUP_VERIFY_FAILED'] },
  { sectionItem: 'X-44', faultCodes: ['NETWORK_PARTITION_UNCONFIRMED'] },
  { sectionItem: 'X-45', faultCodes: ['IDENTITY_BLOCKERS_OPEN', 'IDENTITY_BLOCKER_EVIDENCE_MISSING', 'IDENTITY_BLOCKER_UNKNOWN', 'IDENTITY_LOCAL_FALLBACK_REJECTED', 'APP_RELEASE_APPROVAL_EXPIRED', 'IDENTITY_ASSERTION_EXPIRED', 'MODEL_APPROVAL_EXPIRED', 'WORKER_CREDENTIAL_EXPIRED'] },
  { sectionItem: 'X-46', faultCodes: ['RELEASE_METRICS_REGRESSED'] },
  { sectionItem: 'X-47', faultCodes: ['RUN_DISPATCH_BLOCKED_BY_GLOBAL_STOP'] },
  { sectionItem: 'X-50', faultCodes: ['DELIVERY_SEAL_FAILED', 'RUN_ARTIFACT_SEAL_FAILED', 'RECALL_DEFECT_REFERENCE_REQUIRED'] },
  { sectionItem: 'X-51', faultCodes: ['TRAINING_PROJECT_SUSPENDED', 'SIGNING_ROLE_ABSENT'] },
  { sectionItem: 'X-52', faultCodes: ['DECISION_POLICY_INVALID'] },
  { sectionItem: 'X-53', faultCodes: ['AUTONOMY_DECISION_ERRONEOUS'] },
  { sectionItem: 'X-54', faultCodes: ['AUTONOMY_DECISION_UNAUDITED'] },
]);

/** 用途：按码取编目条目（内存视图，纯函数）。
 *  参数：faultCode 为异常码。
 *  返回：命中条目；未编目返回 undefined（合同缺失）。 */
export function catalogEntryOf(faultCode: string): FaultCatalogEntry | undefined {
  return FAULT_CATALOG_V1.find((entry) => entry.faultCode === faultCode);
}

/** 写入方言：SQLite 已退役，只剩 PG 原生 INSERT ... ON CONFLICT DO NOTHING（原 INSERT OR IGNORE 的幂等语义）。
 *  类型收窄为 'pg'：既有调用点显式传 'pg'（bootstrap.ts、fal-01 测试），保留参数位使签名不变。 */
export type FaultCatalogDialect = 'pg';

/** 用途：把编目清单写入 fault_catalog；已存在的码不覆盖（幂等）。
 *  参数：db 为已建表的库，createdAt 可指定写入时刻（缺省取当前时间），dialect 仅接受 'pg'（缺省即 'pg'）。
 *  返回：本次实际新插入的行数。 */
export function seedFaultCatalog(
  db: PgConnection,
  createdAt: string = nowIso(),
  dialect: FaultCatalogDialect = 'pg',
): number {
  const insert = db.prepare(`INSERT INTO fault_catalog(fault_code, category, disposition, retry_policy, timeout_ms, break_mechanism, owner_role, created_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  let inserted = 0;
  for (const entry of FAULT_CATALOG_V1) {
    const result = insert.run(
      entry.faultCode,
      entry.category,
      entry.disposition,
      entry.retryPolicy,
      entry.timeoutMs,
      entry.breakMechanism,
      entry.ownerRole,
      createdAt,
    );
    inserted += Number(result.changes);
  }
  return inserted;
}

/** 用途：按码查库里的处置视图，是 FAL-01 的合同查询口。
 *  参数：db 为已建表的库，faultCode 为异常码。
 *  返回：命中处置；未编目返回 undefined（调用方须当作合同缺失）。 */
export function lookupDisposition(db: PgConnection, faultCode: string): FaultDisposition | undefined {
  const row = db.prepare(
    `SELECT category, disposition, retry_policy, timeout_ms, break_mechanism, owner_role
     FROM fault_catalog WHERE fault_code = ? ORDER BY category LIMIT 1`,
  ).get(faultCode) as {
    category: FaultCategory;
    disposition: string;
    retry_policy: FaultRetryPolicy;
    timeout_ms: number | null;
    break_mechanism: string;
    owner_role: string;
  } | undefined;
  if (row === undefined) return undefined;
  return {
    category: row.category,
    disposition: row.disposition,
    retryPolicy: row.retry_policy,
    timeoutMs: row.timeout_ms,
    breakMechanism: row.break_mechanism,
    ownerRole: row.owner_role,
  };
}
