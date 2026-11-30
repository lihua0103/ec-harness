/** 部署侧批准目录（approved catalogue）：唯一允许导入为 CANDIDATE 的抽象方法清单。
 *
 *  为什么单独成文件：批准权必须属于部署装配方，不能由被检插件自报。插件侧（dm-dvp）只随包发布
 *  抽象方法与主题，不构造 checker、不声明批准；没有本 provider 时知识服务对种子导入失败关闭
 *  （KNOWLEDGE_SAFETY_UNAVAILABLE）。
 *
 *  本文件只登记**摘要（SHA-256）与主题**，不复制方法正文：正文的单一来源仍是被检包，
 *  但任何正文改动都会改变摘要 → 与本目录不再匹配 → 被拒。这正是"改方法必须重新评审"的机械保证。
 *
 *  摘要在评审后登记，来源见 docs/REVIEW 流程（2026-11-29 目录草案）：
 *  - 7 条为本次评审新增（查询类型词表、动态类型映射、表单名语言、字段布尔事实源、
 *    编号粘连切分、派生页并表、人工复核原子粒度）；
 *  - 其余为部署中已安装的历史方法，本次一并纳入同一目录统一收口，正文未改动。
 *  规范：摘要由规范化 JSON（applicability, method, validationStrategy, limitations,
 *  syntheticCases[input,expected], version）计算，字段顺序与 safety.ts 的 checker key 一致。
 */
import { createHash } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { SafeAbstraction, SafetyChecker } from './safety.js';

export const name = 'ec-platform-knowledge-catalogue';
export const inject: string[] = [];

export interface ApprovedCatalogueEntry {
  knowledgeId: string;
  /** 规范化抽象内容的 SHA-256；正文改动即失配。 */
  digest: string;
  /** 目录自带的 facet topics；调用方不能自选主题。 */
  topics: readonly string[];
}

/** 已评审登记的目录。顺序仅用于阅读，不参与判定。 */
export const APPROVED_CATALOGUE: readonly ApprovedCatalogueEntry[] = [
  { knowledgeId: 'dm-dvp.template.discipline', digest: '71773ff945751b6ffbe6ff1a714f761e77589fb6fa3f87913f3bfaf5f47b4437', topics: ['template', 'writer'] },
  { knowledgeId: 'dm-dvp.firewhen.dialect', digest: '92a68aecc322370f5ddb2a93253adb02d186498f3381bca0ec6727cd192bc695', topics: ['firewhen', 'render'] },
  { knowledgeId: 'dm-dvp.protocol.extraction', digest: 'b6f65da437887a4b59989a83e3bb9a81b3f5e362ba231ce25e7806a6981e3c59', topics: ['protocol', 'extraction'] },
  { knowledgeId: 'dm-dvp.uat.boundaries', digest: 'd24dccf095af013d309aaded2f986b56073363854b14547309785be50d7c5305', topics: ['uat', 'boundary'] },
  { knowledgeId: 'dm-dvp.cases.design', digest: '340c7074495b2d8e565040f2517a79708c793deb301506ce1fb2c9dcacb25265', topics: ['cases', 'design'] },
  { knowledgeId: 'dm-dvp.changemark.format', digest: '5587e8c94f436ea4ddfa6bda092b22dac7cf8d0b57f9aba58b911d5d0c5b77ec', topics: ['template', 'change-mark'] },
  { knowledgeId: 'dm-dvp.bulkwrite.scale', digest: '07d788547d1c466dd5ac13f15b77e96f6db63630135127e38f3080596b5f57ed', topics: ['template', 'writer'] },
  { knowledgeId: 'dm-dvp.conventions.evidence', digest: '796aa15fc411df7e7fffa7e12c328c321f3e84b6077e0c83da79c19bd18d7f10', topics: ['template'] },
  { knowledgeId: 'dm-dvp.classification.visit-matrix', digest: 'bcd424572d110636f833588f2c2bb2b6683841c39f194e7052a9cca586ceeb4f', topics: ['template', 'design'] },
  { knowledgeId: 'dm-dvp.id.matrix-suffix', digest: '01d5c42dafbbecb4851ac10ec92b886876fb99cbb42ff721077cf8f8d8483478', topics: ['template'] },
  { knowledgeId: 'dm-dvp.text.density', digest: '36c6371d8c84cac1d9148be8587832ba11d032ff4f407a5482681022af5d12be', topics: ['template'] },
  { knowledgeId: 'dm-dvp.template.knobs', digest: 'ba53f7a50b6a508808e57c06f6f5143ea31defda79b53d7ea0b619135eb334ff', topics: ['template', 'writer'] },
  { knowledgeId: 'dm-dvp.conventions.querytype-vocab', digest: 'bca78dce6a5e952e13719286f7ed74a77d716f0e40777fa766edf55214be7055', topics: ['template', 'writer'] },
  { knowledgeId: 'dm-dvp.dynamic.type-map', digest: '0f3229e5f67ccfbdd421b540c6cb545b2d489dd3395623e6a1c2b9da37c560de', topics: ['template', 'writer'] },
  { knowledgeId: 'dm-dvp.conventions.form-name-language', digest: '85f26491e3f4c89e8f02568d4b683b754368fefa49a47f97d9a1ea9b943f5aa5', topics: ['template', 'writer'] },
  { knowledgeId: 'dm-dvp.fieldlevel.boolean-source', digest: 'ac29f6ce494348399297116ef8d108a359787e9895d6d0c6ccd3dd6367ac8d2d', topics: ['writer', 'template'] },
  { knowledgeId: 'dm-dvp.id.merged-cell-tokens', digest: '33710576084119a1dd0292254a84cbb9a6bc117a17f5387798db3122dd0e44da', topics: ['template', 'design'] },
  { knowledgeId: 'dm-dvp.compare.derivations-page', digest: '4ee01b31e9e0f09a47fd5f4beb3d5101116ecbcaa56feca32426cde76ccfd7a0', topics: ['template', 'design'] },
  { knowledgeId: 'dm-dvp.manualreview.atom-structure', digest: 'c75ff6a6505f7d25385e53f5eef4b9a230f2f92fc195c08ca0e83c0f08f622d8', topics: ['uat', 'design'] },
  { knowledgeId: 'dm-dvp.template.material-contract', digest: '35ae36ec22b3a77775262f2ae19ea329249a7ecc7177cee63f549fababe50ee0', topics: ['template', 'writer'] },
];

/** 规范化摘要：与被检抽象的结构无关的字段顺序固定，换行/缩进不影响结果。 */
export function abstractionDigest(value: Readonly<SafeAbstraction>): string {
  return createHash('sha256')
    .update(JSON.stringify([
      value.applicability,
      value.method,
      value.validationStrategy,
      value.limitations,
      value.syntheticCases.map((c) => [c.input, c.expected]),
      value.version,
    ]), 'utf8')
    .digest('hex');
}

const topicsKey = (topics: readonly string[]) => JSON.stringify([...topics].sort());

/** 精确允许列表：摘要与 topics 同时命中才 ALLOW；其余一律 REJECT。
 *  这不是隐私检测器，也不保证方法正确；它只保证"只有评审登记过的内容可以进来"。 */
export function createCatalogueChecker(entries: readonly ApprovedCatalogueEntry[]): SafetyChecker {
  const approved = new Set(entries.map((entry) => `${entry.digest}|${topicsKey(entry.topics)}`));
  return (value, topics = []) => {
    try {
      return approved.has(`${abstractionDigest(value)}|${topicsKey([...topics])}`) ? 'ALLOW' : 'REJECT';
    } catch {
      return 'REJECT';
    }
  };
}

/** 部署装配入口：只提供 checker，不建知识服务、不写库、不注册工具。 */
export function apply(ctx: Context): void {
  ctx.provide('clinicalKnowledgeSafetyChecker', createCatalogueChecker(APPROVED_CATALOGUE));
}
