/** 超时与并发上限的纯计算：截止时刻、剩余时间、有效并发数与按上限的并发池。 */

export const MINUTE_MS = 60_000;

export function deadlineOf(startMs, timeoutMin) {
  return startMs + timeoutMin * MINUTE_MS;
}

export function isPastDeadline(deadlineMs, nowMs) {
  return nowMs >= deadlineMs;
}

export function remainingMs(deadlineMs, nowMs) {
  return Math.max(0, deadlineMs - nowMs);
}

/** 有效并发：请求值至少 1，但不超过待处理项数；没有项时为 0。 */
export function effectiveConcurrency(requested, itemCount) {
  const count = Number.isSafeInteger(itemCount) && itemCount > 0 ? itemCount : 0;
  if (count === 0) return 0;
  const asked = Number.isSafeInteger(requested) && requested > 0 ? requested : 1;
  return Math.max(1, Math.min(asked, count));
}

/** 按并发上限执行 worker：结果按 items 原顺序返回；worker 抛错时该位置返回抛出的错误对象由调用方裁决。 */
export async function runPool(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  const limit = effectiveConcurrency(concurrency, list.length);
  if (limit === 0) return [];
  const results = new Array(list.length);
  let next = 0;
  const runner = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      try {
        results[index] = await worker(list[index], index);
      } catch (error) {
        results[index] = error;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}
