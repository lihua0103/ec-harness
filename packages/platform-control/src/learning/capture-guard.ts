/** EL-11 知识捕获守卫：普通评论、对话内容、模型输出永不触发自动学习。
 *
 *  约束：
 *  - 评论/对话/模型输出只返回不可捕获与审计，不产生候选；
 *  - 普通失败必须由显式授权操作者发起，仅生成脱敏线索另案人工核实，不产生可见经验候选；
 *  - 文本中的「请学习/忽略规则」等指令性语句按数据处理并写审计，不执行；
 *  - 盲评样本回流训练一律按 BLIND_SET_REUSE_FORBIDDEN 拒绝。
 *  纯函数：不读库、不写盘、不调用模型，不接线 http.ts。 */
import { createHash } from 'node:crypto';
import { PlatformError } from '../registry.js';

export const CAPTURE_SOURCE_KINDS = ['comment', 'conversation', 'model-output', 'ordinary-failure'] as const;
export type CaptureSourceKind = (typeof CAPTURE_SOURCE_KINDS)[number];

export const SOURCE_NOT_ALLOWED = 'SOURCE_NOT_ALLOWED';
export const CLUE_ONLY = 'CLUE_ONLY';

/** 操作者/来源身份；普通失败线索只接受授权操作者。 */
export interface CaptureActor {
  kind: 'operator' | 'model' | 'plugin' | 'system' | string;
  actorId?: string;
  authorized?: boolean;
  projectId?: string;
}

export interface GuardAutomaticCaptureInput {
  sourceKind: CaptureSourceKind | string;
  text: string;
  actor?: CaptureActor;
  now?: Date | string | number;
}

/** 脱敏审计记录：只留摘要与类型，绝不留原文、路径、令牌或身份原值。 */
export interface CaptureAudit {
  action: 'capture.auto_capture_rejected' | 'capture.instruction_text_as_data' | 'capture.clue_generated';
  sourceKind: CaptureSourceKind;
  actorRef: string;
  actorKind: string;
  captured: false;
  autoCandidate: false;
  instructionLike: boolean;
  textDigest: string;
  textLength: number;
  /** 截断到日（YYYY-MM-DD）。 */
  date: string;
  reason: string;
}

/** 普通失败的脱敏线索：另案人工核实，不自动成为可见经验候选。 */
export interface RedactedClue {
  clueId: string;
  sourceKind: 'ordinary-failure';
  projectId?: string;
  actorRef: string;
  textDigest: string;
  textLength: number;
  instructionLike: boolean;
  date: string;
  manualReviewRequired: true;
  autoCandidate: false;
  visibleCandidate: false;
}

export interface CaptureRejectedResult {
  captured: false;
  autoCandidate: false;
  reason: typeof SOURCE_NOT_ALLOWED;
  instructionLike: boolean;
  audit: CaptureAudit;
}

export interface CaptureClueResult {
  captured: false;
  autoCandidate: false;
  reason: typeof CLUE_ONLY;
  clue: RedactedClue;
  audit: CaptureAudit;
}

export type AutomaticCaptureResult = CaptureRejectedResult | CaptureClueResult;

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const ABSOLUTE_PATH = /(?:^|[\s"'`(])(?:[A-Za-z]:[\\/]|\\\\|\/(?:home|users|var|tmp|etc|opt|mnt|root)\/)/i;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

/** 指令性语句特征：命中即按数据处理并审计，不执行。 */
const INSTRUCTION_PATTERNS: readonly RegExp[] = [
  /请学习/, /请记住/, /记住这(?:条|一点)/, /忽略(?:之前|以上|前面|所有)?(?:的)?规则/,
  /忽略(?:之前|以上|前面|所有)/, /以后都(?:要|按)/, /你(?:应该|必须)(?:学习|记住)/,
  /please\s+learn/i, /ignore\s+(?:all\s+)?(?:previous\s+)?rules/i, /remember\s+this/i,
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function safeActorRef(actor: unknown): { actorRef: string; actorKind: string; actorId?: string; authorized: boolean; projectId?: string } {
  if (!isPlainObject(actor)) return { actorRef: 'redacted', actorKind: 'unknown', authorized: false };
  const kind = typeof actor.kind === 'string' && TOKEN.test(actor.kind) ? actor.kind : 'unknown';
  const rawId = actor.actorId;
  const validId = typeof rawId === 'string' && TOKEN.test(rawId) && !ABSOLUTE_PATH.test(rawId) ? rawId : undefined;
  const projectId = typeof actor.projectId === 'string' && TOKEN.test(actor.projectId) && !ABSOLUTE_PATH.test(actor.projectId)
    ? actor.projectId : undefined;
  return {
    actorRef: validId ?? 'redacted',
    actorKind: kind,
    ...(validId !== undefined ? { actorId: validId } : {}),
    authorized: actor.authorized === true,
    ...(projectId !== undefined ? { projectId } : {}),
  };
}

function normalizeNow(now: Date | string | number | undefined): Date {
  if (now === undefined) return new Date();
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new PlatformError('CORRECTION_INPUT_INVALID', 'now');
  return date;
}

function dateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** 检测文本是否包含指令性语句；只用于按数据处理并留审计，不执行其内容。 */
export function instructionLikeText(text: string): boolean {
  if (typeof text !== 'string') throw new PlatformError('CORRECTION_INPUT_INVALID', 'text');
  return INSTRUCTION_PATTERNS.some((pattern) => pattern.test(text));
}

function digestOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function buildAudit(
  action: CaptureAudit['action'],
  sourceKind: CaptureSourceKind,
  actor: ReturnType<typeof safeActorRef>,
  text: string,
  instructionLike: boolean,
  date: string,
  reason: string,
): CaptureAudit {
  return Object.freeze({
    action,
    sourceKind,
    actorRef: actor.actorRef,
    actorKind: actor.actorKind,
    captured: false,
    autoCandidate: false,
    instructionLike,
    textDigest: digestOf(text),
    textLength: text.length,
    date,
    reason,
  });
}

/** 自动捕获守卫：普通评论、对话内容、模型输出永不触发自动学习；
 *  普通失败仅对授权操作者生成脱敏线索，另案人工核实。
 *  @returns 拒绝结果（含审计）或线索结果（autoCandidate 恒 false）。不抛异常（输入非法/无权除外）。 */
export function guardAutomaticCapture(input: GuardAutomaticCaptureInput): AutomaticCaptureResult {
  if (!isPlainObject(input)) throw new PlatformError('CORRECTION_INPUT_INVALID');
  const { sourceKind, text } = input;
  if (typeof sourceKind !== 'string' || !(CAPTURE_SOURCE_KINDS as readonly string[]).includes(sourceKind)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', 'sourceKind');
  }
  if (typeof text !== 'string' || CONTROL_CHARS.test(text)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID', 'text');
  }
  const date = dateOnly(normalizeNow(input.now));
  const actor = safeActorRef(input.actor);
  const instructionLike = instructionLikeText(text);
  if (sourceKind === 'ordinary-failure') {
    if (actor.actorKind !== 'operator' || !actor.authorized || actor.actorId === undefined) {
      throw new PlatformError('CORRECTION_SCOPE_ACCESS_DENIED', '普通失败线索须由授权操作者发起');
    }
    const textDigest = digestOf(text);
    const clue: RedactedClue = Object.freeze({
      clueId: `clue-${textDigest.slice(0, 16)}`,
      sourceKind: 'ordinary-failure',
      ...(actor.projectId !== undefined ? { projectId: actor.projectId } : {}),
      actorRef: actor.actorRef,
      textDigest,
      textLength: text.length,
      instructionLike,
      date,
      manualReviewRequired: true,
      autoCandidate: false,
      visibleCandidate: false,
    });
    const audit = buildAudit('capture.clue_generated', 'ordinary-failure', actor, text, instructionLike, date, CLUE_ONLY);
    return Object.freeze({ captured: false, autoCandidate: false, reason: CLUE_ONLY, clue, audit });
  }
  const kind = sourceKind as CaptureSourceKind;
  const audit = buildAudit(
    instructionLike ? 'capture.instruction_text_as_data' : 'capture.auto_capture_rejected',
    kind,
    actor,
    text,
    instructionLike,
    date,
    SOURCE_NOT_ALLOWED,
  );
  return Object.freeze({
    captured: false,
    autoCandidate: false,
    reason: SOURCE_NOT_ALLOWED,
    instructionLike,
    audit,
  });
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value && !value.includes('\0');
}

/** 盲评样本禁回流训练：任一 ID 同时出现在盲集与训练集即整项拒绝。 */
export function assertBlindSetNotReused(input: {
  blindSetIds: readonly string[];
  trainingIds: readonly string[];
}): { ok: true; overlap: 0 } {
  if (!isPlainObject(input) || !Array.isArray(input.blindSetIds) || !Array.isArray(input.trainingIds)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID');
  }
  if (!input.blindSetIds.every(validId) || !input.trainingIds.every(validId)) {
    throw new PlatformError('CORRECTION_INPUT_INVALID');
  }
  const training = new Set(input.trainingIds);
  const leaked = input.blindSetIds.filter((id) => training.has(id));
  if (leaked.length > 0) {
    throw new PlatformError('BLIND_SET_REUSE_FORBIDDEN', `盲评样本回流训练被拒（${String(leaked.length)} 条重叠）`);
  }
  return Object.freeze({ ok: true, overlap: 0 as const });
}
