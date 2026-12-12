/** 受试者级数据 DPO 告警（FAL-11）：探测命中并拦截后，向数据保护负责人（A0）出一份告警记录。
 *  当前控制面没有外部告警通道，告警以审计事件 SUBJECT_DATA_DPO_ALERT 落库（可按 action 检索），
 *  同时记一条结构化日志；记录只带规则代号与条数，绝不带被命中的原文片段。 */

/** 一条 DPO 告警记录：告警对象、自治级别、命中的 Run 与规则代号。 */
export interface SubjectDataDpoAlert {
  readonly kind: 'SUBJECT_DATA_DPO_ALERT';
  readonly alertTo: 'data-protection-owner';
  readonly autonomyLevel: 'A0';
  readonly runId: string;
  readonly hitCount: number;
  readonly patterns: readonly string[];
  readonly at: string;
}

/** 用途：构造一条 DPO 告警记录（纯函数，不落库、不读时钟）。
 *  参数：runId 为命中的 Run，hitCount 为命中条数，patterns 为规则代号，at 为告警时刻。
 *  返回：冻结的告警记录。 */
export function subjectDataDpoAlertOf(input: {
  runId: string;
  hitCount: number;
  patterns: readonly string[];
  at: string;
}): SubjectDataDpoAlert {
  return Object.freeze({
    kind: 'SUBJECT_DATA_DPO_ALERT',
    alertTo: 'data-protection-owner',
    autonomyLevel: 'A0',
    runId: input.runId,
    hitCount: input.hitCount,
    patterns: Object.freeze([...input.patterns]),
    at: input.at,
  });
}
