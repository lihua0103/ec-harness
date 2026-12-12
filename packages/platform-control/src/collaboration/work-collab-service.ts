/** 工作协作控制面服务（WB-09 协作的负责人、标题与目标、评论）：把工作台账与评论台账包成带鉴权、
 *  带修订号保护的用例层。
 *
 *  只依赖注入的最小口：工作读/写与评论读/写全由装配方转调 store.ts，本模块不自行落盘。动作名收在
 *  本模块（work.read / work.edit / work.assign / work.comment），policy.ts 的挂接由后续任务完成。
 *  工作修订号口径沿用 store.ts 的 workRevisionOf（记录没有该字段时按 1）；改派与修改标题/目标带
 *  expectedRevision 交给 workUpdate 比对，过期抛 WORK_REVISION_STALE 且零写入；评论只追加，不动
 *  工作修订号，expectedRevision 给了就先与工作当前修订号比对再写。
 *  http.ts 与 service.ts 的接线由后续任务完成。 */
import { randomUUID } from 'node:crypto';
import { PlatformError } from '../registry.js';
import { workRevisionOf, type WorkRecord } from '../store.js';
import type { Principal } from '../policy.js';
import type { WorkCommentInsertInput, WorkCommentPage, WorkCommentRecord } from './work-comment-store.js';
import {
  assertCanTransfer,
  inMemoryWorkShareStore,
  readShareScope,
  requireTransferTarget,
  writeShareScope,
  type WorkShareScope,
  type WorkShareStore,
} from './work-sharing.js';

/** 协作面的四个动作：读（工作与评论）、改标题与目标、改派负责人、发表评论。 */
export type WorkCollabAction = 'work.read' | 'work.edit' | 'work.assign' | 'work.comment';

/** 改派入参：assignee 为 null 是明确的「清空负责人」，不是未填写。 */
export interface AssignWorkInput {
  assignee: string | null;
  expectedRevision: number;
}

/** 修改入参：只带真的变了的字段；goal 为 null 表示清空目标（记录里去掉该字段）。 */
export interface UpdateWorkInput {
  title?: string;
  goal?: string | null;
  expectedRevision: number;
}

/** 评论入参：expectedRevision 可选，给了就先与工作当前修订号比对。 */
export interface AddWorkCommentInput {
  text: string;
  expectedRevision?: number;
}

/** 共享范围入参：scope 只认 private / project / team，expectedRevision 过期即拒。 */
export interface ShareWorkInput {
  scope: WorkShareScope;
  expectedRevision: number;
}

/** 转交入参：toActor 为新负责人，expectedRevision 过期即拒。 */
export interface TransferWorkInput {
  toActor: string;
  expectedRevision: number;
}

/** 共享范围对外视图：未设置过按 private 报告。 */
export interface WorkShareView {
  workId: string;
  scope: WorkShareScope;
}

/** 工作对外视图：记录原样外发，修订号按 workRevisionOf 补齐（记录没有该字段时按 1）。 */
export type WorkCollabView = WorkRecord & { revision: number };

/** 评论对外视图：字段名与工作台合同一致（authorId / text），可空时刻缺字段不补 null。 */
export interface WorkCommentView {
  commentId: string;
  workId: string;
  authorId: string;
  text: string;
  createdAt: string;
  editedAt?: string;
  withdrawnAt?: string;
}

/** 服务依赖：工作与评论的读写端口、鉴权口与时钟（写入的 updatedAt / createdAt 走它）。 */
export interface WorkCollabServiceDeps {
  getWork(workId: string): WorkRecord;
  updateWork(work: WorkRecord, expectedRevision?: number): void;
  insertComment(record: WorkCommentInsertInput): WorkCommentRecord;
  commentsForWork(workId: string, limit: number, offset: number): WorkCommentPage;
  authorize(principal: Principal, action: WorkCollabAction): void;
  now(): string;
  /** 共享范围端口；不注入时用进程内缺省实现（见 work-sharing.ts）。 */
  shareStore?: WorkShareStore;
}

/** 评论列表的默认窗口：与 store 的缺省一致（最近 100 条）。 */
const COMMENT_LIMIT = 100;
const COMMENT_OFFSET = 0;

/** 形状不符统一的失败码：入参来自 JSON，类型不能只靠编译期。 */
const invalid = (field: string): PlatformError => new PlatformError('WORK_INVALID', field);

/** 工作 id：非空文本，否则按字段名报 WORK_INVALID。 */
const requireWorkId = (value: unknown): string => {
  if (typeof value !== 'string' || value.trim() === '') throw invalid('workId');
  return value;
};

/** 修订号：非负安全整数；缺失或类型不符按字段名报 WORK_INVALID，不假设 0。 */
const requireRevision = (value: unknown, field: string): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid(field);
  return value as number;
};

/** 负责人：null 是明确清空，其余必须是非空文本（去首尾空白后入库）。 */
const requireAssignee = (value: unknown): string | null => {
  if (value === null) return null;
  if (typeof value !== 'string' || value.trim() === '') throw invalid('assignee');
  return value.trim();
};

/** 工作视图转换：修订号按 workRevisionOf 补齐，其余字段原样外发（含 assignee）。 */
const workViewOf = (work: WorkRecord): WorkCollabView => ({ ...work, revision: workRevisionOf(work) });

/** 评论视图转换：author → authorId、body → text，可空时刻缺字段。 */
const commentViewOf = (comment: WorkCommentRecord): WorkCommentView => ({
  commentId: comment.commentId,
  workId: comment.workId,
  authorId: comment.author,
  text: comment.body,
  createdAt: comment.createdAt,
  ...(comment.editedAt === undefined ? {} : { editedAt: comment.editedAt }),
  ...(comment.withdrawnAt === undefined ? {} : { withdrawnAt: comment.withdrawnAt }),
});

/** 修改后的工作记录：标题去空白后为空即 WORK_TITLE_INVALID；goal 传 null 是清空（去掉该字段）。 */
const editedWorkOf = (current: WorkRecord, input: UpdateWorkInput, now: string): WorkRecord => {
  const next: WorkRecord = { ...current, updatedAt: now };
  if (input.title !== undefined) {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (title === '') throw new PlatformError('WORK_TITLE_INVALID', 'title');
    next.title = title;
  }
  if (input.goal !== undefined) {
    if (input.goal === null) delete next.goal;
    else if (typeof input.goal !== 'string') throw invalid('goal');
    else next.goal = input.goal;
  }
  return next;
};

/** 修订号比对：与工作当前修订号不符即 WORK_REVISION_STALE，此前不调用任何写方法。 */
const assertRevisionMatches = (work: WorkRecord, expected: unknown): void => {
  const want = requireRevision(expected, 'expectedRevision');
  const actual = workRevisionOf(work);
  if (actual === want) return;
  throw new PlatformError(
    'WORK_REVISION_STALE',
    `工作 ${work.workId} 修订号不符：期望 ${String(want)}，实际 ${String(actual)}`,
  );
};

/** 对外服务面：每个方法都先鉴权，读方法返回视图，写方法返回更新后的视图。 */
export interface WorkCollabService {
  workView(principal: Principal, workId: string): WorkCollabView;
  assign(principal: Principal, workId: string, input: AssignWorkInput): WorkCollabView;
  update(principal: Principal, workId: string, input: UpdateWorkInput): WorkCollabView;
  comments(principal: Principal, workId: string): { items: WorkCommentView[] };
  addComment(principal: Principal, workId: string, input: AddWorkCommentInput): WorkCommentView;
  /** 读共享范围（work.read）：未设置过报告 private。 */
  shareScope(principal: Principal, workId: string): WorkShareView;
  /** 设置共享范围（work.assign）：只做修订号比对，不改工作记录、不推高修订号。 */
  share(principal: Principal, workId: string, input: ShareWorkInput): WorkShareView;
  /** 转交负责人（work.assign）：当前负责人发起，改 assignee 并追加一条审计评论。 */
  transfer(principal: Principal, workId: string, input: TransferWorkInput): WorkCollabView;
}

/** 复核人独立性断言随服务一并导出，供装配方在开复核任务前调用。 */
export { assertReviewerIndependent } from './work-sharing.js';

/** 服务内部共用口径：id 归一、落库与视图转换，一次构造多处复用。 */
interface WorkCollabContext {
  deps: WorkCollabServiceDeps;
  shareStore: WorkShareStore;
  mustWork(workId: unknown): WorkRecord;
  /** 写操作统一落库：整体覆盖当前记录，修订号比对交给 updateWork（过期即零写入）。 */
  persist(next: WorkRecord, expectedRevision: number): WorkCollabView;
}

const contextOf = (deps: WorkCollabServiceDeps): WorkCollabContext => ({
  deps,
  shareStore: deps.shareStore ?? inMemoryWorkShareStore,
  mustWork: (workId) => deps.getWork(requireWorkId(workId)),
  persist(next, expectedRevision) {
    deps.updateWork(next, expectedRevision);
    return workViewOf(deps.getWork(next.workId));
  },
});

/** 读方法（work.read）：工作详情与评论列表。 */
const readMethodsOf = (ctx: WorkCollabContext) => {
  const { deps } = ctx;
  return {
    /** 工作详情（work.read）：带 revision 与 assignee，记录没有修订号字段时按 1。 */
    workView(principal: Principal, workId: string): WorkCollabView {
      deps.authorize(principal, 'work.read');
      return workViewOf(ctx.mustWork(workId));
    },

    /** 评论列表（work.read）：工作不存在沿用 getWork 的错误；按 seq 升序给最近 100 条。 */
    comments(principal: Principal, workId: string): { items: WorkCommentView[] } {
      deps.authorize(principal, 'work.read');
      const current = ctx.mustWork(workId);
      const page = deps.commentsForWork(current.workId, COMMENT_LIMIT, COMMENT_OFFSET);
      return { items: page.items.map(commentViewOf) };
    },

    /** 共享范围（work.read）：未设置过报告 private，不改任何状态。 */
    shareScope(principal: Principal, workId: string): WorkShareView {
      deps.authorize(principal, 'work.read');
      const current = ctx.mustWork(workId);
      return { workId: current.workId, scope: readShareScope(ctx.shareStore, current.workId) };
    },
  };
};

/** 写方法（work.assign / work.edit / work.comment）：先鉴权，再校验入参，最后落库。 */
const writeMethodsOf = (ctx: WorkCollabContext) => {
  const { deps } = ctx;
  return {
    /** 改派负责人（work.assign）：修订号过期由 updateWork 抛 WORK_REVISION_STALE，零写入。 */
    assign(principal: Principal, workId: string, input: AssignWorkInput): WorkCollabView {
      deps.authorize(principal, 'work.assign');
      const current = ctx.mustWork(workId);
      const expectedRevision = requireRevision(input.expectedRevision, 'expectedRevision');
      const assignee = requireAssignee(input.assignee);
      return ctx.persist({ ...current, assignee, updatedAt: deps.now() }, expectedRevision);
    },

    /** 修改标题与目标（work.edit）：标题去空白后为空即 WORK_TITLE_INVALID，校验先于落库。 */
    update(principal: Principal, workId: string, input: UpdateWorkInput): WorkCollabView {
      deps.authorize(principal, 'work.edit');
      const current = ctx.mustWork(workId);
      const expectedRevision = requireRevision(input.expectedRevision, 'expectedRevision');
      return ctx.persist(editedWorkOf(current, input, deps.now()), expectedRevision);
    },

    /** 设置共享范围（work.assign）：先鉴权、再比对修订号，最后写共享端口；工作记录不变。 */
    share(principal: Principal, workId: string, input: ShareWorkInput): WorkShareView {
      deps.authorize(principal, 'work.assign');
      const current = ctx.mustWork(workId);
      assertRevisionMatches(current, input.expectedRevision);
      return { workId: current.workId, scope: writeShareScope(ctx.shareStore, current.workId, input.scope) };
    },

    /** 转交负责人（work.assign）：只有当前负责人能转交（未分派时由权限放行）；改 assignee 后
     *  追加一条审计评论（现有 work_comments 表），过期修订号由 updateWork 抛 WORK_REVISION_STALE。 */
    transfer(principal: Principal, workId: string, input: TransferWorkInput): WorkCollabView {
      deps.authorize(principal, 'work.assign');
      const current = ctx.mustWork(workId);
      const expectedRevision = requireRevision(input.expectedRevision, 'expectedRevision');
      assertCanTransfer(current.assignee, principal.actorId);
      const toActor = requireTransferTarget(input.toActor, current.assignee);
      const view = ctx.persist({ ...current, assignee: toActor, updatedAt: deps.now() }, expectedRevision);
      deps.insertComment({
        commentId: randomUUID(),
        workId: current.workId,
        author: principal.actorId,
        body: `转交：${current.assignee ?? '未分派'} → ${toActor}`,
        createdAt: deps.now(),
      });
      return view;
    },

    /** 发表评论（work.comment）：正文去空白后为空即 WORK_COMMENT_INVALID；评论只追加，
     *  不动工作修订号，expectedRevision 给了就先与工作当前修订号比对。 */
    addComment(principal: Principal, workId: string, input: AddWorkCommentInput): WorkCommentView {
      deps.authorize(principal, 'work.comment');
      const current = ctx.mustWork(workId);
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (text === '') throw new PlatformError('WORK_COMMENT_INVALID', 'text');
      if (input.expectedRevision !== undefined) assertRevisionMatches(current, input.expectedRevision);
      return commentViewOf(deps.insertComment({
        commentId: randomUUID(),
        workId: current.workId,
        author: principal.actorId,
        body: text,
        createdAt: deps.now(),
      }));
    },
  };
};

/** 构造协作服务：工作不存在沿用 getWork 的既有错误，本模块不另造码。 */
export function createWorkCollabService(deps: WorkCollabServiceDeps): WorkCollabService {
  const ctx = contextOf(deps);
  return { ...readMethodsOf(ctx), ...writeMethodsOf(ctx) };
}
