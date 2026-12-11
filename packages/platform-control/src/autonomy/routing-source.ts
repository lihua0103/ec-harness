/** 路由来源适配：把部署配置的两个过渡目录文件（岗位现任映射、项目目录）装配成决定包端口要的
 *  `routingOf(context)`。文件在创建时各读一次并解析（部署受控文件，改动后重启生效），
 *  routingOf 只做纯拼装、不再碰文件系统；文件不可读或内容不合法时按目录模块自己的错误码原样抛出。 */
import { resolve } from 'node:path';
import type { PostHolderSource } from '@ec-clinical/platform-identity/enterprise';
import type { PostHolderDirectory, RoutingInput } from '@ec-clinical/platform-runtime';
import { resolveControlHome } from '../config.js';
import { loadPostHolderSource, postDirectoryEntryOf } from './post-directory.js';
import {
  loadProjectDirectorySource,
  projectMembersOf,
  PROJECT_DIRECTORY_SCHEMA,
  type ProjectDirectorySource,
} from './project-directory.js';

/** 决定包端口传入的路由上下文：场景、Run 与工作；不含项目与岗位，也不含判定时刻。 */
export interface RoutingSourceContext {
  scenarioId: string;
  runId: string | null;
  workId: string | null;
}

/** 路由来源：按上下文交出一次路由求解的 RoutingInput。 */
export interface RoutingSource {
  routingOf(context: RoutingSourceContext): RoutingInput;
}

/** 创建参数：两个部署配置文件的路径；未配置即该目录空缺，不是错误。 */
export interface RoutingSourceOptions {
  postDirectoryFile?: string;
  projectDirectoryFile?: string;
}

/** 本适配器只装配部署配置的过渡目录（企业目录留注入点，由调用方另接），故来源类型收窄到过渡分支。 */
interface TransitionalSources {
  posts: Extract<PostHolderSource, { kind: 'transitional' }>;
  projects: Extract<ProjectDirectorySource, { kind: 'transitional' }>;
}

/** 两个加载器按契约恒返回过渡分支（kind 固定为 transitional），这里只收窄类型供全量拼装使用。 */
const asTransitional = <T extends { kind: string }>(source: T): Extract<T, { kind: 'transitional' }> =>
  source as Extract<T, { kind: 'transitional' }>;

/** 未配置目录时的空过渡文档到期时间：远期固定值，只用于满足过渡文档的必填字段；
 *  目录里没有任何条目，故不参与任何到期判定。 */
const UNCONFIGURED_EXPIRES_AT = '9999-12-31T00:00:00.000Z';

/** 未配置目录时的来源标记，与部署配置写入的 source 区分。 */
const UNCONFIGURED_SOURCE = 'unconfigured';

/** 空岗位现任来源：没有任何岗位条目。 */
const emptyPostSource = (): TransitionalSources['posts'] => ({
  kind: 'transitional',
  mapping: {
    schema: 'dsh.post-mapping/1',
    transitional: true,
    expiresAt: UNCONFIGURED_EXPIRES_AT,
    source: UNCONFIGURED_SOURCE,
    posts: [],
  },
});

/** 空项目目录来源：没有平台负责人、没有任何项目。 */
const emptyProjectSource = (): TransitionalSources['projects'] => ({
  kind: 'transitional',
  directory: {
    schema: PROJECT_DIRECTORY_SCHEMA,
    transitional: true,
    expiresAt: UNCONFIGURED_EXPIRES_AT,
    source: UNCONFIGURED_SOURCE,
    platformOwners: [],
    projects: [],
  },
});

/** 配置里的文件路径：绝对路径原样，相对路径按包内统一的 DSH_HOME 口径解析（resolveControlHome）。 */
const configuredFile = (file: string): string => resolve(resolveControlHome(), file);

/** 按目录顺序去重。 */
const uniqueInOrder = (values: readonly string[]): string[] => [...new Set(values)];

/** 合成升级条目的岗位标识：project-owner 与 platform-owner 由项目目录拼出，不接受岗位映射覆盖。 */
export const PROJECT_OWNER_POST_ID = 'project-owner';
export const PLATFORM_OWNER_POST_ID = 'platform-owner';

/** 由项目目录合成的升级条目标识集合。 */
const SYNTHETIC_UPGRADE_POST_IDS: readonly string[] = [PROJECT_OWNER_POST_ID, PLATFORM_OWNER_POST_ID];

/** 全量路由环境：岗位目录里每个岗位各一条（过渡条目即使已过期也保留并带 expiresAt，由内核判到期），
 *  其后是 project-owner（各项目负责人按目录顺序去重）与 platform-owner（平台负责人）两条升级条目，
 *  升级条目的 transitional / expiresAt 按项目目录来源如实填（与 routing-input.ts 的单岗位版本同口径）。
 *  岗位映射里若出现与升级条目同名的实体岗位，一律丢弃：内核 find 取首个命中，实体条目若排在合成
 *  条目之前就会劫持升级链，故这两级只能由项目目录决定。
 *  上下文没有项目维度，成员取目录里所有项目的并集（已过期的项目目录按空成员计）；now 原样带入，
 *  本函数不读系统时钟。 */
const routingInputFor = (sources: TransitionalSources, now: string): RoutingInput => {
  const nowMs = Date.parse(now);
  const directory: PostHolderDirectory[] = [];
  for (const post of sources.posts.mapping.posts) {
    if (SYNTHETIC_UPGRADE_POST_IDS.includes(post.postId)) continue;
    const entry = postDirectoryEntryOf(sources.posts, post.postId, nowMs);
    if (entry !== undefined) directory.push(entry);
  }
  const expiresAt = sources.projects.directory.expiresAt;
  const owners = uniqueInOrder(
    sources.projects.directory.projects.flatMap((project) => (project.owner !== undefined ? [project.owner] : [])),
  );
  directory.push({ postId: 'project-owner', holders: owners, transitional: true, expiresAt });
  directory.push({ postId: 'platform-owner', holders: [...sources.projects.directory.platformOwners], transitional: true, expiresAt });
  const projectMembers = uniqueInOrder(
    sources.projects.directory.projects.flatMap((project) => projectMembersOf(sources.projects, project.projectId, nowMs)),
  );
  return { directory, projectMembers, now };
};

/** 装配路由来源：配置了才读文件（各读一次），未配置用空目录；读文件与解析的错误原样抛出，
 *  不包装、不做 instanceof 判断。返回的 routingOf 可反复调用，结果只取决于装配时的目录内容与调用时刻。 */
export function createRoutingSource(options: RoutingSourceOptions): RoutingSource {
  const posts = options.postDirectoryFile === undefined
    ? emptyPostSource()
    : loadPostHolderSource({ file: configuredFile(options.postDirectoryFile) });
  const projects = options.projectDirectoryFile === undefined
    ? emptyProjectSource()
    : loadProjectDirectorySource({ file: configuredFile(options.projectDirectoryFile) });
  const sources: TransitionalSources = {
    posts: asTransitional(posts),
    projects: asTransitional(projects),
  };
  return {
    // 上下文只声明归属（场景/Run/工作），岗位与项目由决定包自身声明，这里不取值；
    // 端口契约不带判定时刻，now 取调用时刻，内核据此判过渡条目是否到期。
    routingOf: () => routingInputFor(sources, new Date().toISOString()),
  };
}
