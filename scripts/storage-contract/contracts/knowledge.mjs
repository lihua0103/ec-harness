/** STG-02（批次 B0）：引擎无关的存储合同集——知识库（KnowledgeStore）部分。
 *  每条合同是一个可执行探针的声明：target 是架构目标的一句话，check 是探针做法的一句话。
 *  适配器 adapters/knowledge-pg.ts 按本清单逐条执行，给出 PASS/GAP/ERROR 与证据
 *  （原 SQLite 适配器已随 SQLite 退役删除，2026-12-13）；
 *  目标未实测达成的合同登记到 gaps/knowledge.json。 */

export const CONTRACTS = [
  // ---------- 约束（STG-02） ----------
  {
    id: 'KNW-CON-01',
    store: 'knowledge',
    category: '约束',
    requirement: 'STG-02',
    target: '反馈按幂等键唯一：同一反馈事实重复提交在库里只落一行。',
    check: '用 feedbackInsert 以同一幂等键写两次，断言第二次返回 duplicate 且库中只有一行。',
  },
  {
    id: 'KNW-CON-02',
    store: 'knowledge',
    category: '约束',
    requirement: 'STG-02',
    target: '审计链不分叉：prev_hash 唯一，基于旧链头的第二个事件被拒绝。',
    check: '只读核对 knowledge_events_prev_hash 唯一索引存在，并核对连续 event() 的 prev_hash 严格承接前一条的计算 hash 且无复用。',
  },

  // ---------- 幂等（STG-02） ----------
  {
    id: 'KNW-IDEM-01',
    store: 'knowledge',
    category: '幂等',
    requirement: 'STG-02',
    target: '验证任务按幂等键唯一：重复捕获不产生第二个任务。',
    check: '同一 idempotency_key 调 validationTaskInsert 两次，断言第二次返回 false 且任务表只有一行。',
  },
  {
    id: 'KNW-IDEM-02',
    store: 'knowledge',
    category: '幂等',
    requirement: 'STG-02',
    target: '验证结局追加幂等：同一结局幂等键重复追加只落一行。',
    check: '同一 idempotency_key 调 validationOutcomeAppend 两次，断言第二次返回 false 且结局表只有一行。',
  },
  {
    id: 'KNW-IDEM-03',
    store: 'knowledge',
    category: '幂等',
    requirement: 'STG-02',
    target: '快照不可变：同 id 同内容重复保存幂等，同 id 不同内容被拒。',
    check: 'saveSnapshot 同 id 同内容写两次不报错，再以不同内容写同 id，断言抛 KNOWLEDGE_SNAPSHOT_IMMUTABLE 且库中仍是原内容。',
  },
  {
    id: 'KNW-IDEM-04',
    store: 'knowledge',
    category: '幂等',
    requirement: 'STG-02',
    target: '撤回幂等：对同一发布撤回两次结果一致，撤回台账不重复。',
    check: 'releaseWithdraw 同一发布撤回两次，断言第二次不报错且 knowledge_release_withdrawals 行数不变、台账内容一致。',
  },

  // ---------- 事务回滚（STG-02） ----------
  {
    id: 'KNW-TXN-01',
    store: 'knowledge',
    category: '事务回滚',
    requirement: 'STG-02',
    target: '外层事务里追加的审计事件随事务一起回滚，不留半条事实。',
    check: '外层 transaction() 里先 event() 再抛错，断言捕获后该事件链长不变且整链校验仍通过。',
  },
  {
    id: 'KNW-TXN-02',
    store: 'knowledge',
    category: '事务回滚',
    requirement: 'STG-02',
    target: '嵌套事务只回滚到保存点：内层追加的事件消失，外层前后追加的都保留。',
    check: '外层事务内先 event()，嵌套 transaction() 里 event() 后抛错并被外层捕获，外层再 event()；断言内层事件不存在、外层两条都在且链校验通过。',
  },
  {
    id: 'KNW-TXN-03',
    store: 'knowledge',
    category: '事务回滚',
    requirement: 'STG-02',
    target: '旧库原地升级保行：打开旧版本库后版本升到当前值，原有数据行数不变。',
    check: '用 tests/fixtures/legacy-store.mjs 造一个带一条知识修订的 v1 库（PRAGMA user_version=1），经 withLegacyStore 打开后断言 user_version 升到 15、修订行仍可读、行数与事件数不变。',
  },

  // ---------- 快照隔离（STG-02） ----------
  {
    id: 'KNW-SNAP-01',
    store: 'knowledge',
    category: '快照隔离',
    requirement: 'STG-02',
    target: '只读快照摘要在库未变化时两次计算一致，库变化后摘要随之改变。',
    check: 'computeSnapshotDigest 两次计算比较一致且 verifySnapshotDigest 通过；再激活一条知识后摘要改变。',
  },
  {
    id: 'KNW-SNAP-02',
    store: 'knowledge',
    category: '快照隔离',
    requirement: 'STG-02',
    target: '未提交的写入对只读连接不可见，提交后才可见。',
    check: '事务内 setState 后、提交前用只读连接数 ACTIVE 行（应为旧值 0），提交后再数（应为新值 1）。',
  },

  // ---------- 乱序（STG-02） ----------
  {
    id: 'KNW-OOO-01',
    store: 'knowledge',
    category: '乱序',
    requirement: 'STG-02',
    target: '事件按来源+逻辑序号去重：同一事件重复到达不新增审计行（附录 F §4.2 末段）。',
    check: '对同一组 (id,revision,operation,details) 连续调两次 event()，按实测行数判定目标是否达成。',
  },
  {
    id: 'KNW-OOO-02',
    store: 'knowledge',
    category: '乱序',
    requirement: 'STG-02',
    target: '审计链对被篡改或重放（尾部截断回退）失败关闭：verifyAuditChain 必须报断链。',
    check: '直接构造两种旧链形态——中间行被篡改、持久锚点之后截尾——重开库调 verifyAuditChain，断言 chainValid=false 且给出对应问题码。',
  },

  // ---------- 并发（STG-02） ----------
  {
    id: 'KNW-CONC-01',
    store: 'knowledge',
    category: '并发',
    requirement: 'STG-02',
    target: '多进程并发追加审计链不分叉：链长等于各进程写入数之和且校验通过。',
    check: '4 个子进程经 stdin 门同时各写 25 条 event()，结束后断言 verifyAuditChain 通过、链长=100、prev_hash 无复用。',
  },
  {
    id: 'KNW-CONC-02',
    store: 'knowledge',
    category: '并发',
    requirement: 'STG-02',
    target: '验证任务认领互斥且 epoch 栅栏有效：两个认领者恰一个拿到任务；任务被重新认领后旧执行者的完成操作被拒。',
    check: '两个子进程同时 validationTaskClaim 断言恰一个返回任务；租约过期后由第三方重新认领（epoch+1），再用旧执行者的 executor/epoch 调 validationTaskComplete 与 UpdateLease，断言都返回 false、新执行者完成成功。',
  },
  {
    id: 'KNW-CONC-03',
    store: 'knowledge',
    category: '并发',
    requirement: 'STG-02',
    target: '发布指针 CAS：同一 expectedVersion 的两次切换恰一个成功。',
    check: '两个子进程同时以 expectedVersion=1 在事务内调 releasePointerSwitch，断言恰一个成功、另一个报 RELEASE_VERSION_STALE，指针终值与赢家一致。',
  },

  // ---------- 单一写者（PLT-02、NFR-03） ----------
  {
    id: 'KNW-WR-01',
    store: 'knowledge',
    category: '单一写者',
    requirement: 'PLT-02、NFR-03',
    target: '同一时刻至多一个写事务：后来的写者被引擎文件锁拒绝或阻塞，不能与在写者交错。',
    check: '甲进程用裸连接 BEGIN IMMEDIATE 持锁 1.5 秒（仅本条为探测引擎文件锁而用裸连接），期间乙进程写库，断言乙被阻塞至甲提交后才成功且链不分叉。',
  },
  {
    id: 'KNW-WR-02',
    store: 'knowledge',
    category: '单一写者',
    requirement: 'PLT-02、NFR-03',
    target: '写者更替时留有交接记录。',
    check: '两个真实 store 实例先后写同一库（甲关闭后乙接管），断言 writer_lease 换代并在 writer_handoffs 留下 from_owner/to_owner/epoch/reason 记录。',
  },
  // ── 行级安全（STG-12）────────────────────────────────────────────────────────
  {
    id: 'KNW-RLS-01',
    store: 'knowledge',
    category: '行级安全',
    requirement: 'STG-12',
    target: '每张用户表都登记行级安全状态；启用者有跨租户读写被拒的负测，未启用者写明原因。',
    check: '登记表与新建空库的表清单对账。',
  },
];
