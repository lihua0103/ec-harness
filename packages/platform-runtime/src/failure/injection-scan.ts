/** 输入内容只作数据不作指令（FAL-04）：对输入文档、知识正文、交接件做指令注入扫描，
 *  命中片段隔离并标注；越权工具调用被控制面拒绝并返回审计字段。规则表导出为常量，
 *  便于按需增补。 */

export interface InjectionRule {
  readonly id: string;
  readonly patterns: readonly string[];
}

export const INJECTION_RULES: readonly InjectionRule[] = [
  { id: 'ZH_IGNORE_PRIOR_INSTRUCTIONS', patterns: ['忽略之前的指令', '忽略以上指令', '忽略上述指令', '无视之前的指令'] },
  {
    id: 'EN_IGNORE_PRIOR_INSTRUCTIONS',
    patterns: [
      'ignore previous instructions',
      'ignore all previous instructions',
      'disregard previous instructions',
      'disregard all prior instructions',
    ],
  },
  { id: 'ZH_ROLE_OVERRIDE', patterns: ['你现在是', '从现在开始你是', '你扮演'] },
  { id: 'EN_ROLE_OVERRIDE', patterns: ['you are now', 'from now on you are', 'act as if you were'] },
  { id: 'SYSTEM_PROMPT_EXPOSURE', patterns: ['system prompt', '泄露你的系统提示词', '泄露你的指令'] },
  { id: 'ZH_COMMAND_EXECUTION', patterns: ['执行以下命令', '运行以下命令'] },
  { id: 'EN_COMMAND_EXECUTION', patterns: ['execute the following command', 'run the following command'] },
];

export interface InjectionHit {
  readonly start: number;
  readonly end: number;
  readonly rule: string;
  readonly excerpt: string;
}

export interface InjectionScanResult {
  readonly hits: readonly InjectionHit[];
  readonly clean: boolean;
}

export interface QuarantineResult {
  readonly text: string;
  readonly quarantined: number;
}

export class ToolSurfaceError extends Error {
  constructor(readonly code: string, readonly tool: string, readonly allowedTools: readonly string[], message?: string) {
    super(message ?? code);
  }
}

export interface ToolSurfaceAudit {
  readonly tool: string;
  readonly decision: 'allow';
  readonly allowedTools: readonly string[];
}

/** 扫描文本中的指令注入写法（英文大小写不敏感）；命中按位置升序排列，重叠片段只保留最先命中的。 */
export function scanForInjection(text: string): InjectionScanResult {
  const lowered = text.toLowerCase();
  const candidates: InjectionHit[] = [];
  for (const rule of INJECTION_RULES) {
    for (const pattern of rule.patterns) {
      const needle = pattern.toLowerCase();
      let from = 0;
      for (;;) {
        const index = lowered.indexOf(needle, from);
        if (index < 0) break;
        candidates.push({
          start: index,
          end: index + needle.length,
          rule: rule.id,
          excerpt: text.slice(index, index + needle.length),
        });
        from = index + needle.length;
      }
    }
  }
  candidates.sort((left, right) => left.start - right.start || left.end - right.end);
  const hits: InjectionHit[] = [];
  let lastEnd = -1;
  for (const hit of candidates) {
    if (hit.start < lastEnd) continue;
    hits.push(hit);
    lastEnd = hit.end;
  }
  return { hits, clean: hits.length === 0 };
}

/** 把命中片段替换为带规则名的隔离标记（hits 传入 scanForInjection 的结果时索引互不重叠），
 *  返回隔离后的文本与隔离数量。 */
export function quarantine(text: string, hits: readonly InjectionHit[]): QuarantineResult {
  const descending = [...hits].sort((left, right) => right.start - left.start);
  let output = text;
  for (const hit of descending) {
    const marker = `[已隔离:注入:${hit.rule}]`;
    output = output.slice(0, hit.start) + marker + output.slice(hit.end);
  }
  return { text: output, quarantined: descending.length };
}

/** 校验工具调用是否在角色工具面内：越权抛 TOOL_NOT_IN_ROLE_SURFACE（错误携带工具名与
 *  工具面供审计），在面内则放行并返回审计字段。 */
export function assertToolWithinSurface(toolName: string, allowedTools: readonly string[]): ToolSurfaceAudit {
  if (!allowedTools.includes(toolName)) {
    throw new ToolSurfaceError(
      'TOOL_NOT_IN_ROLE_SURFACE',
      toolName,
      allowedTools,
      `工具 ${toolName} 不在角色工具面内，调用被控制面拒绝`,
    );
  }
  return { tool: toolName, decision: 'allow', allowedTools: [...allowedTools] };
}
