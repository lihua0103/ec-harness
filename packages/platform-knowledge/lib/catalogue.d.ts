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
    /** 以下字段仅供覆盖报告与追溯，不参与判定。 */
    pluginId?: string;
    reviewedAt?: string;
    reviewRef?: string;
}
/** 部署侧批准目录文件合同：由部署装配方维护，本包只按 `Config.path` 读取与校验。 */
export interface ApprovedCatalogueFile {
    schemaVersion: 1;
    updatedAt?: string;
    entries: ApprovedCatalogueEntry[];
}
/** bundle 配置：批准目录 JSON 的绝对路径（部署输入，随部署变化）。 */
export interface Config {
    path: string;
}
/** 严格解析批准目录：任何不符抛 KNOWLEDGE_CATALOGUE_INVALID；错误信息只含字段路径，不含文件内容。 */
export declare function parseApprovedCatalogue(value: unknown): ApprovedCatalogueEntry[];
/** 从部署路径加载批准目录：相对路径/文件不可读/JSON 或结构非法分别抛对应错误码。 */
export declare function loadApprovedCatalogue(path: string): ApprovedCatalogueEntry[];
/** bundle 配置校验：只接受 `{ path: <非空绝对路径> }`，其余一律 KNOWLEDGE_CATALOGUE_CONFIG_INVALID。 */
export declare function validateConfig(config: unknown): Config;
/** 规范化摘要：与被检抽象的结构无关的字段顺序固定，换行/缩进不影响结果。 */
export declare function abstractionDigest(value: Readonly<SafeAbstraction>): string;
/** 精确允许列表：摘要与 topics 同时命中才 ALLOW；其余一律 REJECT。
 *  这不是隐私检测器，也不保证方法正确；它只保证"只有评审登记过的内容可以进来"。 */
export declare function createCatalogueChecker(entries: readonly ApprovedCatalogueEntry[]): SafetyChecker;
/** 受控 topic 词表：批准目录里出现过的主题并集。
 *  用途：新候选抽象不可能预先存在于精确摘要白名单里；若仍按 (摘要, topics) 精确匹配，
 *  则“topics 必填”会让所有新学习候选永久无法沉淀。候选的抽象内容仍由隐私卫生检查把关，
 *  topics 只做受控词表校验——既保留受控元数据，又不把新经验锁死。 */
export declare function catalogueTopicVocabulary(entries: readonly ApprovedCatalogueEntry[]): ReadonlySet<string>;
/** 部署装配入口：config.path 指向部署侧批准目录；缺失或非法直接抛错（bundle 装配失败，
 *  知识服务随后取不到 checker，种子导入按既有逻辑失败关闭）。 */
export declare function apply(ctx: Context, config: unknown): void;
