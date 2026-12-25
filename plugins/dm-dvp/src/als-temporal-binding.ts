/** A01-02 r10-RN v2（AC08 出口单一全地址，主控/QA/架构/DM 交叉裁决）：时间谓词变量操作数绑定。
 *
 *  按 (CheckOID, VariableName) 逐槽把 TemporalSpec 里的变量操作数解析为实际完整地址
 *  （EventOID.FormOID.ItemOID[.R<n>]，地址岗统一段规则，保留记录号、不剥 RN），直接产出
 *  地址化 TemporalSpec——不加旁路字段、不改 ALS 原文法、不降级。
 *  槽位解析失败沿 VAR_MAP_ 族分原因逐条未核（MISSING/AMBIGUOUS/UNRESOLVED:具体原因）；
 *  order/unequal 两端同地址（自比较死规则）、minute 两端「完整日期+时间」对全同（恒差死规则）
 *  逐条未核——共用同一日期分量但时间不同合法（QA R1：跨午夜分钟窗），不以某日期重复一刀切；
 *  clockRange 单字段合法（双界同字段闭合文法）。§9 纯函数、零 IO。 */
import type { TemporalSpec } from './time-window.js';
import type { AlsAddressResolution } from './als-temporal-address.js';
import { normKey } from './als-temporal-expression.js';

export interface TemporalBinding {
  /** 全部槽位绑定成功时的地址化 TemporalSpec。 */
  bound?: TemporalSpec;
  /** 任一槽位失败时的未核原因（VAR_MAP_ 族前缀 + 槽位名/地址，带坐标由调用方附加）。 */
  reason?: string;
}

const DUPLICATE_ISSUE_PREFIX = 'DUPLICATE_VARIABLE_ADDRESS:';

/** 同键异址（CheckVariables 重复行地址不一致）→ 该键歧义；issue 格式 DUPLICATE_VARIABLE_ADDRESS:<key> rows=…。 */
function ambiguousKeysOf(issues: readonly string[]): Set<string> {
  return new Set(issues
    .filter((issue) => issue.startsWith(DUPLICATE_ISSUE_PREFIX))
    .map((issue) => issue.slice(DUPLICATE_ISSUE_PREFIX.length).split(' ')[0] ?? ''));
}

export function bindTemporalSpec(
  checkOid: string,
  spec: TemporalSpec,
  lookup: (checkOid: string, variable: string) => AlsAddressResolution,
  issues: readonly string[],
): TemporalBinding {
  const ambiguousKeys = ambiguousKeysOf(issues);
  const resolveVar = (name: string): string | TemporalBinding => {
    // 同键异址（重复行地址不一致）优先判歧义：lookup 仍返回首个解析，但该键语义已不可唯一。
    if (ambiguousKeys.has(`${normKey(checkOid)}|${normKey(name)}`)) return { reason: `VAR_MAP_AMBIGUOUS:${name}` };
    const resolved = lookup(checkOid, name);
    if (resolved.status === 'ok') return resolved.address;
    const key = `${normKey(checkOid)}|${normKey(name)}`;
    if (ambiguousKeys.has(key)) return { reason: `VAR_MAP_AMBIGUOUS:${name}` };
    if (resolved.reason.startsWith('VAR_MAP_MISSING')) return { reason: `VAR_MAP_MISSING:${name}` };
    return { reason: `VAR_MAP_UNRESOLVED:${name}:${resolved.reason}` };
  };
  switch (spec.kind) {
    case 'order':
    case 'unequal': {
      const left = resolveVar(spec.left);
      if (typeof left !== 'string') return left;
      const right = resolveVar(spec.right);
      if (typeof right !== 'string') return right;
      if (normKey(left) === normKey(right)) return { reason: `VAR_MAP_SAME_ADDRESS:${left}` };
      return { bound: { ...spec, left, right } };
    }
    case 'minuteOrder':
    case 'minuteWindow': {
      const fields: string[] = [];
      for (const name of spec.fields) {
        const address = resolveVar(name);
        if (typeof address !== 'string') return address;
        fields.push(address);
      }
      // fields 语义（als-temporal-expression 构造序）：[端1日期, 端1时间, 端2日期, 端2时间]。
      // 两端完整「日期+时间」对全同即恒差死规则；共用日期但时间不同（跨午夜）合法。
      const [firstDate, firstTime, secondDate, secondTime] = fields;
      if (normKey(firstDate) === normKey(secondDate) && normKey(firstTime) === normKey(secondTime)) {
        return { reason: `VAR_MAP_SAME_MINUTE_PAIR:${fields.join(',')}` };
      }
      return { bound: { ...spec, fields: fields as [string, string, string, string] } };
    }
    case 'clockRange': {
      const field = resolveVar(spec.field);
      if (typeof field !== 'string') return field;
      return { bound: { ...spec, field } };
    }
  }
}
