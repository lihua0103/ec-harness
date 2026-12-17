/** 只读知识快照（KA11/M1-02）：控制面在创建 Run 时读取知识库并绑定“实际修订集合”。
 *  只读打开、绝不写入——知识库的唯一写者仍是 KnowledgeService（K 合同：执行与状态提交分离）。
 *  摘要公式与 KnowledgeService.snapshot 完全一致：digest({context, records:[{knowledgeId,revision,contentDigest}]})。
 *  v6 发布感知（L3）：(pluginId, org, region) 存在发布指针时，快照取发布清单条目（剔除已撤回台账/非 ACTIVE/
 *  对当前上下文不可见的条目）——“新 Run 绑定新版，同一旧 Run 不漂移”；无指针时保持活库 ACTIVE 语义。
 *  一致性由测试保证（tests/snapshot-readonly.test.mjs 与 service.snapshot 逐字节比对）。
 *  兼容 v1–v5 存储：目标表缺失时按旧语义回退；租户列缺失时不猜测归属。
 *  @deprecated SQLite 文件口已退役：本模块仅保留类型与纯函数，只读读取改走 ./pg/snapshot-readonly.ts。 */
export { computeSnapshotDigest, readSnapshot } from './pg/snapshot-readonly.js';
import { existsSync } from 'node:fs';
import { digest, validateContext, type KnowledgeContext } from './schema.js';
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

interface RevisionRow {
  id: string;
  revision: number;
  digest: string;
  state: string;
  scope: string;
  plugin_id: string | null;
  project_id: string | null;
  org_id: string | null;
  region: string | null;
}

function visibleRow(row: Pick<RevisionRow, 'scope' | 'plugin_id' | 'project_id' | 'org_id' | 'region'>, context: KnowledgeContext): boolean {
  const unassigned = (value: string | null): boolean => value === null || value === undefined || value === '';
  if (!unassigned(row.org_id) && row.org_id !== (context.orgId ?? null)) return false;
  if (!unassigned(row.region) && row.region !== (context.region ?? null)) return false;
  return (
    row.scope === 'shared' ||
    (row.plugin_id === context.pluginId && (row.scope === 'plugin' || row.project_id === (context.projectId ?? null)))
  );
}

/** 发布感知路径：指针存在时快照 = 清单条目 ∪ 当前 project 域 ACTIVE 条目（剔除已撤回/非 ACTIVE/
 *  不可见/篡改/重复条目）。P0-10：发布指针不再吞没 project 域——清单只覆盖 plugin/shared 方法，
 *  project 专属条目始终随项目上下文注入，避免"发一条试点清单其余知识对全员消失"。
 *  H02-04 三态返回：undefined=无发布指针（合法回落活库 ACTIVE）；null=有指针但坏（清单条目全部
 *  被撤回/摘要不匹配/不可见，且无 project 域条目可并入）→ 失败关闭，绝不回活库 ACTIVE；
 *  数组=正常快照条目。 */
/** 快照完整性校验：摘要必须由实际修订集合重新计算得出。 */
export function verifySnapshotDigest(snapshot: KnowledgeSnapshot): boolean {
  if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.records)) return false;
  const cleanContext = Object.fromEntries(Object.entries(snapshot.context ?? {}).filter(([, v]) => v !== undefined));
  const body = {
    context: cleanContext,
    records: snapshot.records.map((ref) => ({
      knowledgeId: ref.knowledgeId,
      revision: ref.revision,
      contentDigest: ref.contentDigest,
    })),
  };
  return digest(body) === snapshot.snapshotDigest;
}
