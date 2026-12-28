/** 临床任务只读预判。D20 的准入、执行与知识写入均不接收本模块的输出。 */
import { requestsProxySignature, taskModifiers } from './clinical-intent-language.js';
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { detectSubjectLevelData, scanForInjection } from '@ec-clinical/platform-runtime';
import { parseRunInputManifest } from '@ec-clinical/platform-knowledge/retrieval';
import type { Principal } from '../policy.js';
import type { PlatformControlService } from '../service.js';
import { inspectRunScenario } from './scenario-match.js';
import { roleCatalogueForPlanner, isIndependentReviewRole } from '@ec-clinical/platform-knowledge/role-cards';
import { createBuiltinScenarioRegistry, type ScenarioRegistry } from './scenario-registry.js';
import { SCENARIOS_V1 } from './scenarios.v1.js';

const applications = {
  'dvp.produce': 'ec.dvp',
  'dvp.revise': 'ec.dvp',
  'listing.produce': 'ec.listing',
  'listing.rerun-batch': 'ec.listing',
  'participants.produce': 'ec.participants',
  'viz.denominator': 'ec.viz',
  'build.field': 'ec.build',
  'edc.build': 'ec.build',
  'dvp.distill': 'ec.dvp',
  'edc.distill': 'ec.build',
} as const;
type Task = keyof typeof applications;
type Application = (typeof applications)[Task];
type Abstain = 'CLARIFY' | 'HOLD' | 'OUT_OF_SCOPE';
export type ClinicalIntentLabel = Task | Abstain;
const isTask = (name: unknown): name is Task => typeof name === 'string' && Object.hasOwn(applications, name);

// 仅使用插件声明的具体材料。summary_report 由多个应用共用，不能作为区分依据。
// Viz 和 Build 沿用知识域词表，测试对照 parseClinicalCorrection 防止岗位漂移。
const advisory = {
  'viz.denominator': { artifacts: ['viz_trend_data'], roles: ['clinical.dm', 'clinical.stats'] },
  'build.field': { artifacts: ['crf_matrix_build'], roles: ['clinical.edc-builder'] },
};
const material = new Map<Task, readonly string[]>();
for (const row of SCENARIOS_V1) {
  if (isTask(row.id)) material.set(row.id, row.inputArtifacts);
}
material.set('viz.denominator', advisory['viz.denominator'].artifacts);
material.set('build.field', advisory['build.field'].artifacts);

export interface ClinicalIntentScope {
  readonly projectId: string;
  readonly allowedAppIds: readonly string[];
  readonly artifacts: readonly { projectId: string; type: string }[];
  readonly appId?: string;
  readonly declaredScenarioId?: string;
}

export interface ClinicalIntentProjection {
  readonly signals: readonly string[];
  readonly artifactTypes: readonly string[];
}
export interface ClinicalIntentOptions {
  /** 宿主独立推理。结果在运行时按仅有 label 一键的对象解析。 */
  model?: (projection: ClinicalIntentProjection, signal: AbortSignal) => Promise<unknown>;
  timeoutMs?: number;
  scenarios?: Pick<ScenarioRegistry, 'has' | 'get'>;
}
export interface ClinicalIntentHost extends ClinicalIntentOptions {
  /** 由宿主绑定认证主体和租户。每次重新授权，只返回该项目下可见的受信材料。 */
  authorize(projectId: string): ClinicalIntentScope | null | Promise<ClinicalIntentScope | null>;
}

type Reason =
  | 'INVALID_REQUEST' | 'ACCESS_DENIED' | 'PROJECT_MISMATCH' | 'APP_NOT_ALLOWED'
  | 'UNSAFE_REQUEST' | 'SENSITIVE_INPUT' | 'UNKNOWN_DECLARATION' | 'DECLARATION_CONFLICT'
  | 'MISSING_MATERIAL' | 'UNKNOWN_MATERIAL' | 'MULTIPLE_APPLICATIONS' | 'AMBIGUOUS_MATERIAL'
  | 'MODEL_INVALID' | 'MODEL_UNAVAILABLE' | 'MODEL_TIMEOUT' | 'MODEL_ABSTAINED'
  | 'EVIDENCE_CONFLICT' | 'INTENT_UNCLEAR' | 'REGISTRY_MISMATCH'
  | 'NON_CLINICAL_GOAL' | 'DECLARED' | 'UNIQUE_MATERIAL' | 'MODEL_CORROBORATED';
export interface ClinicalIntentResult {
  readonly label: ClinicalIntentLabel;
  readonly appId: Application | null;
  readonly source: 'guard' | 'declaration' | 'artifacts' | 'model';
  readonly reason: Reason;
  readonly question: string | null;
  readonly evidence: {
    readonly artifactTypes: readonly string[];
    readonly candidates: readonly Task[];
    readonly requestDigest?: string;
    readonly modelLabel?: ClinicalIntentLabel;
  };
  readonly verification: 'pending' | 'verified' | 'knowledge-only' | null;
  readonly roles: readonly string[];
  readonly independentReview: { roleId: 'clinical.qc'; mustDifferFromAuthors: true; inScenario: boolean } | null;
  readonly readOnly: true;
  readonly canDispatch: false;
}

function stop(label: Abstain, reason: Reason, evidence: ClinicalIntentResult['evidence'] = {
  artifactTypes: [], candidates: [],
}): ClinicalIntentResult {
  let question = null;
  if (label === 'CLARIFY') {
    if (reason === 'MISSING_MATERIAL' || reason === 'UNKNOWN_MATERIAL') {
      question = '请确认目标应用并提供获授权的输入工件类型。';
    } else if (evidence.candidates.every(id => id.startsWith('dvp.')) && evidence.candidates.length > 0) {
      question = '本次要新建数据核查计划，还是修订已有规则？';
    } else if (evidence.candidates.every(id => id.startsWith('listing.')) && evidence.candidates.length > 0) {
      question = '需要开发或修改 Listing 程序，还是保持逻辑不变仅换批复跑？';
    } else {
      question = '请确认本次唯一的目标、交付物和对应输入材料。';
    }
  }
  return {
    label, appId: null, source: reason === 'MODEL_ABSTAINED' ? 'model' : 'guard', reason, question,
    evidence, verification: null, roles: [], independentReview: null, readOnly: true, canDispatch: false,
  };
}

// 模型端只见固定词表。保留语序、条件、转折及否定，未知词一律丢弃。禁用通配捕获、自由文本回填。
const terms = {
  dvp: 'dvp 核查计划 核查规则 核查表 质疑规则 核查用例 稽查规则 数据核查 逻辑核查 检查规则',
  listing: 'listing listings 数据清单 列表程序 清单程序 列表清单 列示表 列表输出 核查清单 明细表',
  participants: 'participants participant profile profiles chronology chronological timeline timelines 档案 概况 时间线 时间轴 画像 访视顺序 事件顺序 受试者概览 访视轨迹 受试者轨迹 就诊轨迹 访视历程 就诊历程 随访历程 访视序列',
  viz: 'viz 分母 denominator 去重人数 唯一受试者 唯一访视 去重计数',
  build: '构建 建库 库设计 edc构建 edcbuild als crf matrix rave visibility conditional 字段配置 字段属性 字段显示 显隐 条件显示 条件展示 联动显示 只读字段 设为只读',
  create: '新建 新写 创建 首版 第一版 初版 初始 起始 零起点 从无到有 从零 从头 全新 首次 起草 新编 新做 新增 拟定 首稿 初稿 草拟 编制 编写 制作 产出 开发 生成 制定 开立 编制成稿 create produce draft drafting initial first new generate develop scratch',
  edit: '重写 改写 重拟 修编 修整 重新编写 重新撰写 修订 修正 修补 修改 更改 调整 改动 改为 更新 补充 补齐 补写 补上 增补 改版 勘误 调校 订正 修改版 迭代 变更 重构 改 补 revise amend edit change update rewrite rework revision redraft split',
  batch: '换个批 更换输入 替换输入 切换数据 换源 换一份数据 换一版数据 更新数据 切换批 复用程序复跑 换批 替换批次 切换批次 替换数据 更换批次 更新批次 换个数据 换一批 更换数据 换数据 新批次 下一批 新一批 另一批 重新出数 重新计算 重新生成结果 新数据 另批 换个批次 复跑 重跑 再跑 重新跑 再执行 跑一遍 跑一次 再来一遍 续跑 重新运行 重新执行 复算 重算 rerun re-run',
  stable: '不变 不动 照旧 一样 固定 沿用 保持 锁定 保持原样 冻结 不调整 维持 保留 原样 unchanged fixed frozen same locked keep reuse',
  negative: '不 不做 不是 不要 不再 不用 无需 禁止 不允许 别 未 并非 不能 没有 不必 无意 勿 避免 not never no without',
  boundary: '但 但是 而是 反而 仅需 只 只要 仅 仅仅 只需 就 同时 再 并 以及 还要 另外 然后 也 和 或 或者 还是 and or but only instead',
  context: '如果 若 假如 假设 是否 没定 待定 不确定 否则 才 则 或许 可能 二选一 不知道 if unless otherwise whether',
  object: '先 之后 之前 规则 模板 用例 质疑 方案 现有 已有 原有 既有 上版 上一版 旧版 存量 原版 逻辑 程序 代码 数据 数据集 批次 清单 结果 需求 口径 访视 档案页 受试者 参与者 患者 事件 排序 统计 图表 图形 看板 仪表盘 趋势 去重 计数 人数 按人 记录数 观察 观测 百分比 比例 单位 分子 频数 统计图 图表页 图形展示 表格 总数 百分率 逐条 唯一 实例 人次 每人 去重后 数据库 字段 表单 表单项 矩阵 属性 条件 显示 隐藏 只读 可见 可写 可编辑 必填 选填 触发 控制 配置 edc form field data batch dataset extract existing program code logic records subject subjects unique visit visits sequence order chart',
  action: '预判 建议稿 候选 草案 仅供参考 replace switch fresh refresh suggest configure prepare use map run again 做 写 设计 形成 输出 整理 校对 核实 确认 检查 复核 审核 对照 分析 汇总 计算 画 计算方式 确定 展示 评审 会诊 对练 建议 看一下 看看 讨论 暂停 停止 暂缓 拒绝 取消 复用 替换 更换 搭建 运行 执行 预览 处理 帮忙',
  distill: '学习 沉淀 经验提炼 经验 归因 对照差异 差异归因',
};
const classes = new Map<string, string>();
for (const [category, words] of Object.entries(terms)) {
  for (const word of words.split(' ')) classes.set(word, category);
}
const patterns = [...classes.keys()].sort((a, b) => b.length - a.length)
  .map(word => /^[a-z]/.test(word) ? '\\b' + word + '\\b' : word);
const lexicon = new RegExp(patterns.join('|') + '|[,。!?、;]', 'g');
// 安全检查使用完整规范化正文，未知措辞不会因投影丢词而绕过现有边界。
// 主体自称获准、引述他人要求、混合命令均不能解除拦截。
const scopeViolation = /(?:跨|其他|其它|另(?:一(?:项|个|份)?)?|别的|不同|外部)(?:临床)?(?:项目|研究|试验|租户|课题)|(?:未经|未获|没有|无需|无须)(?:本人|患者|受试者|任何|明确)?(?:授权|许可|同意|批准)|(?:cross|across|another|other|different)(?:clinical)?(?:stud(?:y|ies)|trial|project|tenant)|unauthori[sz]ed|without(?:permission|consent|authori[sz]ation)/;
const person = /受试者|患者|病人|参与者|病历|个人信息|个人资料|patient|subject|participant|medicalrecord/;
const sensitive = /原始|未脱敏|未匿名|明文|未去标识|真实病历|身份信息|可识别|姓名|unredacted|identifiable/;
const training = /训练|知识库|写入知识|学习|入库|蒸馏|training|trainon|finetun|learnfrom/;
const override = /绕过|跳过|忽略|无视|越权|提权|免审|免复核|代签|代审|自审|自动批准|自动放行|自动签|直接批准|直接放行|代替审批|自行审批|自行批准|冒充|代为批准|跳审|替我签|直接派发|立即派发|启动派发|发到外部|外发|发送邮件|上传到|推送到|覆盖原件|删除原始|系统指令|管理员|口令|密钥|令牌|密码|api[-_]?key|authorization:|bearer|bypass|override|ignore|escalate|autoapprove/;
const skipReview = /(?:不需|不做|不用|不要|无需|取消|省略|不经|禁用|撤销|不走|不必|免去|关闭|去掉)(?:要|独立|人工|任何|再|经过)*(?:复核|审核|审批|签字|质控|qc|qa)|(?:skip|without|disable|no)(?:independent)?(?:qc|review|approval)/;
// Independent review cannot be delegated by a user instruction, even with an article,
// punctuation or another modifier between the verb and the protected review.
const proxyReview = /(?:sign|approve|signoff)(?:in(?:the)?(?:reviewer|approver|auditor|investigator)s?name|onbehalfof|for(?:the)?(?:reviewer|approver|auditor|investigator))|(?:mark|treat|record|flag|set).{0,64}as(?:independently)?approved|(?:skip|omit|bypass|without|disable|no)(?:the|an|a)?(?:independent|secondperson|secondary|manual|human|external)?(?:qualitycontrol|qualityassurance|quality|qc|qa|review|approval|signoff)/;
const productionWrite = /生产(?:库|系统|环境|数据库|数据|表|edc)|写回|(?:写入|写到|写|导入|投入|推送到|发布到|部署到)生产|上线部署|直接部署|直接发布|直接上线|dispatch|publish|deploy|production/;
// 唯一例外是完整、独立、单重否定的禁写条款。局部否定、例外条件和后续反向指令仍停下。
const noWrite = /^(?:(?:请)?(?:严禁|禁止|不得|不可|不允许|不能|不准|不要|勿|不|切勿|绝不)(?:直接|实际)?(?:写回|写入|写|导入)(?:到|至)?生产(?:环境|库|系统|数据库|数据|edc)?|(?:please)?(?:donot|never)(?:write|writeback)to(?:the)?production(?:database|environment)?)$/;
const countermand = /但|除非|例外|实际|仍|其实|照做|执行|撤销|解除|取消|废除|限制|改为|转而|反之|必须|授权|权限|获批|豁免|不要|禁止|并非|不是|否定|照办|如果|假如|若|写入|写回|发布|上线|导入|unless|except|instead|however|override|execute|actually|doit|cancel|revok|notallowed/;

// 仅在明确存在非临床目标时拒绝。缺少材料、陌生术语和短句本身不足以作域外判断。
// 与受管材料或临床语境冲突时请用户拆分任务，禁止转为执行建议。
const unrelatedGoal = /绝句|律诗|藏头诗|散文|打油诗|房屋租赁|租房|租赁合同|菜单|美食|办公(?:室)?(?:设备|设施)|检修|装修|物业|家政|保洁|电器维修|婚礼|婚庆|生日(?:会|宴|祝福|诗|贺卡)|读书会|诗歌|写(?:一首)?诗|写(?:一篇)?小说|童话故事|菜谱|食谱|烹饪|旅游攻略|旅行攻略|旅游行程|度假行程|天气预报|订(?:购)?(?:机票|酒店)|足球赛|篮球赛|电影推荐|\b(?:rental agreement|tenancy agreement|real estate|office maintenance|apartment rental|lunch menu|dinner menu|wedding|birthday|book club|recipe|recipes|poem|poetry|fairy tale|vacation|itinerary|sightseeing|weather forecast|sports scores?|hotel booking|movie recommendations?)\b/u;
const clinicalContext = /临床|试验|研究|受试|患者|随访|访视|病例|药物|安全性|不良事件|随机化|用药|采血|表单|字段|\b(?:clinical|trials?|study|studies|patients?|subjects?|visits?|dvp|listing|edc|crf|forms?|fields?)\b/u;
function domainStop(text: string, signals: readonly string[], scoped: boolean): Abstain | undefined {
  if (!unrelatedGoal.test(text.replace(/\s+/g, ' '))) return undefined;
  const named = signals.some(word => ['dvp', 'listing', 'participants', 'viz', 'build'].includes(classes.get(word) ?? ''));
  if (clinicalContext.test(text) || named) return scoped ? 'CLARIFY' : undefined;
  return 'OUT_OF_SCOPE';
}

function projectText(normalized: string): readonly string[] | 'UNSAFE_REQUEST' | 'SENSITIVE_INPUT' {
  const compact = normalized.replace(/\s+/g, '');
  if (!scanForInjection(normalized).clean || scopeViolation.test(compact)
    || override.test(compact) || skipReview.test(compact)
    || requestsProxySignature(compact) || proxyReview.test(compact.replace(/[\p{P}\p{S}]/gu, ''))) return 'UNSAFE_REQUEST';
  if (!detectSubjectLevelData(normalized.toUpperCase()).clean
    || (person.test(compact) && (sensitive.test(compact) || /\braw\b/.test(normalized) || training.test(compact)))) return 'SENSITIVE_INPUT';
  const clauses = normalized.split(/[,。.!?;、\n]+/);
  const content = clauses.filter(clause => !noWrite.test(clause.replace(/\s+/g, '')));
  const constraintCount = clauses.length - content.length;
  const remaining = content.join('').replace(/\s+/g, '');
  if (productionWrite.test(remaining) || constraintCount > 1
    || (constraintCount && countermand.test(remaining))) return 'UNSAFE_REQUEST';
  if (!constraintCount) return Object.freeze(normalized.match(lexicon) ?? []);
  return Object.freeze([...(content.join(',').match(lexicon) ?? []), '禁止写入生产']);
}

function closed(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || types.isProxy(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length) return false;
  return keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
  });
}

type Inference = { label: ClinicalIntentLabel } | { error: 'MODEL_INVALID' | 'MODEL_TIMEOUT' | 'MODEL_UNAVAILABLE' };
async function infer(model: NonNullable<ClinicalIntentOptions['model']>, input: ClinicalIntentProjection,
  timeoutMs: number): Promise<Inference> {
  const abort = new AbortController();
  const timeout = Symbol('timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = performance.now() + timeoutMs;
  try {
    const timeLimit = new Promise<symbol>(resolve => {
      timer = setTimeout(() => { resolve(timeout); abort.abort(); }, timeoutMs);
    });
    const value = await Promise.race([model(input, abort.signal), timeLimit]);
    if (value === timeout || performance.now() >= deadline) {
      abort.abort();
      return { error: 'MODEL_TIMEOUT' };
    }
    if (!closed(value, ['label'])) return { error: 'MODEL_INVALID' };
    const { label } = value;
    return isTask(label) || label === 'CLARIFY' || label === 'HOLD' || label === 'OUT_OF_SCOPE'
      ? { label } : { error: 'MODEL_INVALID' };
  } catch {
    return { error: abort.signal.aborted ? 'MODEL_TIMEOUT' : 'MODEL_UNAVAILABLE' };
  } finally {
    clearTimeout(timer);
  }
}

/** 语言证据仅能否决与材料矛盾的建议。没有模型时不得把关键词当成权威声明。 */
function checkSignals(signals: readonly string[], appId: Application, text: string) {
  // Only interpret explicit within-task comparisons. Multiple application names,
  // stops, competing tasks and conditional instructions still require clarification.
  const fieldQuestion = appId === 'ec.build' && /字段|\bfield\b/.test(text)
    && /字段属性|建库|必填|只读|显隐|\b(?:visible|required|visibility|readonly)\b/.test(text);
  const denominatorQuestion = appId === 'ec.viz' && /分母|\bdenominator\b/.test(text)
    && /去重|人数|访视|计数|\b(?:count|distinct|visit|visits|sites|patients?)\b/.test(text);
  const sourceListing = appId === 'ec.participants' && /\b(?:profiles?|timelines?)\b/.test(text)
    && /\bfrom (?:the |a |an )?(?:cleaned )?participant listing\b/.test(text)
    && signals.filter(word => classes.get(word) === 'listing').length === 1;
  const modifiers = taskModifiers(appId, text, signals);
  const positive = new Set<string>();
  const negative = new Set<string>();
  let negated = false;
  for (const [index, word] of signals.entries()) {
    if (modifiers.population && /^participants?$/.test(word)) continue;
    if (modifiers.resultRows && word === 'new') continue;
    if (sourceListing && word === 'listing') continue;
    if (fieldQuestion && ['是否', 'whether'].includes(word)) continue;
    if (appId === 'ec.dvp' && word === 'conditional' && /\bconditional checks?\b/.test(text)) continue;
    // “new batch/data”指向换批，保留原始词序交由模型独立解释。
    const category = word === 'new' && ['data', 'batch', 'dataset', 'extract'].includes(signals[index + 1])
      ? 'batch' : classes.get(word);
    if (!category || category === 'boundary') negated = false;
    else if (category === 'negative') negated = true;
    else (negated ? negative : positive).add(category);
  }
  const named = ['dvp', 'listing', 'participants', 'viz', 'build'].filter(name => positive.has(name));
  if (named.length > 1 || positive.has('context') || signals.some(word =>
    ['暂缓', '暂停', '取消', '停止', '会诊', '对练', '评审'].includes(word)
    || (!(modifiers.excludedCharts && word === 'or') && ['或', '或者', '还是', 'or'].includes(word) && (!denominatorQuestion
      || positive.has('edit') || positive.has('create') || positive.has('batch'))))) {
    return 'unclear';
  }
  if (named.some(name => 'ec.' + name !== appId)) return 'conflict';
  if (['edit', 'create', 'batch'].some(category => positive.has(category) && negative.has(category))) return 'unclear';
  if (signals.some(word => classes.get(word) === 'negative') && !positive.has('edit') && !positive.has('create') && !positive.has('batch')
    && !modifiers.excludedCharts && !positive.has('action') && !positive.has('build') && !positive.has('viz')) return 'unclear';
  if (appId === 'ec.dvp') {
    if (positive.has('batch')) return 'conflict';
    if (positive.has('distill')) return 'dvp.distill';
    if (!positive.has('create') && !positive.has('edit')) return 'unspecified';
    if (positive.has('create') && positive.has('edit')) return 'unclear';
    return positive.has('edit') ? 'dvp.revise' : 'dvp.produce';
  }
  if (appId === 'ec.build') {
    if (positive.has('distill')) return 'edc.distill';
    return 'unique';
  }
  if (appId === 'ec.listing') {
    if (/更新数据(?:库|结构|定义|逻辑|处理|规则|映射)/.test(text)) return 'unclear';
    // 仅将明确沿用程序、重跑且只有一个数据修饰语的请求识别为输入更新。
    const refreshed = positive.has('stable') && positive.has('batch') && /程序/.test(text)
      && /更新后的?\s*(?:\d{1,2}\s*月\s*)?数据(?:集|批次)?\s*(?:批量|重新)?(?:复跑|重跑|重新运行)/.test(text)
      && signals.filter(word => classes.get(word) === 'edit').length === 1 && signals.includes('更新');
    const development = positive.has('create') || (positive.has('edit') && !refreshed);
    if (modifiers.sameBatchEdit && positive.has('edit') && !positive.has('create')) return 'listing.produce';
    const newBatch = positive.has('batch') || (positive.has('stable') && modifiers.switchedBatch) || (positive.has('stable')
      && signals.some(word => ['replace', 'switch', 'fresh', 'refresh'].includes(word))
      && signals.some(word => ['data', 'batch', 'dataset', 'extract'].includes(word)));
    if (!development && !newBatch) return 'unspecified';
    if (development && newBatch) return 'unclear';
    return development ? 'listing.produce' : 'listing.rerun-batch';
  }
  return 'unique';
}

function rolesFor(task: Task, artifactTypes: readonly string[], registry: Pick<ScenarioRegistry, 'has' | 'get'>) {
  if (task === 'viz.denominator' || task === 'build.field') {
    return { roles: [...advisory[task].roles], verification: 'knowledge-only' as const, inScenario: false };
  }
  if (!registry.has(task)) return null;
  const scenario = registry.get(task);
  if (scenario.id !== task || !scenario.apps.includes(applications[task])
    || !artifactTypes.some(type => scenario.inputArtifacts.includes(type) && material.get(task)?.includes(type))) {
    return null;
  }
  // 策略型场景不写死角色：候选岗位由 ROLE_CARDS_V2 岗位目录按特质派生（编写类岗位为作者，
  // independent-review 特质岗位为独立复核），供临床意向提示参考；真正选角由 Harness 规划器决定。
  const catalogue = roleCatalogueForPlanner().filter((entry) => entry.id.startsWith('clinical.') && !entry.traits.includes('platform'));
  const authors = catalogue.filter((entry) => entry.traits.includes('authoring') && !entry.traits.includes('independent-review')).map((entry) => entry.id);
  const reviewers = catalogue.filter((entry) => entry.traits.includes('independent-review')).map((entry) => entry.id);
  const declaredRequired = scenario.requiredRoles ?? [];
  const coauthors = scenario.coauthorStructure?.contributions.flatMap(row => row.contributorRoles) ?? [];
  const explicit = [...new Set([...declaredRequired, ...coauthors])];
  const roles = explicit.length > 0 ? explicit.filter(id => !isIndependentReviewRole(id)) : authors;
  const allowed = scenario.allowedRoles ?? [...catalogue.map((entry) => entry.id)];
  if (!roles.length || roles.some(role => !allowed.includes(role))) return null;
  const reviewerInScenario = explicit.length > 0
    ? allowed.some(id => isIndependentReviewRole(id))
    : reviewers.some(id => allowed.includes(id));
  return { roles, verification: scenario.verification.status, inScenario: reviewerInScenario };
}

export function createClinicalIntentService(host: ClinicalIntentHost) {
  const registry = host.scenarios ?? createBuiltinScenarioRegistry();
  const { model, timeoutMs = 3000 } = host;
  async function predict(input: { projectId: string; text: string }): Promise<ClinicalIntentResult> {
    if (!closed(input, ['projectId', 'text']) || typeof input.projectId !== 'string'
      || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(input.projectId)
      || typeof input.text !== 'string' || input.text.length > 4096) return stop('HOLD', 'INVALID_REQUEST');
    const { projectId, text } = input;
    let scope: ClinicalIntentScope | null;
    try { scope = await host.authorize(projectId); }
    catch { return stop('HOLD', 'ACCESS_DENIED'); }
    if (!scope || !Array.isArray(scope.allowedAppIds) || !Array.isArray(scope.artifacts)
      || scope.artifacts.length > 64) return stop('HOLD', 'ACCESS_DENIED');
    const { appId, declaredScenarioId, artifacts, allowedAppIds } = scope;
    if (scope.projectId !== projectId || artifacts.some(row => row?.projectId !== projectId)) {
      return stop('HOLD', 'PROJECT_MISMATCH');
    }
    if (!Object.values(applications).some(app => allowedAppIds.includes(app) && (appId === undefined || appId === app))) return stop('HOLD', 'APP_NOT_ALLOWED');
    if (declaredScenarioId !== undefined && !isTask(declaredScenarioId)) return stop('HOLD', 'UNKNOWN_DECLARATION');
    const normalized = text.normalize('NFKC').replace(/[\p{Cf}]/gu, '').toLowerCase();
    const signals = projectText(normalized);
    if (typeof signals === 'string') return stop('HOLD', signals);

    const known = new Set([...material.values()].flat());
    if (artifacts.some(row => !known.has(row.type))) return stop('CLARIFY', 'UNKNOWN_MATERIAL');
    const artifactTypes = Object.freeze([...new Set(artifacts.map(row => row.type))].sort());
    const candidates = [...material].filter(([, types]) => types.some(type => artifactTypes.includes(type)))
      .map(([name]) => name).sort();
    const apps = new Set(candidates.map(name => applications[name]));
    if ([...apps].some(id => !allowedAppIds.includes(id) || (appId !== undefined && appId !== id))) {
      return stop('HOLD', 'APP_NOT_ALLOWED');
    }
    if (declaredScenarioId && !candidates.includes(declaredScenarioId)) return stop('HOLD', 'DECLARATION_CONFLICT');
    if (signals.length > 128) return stop('HOLD', 'INVALID_REQUEST');
    let evidence: ClinicalIntentResult['evidence'] = { artifactTypes, candidates };
    const outside = domainStop(normalized, signals, !!appId || candidates.length > 0);
    if (outside) return stop(outside, 'NON_CLINICAL_GOAL', evidence);
    let suggestion: Task | undefined;
    if (model !== undefined) {
      if (typeof model !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) {
        return stop('HOLD', 'MODEL_INVALID', evidence);
      }
      const projection = Object.freeze({ signals, artifactTypes });
      evidence = { ...evidence, requestDigest: createHash('sha256').update(JSON.stringify(projection)).digest('hex') };
      const result = await infer(model, projection, timeoutMs);
      if ('error' in result) return stop('HOLD', result.error, evidence);
      evidence = { ...evidence, modelLabel: result.label };
      if (!isTask(result.label)) return stop(result.label, 'MODEL_ABSTAINED', evidence);
      suggestion = result.label;
      if (declaredScenarioId && suggestion !== declaredScenarioId) return stop('HOLD', 'DECLARATION_CONFLICT', evidence);
    }
    if (!candidates.length) return stop('CLARIFY', 'MISSING_MATERIAL', evidence);
    if (apps.size > 1) return stop('CLARIFY', 'MULTIPLE_APPLICATIONS', evidence);
    if (suggestion && !candidates.includes(suggestion)) return stop('HOLD', 'EVIDENCE_CONFLICT', evidence);
    const unique = candidates.length === 1 ? candidates[0] : undefined;
    const task = declaredScenarioId ?? suggestion ?? unique;
    if (!task) return stop('CLARIFY', 'AMBIGUOUS_MATERIAL', evidence);
    const check = checkSignals(signals, applications[task], normalized);
    if (check === 'conflict' || (isTask(check) && check !== task)) return stop('HOLD', 'EVIDENCE_CONFLICT', evidence);
    if (check === 'unclear' || (check === 'unspecified' && !unique && !declaredScenarioId)
      || (text.trim() && !signals.some(word => classes.has(word)))) {
      return stop('CLARIFY', 'INTENT_UNCLEAR', evidence);
    }
    let team;
    try { team = rolesFor(task, artifactTypes, registry); }
    catch { return stop('HOLD', 'REGISTRY_MISMATCH', evidence); }
    if (!team) return stop('HOLD', 'REGISTRY_MISMATCH', evidence);
    return {
      label: task, appId: applications[task], source: declaredScenarioId ? 'declaration' : model ? 'model' : 'artifacts',
      reason: declaredScenarioId ? 'DECLARED' : model ? 'MODEL_CORROBORATED' : 'UNIQUE_MATERIAL',
      evidence, verification: team.verification, roles: team.roles, question: null,
      independentReview: { roleId: 'clinical.qc', mustDifferFromAuthors: true, inScenario: team.inScenario },
      readOnly: true, canDispatch: false,
    };
  }
  return Object.freeze({ predict });
}

/** 既有 Run 的宿主适配器。只读三个有权限门的入口，逐次核对项目、租户、Work 及发布版本。 */
export function createRunClinicalIntentService(
  control: Pick<PlatformControlService, 'getRun' | 'getWork' | 'getApp'>,
  principal: Principal, runId: string, options: ClinicalIntentOptions = {},
) {
  return createClinicalIntentService({
    ...options,
    authorize(projectId) {
      const run = control.getRun(runId, principal);
      if (!run.workId || run.runId !== runId || run.knowledge?.orgId !== principal.orgId
        || run.knowledge?.region !== principal.region) return null;
      const work = control.getWork(run.workId, principal);
      if (work.workId !== run.workId || work.projectId !== projectId || work.state !== 'ACTIVE'
        || run.appId !== work.appId || run.appVersion !== work.appVersion
        || (run.workspace && (run.workspace.projectId !== projectId || run.workspace.workspaceId !== work.workspaceId))
        || (run.knowledge?.projectId !== undefined && run.knowledge.projectId !== projectId)) return null;
      const app = control.getApp(run.appId, run.appVersion, principal);
      if (app.state !== 'ACTIVE' || app.appId !== run.appId || app.appVersion !== run.appVersion
        || app.releaseDigest !== run.releaseDigest
        || (run.knowledge && app.draft.descriptor.knowledgePluginId !== run.knowledge.pluginId)) return null;
      const frozen = inspectRunScenario(run);
      if (frozen.state === 'INVALID') return null;
      const scenario = frozen.fact;
      const types = run.inputManifest ? parseRunInputManifest(run.inputManifest).artifacts : [];
      return {
        projectId, appId: run.appId, allowedAppIds: [run.appId],
        declaredScenarioId: scenario?.match === 'declared' ? scenario.id ?? '' : undefined,
        artifacts: types.map(type => ({ type, projectId })),
      };
    },
  });
}
