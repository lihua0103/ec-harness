/** 部署侧批准目录（approved catalogue）的加载与精确判定机制。
 *
 *  目录**内容**由部署/发布方维护（本仓库部署为根目录 `knowledge-catalogue.json`），本文件不含任何
 *  默认路径或默认条目：bundle config 只接受一个 `path`（绝对路径），指向部署侧批准目录 JSON。
 *  为什么单独成文件：批准权必须属于部署装配方，不能由被检插件自报。插件侧（dm-dvp）只随包发布
 *  抽象方法与主题，不构造 checker、不声明批准；没有本 provider 时知识服务对种子导入失败关闭
 *  （KNOWLEDGE_SAFETY_UNAVAILABLE）。
 *
 *  目录只登记**摘要（SHA-256）与主题**，不复制方法正文：正文的单一来源仍是被检包，
 *  但任何正文改动都会改变摘要 → 与本目录不再匹配 → 被拒。这正是"改方法必须重新评审"的机械保证。
 *  摘要计算规则不变：规范化 JSON（applicability, method, validationStrategy, limitations,
 *  syntheticCases[input,expected], version），字段顺序与 safety.ts 的 checker key 一致。
 *  条目的 pluginId/reviewedAt/reviewRef 仅用于覆盖报告与追溯，不参与判定。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { SAFE_SEED_TOPIC_LIMIT } from './safety.js';
import type { SafeAbstraction, SafetyChecker } from './safety.js';

export const name = 'ec-platform-knowledge-catalogue';
export const inject: string[] = [];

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

const ENTRY_LIMIT = 2000;
const KNOWLEDGE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,159}$/;
const HEX64 = /^[0-9a-f]{64}$/;
// 与 safety.ts 的 topic 规则一致（其 parseSafeTopics 未导出，这里按同样正则与上限 16 实现）。
const TOPIC = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;
const FILE_KEYS = ['schemaVersion', 'updatedAt', 'entries'];
const ENTRY_KEYS = ['knowledgeId', 'digest', 'topics', 'pluginId', 'reviewedAt', 'reviewRef'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function keysWithin(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Reflect.ownKeys(value).every((key) => typeof key === 'string' && allowed.includes(key));
}

/** 复用 safety.ts 的 topic 规则：字符串、匹配 TOPIC、去重、上限 SAFE_SEED_TOPIC_LIMIT；空数组合法。 */
function parseCatalogueTopics(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > SAFE_SEED_TOPIC_LIMIT) return undefined;
  const topics: string[] = [];
  const seen = new Set<string>();
  for (const topic of value) {
    if (typeof topic !== 'string' || !TOPIC.test(topic) || seen.has(topic)) return undefined;
    seen.add(topic);
    topics.push(topic);
  }
  return topics;
}

/** 严格解析批准目录：任何不符抛 KNOWLEDGE_CATALOGUE_INVALID；错误信息只含字段路径，不含文件内容。 */
export function parseApprovedCatalogue(value: unknown): ApprovedCatalogueEntry[] {
  const invalid = (field: string) => new Error(`KNOWLEDGE_CATALOGUE_INVALID: ${field}`);
  if (!isPlainObject(value) || !keysWithin(value, FILE_KEYS)) throw invalid('schemaVersion/updatedAt/entries');
  if (value.schemaVersion !== 1) throw invalid('schemaVersion');
  if (value.updatedAt !== undefined && typeof value.updatedAt !== 'string') throw invalid('updatedAt');
  const rawEntries = value.entries;
  if (!Array.isArray(rawEntries) || rawEntries.length === 0 || rawEntries.length > ENTRY_LIMIT) throw invalid('entries');
  const seen = new Set<string>();
  return rawEntries.map((raw: unknown, index: number) => {
    if (!isPlainObject(raw) || !keysWithin(raw, ENTRY_KEYS)) throw invalid(`entries[${index}]`);
    const { knowledgeId, digest, topics, pluginId, reviewedAt, reviewRef } = raw;
    if (typeof knowledgeId !== 'string' || !KNOWLEDGE_ID.test(knowledgeId)) throw invalid(`entries[${index}].knowledgeId`);
    if (typeof digest !== 'string' || !HEX64.test(digest)) throw invalid(`entries[${index}].digest`);
    const parsedTopics = parseCatalogueTopics(topics);
    if (!parsedTopics) throw invalid(`entries[${index}].topics`);
    if (pluginId !== undefined && typeof pluginId !== 'string') throw invalid(`entries[${index}].pluginId`);
    if (reviewedAt !== undefined && typeof reviewedAt !== 'string') throw invalid(`entries[${index}].reviewedAt`);
    if (reviewRef !== undefined && typeof reviewRef !== 'string') throw invalid(`entries[${index}].reviewRef`);
    if (seen.has(knowledgeId)) throw invalid('entries[duplicate].knowledgeId');
    seen.add(knowledgeId);
    const entry: ApprovedCatalogueEntry = { knowledgeId, digest, topics: Object.freeze(parsedTopics) };
    if (pluginId !== undefined) entry.pluginId = pluginId;
    if (reviewedAt !== undefined) entry.reviewedAt = reviewedAt;
    if (reviewRef !== undefined) entry.reviewRef = reviewRef;
    return entry;
  });
}

/** 从部署路径加载批准目录：相对路径/文件不可读/JSON 或结构非法分别抛对应错误码。 */
export function loadApprovedCatalogue(path: string): ApprovedCatalogueEntry[] {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('KNOWLEDGE_CATALOGUE_PATH_INVALID');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error('KNOWLEDGE_CATALOGUE_UNREADABLE');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('KNOWLEDGE_CATALOGUE_INVALID');
  }
  return parseApprovedCatalogue(value);
}

/** bundle 配置校验：只接受 `{ path: <非空绝对路径> }`，其余一律 KNOWLEDGE_CATALOGUE_CONFIG_INVALID。 */
export function validateConfig(config: unknown): Config {
  if (!isPlainObject(config) || !keysWithin(config, ['path'])) {
    throw new Error('KNOWLEDGE_CATALOGUE_CONFIG_INVALID');
  }
  const { path } = config;
  if (typeof path !== 'string' || path.length === 0 || !isAbsolute(path)) {
    throw new Error('KNOWLEDGE_CATALOGUE_CONFIG_INVALID');
  }
  return { path };
}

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

/** 受控 topic 词表：批准目录里出现过的主题并集。
 *  用途：新候选抽象不可能预先存在于精确摘要白名单里；若仍按 (摘要, topics) 精确匹配，
 *  则“topics 必填”会让所有新学习候选永久无法沉淀。候选的抽象内容仍由隐私卫生检查把关，
 *  topics 只做受控词表校验——既保留受控元数据，又不把新经验锁死。 */
export function catalogueTopicVocabulary(entries: readonly ApprovedCatalogueEntry[]): ReadonlySet<string> {
  const vocabulary = new Set<string>();
  for (const entry of entries) for (const topic of entry.topics) vocabulary.add(topic);
  return vocabulary;
}

/** 部署装配入口：config.path 指向部署侧批准目录；缺失或非法直接抛错（bundle 装配失败，
 *  知识服务随后取不到 checker，种子导入按既有逻辑失败关闭）。 */
export function apply(ctx: Context, config: unknown): void {
  const { path } = validateConfig(config);
  const entries = loadApprovedCatalogue(path);
  ctx.provide('clinicalKnowledgeSafetyChecker', createCatalogueChecker(entries));
  ctx.provide('clinicalKnowledgeTopicVocabulary', catalogueTopicVocabulary(entries));
}
