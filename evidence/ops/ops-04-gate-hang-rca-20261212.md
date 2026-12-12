# OPS-04 门禁挂死根因定位与复现修复记录（REG-08）

- 日期：2026-12-12
- 范围：`scripts/verify-all.cjs` 全量门禁与 `packages/platform-control` 全量套件
- 结论：**根因已定位并修复，含一例可复现的回归用例；REG-08 可关闭。**

## 1. 现象

`packages/platform-control` 全量套件曾挂死约 45 分钟无输出（`--test-concurrency=1` 下仍复现），
把 `scripts/verify-all.cjs` 拖到硬超时；同一时段两例定点单跑 13/13 全绿，说明不是断言失败，
而是进程无法收尾。

## 2. 复现条件

- Windows 主机；门禁在负载尖峰下并发跑多个包的验证（control 与 dm-listing 同时 `verify`）；
- 套件里存在「子进程不理会 cancel」的两例用例（worker 侧收到终止信号后不退出）；
- 触发后进程表残留：`npm run test → tsx → 测试进程 → 两个永不退出的 runner`。

定点单跑无法复现，因为负载不足时树杀能在预算内完成。

## 3. 根因结论（两处叠加）

1. **执行器侧**：`ChildProcessWorkerExecutor.killTree` 在 Windows 上依赖 `taskkill /T /F`。树杀要
   先 `spawn` 一个新进程，满载时这次 spawn 自身会超出整个终止预算，回调带不出可用原因，
   于是「一个进程也没杀掉」；worker 句柄仍被父进程持有，测试宿主的事件循环因此永不排空。
2. **门禁侧**：`verify-all.cjs` 超时只终止直接子进程。根进程一死，libuv 的「关闭即杀」作业对象
   会连带终止中间层（`npm` 拉起的 `cmd.exe` 等），父子链在进程表里断开；事后再从死根遍历一无所获，
   更深的后代继续与后续每个目标争抢资源，表现为整条门禁链挂住。

## 4. 修复

- `packages/platform-control/src/child-worker.ts:307-337`：树杀先行（要趁根进程还活着才能遍历后代），
  回调一到或超时后，只要子进程仍归本执行器所有，就 `killDirect()` 兜底终止句柄——worker 绝不比
  它的执行器活得更久。
- `scripts/verify-all.cjs:220-268`：超时收尾改为「从仍存活的根按父进程号遍历后代 →
  自叶向根终止 → 以已终止集合为种子复查漏网的新生后代（至多 3 轮）→ 最后终止根」，
  且只认目标启动之后创建的进程（父进程号会被复用，旧进程不得误杀）。

## 5. 复现修复一例（回归用例）

- `packages/platform-control/tests/audit-worker-lifecycle.test.ts:93`「B02 executor.close() 兜底终止
  不退出的子进程（REG-08：孤儿会让宿主进程永不退出）」：用一个不理会终止信号的合成子进程复现孤儿，
  断言 `close()` 后 `process.kill(pid, 0)` 抛错（进程确已终止、不残留孤儿）。
- `scripts/verify-all.test.cjs:182-245`：`containOrphanedTree` 的纯函数用例与真实子进程用例
  （只终止后代、不动根；非 Windows/空进程表/非法根一律不终止任何进程）。

## 6. 台账登记

- 需求书 `02-详细需求说明书.md` OPS-04 行：状态由「未实现」改为「已实现」。
- 缺陷登记 REG-08：「门禁挂死根因未定位」→「门禁挂死根因已定位并修复（孤儿 worker 与超时树杀
  两处叠加；回归用例 audit-worker-lifecycle B02 与 verify-all.test.cjs）」。
- 架构书 `01-系统架构设计.md` REG 台账：从 OPEN 清单移除 REG-08。

## 7. 剩余风险

- 修复是兜底而非取消语义纠偏：不理会 cancel 的 worker 仍会被强制终止，其退出证据按 RUN-04 口径
  记为强制收尾，不冒充优雅退出。
- 门禁在极端负载下仍可能变慢；但不再出现「整条链无人收尾」的挂死形态。
