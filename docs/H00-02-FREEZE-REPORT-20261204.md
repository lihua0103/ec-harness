# 候选输入冻结报告（H00-02）

日期：2026-12-04 · 执行：发布维护者
生成方式：`node scripts/freeze-input-report.mjs`（由 git 状态派生，不手写）；复核：`node scripts/freeze-input-report.mjs --verify`。
依据：[全量开发计划](ENTERPRISE-HARNESS-FULL-DEV-PLAN-2026-12-04.md) Phase 0 H00-02 / 出口 §0
阶段：**R0 候选输入冻结（工作树快照，随开发推进重新生成）；不动现用工作树；不删除用户改动；不新增未归属接口进入整合。**

## 1. 基线快照（命令式证据）

命令与输出（直接记录，不二次加工）：

- `git rev-parse HEAD` → `c251a2bec5887e09daaa570e4a519abac3942a2e`
- `git status --porcelain=v1`（共 258 条：已跟踪变更 172，未跟踪 86；全部逐条归属）：

```
M .claude/rules/new-session-model.md
M .claude/skills/dvp-training-loop/SKILL.md
M docs/DVP-TRAINING-LOOP-STANDARD.md
M docs/UPSTREAM-BASELINE.md
M docs/WEFTRIX-DSH-PLATFORM-COMPARISON-2026-11-30.md
M evidence/s6/rc-freeze-manifest.json
M fixtures/s1-listing-rerun/MANIFEST.json
M fixtures/s1-listing-rerun/rerun-record.json
M packages/platform-control/README.md
M packages/platform-control/native/PlatformJobSupervisor.cs
M packages/platform-control/pnpm-lock.yaml
M packages/platform-control/src/api-cli.ts
M packages/platform-control/src/backup-cli.ts
M packages/platform-control/src/backup.ts
M packages/platform-control/src/child-worker.ts
M packages/platform-control/src/config.ts
M packages/platform-control/src/cordis.ts
M packages/platform-control/src/execution-domain.ts
M packages/platform-control/src/http.ts
M packages/platform-control/src/index.ts
M packages/platform-control/src/models.ts
M packages/platform-control/src/policy.ts
M packages/platform-control/src/service.ts
M packages/platform-control/src/store.ts
M packages/platform-control/src/training.ts
M packages/platform-control/src/worker.ts
M packages/platform-control/tests/audit-worker-lifecycle.test.ts
M packages/platform-control/tests/backup.test.ts
M packages/platform-control/tests/bootstrap.test.ts
M packages/platform-control/tests/execution-domain.test.ts
M packages/platform-control/tests/hardening-close.test.ts
M packages/platform-control/tests/learning-outbox.test.ts
M packages/platform-control/tests/run-knowledge.test.ts
M packages/platform-control/tests/run-learning-binding.test.ts
M packages/platform-control/tests/storage-facts.test.ts
M packages/platform-control/tests/training.test.ts
M packages/platform-control/tests/worker-isolation.test.ts
M packages/platform-identity/pnpm-lock.yaml
M packages/platform-knowledge/README.md
M packages/platform-knowledge/build.mjs
M packages/platform-knowledge/lib/access.d.ts
M packages/platform-knowledge/lib/access.js
M packages/platform-knowledge/lib/access.js.map
M packages/platform-knowledge/lib/cordis.d.ts
M packages/platform-knowledge/lib/cordis.js
M packages/platform-knowledge/lib/cordis.js.map
M packages/platform-knowledge/lib/http.d.ts
M packages/platform-knowledge/lib/identity-scope.js.map
M packages/platform-knowledge/lib/index.d.ts
M packages/platform-knowledge/lib/index.js
M packages/platform-knowledge/lib/index.js.map
M packages/platform-knowledge/lib/learning.d.ts
M packages/platform-knowledge/lib/learning.js.map
M packages/platform-knowledge/lib/preferences.js.map
M packages/platform-knowledge/lib/schema.d.ts
M packages/platform-knowledge/lib/schema.js.map
M packages/platform-knowledge/lib/scope.d.ts
M packages/platform-knowledge/lib/service.d.ts
M packages/platform-knowledge/lib/service.js
M packages/platform-knowledge/lib/service.js.map
M packages/platform-knowledge/lib/snapshot-readonly.js
M packages/platform-knowledge/lib/snapshot-readonly.js.map
M packages/platform-knowledge/lib/store.d.ts
M packages/platform-knowledge/lib/store.js
M packages/platform-knowledge/lib/store.js.map
M packages/platform-knowledge/lib/validation-protocol.d.ts
M packages/platform-knowledge/package.json
M packages/platform-knowledge/src/access.ts
M packages/platform-knowledge/src/cordis.ts
M packages/platform-knowledge/src/feedback-ledger.ts
M packages/platform-knowledge/src/http.ts
M packages/platform-knowledge/src/index.ts
M packages/platform-knowledge/src/learning.ts
M packages/platform-knowledge/src/release.ts
M packages/platform-knowledge/src/schema.ts
M packages/platform-knowledge/src/service.ts
M packages/platform-knowledge/src/snapshot-readonly.ts
M packages/platform-knowledge/src/store.ts
M packages/platform-knowledge/src/validation-protocol.ts
M packages/platform-knowledge/src/validation.ts
M packages/platform-knowledge/tests/acceptance.test.mjs
M packages/platform-knowledge/tests/backup.test.mjs
M packages/platform-knowledge/tests/binding-consume-migrate.test.mjs
M packages/platform-knowledge/tests/binding-consume-pinned.test.mjs
M packages/platform-knowledge/tests/binding-http.test.mjs
M packages/platform-knowledge/tests/binding-service.test.mjs
M packages/platform-knowledge/tests/capture-topics-cardmeta.test.mjs
M packages/platform-knowledge/tests/claim-evidence.test.mjs
M packages/platform-knowledge/tests/experience-feedback.test.mjs
M packages/platform-knowledge/tests/governance-close.test.mjs
M packages/platform-knowledge/tests/http.test.mjs
M packages/platform-knowledge/tests/isolation.test.mjs
M packages/platform-knowledge/tests/learning-cases.test.mjs
M packages/platform-knowledge/tests/learning-protocol.test.mjs
M packages/platform-knowledge/tests/pinned-snapshot.test.mjs
M packages/platform-knowledge/tests/publish-consume-activation.test.mjs
M packages/platform-knowledge/tests/releases.test.mjs
M packages/platform-knowledge/tests/remediation-metadata.test.mjs
M packages/platform-knowledge/tests/remediation-safety.test.mjs
M packages/platform-knowledge/tests/snapshot-readonly.test.mjs
M packages/platform-knowledge/tests/store.test.mjs
M packages/platform-knowledge/tests/validation-receipt-cas.test.mjs
M packages/platform-knowledge/tests/validation-receipt-identity.test.mjs
M packages/platform-knowledge/tests/validation-receipt.test.mjs
M packages/platform-runtime/pnpm-lock.yaml
M packages/platform-viz/README.md
M packages/platform-viz/lib/index.js.map
M packages/platform-viz/lib/render.d.ts
M packages/platform-viz/package.json
M packages/platform-viz/pnpm-lock.yaml
M packages/platform-viz/src/render.ts
M packages/platform-viz/tests/render.test.ts
M packages/platform-workbench/package.json
M packages/platform-workbench/src/api.ts
M packages/platform-workbench/src/client/WorkbenchPage.tsx
M packages/platform-workbench/src/client/conversation-application.ts
M packages/platform-workbench/src/client/embedded-views.tsx
M packages/platform-workbench/src/client/knowledge-states.ts
M packages/platform-workbench/src/client/model-route-editor.tsx
M packages/platform-workbench/src/index.ts
M packages/platform-workbench/src/model-route-host.ts
M packages/platform-workbench/src/model-route-sync.ts
M packages/platform-workbench/tests/api.test.ts
M packages/platform-workbench/tests/client-bundle.test.ts
M packages/platform-workbench/tests/conversation-application.test.ts
M packages/platform-workbench/tests/embedded-views.test.ts
M packages/platform-workbench/tests/host-proxy.test.ts
M packages/platform-workbench/tests/model-route-host.test.ts
M packages/platform-workbench/tests/model-route-sync.test.ts
M plugins/dm-dvp/knowledge/manifest.json
M plugins/dm-dvp/package.json
M plugins/dm-dvp/pnpm-lock.yaml
M plugins/dm-dvp/src/index.ts
M plugins/dm-dvp/src/input.ts
M plugins/dm-dvp/src/inputs.ts
M plugins/dm-dvp/src/rules.ts
M plugins/dm-dvp/src/template-xlsx.ts
M plugins/dm-dvp/src/write.ts
M plugins/dm-dvp/tests/column-fidelity-final.test.ts
M plugins/dm-dvp/tests/inputs.test.ts
M plugins/dm-dvp/tests/knowledge-capture-shape.test.ts
M plugins/dm-dvp/tests/knowledge-tools.test.ts
M plugins/dm-dvp/tests/knowledge.test.ts
M plugins/dm-dvp/tests/template-side-residual.test.ts
M plugins/dm-dvp/tests/template-transplant.test.ts
M plugins/dm-dvp/tests/tool-contract.test.ts
M plugins/dm-listing/package.json
M plugins/dm-listing/pnpm-lock.yaml
M plugins/dm-listing/src/index.ts
M plugins/dm-listing/tests/knowledge-loop.test.ts
M plugins/dm-listing/tests/platform-knowledge.test.ts
M plugins/dm-listing/tests/tool-contract.test.ts
M plugins/dm-participants/package.json
M plugins/dm-participants/pnpm-lock.yaml
M plugins/dm-participants/src/index.ts
M plugins/dm-participants/src/participant-page.ts
M plugins/dm-participants/tests/host-errors.test.ts
M plugins/dm-participants/tests/knowledge.test.ts
M plugins/dm-participants/tests/pipeline-errors.test.ts
M plugins/dm-viz/package.json
M plugins/dm-viz/src/index.ts
M plugins/dm-viz/tests/host-errors.test.ts
M plugins/dm-viz/tests/knowledge.test.ts
M plugins/dm-viz/tests/pipeline-errors.test.ts
M scripts/accept-knowledge-roles.mjs
M scripts/drill-backup-restore.cjs
M scripts/dvp-eval-90.mjs
M scripts/dvp-training-cleanup.mjs
M scripts/freeze-rc-manifest.cjs
M scripts/knowledge-accept.mjs
M scripts/verify-all.cjs
M scripts/verify-all.test.cjs
?? .claude/skills/dvp-train-cycle/
?? docs/AI-AUTONOMOUS-KNOWLEDGE-HARNESS-ARCHITECTURE-DRAFT-20261204.md
?? docs/ARCH-G0-DECISION-REGISTER-20261204.md
?? docs/DEV-D29-KNOWLEDGE-TRAINING-ACCEPTANCE-20261203.md
?? docs/DVP-KNOWLEDGE-TRAINING-ACCEPTANCE-SCENARIOS-20261206.md
?? docs/DVP-RULE-COUNTING-SPEC.md
?? docs/DVP-RUN-ISSUES-20261204.md
?? docs/ENTERPRISE-HARNESS-FULL-DEV-PLAN-2026-12-04.md
?? docs/H-DECISION-H04-03-20261205.md
?? docs/H-DECISION-H06-20261205.md
?? docs/H-DECISION-H07-20261205.md
?? docs/H-DECISION-TH-20261205.md
?? docs/H-DELIVERY-REPORT-20261204.md
?? docs/H-INDEPENDENT-AUDIT-20261205.md
?? docs/H-SIGNOFF-REGISTER-20261205.md
?? docs/H00-02-FREEZE-REPORT-20261204.md
?? docs/KNOWLEDGE-ARCHITECTURE-DEFECTS-20261204.md
?? docs/RELEASE-READINESS-ASSESSMENT-20261205.md
?? docs/RELEASE-READINESS-AUDIT-20261204.md
?? evidence/h04-03/
?? evidence/h04/
?? evidence/h05-01/
?? evidence/h05-02/
?? evidence/h06-02/
?? evidence/h06-03/
?? evidence/h07-01/
?? evidence/h07-02/
?? fixtures/run-binding-vectors.json
?? packages/platform-control/src/dev-accounts.ts
?? packages/platform-control/src/knowledge-binding.ts
?? packages/platform-control/src/runtime-adapter-secondary.ts
?? packages/platform-control/src/runtime-adapter.ts
?? packages/platform-control/tests/backup-knowledge.test.ts
?? packages/platform-control/tests/knowledge-review-http.test.ts
?? packages/platform-control/tests/model-default-generation.test.ts
?? packages/platform-control/tests/off-arm-authorization.test.ts
?? packages/platform-control/tests/outbox-claim-fence.test.ts
?? packages/platform-control/tests/project-ledger.test.ts
?? packages/platform-control/tests/role-accounts.test.ts
?? packages/platform-control/tests/run-binding-acceptance.test.ts
?? packages/platform-control/tests/run-binding-cross-run.test.ts
?? packages/platform-control/tests/run-binding-delivery.test.ts
?? packages/platform-control/tests/runtime-adapter-contract.test.ts
?? packages/platform-control/tests/runtime-adapter-parallel.test.ts
?? packages/platform-control/tests/template-proxy-http.test.ts
?? packages/platform-control/tests/worker-close-proof.test.ts
?? packages/platform-knowledge/src/audit-anchor-file.ts
?? packages/platform-knowledge/src/review.ts
?? packages/platform-knowledge/src/run-binding-file.ts
?? packages/platform-knowledge/tests/activation-bypass.test.mjs
?? packages/platform-knowledge/tests/audit-anchor-external.test.mjs
?? packages/platform-knowledge/tests/audit-chain-hardening.test.mjs
?? packages/platform-knowledge/tests/audit-chain.test.mjs
?? packages/platform-knowledge/tests/audit-race-worker.mjs
?? packages/platform-knowledge/tests/cordis-release-policy-wiring.test.mjs
?? packages/platform-knowledge/tests/executable-claims.test.mjs
?? packages/platform-knowledge/tests/release-policy.test.mjs
?? packages/platform-knowledge/tests/review-candidates.test.mjs
?? packages/platform-knowledge/tests/run-binding-file.test.mjs
?? packages/platform-knowledge/tests/scope-and-pointer.test.mjs
?? packages/platform-knowledge/tests/template-registry.test.mjs
?? packages/platform-viz/assets/
?? packages/platform-workbench/src/client/knowledge-review.tsx
?? packages/platform-workbench/src/client/session-history.ts
?? packages/platform-workbench/tests/knowledge-review.test.ts
?? packages/platform-workbench/tests/model-default-message.test.ts
?? packages/platform-workbench/tests/session-history.test.ts
?? plugins/dm-dvp/src/coverage.ts
?? plugins/dm-dvp/tests/coverage.test.ts
?? plugins/dm-dvp/tests/template-h02-02.test.ts
?? plugins/dm-dvp/tests/template-registry-migration.test.ts
?? plugins/dm-viz/pnpm-lock.yaml
?? scripts/accept-enterprise-harness.mjs
?? scripts/atomic-commit-groups.cjs
?? scripts/autonomy-rollout-drill.mjs
?? scripts/backup-cadence.mjs
?? scripts/clinical-qc-readiness.mjs
?? scripts/dvp-arm-comparison.mjs
?? scripts/dvp-round-comparison.mjs
?? scripts/freeze-input-report.mjs
?? scripts/knowledge-audit-verify.mjs
?? scripts/rc-reverify.mjs
?? scripts/release-staging-drill.mjs
?? scripts/revoke-and-dr-drill.mjs
?? scripts/sbom-inventory.mjs
?? scripts/ui-live-verify.mjs
```

上游锁定：`git -C upstream/deepseek-harness-git rev-parse HEAD` → `9c2670d3bce5275e0d1610272958121af87787bb`（@deepseek-ai/dsh-root 0.2.2-rc.5）；`git -C upstream/deepseek-harness-git status --short` → 0 条。 同级 `upstream/deepseek-harness` 为损坏检出（无 HEAD），不参与构建，待处置。

## 2. 逐变更归属

| 区段 | 文件数 | 归属维护者 | 来源/说明 |
|---|---:|---|---|
| G1-identity-runtime 身份/运行合同：绑定、退出屏障、Worker 隔离 | 15 | 控制面维护者 | 原子提交组 G1-identity-runtime（scripts/atomic-commit-groups.cjs） |
| G2-knowledge-migration 知识迁移：schema、审计链与库外锚点、模板资产 | 3 | 知识维护者 | 原子提交组 G2-knowledge-migration（scripts/atomic-commit-groups.cjs） |
| G3-validation 验证：可执行断言、独立 Validator、回执 CAS | 8 | 知识维护者 | 原子提交组 G3-validation（scripts/atomic-commit-groups.cjs） |
| G4-release 发布：策略、阶段推进、缩减与撤回 | 13 | 控制面 + 知识维护者 | 原子提交组 G4-release（scripts/atomic-commit-groups.cjs） |
| G5-plugins-workbench 受管消费、审核面、员工入口、可视化 | 29 | 插件/工作台维护者 | 原子提交组 G5-plugins-workbench（scripts/atomic-commit-groups.cjs） |
| G6-tests-config 测试、夹具、门禁脚本与配置 | 127 | 平台维护者 | 原子提交组 G6-tests-config（scripts/atomic-commit-groups.cjs） |
| G7-build-outputs lib 构建产物，由 build 重新生成 | 28 | 各包构建（不手工编辑） | 原子提交组 G7-build-outputs（scripts/atomic-commit-groups.cjs） |
| G8-docs-evidence 文档与证据（无代码语义） | 32 | 架构文档维护者 | 原子提交组 G8-docs-evidence（scripts/atomic-commit-groups.cjs） |
| `.claude/` 规则/技能（3） | 3 | 用户规则 | 不纳入 RC 候选，不动 |

合计 258（原子组 255 + 用户规则/技能 3 + 未归属 0）。与 `git status --porcelain=v1` 逐条一致。

## 3. 未归属排除清单

**空**：全部条目可归属至上表原子组或用户规则/技能（后者明确在计划外，不进入 RC 候选集）。如有在冻结后新增的未归属变更，由发布维护者在 H04-02 原子整合前排除，不得并入候选分支。

## 4. 基线摘要

| 字段 | 值 |
|---|---|
| 基线 commit | c251a2bec5887e09daaa570e4a519abac3942a2e |
| 工作树条目 | 258（清单摘要 sha256 `572684624ff870df…`，完整值见 §5） |
| Node 运行时 | v24.9.0（`process.version`） |
| 上游检出 | 9c2670d3bce5275e0d1610272958121af87787bb · 0.2.2-rc.5 · 脏条目 0 · 另有损坏检出 upstream/deepseek-harness |
| 各包版本 | platform-control 0.1.0 · platform-knowledge 0.1.0 · platform-workbench 0.1.0 · platform-identity 0.1.0 · platform-runtime 0.1.0 · platform-viz 0.1.0 · platform-workbook 0.1.0 · dm-dvp 0.3.21 · dm-listing 0.2.11 · dm-participants 0.1.8 · dm-viz 0.1.8 |
| 锁文件 | 变更集中的锁文件：packages/platform-control/pnpm-lock.yaml、packages/platform-identity/pnpm-lock.yaml、packages/platform-runtime/pnpm-lock.yaml、packages/platform-viz/pnpm-lock.yaml、plugins/dm-dvp/pnpm-lock.yaml、plugins/dm-listing/pnpm-lock.yaml、plugins/dm-participants/pnpm-lock.yaml、plugins/dm-viz/pnpm-lock.yaml |
| 环境与 profile | 不动：不改生产 profile、不改 deployment.json、不改 `.runtime` 活库 |
| `.runtime` profile | 不进入冻结制品：`upstream/…/profiles/*` 与 Worker profile 由 `scripts/setup-worker-profile.cjs` 在目标机重建；本报告不读取其内容 |
| 冻结结果 | 候选输入编号 H00-02；H04-02 原子整合基于此编号；首次 RC 以此为基线差异集 |

**不动现用工作树声明**：本票只记录、不清理、不回滚现有改动；各包维护者按 H04-02 将归属后的差异按原子提交组迁入候选分支。

## 5. 机器可复核块

<!-- freeze-input:begin -->
```json
{
  "schema": "dsh.h00-02.freeze-input/1",
  "head": "c251a2bec5887e09daaa570e4a519abac3942a2e",
  "count": 258,
  "modified": 172,
  "untracked": 86,
  "statusDigest": "572684624ff870dfaa0c25d67fe44ac0ba3cb29692348f67b634bdb704d70b20",
  "groups": [
    {
      "id": "G1-identity-runtime",
      "fileCount": 15,
      "maintainer": "控制面维护者",
      "note": "身份/运行合同：绑定、退出屏障、Worker 隔离"
    },
    {
      "id": "G2-knowledge-migration",
      "fileCount": 3,
      "maintainer": "知识维护者",
      "note": "知识迁移：schema、审计链与库外锚点、模板资产"
    },
    {
      "id": "G3-validation",
      "fileCount": 8,
      "maintainer": "知识维护者",
      "note": "验证：可执行断言、独立 Validator、回执 CAS"
    },
    {
      "id": "G4-release",
      "fileCount": 13,
      "maintainer": "控制面 + 知识维护者",
      "note": "发布：策略、阶段推进、缩减与撤回"
    },
    {
      "id": "G5-plugins-workbench",
      "fileCount": 29,
      "maintainer": "插件/工作台维护者",
      "note": "受管消费、审核面、员工入口、可视化"
    },
    {
      "id": "G6-tests-config",
      "fileCount": 127,
      "maintainer": "平台维护者",
      "note": "测试、夹具、门禁脚本与配置"
    },
    {
      "id": "G7-build-outputs",
      "fileCount": 28,
      "maintainer": "各包构建（不手工编辑）",
      "note": "lib 构建产物，由 build 重新生成"
    },
    {
      "id": "G8-docs-evidence",
      "fileCount": 32,
      "maintainer": "架构文档维护者",
      "note": "文档与证据（无代码语义）"
    }
  ],
  "userOwned": [
    ".claude/rules/new-session-model.md",
    ".claude/skills/dvp-training-loop/SKILL.md",
    ".claude/skills/dvp-train-cycle/"
  ],
  "unassigned": [],
  "lockfilesChanged": [
    "packages/platform-control/pnpm-lock.yaml",
    "packages/platform-identity/pnpm-lock.yaml",
    "packages/platform-runtime/pnpm-lock.yaml",
    "packages/platform-viz/pnpm-lock.yaml",
    "plugins/dm-dvp/pnpm-lock.yaml",
    "plugins/dm-listing/pnpm-lock.yaml",
    "plugins/dm-participants/pnpm-lock.yaml",
    "plugins/dm-viz/pnpm-lock.yaml"
  ],
  "node": "v24.9.0",
  "versions": "platform-control 0.1.0 · platform-knowledge 0.1.0 · platform-workbench 0.1.0 · platform-identity 0.1.0 · platform-runtime 0.1.0 · platform-viz 0.1.0 · platform-workbook 0.1.0 · dm-dvp 0.3.21 · dm-listing 0.2.11 · dm-participants 0.1.8 · dm-viz 0.1.8",
  "upstream": {
    "checkout": "upstream/deepseek-harness-git",
    "head": "9c2670d3bce5275e0d1610272958121af87787bb",
    "version": "0.2.2-rc.5",
    "packageName": "@deepseek-ai/dsh-root",
    "dirtyEntries": 0,
    "siblingBrokenCheckout": "upstream/deepseek-harness"
  }
}
```
<!-- freeze-input:end -->

