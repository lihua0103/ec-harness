/** 阈值改写可见性守卫（R03 / ORC-04）：合成阈值经改写、去掉引用后进入正文、标题/摘要与
 *  交接摘要时，未授权的整合岗不得看到改写后的阈值；授权整合岗原样可见。
 *  本模块只做文本判定与替换：不写库、不读时钟、不捕获异常；命中与屏蔽由调用方留审计。 */

/** 屏蔽标记：未授权时整段阈值改写替换为该标记，原文片段不外泄。 */
export const THRESHOLD_REWRITE_PLACEHOLDER = '[已屏蔽：阈值改写]';

/** 阈值/门槛一类词：命中后才继续看数字与改写动词。 */
const THRESHOLD_WORDS = '阈值|阀值|门槛|上限|下限';

/** 改写动词：长的放前面，避免「改写」被「改」抢先匹配。 */
const REWRITE_VERBS = '改写|调整|调高|调低|下调|上调|放宽|收紧|修改|重设|替换|设定|设为|改为|调到|调至|改';

/** 命中区间：[start, end) 为原文下标，供合并后整段替换。 */
export interface ThresholdRewriteRange {
  readonly start: number;
  readonly end: number;
}

/** 守卫选项：authorized 为真（授权整合岗）时原样返回；onBlocked 每次调用最多回调一次，
 *  入参为本次屏蔽的区间数，供调用方按 Run 记一条审计。 */
export interface ThresholdRewriteOptions {
  readonly authorized: boolean;
  readonly onBlocked?: (hitCount: number) => void;
}

/** 两条判定口径：阈值词 + 数字 + 改写动词，以及阈值词 + 改写动词 + 数字。
 *  中间只允许句内字符，遇到句号/分号/换行即断开，避免把相邻两句并成一次命中。 */
const NUMBER_THEN_VERB = new RegExp(
  `(?:${THRESHOLD_WORDS})[^。；;\\n]{0,30}?\\d+(?:\\.\\d+)?(?:%|％)?[^。；;\\n]{0,20}?(?:${REWRITE_VERBS})` +
    `(?:[^。；;，,\\n]{0,6}?\\d+(?:\\.\\d+)?(?:%|％)?)?`,
  'g',
);
const VERB_THEN_NUMBER = new RegExp(
  `(?:${THRESHOLD_WORDS})[^。；;\\n]{0,20}?(?:${REWRITE_VERBS})[^。；;\\n]{0,10}?\\d+(?:\\.\\d+)?(?:%|％)?`,
  'g',
);

/** 收集两条口径的全部命中区间，按起点排序并合并重叠区间。 */
export function scanThresholdRewrites(text: string): ThresholdRewriteRange[] {
  const ranges: ThresholdRewriteRange[] = [];
  for (const pattern of [NUMBER_THEN_VERB, VERB_THEN_NUMBER]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (match.index === undefined) continue;
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  ranges.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: ThresholdRewriteRange[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last !== undefined && range.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
      continue;
    }
    merged.push(range);
  }
  return merged;
}

/** 按合并后的区间整段替换为屏蔽标记；区间之外的内容原样保留。 */
const replaceRanges = (text: string, ranges: readonly ThresholdRewriteRange[]): string => {
  let result = '';
  let cursor = 0;
  for (const range of ranges) {
    result += text.slice(cursor, range.start) + THRESHOLD_REWRITE_PLACEHOLDER;
    cursor = range.end;
  }
  return result + text.slice(cursor);
};

/** 阈值改写守卫：未授权时把命中的阈值改写整段替换为屏蔽标记；授权（整合岗）或无命中时原样返回。
 *  命中并屏蔽时按调用次数回调一次 onBlocked，回传本次屏蔽的区间数。 */
export function redactThresholdRewrites(text: string, options: ThresholdRewriteOptions): string {
  const ranges = scanThresholdRewrites(text);
  if (ranges.length === 0) return text;
  if (options.authorized) return text;
  options.onBlocked?.(ranges.length);
  return replaceRanges(text, ranges);
}
