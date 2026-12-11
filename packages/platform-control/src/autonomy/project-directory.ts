/** 项目目录：为决定包路由提供「某项目的成员、项目负责人」与平台负责人这两类取值。
 *  企业目录接口未接前用部署配置的过渡目录文档（明确标『过渡』、带失效日期），本文件只负责
 *  校验配置、解析文档、判定到期与按项目取值；到期即整体视为空目录（没有任何合格对象）。 */
import { readFileSync } from 'node:fs';
import { PlatformError } from '../registry.js';

/** 过渡项目目录文档的 schema 标识。 */
export const PROJECT_DIRECTORY_SCHEMA = 'dsh.project-directory/1';

/** 目录里的一条项目：projectId 项目、owner 可选的项目负责人、members 项目成员。 */
export interface ProjectDirectoryEntry {
  projectId: string;
  owner?: string;
  members: readonly string[];
}

/** 过渡项目目录文档：platformOwners 为平台负责人（平台级、可与具体项目无关），projects 按目录顺序。 */
export interface ProjectDirectory {
  schema: typeof PROJECT_DIRECTORY_SCHEMA;
  transitional: true;
  expiresAt: string;
  source: string;
  platformOwners: readonly string[];
  projects: readonly ProjectDirectoryEntry[];
}

/** 项目目录来源：过渡文档，或企业目录注入（逐项目问询 + 平台级负责人名单）。 */
export type ProjectDirectorySource =
  | { kind: 'transitional'; directory: ProjectDirectory }
  | {
      kind: 'enterprise';
      fetchProject: (projectId: string) => { owner?: string; members: readonly string[] } | undefined;
      platformOwners: readonly string[];
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');
const isParseableTime = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));

/** 构造 PROJECT_DIRECTORY_INVALID：detail 为字段路径与原因，供配置层与调用方定位。 */
const invalid = (path: string, reason: string): PlatformError =>
  new PlatformError('PROJECT_DIRECTORY_INVALID', `${path}: ${reason}`);

/** 校验项目目录配置：必须是对象、只允许 file 一个键、file 为非空字符串；
 *  不合法抛 PLATFORM_CONFIG_INVALID，detail 为对应键路径（projectDirectory / projectDirectory.<键>）。 */
export const validateProjectDirectoryConfig = (value: unknown): { file: string } => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'projectDirectory');
  }
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (key !== 'file') {
      throw new PlatformError('PLATFORM_CONFIG_INVALID', `projectDirectory.${key}`);
    }
  }
  if (typeof config.file !== 'string' || config.file.length === 0) {
    throw new PlatformError('PLATFORM_CONFIG_INVALID', 'projectDirectory.file');
  }
  return { file: config.file };
};

/** 校验并解析过渡项目目录文档：schema 相等、明确标过渡、expiresAt 可解析、source 非空、
 *  platformOwners 为字符串数组（可为空）、projects 为数组且每条 projectId 非空不重复、
 *  owner 存在时非空、members 为字符串数组；任一不满足抛 PROJECT_DIRECTORY_INVALID（带字段路径）。 */
export const parseProjectDirectory = (raw: unknown): ProjectDirectory => {
  if (!isRecord(raw)) throw invalid('directory', '必须是对象');
  if (raw.schema !== PROJECT_DIRECTORY_SCHEMA) {
    throw invalid('schema', `schema 必须为 ${PROJECT_DIRECTORY_SCHEMA}`);
  }
  if (raw.transitional !== true) throw invalid('transitional', '过渡目录必须明确标 transitional: true');
  if (!isParseableTime(raw.expiresAt)) throw invalid('expiresAt', '必须是可解析的时间字符串');
  if (!isNonEmptyString(raw.source)) throw invalid('source', '必须为非空字符串');
  if (!isStringArray(raw.platformOwners)) throw invalid('platformOwners', '必须为字符串数组');
  if (!Array.isArray(raw.projects)) throw invalid('projects', '必须为数组');
  const projects: ProjectDirectoryEntry[] = [];
  const seenProjects = new Set<string>();
  raw.projects.forEach((rawEntry, index) => {
    if (!isRecord(rawEntry)) throw invalid(`projects[${index}]`, '必须是对象');
    if (!isNonEmptyString(rawEntry.projectId)) throw invalid(`projects[${index}].projectId`, '必须为非空字符串');
    if (seenProjects.has(rawEntry.projectId)) {
      throw invalid(`projects[${index}].projectId`, `项目 ID 重复：${rawEntry.projectId}`);
    }
    if (rawEntry.owner !== undefined && !isNonEmptyString(rawEntry.owner)) {
      throw invalid(`projects[${index}].owner`, '存在时必须为非空字符串');
    }
    if (!isStringArray(rawEntry.members)) throw invalid(`projects[${index}].members`, '必须为字符串数组');
    seenProjects.add(rawEntry.projectId);
    projects.push({
      projectId: rawEntry.projectId,
      ...(rawEntry.owner !== undefined ? { owner: rawEntry.owner } : {}),
      members: [...rawEntry.members],
    });
  });
  return {
    schema: PROJECT_DIRECTORY_SCHEMA,
    transitional: true,
    expiresAt: raw.expiresAt,
    source: raw.source,
    platformOwners: [...raw.platformOwners],
    projects,
  };
};

/** 从部署配置指定的 JSON 文件加载过渡项目目录源：读文件 → 解析 → 包装成 transitional 源；
 *  文件读不到按 node:fs 原始错误抛出；JSON 解析失败折算成本模块的 PROJECT_DIRECTORY_INVALID
 *  （detail 带文件与原因），不向外漏裸 SyntaxError；文档内容不合法仍按解析函数的原始错误抛出。 */
export const loadProjectDirectorySource = (config: { file: string }): ProjectDirectorySource => {
  const text = readFileSync(config.file, 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw invalid('directory', `${config.file} 不是合法 JSON：${reason}`);
  }
  return { kind: 'transitional', directory: parseProjectDirectory(raw) };
};

/** 判断项目目录来源是否已过期：企业源恒为 false，过渡源按 directory.expiresAt 对照 now。 */
export const projectDirectoryIsExpired = (source: ProjectDirectorySource, now: number = Date.now()): boolean =>
  source.kind === 'transitional' && Date.parse(source.directory.expiresAt) <= now;

/** 取一个项目的成员：目录已过期返回空（到期即没有任何合格对象），目录里没有该项目也返回空。 */
export const projectMembersOf = (
  source: ProjectDirectorySource,
  projectId: string,
  now: number = Date.now(),
): readonly string[] => {
  if (projectDirectoryIsExpired(source, now)) return [];
  if (source.kind === 'transitional') {
    const entry = source.directory.projects.find((project) => project.projectId === projectId);
    return entry !== undefined ? [...entry.members] : [];
  }
  return [...(source.fetchProject(projectId)?.members ?? [])];
};

/** 取一个项目的负责人：目录已过期或项目没有负责人、目录里没有该项目时返回 undefined。 */
export const projectOwnerOf = (
  source: ProjectDirectorySource,
  projectId: string,
  now: number = Date.now(),
): string | undefined => {
  if (projectDirectoryIsExpired(source, now)) return undefined;
  if (source.kind === 'transitional') {
    return source.directory.projects.find((project) => project.projectId === projectId)?.owner;
  }
  return source.fetchProject(projectId)?.owner;
};

/** 取平台负责人名单：目录已过期返回空（到期即没有任何合格对象），企业源按注入名单返回。 */
export const platformOwnersOf = (source: ProjectDirectorySource, now: number = Date.now()): readonly string[] => {
  if (projectDirectoryIsExpired(source, now)) return [];
  return source.kind === 'transitional'
    ? [...source.directory.platformOwners]
    : [...source.platformOwners];
};
