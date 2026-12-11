// 角色卡启用闸（架构 §4.4 / WP-04）：未经业务与 QA 核验的卡只能用于评测，不能进生产。
import type { ClinicalRoleCardV2, RoleCardVerification } from './card-v2.js';

const unverified = (detail: string): never => { throw new Error(`ROLE_CARD_UNVERIFIED:${detail}`); };

/** 契约：核验记录必须同时带业务岗位、QA 岗位与核验日期，status 非 verified 或缺任一项
 *  都以 ROLE_CARD_UNVERIFIED 拒绝；核验人只能是岗位 id，不记录个人姓名。 */
export function assertVerified(verification: RoleCardVerification): void {
  if (verification.status !== 'verified') unverified(verification.status);
  if (typeof verification.businessRole !== 'string' || !verification.businessRole.trim()) unverified('business-role-missing');
  if (typeof verification.qaRole !== 'string' || !verification.qaRole.trim()) unverified('qa-role-missing');
  if (typeof verification.verifiedAt !== 'string' || !verification.verifiedAt.trim()) unverified('verified-at-missing');
}

/** 契约：purpose 为 production 时逐卡过 assertVerified，任何未核验卡都阻断生产用途；
 *  purpose 为 evaluation 时放行（未核验卡只能用于评测）。 */
export function assertRoleCardsUsable(cards: readonly ClinicalRoleCardV2[], purpose: 'production' | 'evaluation'): void {
  if (purpose !== 'production') return;
  for (const card of cards) {
    if (card.verification.status !== 'verified') unverified(card.id);
    assertVerified(card.verification);
  }
}
