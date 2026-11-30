import type { Context } from '@deepseek-ai/cordis';
import type { SafeAbstraction, SafetyChecker } from './safety.js';
export declare const name = "ec-platform-knowledge-catalogue";
export declare const inject: string[];
export interface ApprovedCatalogueEntry {
    knowledgeId: string;
    /** 规范化抽象内容的 SHA-256；正文改动即失配。 */
    digest: string;
    /** 目录自带的 facet topics；调用方不能自选主题。 */
    topics: readonly string[];
}
/** 已评审登记的目录。顺序仅用于阅读，不参与判定。 */
export declare const APPROVED_CATALOGUE: readonly ApprovedCatalogueEntry[];
/** 规范化摘要：与被检抽象的结构无关的字段顺序固定，换行/缩进不影响结果。 */
export declare function abstractionDigest(value: Readonly<SafeAbstraction>): string;
/** 精确允许列表：摘要与 topics 同时命中才 ALLOW；其余一律 REJECT。
 *  这不是隐私检测器，也不保证方法正确；它只保证"只有评审登记过的内容可以进来"。 */
export declare function createCatalogueChecker(entries: readonly ApprovedCatalogueEntry[]): SafetyChecker;
/** 部署装配入口：只提供 checker，不建知识服务、不写库、不注册工具。 */
export declare function apply(ctx: Context): void;
