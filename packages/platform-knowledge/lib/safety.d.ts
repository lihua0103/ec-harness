/** L01 experience boundary. Shape validation is not a privacy detector. Only installed,
 * independent, non-logging checker code may allow an abstraction; absence fails closed. */
import type { HygieneHits } from './hygiene.js';
export interface SafeAbstraction {
    applicability: string[];
    method: string;
    validationStrategy: string;
    limitations: string[];
    syntheticCases: Array<{
        input: string;
        expected: string;
    }>;
    version: string;
}
/** KT-1 场景判定卡元数据（closed-key）。卡主体仍是 SafeAbstraction 六字段；cardMeta 只做检索与
 *  分流元数据，不携带权限、信任或激活语义（激活仍只走 claims/coverage 与操作者验收两道门）。
 *  场景族是开放词表（2026-12-27 用户裁定：不以写死枚举限制 Harness 可判定的场景）：族名是 Harness 对
 *  判定场景的命名，只做形状校验（小写 token，≤64 字符）；下列清单是内置族目录，供检索分组、专用物化
 *  口径与工具描述使用，不是封闭集合——内置族之外的场景族同样可登记、可检索、可物化。 */
export declare const CARD_SCENARIO_FAMILIES: readonly ["visit-applicability", "date-window", "visit-design", "form-design", "field-design", "rule-design"];
export type CardScenarioFamily = string;
export declare function isCardScenarioFamily(value: unknown): value is CardScenarioFamily;
export declare const CARD_PAGES: readonly ["EC", "FEC", "MR", "Dynamic", "FORMAT"];
export type CardPage = (typeof CARD_PAGES)[number];
export declare const CARD_CONFLICT_RELATIONS: readonly ["conflicts", "refines", "variant-of"];
export type CardConflictRelation = (typeof CARD_CONFLICT_RELATIONS)[number];
/** 取不到证据时的行为只有两种：留空进待确认清单，或把规则排除出本卡范围；不猜、不整列放弃。 */
export declare const CARD_SLOT_MISSING_BEHAVIORS: readonly ["leave_blank_and_flag", "exclude_rule_from_this_card_scope"];
export type CardSlotMissingBehavior = (typeof CARD_SLOT_MISSING_BEHAVIORS)[number];
/** 证据槽位：{slot, sourcePriority[], requiredWhen}，可选 onMissing 声明取不到证据时的行为。 */
export interface CardEvidenceSlot {
    slot: string;
    sourcePriority: readonly string[];
    requiredWhen: string;
    onMissing?: CardSlotMissingBehavior;
}
/** 产物分流：判定结果落到哪个产物页、以什么行键形态。 */
export interface CardTriage {
    page: CardPage;
    rule: string;
    when?: string;
}
/** 冲突声明：目标在写入时核对存在且对本卡 scope 可达（服务层校验，见 D-GAP2 裁定）。 */
export interface CardConflictRef {
    knowledgeId: string;
    relation: CardConflictRelation;
}
export interface CardAppliesTo {
    pageSet: readonly CardPage[];
    edcFamilies: readonly string[];
}
export interface CardMeta {
    scenarioFamily: CardScenarioFamily;
    appliesTo: CardAppliesTo;
    evidenceSlots: readonly CardEvidenceSlot[];
    triage: readonly CardTriage[];
    conflictsWith: readonly CardConflictRef[];
}
export declare const KNOWLEDGE_CARD_META_INVALID = "KNOWLEDGE_CARD_META_INVALID";
/** cardMeta 封闭解析：null 表示"显式声明不是卡"（不设静默豁免）；对象则逐键校验，未知键整条拒绝。
 *  只报错误码，不回声任何正文；冲突目标的存活性由服务层核对（这里没有库）。 */
export declare function parseCardMeta(value: unknown): CardMeta | null;
/** Installed method seeds retain stable IDs and catalogue-authored facet topics.
 *  `topics` is independent catalogue metadata: it is never accepted from a request/model and
 *  must match the installed approved entry, so a caller cannot re-file a method under new facets.
 *  `cardMeta` 必须显式给出（对象或 null）：null = 非卡（检索体标 isCard:false），不设静默豁免。 */
export interface SafeSeed {
    knowledgeId: string;
    topics: readonly string[];
    cardMeta: CardMeta | null;
    abstraction: SafeAbstraction;
}
/** Facet topics are identifier-shaped, unique, and bounded; empty means "no facet". */
export declare const SAFE_SEED_TOPIC_LIMIT = 16;
export declare function parseSafeSeed(value: unknown): SafeSeed | undefined;
export interface SafeCaptureInput {
    schemaVersion: 1;
    idempotencyKey: string;
    abstraction: SafeAbstraction;
    /** 可选卡元数据：候选可以是卡（复盘归并后走同一 cardMeta 校验）；缺省 = 非卡，不落盘 null。 */
    cardMeta?: CardMeta;
    /** P0-P4/AF-2 受控 topics 通道：调用方可声明 facet topics，但只有已安装目录检查器核准的
     *  (abstraction, topics) 对才生效——未装检查器或对未审定一律拒绝候选写入（installed code
     *  decides 不变：请求 topics 永远不能绕过目录白名单）。 */
    topics?: string[];
    /** ADR-0005 D3：学习候选的来源个案（PENDING_ANALYSIS）；缺失由服务层显式拒绝。 */
    sourceCaseId?: string;
    /** 内容化标题（可选）：缺省仍用 `Safe abstraction <version>`；提供时必须是 1–200 字符的
     *  去项目化文本。插件工具层可据此把 title 变成必填，平台只做形状校验、不改种子摘要绑定。 */
    title?: string;
}
/** The checker sees both the abstraction and its catalogue topics: installed code decides,
 *  request input never supplies topics. */
export type SafetyChecker = (value: Readonly<SafeAbstraction>, topics?: readonly string[]) => 'ALLOW' | 'REJECT' | 'UNAVAILABLE';
/** One reviewed catalogue entry: abstraction plus its independently authored facet topics. */
export interface ApprovedAbstractionEntry {
    abstraction: SafeAbstraction;
    topics?: readonly string[];
}
/** Narrow installed checker: only independently authored, reviewed catalogue entries pass.
 * Never populate this catalogue from requests, captured incidents or model-provided approvals.
 * An abstraction alone approves only the empty topic set; topics are part of the allowlist key.
 * This is an exact allowlist, not a general privacy detector or a guarantee of safe authorship. */
export declare function createApprovedAbstractionChecker(catalogue: readonly (SafeAbstraction | ApprovedAbstractionEntry)[]): SafetyChecker;
export type SafeCaptureResult = {
    status: 'DELIVERED';
    knowledgeId: string;
    revision: number;
    contentDigest?: string;
    duplicate: boolean;
} | {
    status: 'NO_OUTPUT';
    code: 'KNOWLEDGE_SAFETY_REJECTED' | 'KNOWLEDGE_SAFE_SHAPE_INVALID' | 'KNOWLEDGE_SOURCE_CASE_REQUIRED' | 'HYGIENE_REJECTED' | 'LEARNING_DISABLED';
    hits?: HygieneHits;
} | {
    status: 'UNAVAILABLE';
    code: 'KNOWLEDGE_SAFETY_UNAVAILABLE';
} | {
    status: 'RETRY';
    code: 'KNOWLEDGE_CAPTURE_RETRY';
};
export declare function parseSafeCapture(value: unknown): SafeCaptureInput | undefined;
/** Never propagate checker diagnostics, source fragments, or self-reported approval. */
export declare function checkSafeAbstraction(value: SafeAbstraction, checker?: SafetyChecker, topics?: readonly string[]): 'ALLOW' | 'REJECT' | 'UNAVAILABLE';
