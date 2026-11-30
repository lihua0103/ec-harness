/** 平台知识服务（ec-platform-knowledge）技术知识种子。
 *
 *  来源是已实现的合同与代码行为：可信范围派生、快照固定集合、证据状态、验证回执、激活门槛与投影幂等。
 *  只登记可复述的合同与失败模式，不含业务正文；正文单一来源：本文件，manifest 只登记索引。 */
import type { KnowledgeDraft } from './schema.js';
export declare const KNOWLEDGE_PLUGIN_ID = "ec-platform-knowledge";
export declare const KNOWLEDGE_SEED_VERSION = "2026.11.20.1";
export declare const knowledgeSeeds: KnowledgeDraft[];
export declare const knowledgeKnowledgeContribution: {
    pluginId: string;
    scenarioAliases: Record<string, string[]>;
};
export declare const KNOWLEDGE_TOPICS: readonly ["retrieval", "governance", "validate", "degrade"];
