/** 发现跨批保留的纯内核（QCP-06）：同一问题的多次观察分开记录、只增不改不并；可靠业务键
 *  由应用按 kind 声明（businessKeyPolicy），声明字段取值齐全 → CERTAIN 匹配既有 OPEN 问题，
 *  否则按标题归一化降级为 UNCERTAIN / PENDING_REVIEW，由 reevaluate 裁定 CONFIRM_LINK（确挂）
 *  或 SEPARATE（拆分新问题）；本批未观察不自动关闭，只累计 unobservedBatchCount；显式
 *  closeIssue 后同键新观察会新建问题，不复活旧问题。观察的 match 是入账当时判据，重评只写
 *  effectiveMatch 与之分开保存，按级别统计读 effectiveMatchOf。全部函数纯：入参不变动，结果深冻结。 */

export interface FindingFact {
  readonly key: string;
  readonly kind: string;
  readonly severity?: 'info' | 'warning' | 'error';
  readonly summary?: string;
  readonly fields?: Record<string, string | number | boolean>;
}

/** 判定记录：每次 reevaluate 在问题上留一条，记决定的观察、决定、判定人与时间，可选说明；
 *  只追加不改写，供事后复原「谁在何时把哪条观察挂上或拆出」。 */
export interface IssueDecision {
  readonly observationId: string;
  readonly decision: 'CONFIRM_LINK' | 'SEPARATE';
  readonly by: string;
  readonly at: string;
  readonly note?: string;
}

export interface IssueRecord {
  readonly issueId: string;
  readonly appId: string;
  readonly kind: string;
  readonly businessKey?: string;
  readonly title: string;
  readonly state: 'OPEN' | 'CLOSED';
  readonly openedAt: string;
  readonly openedByObservationId: string;
  readonly lastObservedAt?: string;
  readonly lastObservedBatchId?: string;
  readonly unobservedBatchCount: number;
  readonly lastUnobservedBatchId?: string;
  readonly closedAt?: string;
  readonly closedBy?: string;
  readonly closeReason?: string;
  /** 判定记录（按发生顺序追加）；旧台账没有该字段表示尚未发生重评。 */
  readonly decisions?: readonly IssueDecision[];
  /** 由哪个问题拆出（SEPARATE 时指向原问题 id）；直接新建的问题没有该字段。 */
  readonly splitFrom?: string;
  /** 拆出时间（SEPARATE 的判定时间）。 */
  readonly splitAt?: string;
}

export type IssueMatch = 'NEW' | 'CERTAIN' | 'UNCERTAIN';

export interface IssueObservation {
  readonly observationId: string;
  readonly issueId: string;
  readonly batchId: string;
  readonly runId: string;
  readonly observedAt: string;
  readonly finding: FindingFact;
  /** 入账当时的匹配级别，重评不改写，保留「当初凭什么挂上」的判据。 */
  readonly match: IssueMatch;
  readonly status: 'CONFIRMED' | 'PENDING_REVIEW';
  /** 重判后的有效匹配；缺省表示未重判，有效匹配即 match 本身。 */
  readonly effectiveMatch?: IssueMatch;
  /** 重判人（判定记录里的 by 在此留一份，便于按观察直接查）。 */
  readonly reevaluatedBy?: string;
  /** 重判时间。 */
  readonly reevaluatedAt?: string;
}

/** 观察的有效匹配级别：重判过取 effectiveMatch，未重判等于原 match。
 *  按匹配级别统计/判定一律读本函数，不直接读 match。 */
export function effectiveMatchOf(observation: IssueObservation): IssueMatch {
  return observation.effectiveMatch ?? observation.match;
}

export interface IssueLedger {
  readonly issues: readonly IssueRecord[];
  readonly observations: readonly IssueObservation[];
}

export class IssueLedgerError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

const requireText = (value: string, label: string): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new IssueLedgerError('ISSUE_LEDGER_INPUT_INVALID', `${label} 必须是非空字符串`);
  }
  return value;
};

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
    return value;
  }
  if (typeof value === 'object' && value !== null) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

const buildLedger = (issues: readonly IssueRecord[], observations: readonly IssueObservation[]): IssueLedger =>
  deepFreeze({ issues: [...issues], observations: [...observations] });

/** 标题归一化：去首尾空白、连续空白压成一个。 */
const normalizeTitle = (title: string): string => title.trim().replace(/\s+/g, ' ');

/** 问题标题：取 finding.summary，缺省回退 finding.key。 */
const titleOf = (finding: FindingFact): string => finding.summary ?? finding.key;

/** 按应用声明计算业务键：kind 已声明至少一个字段，且各字段在 finding.fields 均有非空取值
 *  → `kind|字段=取值|...` 的确定字符串（字段取值按声明顺序拼入，同一声明下跨批稳定）；
 *  种类未声明或声明字段缺失 → undefined（降级为标题匹配）。 */
const businessKeyOf = (
  finding: FindingFact,
  policy: Readonly<Record<string, readonly string[]>>,
): string | undefined => {
  const declared = policy[finding.kind];
  if (declared === undefined || declared.length === 0) return undefined;
  const parts: string[] = [];
  for (const field of declared) {
    const value = finding.fields?.[field];
    if (value === undefined || (typeof value === 'string' && !value.trim())) return undefined;
    parts.push(`${field}=${String(value)}`);
  }
  return `${finding.kind}|${parts.join('|')}`;
};

/** 找同 appId + kind 且仍 OPEN 的既有问题：有业务键按业务键等值匹配；无业务键时只匹配
 *  同样无业务键且标题归一化相同的问题（两类互不串线）。 */
const findOpenIssue = (
  issues: readonly IssueRecord[],
  appId: string,
  kind: string,
  businessKey: string | undefined,
  normalizedTitle: string,
): IssueRecord | undefined =>
  issues.find((issue) => {
    if (issue.appId !== appId || issue.kind !== kind || issue.state !== 'OPEN') return false;
    return businessKey !== undefined
      ? issue.businessKey === businessKey
      : issue.businessKey === undefined && normalizeTitle(issue.title) === normalizedTitle;
  });

/** 问题在该账本中最后一条挂载观察（按账本追加序取末条）。 */
const lastObservationOf = (observations: readonly IssueObservation[], issueId: string): IssueObservation | undefined => {
  let latest: IssueObservation | undefined;
  for (const observation of observations) {
    if (observation.issueId === issueId) latest = observation;
  }
  return latest;
};

/** 以纯函数方式改写一个问题，其余问题原样保留。 */
const patchIssue = (
  issues: readonly IssueRecord[],
  issueId: string,
  patch: (issue: IssueRecord) => IssueRecord,
): readonly IssueRecord[] =>
  issues.map((issue) => (issue.issueId === issueId ? deepFreeze(patch(issue)) : issue));

/** 以纯函数方式改写一条观察，其余观察原样保留。 */
const patchObservation = (
  observations: readonly IssueObservation[],
  observationId: string,
  patch: (observation: IssueObservation) => IssueObservation,
): readonly IssueObservation[] =>
  observations.map((observation) => (observation.observationId === observationId ? deepFreeze(patch(observation)) : observation));

/** 空账本（深冻结）。 */
export function emptyIssueLedger(): IssueLedger {
  return buildLedger([], []);
}

export interface RecordBatchInput {
  readonly appId: string;
  readonly batchId: string;
  readonly runId: string;
  readonly observedAt: string;
  readonly businessKeyPolicy: Readonly<Record<string, readonly string[]>>;
  readonly findings: readonly FindingFact[];
}

export interface RecordBatchResult {
  readonly ledger: IssueLedger;
  readonly created: readonly string[];
  readonly linkedCertain: readonly string[];
  readonly linkedUncertain: readonly string[];
  readonly duplicate: boolean;
}

/** 把一批观察入账：
 *  - 观察只增不改不并，observationId = `<batchId>#<runId>#<序号>`（序号按输入顺序从 1 起）；
 *    任一 observationId 已存在 → 整批不写入，返回原账本与 duplicate=true（重复投递只产生一次效果）；
 *  - 业务键可靠（businessKeyOf 有值）→ 等值匹配既有 OPEN 问题，记 CERTAIN / CONFIRMED；
 *  - 无可靠业务键 → 标题归一化匹配 OPEN 问题，记 UNCERTAIN / PENDING_REVIEW；
 *  - 都匹配不到才新建问题并记 NEW（新建即 OPEN，本函数从不关闭问题）；
 *  - 挂上观察的问题同步 lastObservedAt / lastObservedBatchId。
 *  appId / batchId / runId / observedAt 为空抛 ISSUE_LEDGER_INPUT_INVALID。 */
export function recordBatch(ledger: IssueLedger, input: RecordBatchInput): RecordBatchResult {
  const appId = requireText(input.appId, 'appId');
  const batchId = requireText(input.batchId, 'batchId');
  const runId = requireText(input.runId, 'runId');
  const observedAt = requireText(input.observedAt, 'observedAt');
  const incoming = input.findings.map((finding, index) => ({ finding, observationId: `${batchId}#${runId}#${index + 1}` }));
  const duplicate = incoming.some((entry) =>
    ledger.observations.some((observation) => observation.observationId === entry.observationId),
  );
  if (duplicate) {
    return deepFreeze({ ledger, created: [], linkedCertain: [], linkedUncertain: [], duplicate: true });
  }
  let issues = ledger.issues;
  let observations = ledger.observations;
  const created: string[] = [];
  const linkedCertain: string[] = [];
  const linkedUncertain: string[] = [];
  for (const entry of incoming) {
    const businessKey = businessKeyOf(entry.finding, input.businessKeyPolicy);
    const title = titleOf(entry.finding);
    const existing = findOpenIssue(issues, appId, entry.finding.kind, businessKey, normalizeTitle(title));
    const match: IssueObservation['match'] =
      existing === undefined ? 'NEW' : businessKey !== undefined ? 'CERTAIN' : 'UNCERTAIN';
    const status: IssueObservation['status'] = match === 'UNCERTAIN' ? 'PENDING_REVIEW' : 'CONFIRMED';
    let issueId: string;
    if (existing === undefined) {
      issueId = `issue-${entry.observationId}`;
      issues = [...issues, deepFreeze({
        issueId,
        appId,
        kind: entry.finding.kind,
        businessKey,
        title,
        state: 'OPEN',
        openedAt: observedAt,
        openedByObservationId: entry.observationId,
        unobservedBatchCount: 0,
      })];
      created.push(issueId);
    } else {
      issueId = existing.issueId;
      if (match === 'CERTAIN') linkedCertain.push(issueId);
      else linkedUncertain.push(issueId);
    }
    issues = patchIssue(issues, issueId, (issue) => ({
      ...issue,
      lastObservedAt: observedAt,
      lastObservedBatchId: batchId,
    }));
    observations = [...observations, deepFreeze({
      observationId: entry.observationId,
      issueId,
      batchId,
      runId,
      observedAt,
      finding: entry.finding,
      match,
      status,
    })];
  }
  return deepFreeze({ ledger: buildLedger(issues, observations), created, linkedCertain, linkedUncertain, duplicate: false });
}

export interface CloseBatchNotObservedInput {
  readonly appId: string;
  readonly batchId: string;
  readonly observedIssueIds: readonly string[];
}

/** 本批未观察的处理（QCP-06：不自动关闭）：该 appId 下 OPEN 且不在 observedIssueIds 里的
 *  问题各累计 unobservedBatchCount 并记 lastUnobservedBatchId；state 一律不变。
 *  appId / batchId 为空抛 ISSUE_LEDGER_INPUT_INVALID。 */
export function closeBatchNotObserved(ledger: IssueLedger, input: CloseBatchNotObservedInput): IssueLedger {
  const appId = requireText(input.appId, 'appId');
  const batchId = requireText(input.batchId, 'batchId');
  const observed = new Set(input.observedIssueIds);
  const issues = ledger.issues.map((issue) =>
    issue.appId === appId && issue.state === 'OPEN' && !observed.has(issue.issueId)
      ? deepFreeze({ ...issue, unobservedBatchCount: issue.unobservedBatchCount + 1, lastUnobservedBatchId: batchId })
      : issue,
  );
  return buildLedger(issues, ledger.observations);
}

export interface ReevaluateInput {
  readonly observationId: string;
  readonly decision: 'CONFIRM_LINK' | 'SEPARATE';
  readonly by: string;
  readonly at: string;
}

/** 在判定记录后追加一条（旧台账没有 decisions 视为空列表）。 */
const appendDecision = (issue: IssueRecord, decision: IssueDecision): readonly IssueDecision[] => [
  ...(issue.decisions ?? []),
  decision,
];

/** 重评一条 PENDING_REVIEW 观察，判定人与时间落进账本：
 *  - 观察只增不改判据：原 match 保留，另写 effectiveMatch（CONFIRM_LINK → CERTAIN，
 *    SEPARATE → NEW）与 reevaluatedBy / reevaluatedAt，status 转 CONFIRMED；
 *  - CONFIRM_LINK → 问题 lastObserved* 同步为该观察；
 *  - SEPARATE → 新建问题承接该观察（不带业务键，记 splitFrom / splitAt 指向原问题），
 *    观察改挂新问题，旧问题的 lastObserved* 按剩余观察重算；
 *  - 两种决定都在被判定问题上追加一条 decisions（含 observationId / decision / by / at）。
 *  observationId 或其指向的问题不存在抛 ISSUE_NOT_FOUND；非待重评抛 ISSUE_REEVALUATE_NOT_PENDING；
 *  observationId / by / at 为空抛 ISSUE_LEDGER_INPUT_INVALID。 */
export function reevaluate(ledger: IssueLedger, input: ReevaluateInput): IssueLedger {
  const observationId = requireText(input.observationId, 'observationId');
  const by = requireText(input.by, 'by');
  const at = requireText(input.at, 'at');
  const observation = ledger.observations.find((candidate) => candidate.observationId === observationId);
  if (observation === undefined) {
    throw new IssueLedgerError('ISSUE_NOT_FOUND', `观察不存在: ${observationId}`);
  }
  if (observation.status !== 'PENDING_REVIEW') {
    throw new IssueLedgerError('ISSUE_REEVALUATE_NOT_PENDING', `观察 ${observationId} 不是待重评状态`);
  }
  const decision: IssueDecision = { observationId, decision: input.decision, by, at };
  if (input.decision === 'CONFIRM_LINK') {
    const observations = patchObservation(ledger.observations, observationId, (candidate) => ({
      ...candidate,
      status: 'CONFIRMED',
      effectiveMatch: 'CERTAIN',
      reevaluatedBy: by,
      reevaluatedAt: at,
    }));
    const issues = patchIssue(ledger.issues, observation.issueId, (issue) => ({
      ...issue,
      lastObservedAt: observation.observedAt,
      lastObservedBatchId: observation.batchId,
      decisions: appendDecision(issue, decision),
    }));
    return buildLedger(issues, observations);
  }
  const origin = ledger.issues.find((issue) => issue.issueId === observation.issueId);
  if (origin === undefined) {
    throw new IssueLedgerError('ISSUE_NOT_FOUND', `观察指向的问题不存在: ${observation.issueId}`);
  }
  const newIssueId = `issue-${observationId}`;
  const newIssue: IssueRecord = deepFreeze({
    issueId: newIssueId,
    appId: origin.appId,
    kind: observation.finding.kind,
    title: titleOf(observation.finding),
    state: 'OPEN',
    openedAt: observation.observedAt,
    openedByObservationId: observationId,
    lastObservedAt: observation.observedAt,
    lastObservedBatchId: observation.batchId,
    unobservedBatchCount: 0,
    splitFrom: origin.issueId,
    splitAt: at,
    decisions: [decision],
  });
  const observations = patchObservation(ledger.observations, observationId, (candidate) => ({
    ...candidate,
    issueId: newIssueId,
    status: 'CONFIRMED',
    effectiveMatch: 'NEW',
    reevaluatedBy: by,
    reevaluatedAt: at,
  }));
  const issues = patchIssue(ledger.issues, origin.issueId, (issue) => {
    const latest = lastObservationOf(observations, issue.issueId);
    return {
      ...issue,
      lastObservedAt: latest?.observedAt,
      lastObservedBatchId: latest?.batchId,
      decisions: appendDecision(issue, decision),
    };
  });
  return buildLedger([...issues, newIssue], observations);
}

export interface CloseIssueInput {
  readonly issueId: string;
  readonly by: string;
  readonly at: string;
  readonly reason: string;
}

/** 显式关闭问题：写入 closedAt / closedBy / closeReason；问题不存在抛 ISSUE_NOT_FOUND，
 *  已关闭再关抛 ISSUE_ALREADY_CLOSED；issueId / by / at / reason 为空抛 ISSUE_LEDGER_INPUT_INVALID。
 *  关闭后同键新观察会新建问题，不复活旧问题；本函数不改任何观察。 */
export function closeIssue(ledger: IssueLedger, input: CloseIssueInput): IssueLedger {
  const issueId = requireText(input.issueId, 'issueId');
  requireText(input.by, 'by');
  requireText(input.at, 'at');
  requireText(input.reason, 'reason');
  const issue = ledger.issues.find((candidate) => candidate.issueId === issueId);
  if (issue === undefined) {
    throw new IssueLedgerError('ISSUE_NOT_FOUND', `问题不存在: ${issueId}`);
  }
  if (issue.state === 'CLOSED') {
    throw new IssueLedgerError('ISSUE_ALREADY_CLOSED', `问题 ${issueId} 已关闭`);
  }
  const issues = patchIssue(ledger.issues, issueId, (candidate) => ({
    ...candidate,
    state: 'CLOSED',
    closedAt: input.at,
    closedBy: input.by,
    closeReason: input.reason,
  }));
  return buildLedger(issues, ledger.observations);
}

/** 列出一个问题的全部观察（保持入账顺序，结果深冻结）。 */
export function observationsOfIssue(ledger: IssueLedger, issueId: string): readonly IssueObservation[] {
  return deepFreeze(ledger.observations.filter((observation) => observation.issueId === issueId));
}
