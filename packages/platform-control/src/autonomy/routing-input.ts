/** 路由入参适配：把岗位现任目录与项目目录两个来源，拼成 runtime 决定路由内核所需的 RoutingInput。
 *  输出必须与内核的 resolveAtLevel（packages/platform-runtime/src/decision/decision-routing.ts:39-51）
 *  逐级判定对上：directory[0] 是本决定的岗位条目，其余两级是升级条目 postId='project-owner'（
 *  decision-routing.ts:20 升级链条第 1 级）与 postId='platform-owner'（第 2 级）；合格对象恒为
 *  条目 holders ∩ projectMembers（decision-routing.ts:47-48），条目自身的 transitional + expiresAt
 *  对照 input.now 判到期、命中即 ROUTE_MANUAL_DISPATCH（decision-routing.ts:43-45）。 */
import type { PostHolderSource } from '@ec-clinical/platform-identity/enterprise';
import type { PostHolderDirectory, RoutingInput } from '@ec-clinical/platform-runtime';
import { postDirectoryEntryOf, postDirectoryIsExpired } from './post-directory.js';
import {
  platformOwnersOf,
  projectDirectoryIsExpired,
  projectMembersOf,
  type ProjectDirectorySource,
} from './project-directory.js';

/** 决定路由的两个数据来源：岗位现任来源与项目目录来源，由调用方按配置装配。 */
export interface DecisionRoutingSources {
  posts: PostHolderSource;
  projects: ProjectDirectorySource;
}

/** 一次路由求解的业务上下文：决定的岗位、项目与判定时刻（原样带入 RoutingInput.now）。 */
export interface DecisionRoutingRequest {
  postId: string;
  projectId: string;
  now: string;
}

/** 按目录顺序去重：升级条目的 holders 保持目录里首次出现的顺序。 */
const uniqueInOrder = (values: readonly string[]): string[] => [...new Set(values)];

/** 把两个来源拼成一次路由求解的 RoutingInput：
 *  - directory：本决定的岗位条目（postDirectoryEntryOf 取不到就不放，过渡条目即使已过期也保留并带
 *    expiresAt，由内核判到期转人工分派）；project-owner 条目的 holders 为目录里各项目的负责人
 *    （内核再与本项目成员求交集，即得本项目的负责人）；platform-owner 条目的 holders 为平台负责人。
 *  - 两个条目的 transitional / expiresAt 按项目目录来源如实填：过渡目录带 directory.expiresAt
 *    （已过期也保留，由内核判到期），企业目录标 transitional: false 不带 expiresAt。
 *  - projectMembers 取本决定项目的成员（目录已过期即为空）；now 原样带入，不读系统时钟。 */
export const routingInputOf = (sources: DecisionRoutingSources, request: DecisionRoutingRequest): RoutingInput => {
  const nowMs = Date.parse(request.now);
  const directory: PostHolderDirectory[] = [];
  const postEntry = postDirectoryEntryOf(sources.posts, request.postId, nowMs);
  if (postEntry !== undefined) directory.push(postEntry);
  if (sources.projects.kind === 'transitional') {
    const owners = uniqueInOrder(
      sources.projects.directory.projects.flatMap((project) => (project.owner !== undefined ? [project.owner] : [])),
    );
    const expiresAt = sources.projects.directory.expiresAt;
    directory.push({ postId: 'project-owner', holders: owners, transitional: true, expiresAt });
    directory.push({ postId: 'platform-owner', holders: [...sources.projects.directory.platformOwners], transitional: true, expiresAt });
  } else {
    const owner = sources.projects.fetchProject(request.projectId)?.owner;
    directory.push({ postId: 'project-owner', holders: owner !== undefined ? [owner] : [], transitional: false });
    directory.push({ postId: 'platform-owner', holders: [...sources.projects.platformOwners], transitional: false });
  }
  return {
    directory,
    projectMembers: [...projectMembersOf(sources.projects, request.projectId, nowMs)],
    now: request.now,
  };
};

/** 求合格处理人：「岗位现任 ∩ 项目目录成员」（去重、保持现任目录顺序）；
 *  岗位来源与项目目录来源任一处于过渡映射已过期时返回空数组（到期即没有任何合格对象）。 */
export const qualifiedAssigneesOf = (sources: DecisionRoutingSources, request: DecisionRoutingRequest): string[] => {
  const nowMs = Date.parse(request.now);
  if (postDirectoryIsExpired(sources.posts, nowMs) || projectDirectoryIsExpired(sources.projects, nowMs)) return [];
  const entry = postDirectoryEntryOf(sources.posts, request.postId, nowMs);
  const members = new Set(projectMembersOf(sources.projects, request.projectId, nowMs));
  const seen = new Set<string>();
  const assignees: string[] = [];
  for (const holder of entry?.holders ?? []) {
    if (!members.has(holder) || seen.has(holder)) continue;
    seen.add(holder);
    assignees.push(holder);
  }
  return assignees;
};
