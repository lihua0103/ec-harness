import type { CaseGroup, KnowledgeRecord, ValidationSuite } from './schema.js';
export declare const ACCEPTANCE_OPS: readonly ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "exists", "type"];
export type AcceptanceOp = (typeof ACCEPTANCE_OPS)[number];
export interface AcceptanceCheck {
    /** 候选声明的 claim 原文（逐字）；每条 claim 恰好一项检查。 */
    claim: string;
    /** 证据文件键（相对 spec 文件的路径或绝对路径）。 */
    evidence: string;
    /** 证据文档内的 JSON 指针（RFC 6900）。 */
    pointer: string;
    op: AcceptanceOp;
    /** exists 不需要；其余比较必须给出。 */
    value?: unknown;
}
export interface AcceptanceGuard {
    id: string;
    /** 负例与边界守护各至少一项：负例=「必须不成立」的事实，边界=「恰好成立」的事实。 */
    group: Extract<CaseGroup, 'negative' | 'boundary'>;
    evidence: string;
    pointer: string;
    op: AcceptanceOp;
    value?: unknown;
}
export interface AcceptanceSpec {
    suiteId: string;
    suiteVersion?: string;
    checks: AcceptanceCheck[];
    guards?: AcceptanceGuard[];
}
export interface AcceptanceEvidence {
    /** 证据键 → 已解析的 JSON 文档。 */
    documents: Record<string, unknown>;
    /** 证据键 → 原始字节 sha256。 */
    sha256: Record<string, string>;
}
export declare class AcceptanceError extends Error {
    readonly code: string;
    constructor(code: string, detail?: string);
}
/** RFC 6900 JSON 指针（~0 ~1 转义、数组下标）；路径不存在返回 undefined，语法非法抛错。 */
export declare function jsonPointer(document: unknown, pointer: string): unknown;
/** 一次证据比较。数值比较只对两个有限数成立；eq/ne 按规范 JSON 逐字比较。 */
export declare function evaluateAcceptance(actual: unknown, op: AcceptanceOp, value: unknown): boolean;
/** 由库内候选 + 验收说明 + 证据文档构建一次性验证套件（注册与激活由调用方走 service 标准路径）。 */
export declare function buildAcceptanceSuite(input: {
    record: Readonly<KnowledgeRecord>;
    spec: AcceptanceSpec;
    evidence: AcceptanceEvidence;
}): ValidationSuite;
/** 读取证据文件：按 spec 所在目录解析相对路径；原始字节做 sha256，内容按 JSON 解析。 */
export declare function loadAcceptanceEvidence(paths: ReadonlyArray<string>, baseDir: string): AcceptanceEvidence;
