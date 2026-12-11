/** WP-13「决定包收件箱」的视图模型（纯数据，不依赖 React）。
 *
 *  决定包的全部事实来自控制面（`DecisionPackageView`）；这里只做三件事：把状态映射成文案键、
 *  把路由与升级记录压成一行摘要、把正方与反方证据合并成可定位清单。能否裁决是纯判定：
 *  未决、未过期、已查看证据，且包内必须有反方证据（AUT-04：缺反方证据的包不能提交）。
 *  组件只按判定结果禁用按钮，不另行解释状态。
 */
import type { DecisionPackageView, DecisionPackageStatus } from '../api.js';

/** 决定包状态的文案键；与控制面状态一一对应，不合并、不改写。 */
export type DecisionStatusKey =
  | 'panel.decision.status.PENDING'
  | 'panel.decision.status.ESCALATED'
  | 'panel.decision.status.DECIDED'
  | 'panel.decision.status.EXPIRED'
  | 'panel.decision.status.WITHDRAWN';

const STATUS_KEYS: Record<DecisionPackageStatus, DecisionStatusKey> = {
  PENDING: 'panel.decision.status.PENDING',
  ESCALATED: 'panel.decision.status.ESCALATED',
  DECIDED: 'panel.decision.status.DECIDED',
  EXPIRED: 'panel.decision.status.EXPIRED',
  WITHDRAWN: 'panel.decision.status.WITHDRAWN',
};

/** 裁决被挡住的四种原因；组件用它们解释按钮为何不可用。 */
export type DecisionBlockerKey =
  | 'panel.decision.blocked.closed'
  | 'panel.decision.blocked.expired'
  | 'panel.decision.blocked.evidence'
  | 'panel.decision.blocked.counterEvidence';

/** 一条可定位证据：ref 是坐标，label 是人读说明；side 标明它来自正方、反方还是两侧。 */
export interface DecisionEvidenceLine {
  ref: string;
  label: string;
  side: 'for' | 'against' | 'both';
}

/** 路由与升级摘要：层级、岗位、现任与逐次升级时刻，改派记录附后。 */
export interface EscalationSummary {
  level: number;
  postId: string;
  assignees: string[];
  escalatedAt: string[];
  manualDispatch: { actor: string; at: string; reason: string } | null;
}

/** 包是否仍未决：未决与已升级都算打开，其余三种状态都已关闭。 */
export const isOpen = (view: DecisionPackageView): boolean =>
  view.status === 'PENDING' || view.status === 'ESCALATED';

/** 有效期是否已过；到期状态本身即到期，不依赖 validUntil 是否可解析。 */
export function isExpired(view: DecisionPackageView, now: number): boolean {
  if (view.status === 'EXPIRED') return true;
  if (!view.validUntil) return false;
  const at = Date.parse(view.validUntil);
  return !Number.isNaN(at) && at <= now;
}

/** 状态文案键；未知状态按「未决」以外的原样展示由界面兜底，这里只覆盖合同里的五态。 */
export const statusLabelKey = (view: DecisionPackageView): DecisionStatusKey => STATUS_KEYS[view.status];

/** 裁决被挡住的原因；返回 null 表示可以裁决。顺序即界面解释优先级：先看包是否关闭。 */
export function decideBlocker(
  view: DecisionPackageView,
  options: { evidenceSeen: boolean; now: number },
): DecisionBlockerKey | null {
  if (!isOpen(view)) return 'panel.decision.blocked.closed';
  if (isExpired(view, options.now)) return 'panel.decision.blocked.expired';
  if (!options.evidenceSeen) return 'panel.decision.blocked.evidence';
  if (view.package.counterEvidence.length === 0) return 'panel.decision.blocked.counterEvidence';
  return null;
}

/** 能否裁决：未决、未过期、已查看证据且包内有反方证据。 */
export const canDecide = (
  view: DecisionPackageView,
  options: { evidenceSeen: boolean; now: number },
): boolean => decideBlocker(view, options) === null;

/** 路由与升级摘要：层级取包视图的 level（控制面裁决后的层级），岗位与现任取路由记录。 */
export const escalationSummary = (view: DecisionPackageView): EscalationSummary => ({
  level: view.level,
  postId: view.package.routing.postId,
  assignees: [...view.package.routing.assignees],
  escalatedAt: [...view.package.routing.escalatedAt],
  manualDispatch: view.package.routing.manualDispatch
    ? { ...view.package.routing.manualDispatch }
    : null,
});

/** 正方与反方证据合并成一份可定位清单：同一 ref 在两侧都出现时标 both，不重复列出。 */
export function evidenceRefs(view: DecisionPackageView): DecisionEvidenceLine[] {
  const lines: DecisionEvidenceLine[] = [];
  const add = (items: ReadonlyArray<{ ref: string; label?: string }>, side: 'for' | 'against'): void => {
    for (const item of items) {
      const existing = lines.find((line) => line.ref === item.ref);
      if (existing) {
        if (existing.side !== side) existing.side = 'both';
        if (existing.label === '' && item.label) existing.label = item.label;
        continue;
      }
      lines.push({ ref: item.ref, label: item.label ?? '', side });
    }
  };
  add(view.package.evidence, 'for');
  add(view.package.counterEvidence, 'against');
  return lines;
}
