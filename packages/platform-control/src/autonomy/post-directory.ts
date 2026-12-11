/** 岗位现任目录：为决定包路由提供「某岗位现任是谁」这一类来源。
 *  企业目录接口未接前用部署配置的过渡映射（IDN-01，标『过渡』、带失效日期），本文件只负责
 *  校验配置、读文件、把岗位条目整理成 runtime 路由内核要的 PostHolderDirectory 形状；
 *  过渡映射的解析交给身份包，条目是否过期由 runtime 对照 now 判定（本模块不过滤过期映射）。 */
import { readFileSync } from 'node:fs';
import {
  parseTransitionalPostMapping,
  type PostHolderSource,
} from '@ec-clinical/platform-identity/enterprise';
import type { PostHolderDirectory } from '@ec-clinical/platform-runtime';
import { PlatformError } from '../registry.js';

/** 校验岗位目录配置：必须是对象、只允许 file 一个键、file 为非空字符串；
 *  不合法抛 PLATFORM_CONFIG_INVALID，detail 为对应键路径（postDirectory / postDirectory.<键>）。 */
export const validatePostDirectoryConfig = (value: unknown): { file: string } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'postDirectory');
  }
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (key !== 'file') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `postDirectory.${key}`);
    }
  }
  if (typeof config.file !== 'string' || config.file.length === 0) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'postDirectory.file');
  }
  return { file: config.file };
};

/** 从部署配置指定的 JSON 文件加载过渡岗位映射源：读文件 → 身份包解析 → 包装成 transitional 源；
 *  文件读不到按 node:fs 原始错误抛出；JSON 解析失败折算成映射文档形状不合法
 *  （POST_MAPPING_SHAPE_INVALID，与身份包对非对象文档的判定同码），不向外漏裸 SyntaxError；
 *  文档内容不合法仍按身份包的原始错误码抛出，不包装。 */
export const loadPostHolderSource = (config: { file: string }): PostHolderSource => {
  const text = readFileSync(config.file, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PlatformError('POST_MAPPING_SHAPE_INVALID', `${config.file}: ${reason}`);
  }
  return { kind: 'transitional', mapping: parseTransitionalPostMapping(raw) };
};

/** 取一个岗位的现任条目：过渡映射给出条目并带 mapping.expiresAt（即使已过期也照常给出，让 runtime
 *  判到期后转人工分派），映射里没有该岗位返回 undefined；企业源逐岗位问询，transitional 恒为 false。
 *  now 仅为与其它目录查询同口径保留：过期与否在本函数不参与判定。 */
export const postDirectoryEntryOf = (
  source: PostHolderSource,
  postId: string,
  now: number = Date.now(),
): PostHolderDirectory | undefined => {
  if (source.kind === 'transitional') {
    const entry = source.mapping.posts.find((post) => post.postId === postId);
    if (entry === undefined) return undefined;
    return { postId, holders: [...entry.holders], transitional: true, expiresAt: source.mapping.expiresAt };
  }
  return { postId, holders: [...source.fetchHolders(postId)], transitional: false };
};

/** 判断岗位现任来源是否处于过渡映射已过期：企业源恒为 false，过渡源按 mapping.expiresAt 对照 now。 */
export const postDirectoryIsExpired = (source: PostHolderSource, now: number = Date.now()): boolean =>
  source.kind === 'transitional' && Date.parse(source.mapping.expiresAt) <= now;
