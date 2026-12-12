/** ENT-04：进程内缓存的清空登记表。
 *  缓存各在自己模块里创建，资产退役/换版时由控制面逐个清空；本模块只持登记表，
 *  不认识任何具体缓存，也不自动清——清空动作必须来自一次显式的退役处置。 */
const clearers = new Set<() => void>();

/** 登记一个进程内缓存的清空函数（重复登记同一函数无副作用）。 */
export function registerProcessCache(clear: () => void): void {
  clearers.add(clear);
}

/** 清空全部已登记的进程内缓存，返回本次清空的缓存个数。 */
export function clearProcessCaches(): number {
  let cleared = 0;
  for (const clear of clearers) {
    clear();
    cleared += 1;
  }
  return cleared;
}
