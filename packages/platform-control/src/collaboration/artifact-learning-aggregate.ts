/** EL13S3C4B1 制品学习态异步聚合层（只读；HTTP 接线由后续独立批次承担）。
 *  - 按 §9 工厂在构造期固定真实本地读者（lookupLearningReceiptAuthority /
 *    readArtifactCorrectionSet / lookupCorrectionActivationSource），本模块不写任何表。
 *  - 每次本地短事务内直调本地权威读者与集合读者；await 前事务已收尾，不跨 await 持事务。
 *  - 逐案以权威纠错原件重算的 artifactRef+artifactDigest 双键请求异步 PK 语义端；
 *    pluginId 只取权威 Run 绑定，不接受调用方自报。
 *  - 全案 VALID 才产出一条 ACTIVE（正确 receiptId + 最晚真实 activationAt）；任一案
 *    非 VALID 不因他案新 ACTIVE 覆盖，缺证/失效/不可用/无纠错分态如实返回。
 *  - 异步段前后重读本地权威与集合并严格深比对（含原始绑定与选中态），变更拒为 INVALID
 *    'changed'；未知异常原样上抛；不以调用方快照自证、不伪造未给字段。 */
import { isDeepStrictEqual } from 'node:util';
import type { PlatformStorePort } from '../store.js';
import type { ArtifactRecord, RunRecord } from '../store.js';
import {
  checkedScope,
  isCanonicalIso,
  type ExplicitDecisionScope,
} from '../delivery/explicit-decision-codec.js';
import { runInTenantTransaction } from '../tenant-transaction.js';
import { lookupLearningReceiptAuthority } from './learning-receipt-authority.js';
import {
  parseSetRequest,
  readArtifactCorrectionSet,
  type ArtifactCorrectionSetReads,
  type ArtifactCorrectionSetTarget,
} from './artifact-correction-set.js';
import {
  lookupCorrectionActivationSource,
  type CorrectionActivationSourceReads,
} from './correction-activation-source.js';

const SHA64 = /^[a-f0-9]{64}$/;
const INPUT_INVALID = 'LEARNING_AGGREGATE_INPUT_INVALID';

export interface ArtifactLearningAggregateSelected {
  readonly receiptId: string;
  readonly artifactId: string;
  readonly version: string;
  readonly revision: number;
  readonly sha256: string;
}

export interface ArtifactLearningAggregateKnowledge {
  readonly entryId: string;
  readonly revision: number;
  readonly contentDigest: string;
}

export interface ArtifactLearningAggregateInput {
  readonly runId: string;
  readonly target: ArtifactCorrectionSetTarget;
  readonly selected: ArtifactLearningAggregateSelected;
  readonly knowledge: ArtifactLearningAggregateKnowledge;
}

/** PK readActivationByProposal 语义端的异步端口（生产由远程调用实现，测试用底层桩）。 */
export interface ActivationProposalScope {
  readonly orgId: string;
  readonly region: string;
  readonly pluginId: string;
}

export interface ActivationProposalInput {
  readonly projectId: string;
  readonly runId: string;
  readonly correctionId: string;
  readonly artifactRef: string;
  readonly artifactDigest: string;
  readonly knowledge: ArtifactLearningAggregateKnowledge;
}

export type ActivationProposalVerdict =
  | { readonly kind: 'VALID'; readonly evidence: { readonly activationAt?: unknown } & Record<string, unknown> }
  | { readonly kind: 'NOT_FOUND' | 'INVALID' | 'UNAVAILABLE'; readonly reason: string };

export type ActivationProposalReader = (
  scope: ActivationProposalScope,
  input: ActivationProposalInput,
) => Promise<ActivationProposalVerdict>;

export interface ArtifactLearningActiveRecord {
  readonly entryId: string;
  readonly revision: number;
  readonly sha256: string;
  readonly state: 'ACTIVE';
  readonly at: string;
  readonly receiptId: string;
  readonly decisionId: string;
  readonly correctionIds: readonly string[];
}

export type ArtifactLearningAggregateVerdict =
  | { readonly kind: 'ACTIVE'; readonly record: ArtifactLearningActiveRecord }
  | { readonly kind: 'NO_ASSOCIATION'; readonly reason: string }
  | { readonly kind: 'NOT_FOUND'; readonly reason: string }
  | { readonly kind: 'INVALID'; readonly reason: string }
  | { readonly kind: 'UNAVAILABLE'; readonly reason: string };

export interface ArtifactLearningAggregateDeps {
  readonly store: Pick<PlatformStorePort, 'db' | 'transaction'>;
  readonly reads: ArtifactCorrectionSetReads;
  readonly activationOf: ActivationProposalReader;
}

export interface ArtifactLearningAggregator {
  aggregate(scopeInput: unknown, input: unknown): Promise<ArtifactLearningAggregateVerdict>;
}

const boundedText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max && !value.includes('\0');

const positiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

/** 封闭解析聚合请求：未知键/空文本/越界/非规范摘要/选中与目标摘要不符 → 调用方契约错原样上抛。 */
export function parseAggregateInput(input: unknown): ArtifactLearningAggregateInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(INPUT_INVALID);
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 4 || !['runId', 'target', 'selected', 'knowledge'].every((key) => keys.includes(key))) {
    throw new Error(INPUT_INVALID);
  }
  const setRequest = parseSetRequest({ runId: record['runId'], target: record['target'] });
  const selectedRaw = record['selected'];
  if (!selectedRaw || typeof selectedRaw !== 'object' || Array.isArray(selectedRaw)) {
    throw new Error(INPUT_INVALID);
  }
  const selected = selectedRaw as Record<string, unknown>;
  const selectedKeys = Object.keys(selected);
  if (selectedKeys.length !== 5
    || !['receiptId', 'artifactId', 'version', 'revision', 'sha256'].every((key) => selectedKeys.includes(key))) {
    throw new Error(INPUT_INVALID);
  }
  const receiptId = selected['receiptId'];
  const artifactId = selected['artifactId'];
  const version = selected['version'];
  const revision = selected['revision'];
  const shaRaw = selected['sha256'];
  if (!boundedText(receiptId, 200) || !boundedText(artifactId, 200) || !boundedText(version, 120)) {
    throw new Error(INPUT_INVALID);
  }
  if (!positiveInt(revision)) throw new Error(INPUT_INVALID);
  if (typeof shaRaw !== 'string' || !SHA64.test(shaRaw)) throw new Error(INPUT_INVALID);
  if (shaRaw !== setRequest.target.digest) throw new Error(INPUT_INVALID);
  const knowledgeRaw = record['knowledge'];
  if (!knowledgeRaw || typeof knowledgeRaw !== 'object' || Array.isArray(knowledgeRaw)) {
    throw new Error(INPUT_INVALID);
  }
  const knowledge = knowledgeRaw as Record<string, unknown>;
  const knowledgeKeys = Object.keys(knowledge);
  if (knowledgeKeys.length !== 3
    || !['entryId', 'revision', 'contentDigest'].every((key) => knowledgeKeys.includes(key))) {
    throw new Error(INPUT_INVALID);
  }
  const entryId = knowledge['entryId'];
  const knowledgeRevision = knowledge['revision'];
  const contentDigest = knowledge['contentDigest'];
  if (!boundedText(entryId, 200)) throw new Error(INPUT_INVALID);
  if (!positiveInt(knowledgeRevision)) throw new Error(INPUT_INVALID);
  if (typeof contentDigest !== 'string' || !SHA64.test(contentDigest)) throw new Error(INPUT_INVALID);
  return {
    runId: setRequest.runId,
    target: setRequest.target,
    selected: { receiptId, artifactId, version, revision, sha256: shaRaw },
    knowledge: { entryId, revision: knowledgeRevision, contentDigest },
  };
}

type AuthorityVerdict = ReturnType<typeof lookupLearningReceiptAuthority>;
type SetVerdict = ReturnType<typeof readArtifactCorrectionSet>;
type SourceVerdict = ReturnType<typeof lookupCorrectionActivationSource>;
type SourceEvidence = Extract<SourceVerdict, { kind: 'VALID' }>['source'];

interface LocalSnapshot {
  readonly lookup: AuthorityVerdict;
  readonly set: SetVerdict | undefined;
  readonly binding: {
    readonly pluginId: string;
    readonly projectId: string;
    readonly orgId: string;
    readonly region: string;
    readonly inputDigest: string;
  } | undefined;
  readonly cases: ReadonlyArray<{ readonly correctionId: string; readonly verdict: SourceVerdict }>;
}

interface LocalPlan {
  readonly lookup: Extract<AuthorityVerdict, { kind: 'VALID' }>;
  readonly set: Extract<SetVerdict, { kind: 'VALID' }>;
  readonly binding: NonNullable<LocalSnapshot['binding']>;
  readonly cases: ReadonlyArray<{ readonly correctionId: string; readonly evidence: SourceEvidence }>;
}

const REMOTE_KINDS = new Set(['NOT_FOUND', 'INVALID', 'UNAVAILABLE']);

/** PK 语义端返回的判定归一：只接受四种 kind，VALID 必须带规范 activationAt。 */
const remoteOutcome = (verdict: ActivationProposalVerdict):
  | { readonly kind: 'VALID'; readonly activationAt: string }
  | { readonly kind: 'NOT_FOUND' | 'INVALID' | 'UNAVAILABLE'; readonly reason: string } => {
  if (!verdict || typeof verdict !== 'object' || Array.isArray(verdict)) {
    return { kind: 'UNAVAILABLE', reason: 'verdict.invalid' };
  }
  const record = verdict as unknown as Record<string, unknown>;
  const kind = record['kind'];
  if (kind === 'VALID') {
    const evidence = record['evidence'];
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
      return { kind: 'INVALID', reason: 'activation.evidence' };
    }
    const at = (evidence as Record<string, unknown>)['activationAt'];
    if (typeof at !== 'string' || !isCanonicalIso(at)) return { kind: 'INVALID', reason: 'activation.time' };
    return { kind: 'VALID', activationAt: at };
  }
  if (typeof kind === 'string' && REMOTE_KINDS.has(kind)) {
    const reason = record['reason'];
    if (typeof reason !== 'string' || reason.trim() === '') return { kind: 'UNAVAILABLE', reason: 'verdict.invalid' };
    return { kind: kind as 'NOT_FOUND' | 'INVALID' | 'UNAVAILABLE', reason };
  }
  return { kind: 'UNAVAILABLE', reason: 'verdict.invalid' };
};

type ProposalRequest = {
  readonly scope: ActivationProposalScope;
  readonly input: ActivationProposalInput;
};

/** 冻结单案终验请求：首轮与终批共用同一不可变对象，防远程改对象引用误绿。 */
const frozenRequestOf = (
  scopeForPk: ActivationProposalScope,
  parsed: ArtifactLearningAggregateInput,
  plan: LocalPlan,
  item: LocalPlan['cases'][number],
): ProposalRequest => Object.freeze({
  scope: Object.freeze({
    orgId: scopeForPk.orgId,
    region: scopeForPk.region,
    pluginId: scopeForPk.pluginId,
  }),
  input: Object.freeze({
    projectId: plan.binding.projectId,
    runId: parsed.runId,
    correctionId: item.correctionId,
    artifactRef: item.evidence.artifactRef,
    artifactDigest: item.evidence.artifactDigest,
    knowledge: Object.freeze({
      entryId: plan.lookup.knowledge.entryId,
      revision: plan.lookup.knowledge.revision,
      contentDigest: plan.lookup.knowledge.contentDigest,
    }),
  }),
});

interface FirstPass {
  readonly times: readonly (string | undefined)[];
  readonly latestAt: string | undefined;
  readonly failure: ArtifactLearningAggregateVerdict | undefined;
}

/** 首轮逐案顺序核验：保留首个非 VALID 失败，不因他案新 ACTIVE 覆盖。 */
const firstPassOf = async (
  activationOf: ActivationProposalReader,
  requests: readonly ProposalRequest[],
): Promise<FirstPass> => {
  const times: Array<string | undefined> = [];
  let latestAt: string | undefined;
  let failure: ArtifactLearningAggregateVerdict | undefined;
  for (const request of requests) {
    const outcome = remoteOutcome(await activationOf(request.scope, request.input));
    if (outcome.kind === 'VALID') {
      times.push(outcome.activationAt);
      if (latestAt === undefined || Date.parse(outcome.activationAt) > Date.parse(latestAt)) {
        latestAt = outcome.activationAt;
      }
    } else {
      times.push(undefined);
      if (failure === undefined) failure = { kind: outcome.kind, reason: outcome.reason };
    }
  }
  return { times, latestAt, failure };
};

/** 多案初验全有效后的终批：同一冻结请求一次并行终验；失效/任一时间变化/异常均不得 ACTIVE。 */
const finalPassOf = async (
  activationOf: ActivationProposalReader,
  requests: readonly ProposalRequest[],
  first: FirstPass,
): Promise<ArtifactLearningAggregateVerdict | undefined> => {
  const verdicts = await Promise.all(requests.map((request) => activationOf(request.scope, request.input)));
  for (let index = 0; index < requests.length; index += 1) {
    const outcome = remoteOutcome(verdicts[index]);
    if (outcome.kind !== 'VALID') return { kind: outcome.kind, reason: outcome.reason };
    if (outcome.activationAt !== first.times[index]) {
      return { kind: 'INVALID', reason: 'activation.changed' };
    }
  }
  return undefined;
};

/** 构造期固定真实本地读者；store/reads 为受信连接与结构化读端，activationOf 为异步语义端。 */
export function createArtifactLearningAggregator(deps: ArtifactLearningAggregateDeps): ArtifactLearningAggregator {
  const { store, reads, activationOf } = deps;
  const lookupAuthority = lookupLearningReceiptAuthority;
  const readSet = readArtifactCorrectionSet;
  const readSource = lookupCorrectionActivationSource;

  const memoReads = (): CorrectionActivationSourceReads => {
    let runLoaded = false;
    let runValue: RunRecord | undefined;
    const artifactCache = new Map<string, readonly ArtifactRecord[]>();
    return {
      runOf: (runId) => {
        if (!runLoaded) {
          runValue = reads.runOf(runId);
          runLoaded = true;
        }
        return runValue;
      },
      artifactsOf: (runId) => {
        if (!artifactCache.has(runId)) artifactCache.set(runId, reads.artifactsOf(runId));
        return artifactCache.get(runId)!;
      },
      ...(reads.projectOf !== undefined ? { projectOf: (run: RunRecord) => reads.projectOf!(run) } : {}),
    };
  };

  /** 本地短事务：同一连接、同一快照内读权威反查 + 纠错集合 + 逐案原件证据；返回即提交/收尾。 */
  const runLocal = (scope: ExplicitDecisionScope, parsed: ArtifactLearningAggregateInput): LocalSnapshot =>
    runInTenantTransaction(store, scope.tenantId, () => {
      const db = store.db;
      const memo = memoReads();
      const lookup = lookupAuthority(db, scope, {
        receiptId: parsed.selected.receiptId,
        runId: parsed.runId,
        artifactId: parsed.selected.artifactId,
        version: parsed.selected.version,
        revision: parsed.selected.revision,
        sha256: parsed.selected.sha256,
        knowledge: parsed.knowledge,
      });
      if (lookup.kind !== 'VALID') return { lookup, set: undefined, binding: undefined, cases: [] };
      const set = readSet(db, scope, { runId: parsed.runId, target: parsed.target }, memo);
      if (set.kind !== 'VALID') return { lookup, set, binding: undefined, cases: [] };
      const run = memo.runOf(parsed.runId);
      const pluginId = run?.knowledge?.pluginId;
      const projectId = run?.knowledge?.projectId ?? (run !== undefined ? reads.projectOf?.(run) : undefined);
      const inputDigest = run?.inputDigest;
      if (run === undefined
        || typeof pluginId !== 'string' || pluginId.trim() === ''
        || typeof projectId !== 'string' || projectId.trim() === ''
        || typeof inputDigest !== 'string' || inputDigest.trim() === '') {
        return { lookup, set, binding: undefined, cases: [] };
      }
      const binding = {
        pluginId,
        projectId,
        orgId: scope.orgId,
        region: scope.regionId,
        inputDigest,
      };
      const cases = set.correctionIds.map((correctionId) => ({
        correctionId,
        verdict: readSource(db, scope, { runId: parsed.runId, correctionId }, memo),
      }));
      return { lookup, set, binding, cases };
    });

  /** 把本地快照收口为计划或非 ACTIVE 判定：真回执无关联/失效/不可用/无纠错分别如实区分。 */
  const planOf = (
    snapshot: LocalSnapshot,
    parsed: ArtifactLearningAggregateInput,
  ): ArtifactLearningAggregateVerdict | LocalPlan => {
    if (snapshot.lookup.kind === 'NO_ASSOCIATION') return { kind: 'NO_ASSOCIATION', reason: 'no.association' };
    if (snapshot.lookup.kind !== 'VALID') return { kind: snapshot.lookup.kind, reason: snapshot.lookup.reason };
    const lookup = snapshot.lookup;
    if (lookup.link.receiptId !== parsed.selected.receiptId) return { kind: 'INVALID', reason: 'receipt.mismatch' };
    if (typeof lookup.link.evidenceId !== 'string' || lookup.link.evidenceId.trim() === '') {
      return { kind: 'INVALID', reason: 'decision.missing' };
    }
    if (lookup.knowledge.entryId !== parsed.knowledge.entryId
      || lookup.knowledge.revision !== parsed.knowledge.revision
      || lookup.knowledge.contentDigest !== parsed.knowledge.contentDigest) {
      return { kind: 'INVALID', reason: 'knowledge.mismatch' };
    }
    const set = snapshot.set;
    if (set === undefined) return { kind: 'UNAVAILABLE', reason: 'set.unread' };
    if (set.kind === 'NOT_FOUND') return { kind: 'NOT_FOUND', reason: set.reason };
    if (set.kind !== 'VALID') return { kind: set.kind, reason: set.reason };
    const binding = snapshot.binding;
    if (binding === undefined) return { kind: 'INVALID', reason: 'binding' };
    const cases: Array<{ correctionId: string; evidence: SourceEvidence }> = [];
    for (const item of snapshot.cases) {
      if (item.verdict.kind !== 'VALID') return { kind: item.verdict.kind, reason: item.verdict.reason };
      const evidence = item.verdict.source;
      if (evidence.artifactDigest !== parsed.target.digest) return { kind: 'INVALID', reason: 'source.target' };
      if (evidence.pluginId !== binding.pluginId || evidence.projectId !== binding.projectId
        || evidence.orgId !== binding.orgId || evidence.region !== binding.region
        || evidence.runId !== parsed.runId || evidence.inputDigest !== binding.inputDigest) {
        return { kind: 'INVALID', reason: 'source.binding' };
      }
      cases.push({ correctionId: item.correctionId, evidence });
    }
    return { lookup, set, binding, cases };
  };

  const aggregate = async (scopeInput: unknown, input: unknown): Promise<ArtifactLearningAggregateVerdict> => {
    const scope = checkedScope(scopeInput);
    const parsed = parseAggregateInput(input);
    const pre = runLocal(scope, parsed);
    const planned = planOf(pre, parsed);
    if (!('cases' in planned)) return planned;
    const plan = planned;
    const scopeForPk: ActivationProposalScope = {
      orgId: plan.binding.orgId,
      region: plan.binding.region,
      pluginId: plan.binding.pluginId,
    };
    const requests = plan.cases.map((item) => frozenRequestOf(scopeForPk, parsed, plan, item));
    // 不跨 await 持事务：首轮逐案与终批并行远程调用均在本地短事务之外进行。
    const first = await firstPassOf(activationOf, requests);
    let failure = first.failure;
    // 仅多案且初验全有效才发终批；单案保持原单次契约，不增调用。
    if (failure === undefined && requests.length > 1) {
      failure = await finalPassOf(activationOf, requests, first);
    }
    const latestAt = first.latestAt;
    const post = runLocal(scope, parsed);
    if (!isDeepStrictEqual(pre, post)) return { kind: 'INVALID', reason: 'changed' };
    if (failure !== undefined) return failure;
    if (latestAt === undefined) return { kind: 'INVALID', reason: 'activation.missing' };
    return {
      kind: 'ACTIVE',
      record: {
        entryId: plan.lookup.knowledge.entryId,
        revision: parsed.selected.revision,
        sha256: parsed.selected.sha256,
        state: 'ACTIVE',
        at: latestAt,
        receiptId: plan.lookup.link.receiptId,
        decisionId: plan.lookup.link.evidenceId,
        correctionIds: plan.set.correctionIds,
      },
    };
  };

  return { aggregate };
}
