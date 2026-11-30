import { type KnowledgeContext } from './schema.js';
import type { KnowledgeRef } from './evidence.js';
import type { KnowledgeReleasePointer } from './learning.js';
import type { PreferenceRef } from './preferences.js';
/** 快照结构：与 KnowledgeService.snapshot() 的存储结构一致，Run 携带它即可重放固定修订集合。 */
export interface KnowledgeSnapshot {
    context: KnowledgeContext;
    records: KnowledgeRef[];
    snapshotDigest: string;
}
export interface ReadOnlySnapshot extends KnowledgeSnapshot {
    /** 参与绑定的 ACTIVE 方法数；0 也是有效绑定（无方法知识时不伪造）。 */
    total: number;
}
/** 库不存在/不可读/表缺失时返回 undefined——调用方如实记录“未绑定”，不猜测。 */
export declare function readSnapshot(path: string, context: KnowledgeContext): ReadOnlySnapshot | undefined;
/** 控制面绑定当前发布指针（只读）。目标表缺失（旧库）→ undefined，不猜测。 */
export declare function readReleasePointer(path: string, pluginId: string, tenant: {
    orgId?: string;
    region?: string;
}): KnowledgeReleasePointer | undefined;
/** 控制面绑定本人 ACTIVE 偏好的受限引用（只含 key/pluginKey/revision，绝不携带值）。
 *  全局键（plugin_key=''）与插件覆盖（plugin_key=pluginId）都参与；PAUSED/DELETED 不注入。 */
export declare function readActivePreferenceRefs(path: string, tenant: {
    orgId?: string;
    region?: string;
}, owner: string, pluginId: string): PreferenceRef[];
/** 兼容入口：只需要摘要的调用方使用；绑定完整集合请使用 readSnapshot。 */
export declare function computeSnapshotDigest(path: string, context: KnowledgeContext): ReadOnlySnapshot | undefined;
/** 快照完整性校验：摘要必须由实际修订集合重新计算得出。 */
export declare function verifySnapshotDigest(snapshot: KnowledgeSnapshot): boolean;
